import { AppProcess } from "@opencode-ai/core/process"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import * as Log from "@opencode-ai/core/util/log"
import path from "path"
import { Effect, Layer, Context, Stream, Option } from "effect"
import { ChildProcess } from "effect/unstable/process"

const log = Log.create({ service: "git" })
const LOCAL_TIMEOUT_MS = 30_000
const MAX_LIST_BYTES = 8 * 1024 * 1024
const MAX_SHOW_BYTES = 4 * 1024 * 1024
const MAX_PATCH_BYTES = 10_000_000
const cfg = [
  "--literal-pathspecs",
  "--no-pager",
  "--no-optional-locks",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.longpaths=true",
  "-c",
  "core.symlinks=true",
  "-c",
  "core.quotepath=false",
] as const

const MAX_DIFF_FILE_BYTES = 5_000_000
const DIFF_COMMAND_TIMEOUT = "10 seconds"
const BINARY_EXTENSIONS =
  /\.(?:mp4|mkv|webm|mov|avi|mp3|m4a|wav|flac|ogg|png|jpe?g|gif|webp|ico|avif|pdf|zip|gz|7z|rar|woff2?|ttf|otf|exe|dll|wasm|docx|xlsx|pptx)$/i

const out = (result: { text(): string }) => result.text().trim()
const nuls = (text: string) => text.split("\0").filter(Boolean)
const fail = (err: AppProcess.AppProcessError): Result => {
  const failure = err.outputLimit !== undefined ? "output-limit" : err.timedOut ? "timeout" : "spawn"
  const message =
    failure === "output-limit"
      ? `Git output exceeded ${err.outputLimit} bytes`
      : failure === "timeout"
        ? "Git command timed out"
        : err.message
  return {
    exitCode: 1,
    text: () => "",
    stdout: Buffer.alloc(0),
    stderr: Buffer.from(message),
    truncated: failure === "output-limit",
    failure,
  }
}

const requireComplete = (operation: string, result: Result) =>
  result.failure ? Effect.die(new Error(`git ${operation}: ${result.stderr.toString("utf8")}`)) : Effect.void

export type Kind = "added" | "deleted" | "modified"

export type Base = {
  readonly name: string
  readonly ref: string
}

export type Item = {
  readonly file: string
  readonly code: string
  readonly status: Kind
}

export type Stat = {
  readonly file: string
  readonly additions: number
  readonly deletions: number
}

export type Patch = {
  readonly text: string
  readonly truncated: boolean
  readonly failed?: boolean
}

export interface PatchOptions {
  readonly context?: number
  readonly maxOutputBytes?: number
  readonly onOutputLimit?: AppProcess.RunOptions["onOutputLimit"]
  readonly files?: readonly string[]
}

export interface StatsOptions {
  readonly files?: readonly string[]
}

export interface DiffFilesResult {
  readonly files: string[]
  readonly diffable: ReadonlySet<string>
}

export interface Result {
  readonly exitCode: number
  readonly text: () => string
  readonly stdout: Buffer
  readonly stderr: Buffer
  readonly truncated: boolean
  readonly failure?: "output-limit" | "timeout" | "spawn"
}

export interface Options {
  readonly cwd: string
  readonly env?: Record<string, string>
  readonly maxOutputBytes?: number
  readonly onOutputLimit?: AppProcess.RunOptions["onOutputLimit"]
  readonly timeout?: AppProcess.RunOptions["timeout"]
  readonly stdin?: ChildProcess.CommandInput
}

export interface Interface {
  readonly run: (args: string[], opts: Options) => Effect.Effect<Result>
  readonly branch: (cwd: string) => Effect.Effect<string | undefined>
  readonly prefix: (cwd: string) => Effect.Effect<string>
  readonly defaultBranch: (cwd: string) => Effect.Effect<Base | undefined>
  readonly hasHead: (cwd: string) => Effect.Effect<boolean>
  readonly mergeBase: (cwd: string, base: string, head?: string) => Effect.Effect<string | undefined>
  readonly show: (cwd: string, ref: string, file: string, prefix?: string) => Effect.Effect<string>
  readonly status: (cwd: string) => Effect.Effect<Item[]>
  readonly diff: (cwd: string, ref: string) => Effect.Effect<Item[]>
  readonly diffFiles: (cwd: string, ref: string, items?: readonly Item[]) => Effect.Effect<DiffFilesResult>
  readonly stats: (cwd: string, ref: string, options?: StatsOptions) => Effect.Effect<Stat[]>
  readonly patch: (cwd: string, ref: string, file: string, options?: PatchOptions) => Effect.Effect<Patch>
  readonly patchAll: (cwd: string, ref: string, options?: PatchOptions) => Effect.Effect<Patch>
  readonly patchUntracked: (cwd: string, file: string, options?: PatchOptions) => Effect.Effect<Patch>
  readonly statUntracked: (cwd: string, file: string) => Effect.Effect<Stat | undefined>
  readonly applyPatch: (cwd: string, patch: string) => Effect.Effect<Result>
}

const kind = (code: string): Kind => {
  if (code === "??") return "added"
  if (code.includes("U")) return "modified"
  if (code.includes("A") && !code.includes("D")) return "added"
  if (code.includes("D") && !code.includes("A")) return "deleted"
  return "modified"
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Git") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const appProcess = yield* AppProcess.Service
    const fs = yield* AppFileSystem.Service
    const encoder = new TextEncoder()
    const stdin = (text: string) => Stream.make(encoder.encode(text))

    const run = Effect.fn("Git.run")(
      function* (args: string[], opts: Options): Effect.fn.Return<Result, AppProcess.AppProcessError> {
        const result = yield* appProcess.run(
          ChildProcess.make("git", [...cfg, ...args], {
            cwd: opts.cwd,
            env: opts.env,
            extendEnv: true,
            stdin: opts.stdin ?? "ignore",
            stdout: "pipe",
            stderr: "pipe",
          }),
          {
            maxOutputBytes: opts.maxOutputBytes,
            onOutputLimit: opts.onOutputLimit,
            timeout: opts.timeout ?? (["clone", "fetch"].includes(args[0]) ? undefined : LOCAL_TIMEOUT_MS),
          },
        )
        return {
          exitCode: result.exitCode,
          text: () => result.stdout.toString("utf8"),
          stdout: result.stdout,
          stderr: result.stderr,
          truncated: result.stdoutTruncated,
        } satisfies Result
      },
      (effect) =>
        effect.pipe(
          Effect.catch((err) =>
            Effect.sync(() => {
              const result = fail(err)
              log.warn("git subprocess failed", {
                // The command arguments can contain authenticated remote URLs.
                failure: result.failure ?? "spawn",
                maxOutputBytes: err.outputLimit,
              })
              return result
            }),
          ),
        ),
    )

    // Batch base-blob size lookup in a single `git ls-tree` call instead of
    // spawning `rev-parse --show-prefix` + `cat-file -s` per changed file.
    const baseFileSizes = Effect.fn("Git.baseFileSizes")(function* (
      root: string,
      ref: string,
      files: readonly string[],
    ) {
      const sizes = new Map<string, number>()
      if (!files.length) return sizes
      const result = yield* run(["ls-tree", "-l", "-z", "--full-tree", ref, "--", ...files], {
        cwd: root,
        timeout: DIFF_COMMAND_TIMEOUT,
        maxOutputBytes: MAX_LIST_BYTES,
      })
      if (result.exitCode !== 0 || result.truncated) return sizes
      for (const entry of result.text().split("\0")) {
        const header = /^([0-7]+) (blob|commit) ([0-9a-f]+) +(\d+|-)\t/.exec(entry)
        if (!header) continue
        if (header[4] === "-") continue
        const file = entry.slice(header[0].length)
        const size = Number(header[4])
        if (file && Number.isFinite(size)) sizes.set(file, size)
      }
      return sizes
    })

    // Probe before invoking Git: even a binary diff can read the entire input.
    const diffable = Effect.fn("Git.diffable")(function* (
      cwd: string,
      file: string,
      ref?: string,
      knownBaseSize?: number,
    ) {
      const reason = yield* Effect.gen(function* () {
        if (BINARY_EXTENSIONS.test(file)) return "binary-extension"
        if (knownBaseSize !== undefined) {
          if (knownBaseSize > MAX_DIFF_FILE_BYTES) return "base-file-size"
        } else if (ref) {
          const base = yield* run(["cat-file", "-s", `${ref}:${yield* prefix(cwd)}${file}`], {
            cwd,
            timeout: DIFF_COMMAND_TIMEOUT,
          })
          if (base.exitCode === 0 && Number(base.text().trim()) > MAX_DIFF_FILE_BYTES) return "base-file-size"
        }
        const filename = path.resolve(cwd, file)
        const info = yield* fs
          .stat(filename)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))
        if (!info) return // Deleted files can still have a textual diff.
        if (info.type !== "File") return "non-file"
        if (Number(info.size) > MAX_DIFF_FILE_BYTES) return "file-size"
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* fs.open(filename, { flag: "r" })
            const sample = Option.getOrElse(yield* handle.readAlloc(8192), () => new Uint8Array())
            if (sample.includes(0)) return "binary-content"
          }),
        )
      }).pipe(Effect.catch(() => Effect.succeed("unreadable")))
      if (reason) log.info("diff file skipped", { cwd, file, reason, maxBytes: MAX_DIFF_FILE_BYTES })
      return !reason
    })

    const diffFiles = Effect.fn("Git.diffFiles")(function* (cwd: string, ref: string, items?: readonly Item[]) {
      const list = items ?? (yield* diff(cwd, ref))
      if (!list.length) return { files: [], diffable: new Set<string>() } satisfies DiffFilesResult
      const root = (yield* text(["rev-parse", "--show-toplevel"], { cwd, timeout: DIFF_COMMAND_TIMEOUT })).trim()
      if (!root) return { files: [], diffable: new Set<string>() } satisfies DiffFilesResult
      const candidateFiles = list.map((item) => item.file).filter((file) => !BINARY_EXTENSIONS.test(file))
      const sizes = yield* baseFileSizes(root, ref, candidateFiles)
      const kept = yield* Effect.filter(
        list.map((item) => item.file),
        (file) => diffable(root, file, ref, sizes.get(file) ?? 0),
        { concurrency: 8 },
      )
      // name-status paths are repository-relative, even when cwd is a subdirectory.
      return {
        files: kept.map((file) => path.resolve(root, file)),
        diffable: new Set(kept),
      } satisfies DiffFilesResult
    })

    const text = Effect.fn("Git.text")(function* (args: string[], opts: Options) {
      const result = yield* run(args, opts)
      yield* requireComplete(args[0], result)
      return result.exitCode === 0 ? result.text() : ""
    })

    const lines = Effect.fn("Git.lines")(function* (args: string[], opts: Options) {
      return (yield* text(args, opts))
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean)
    })

    const refs = Effect.fnUntraced(function* (cwd: string) {
      return yield* lines(["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd })
    })

    const configured = Effect.fnUntraced(function* (cwd: string, list: string[]) {
      const result = yield* run(["config", "init.defaultBranch"], { cwd })
      const name = out(result)
      if (!name || !list.includes(name)) return
      return { name, ref: name } satisfies Base
    })

    const primary = Effect.fnUntraced(function* (cwd: string) {
      const list = yield* lines(["remote"], { cwd })
      if (list.includes("origin")) return "origin"
      if (list.length === 1) return list[0]
      if (list.includes("upstream")) return "upstream"
      return list[0]
    })

    const branch = Effect.fn("Git.branch")(function* (cwd: string) {
      const result = yield* run(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd })
      if (result.exitCode !== 0) return
      const text = out(result)
      return text || undefined
    })

    const prefix = Effect.fn("Git.prefix")(function* (cwd: string) {
      const result = yield* run(["rev-parse", "--show-prefix"], { cwd })
      if (result.exitCode !== 0) return ""
      return out(result)
    })

    const defaultBranch = Effect.fn("Git.defaultBranch")(function* (cwd: string) {
      const remote = yield* primary(cwd)
      if (remote) {
        const head = yield* run(["symbolic-ref", `refs/remotes/${remote}/HEAD`], { cwd })
        if (head.exitCode === 0) {
          const ref = out(head).replace(/^refs\/remotes\//, "")
          const name = ref.startsWith(`${remote}/`) ? ref.slice(`${remote}/`.length) : ""
          if (name) return { name, ref } satisfies Base
        }
      }

      const list = yield* refs(cwd)
      const next = yield* configured(cwd, list)
      if (next) return next
      if (list.includes("main")) return { name: "main", ref: "main" } satisfies Base
      if (list.includes("master")) return { name: "master", ref: "master" } satisfies Base
    })

    const hasHead = Effect.fn("Git.hasHead")(function* (cwd: string) {
      const result = yield* run(["rev-parse", "--verify", "HEAD"], { cwd })
      yield* requireComplete("rev-parse", result)
      return result.exitCode === 0
    })

    const mergeBase = Effect.fn("Git.mergeBase")(function* (cwd: string, base: string, head = "HEAD") {
      const result = yield* run(["merge-base", base, head], { cwd })
      if (result.exitCode !== 0) return
      const text = out(result)
      return text || undefined
    })

    const show = Effect.fn("Git.show")(function* (cwd: string, ref: string, file: string, prefix = "") {
      const target = prefix ? `${prefix}${file}` : file
      const result = yield* run(["show", `${ref}:${target}`], {
        cwd,
        maxOutputBytes: MAX_SHOW_BYTES,
        onOutputLimit: "fail",
      })
      yield* requireComplete("show", result)
      if (result.exitCode !== 0) return ""
      if (result.stdout.includes(0)) return ""
      return result.text()
    })

    const status = Effect.fn("Git.status")(function* (cwd: string) {
      return nuls(
        yield* text(["status", "--porcelain=v1", "--untracked-files=all", "--no-renames", "-z", "--", "."], {
          cwd,
          maxOutputBytes: MAX_LIST_BYTES,
          onOutputLimit: "fail",
        }),
      ).flatMap((item) => {
        const file = item.slice(3)
        if (!file) return []
        const code = item.slice(0, 2)
        return [{ file, code, status: kind(code) } satisfies Item]
      })
    })

    const diff = Effect.fn("Git.diff")(function* (cwd: string, ref: string) {
      const list = nuls(
        yield* text(["diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", ref, "--", "."], {
          cwd,
          maxOutputBytes: MAX_LIST_BYTES,
          onOutputLimit: "fail",
        }),
      )
      return list.flatMap((code, idx) => {
        if (idx % 2 !== 0) return []
        const file = list[idx + 1]
        if (!code || !file) return []
        return [{ file, code, status: kind(code) } satisfies Item]
      })
    })

    const stats = Effect.fn("Git.stats")(function* (cwd: string, ref: string, options?: StatsOptions) {
      const files = options?.files ?? (yield* diffFiles(cwd, ref)).files
      if (!files.length) return []
      return nuls(
        yield* text(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", ref, "--", ...files], {
          cwd,
          timeout: DIFF_COMMAND_TIMEOUT,
          maxOutputBytes: MAX_LIST_BYTES,
          onOutputLimit: "fail",
        }),
      ).flatMap((item) => {
        const a = item.indexOf("\t")
        const b = item.indexOf("\t", a + 1)
        if (a === -1 || b === -1) return []
        const file = item.slice(b + 1)
        if (!file) return []
        const adds = item.slice(0, a)
        const dels = item.slice(a + 1, b)
        const additions = adds === "-" ? 0 : Number.parseInt(adds || "0", 10)
        const deletions = dels === "-" ? 0 : Number.parseInt(dels || "0", 10)
        return [
          {
            file,
            additions: Number.isFinite(additions) ? additions : 0,
            deletions: Number.isFinite(deletions) ? deletions : 0,
          } satisfies Stat,
        ]
      })
    })

    const patch = Effect.fn("Git.patch")(function* (cwd: string, ref: string, file: string, options?: PatchOptions) {
      if (!(yield* diffable(cwd, file, ref))) return { text: "", truncated: false }
      const result = yield* run(
        [
          "diff",
          "--patch",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          `--unified=${options?.context ?? 3}`,
          ref,
          "--",
          file,
        ],
        {
          cwd,
          maxOutputBytes: options?.maxOutputBytes ?? MAX_PATCH_BYTES,
          onOutputLimit: options?.onOutputLimit,
          timeout: DIFF_COMMAND_TIMEOUT,
        },
      )
      if (result.exitCode !== 0) return { text: "", truncated: result.truncated, failed: true } satisfies Patch
      return { text: result.truncated ? "" : result.text(), truncated: result.truncated } satisfies Patch
    })

    const patchAll = Effect.fn("Git.patchAll")(function* (cwd: string, ref: string, options?: PatchOptions) {
      const files = options?.files ?? (yield* diffFiles(cwd, ref)).files
      if (!files.length) return { text: "", truncated: false }
      const result = yield* run(
        [
          "diff",
          "--patch",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          `--unified=${options?.context ?? 3}`,
          ref,
          "--",
          ...files,
        ],
        {
          cwd,
          maxOutputBytes: options?.maxOutputBytes ?? MAX_PATCH_BYTES,
          onOutputLimit: options?.onOutputLimit,
          timeout: DIFF_COMMAND_TIMEOUT,
        },
      )
      if (result.exitCode !== 0) return { text: "", truncated: result.truncated, failed: true } satisfies Patch
      return { text: result.text(), truncated: result.truncated } satisfies Patch
    })

    const patchUntracked = Effect.fn("Git.patchUntracked")(function* (
      cwd: string,
      file: string,
      options?: PatchOptions,
    ) {
      if (!(yield* diffable(cwd, file))) return { text: "", truncated: false }
      const result = yield* run(
        [
          "diff",
          "--no-index",
          "--patch",
          "--no-ext-diff",
          "--no-textconv",
          "--no-renames",
          `--unified=${options?.context ?? 3}`,
          "--",
          "/dev/null",
          file,
        ],
        {
          cwd,
          maxOutputBytes: options?.maxOutputBytes ?? MAX_PATCH_BYTES,
          onOutputLimit: options?.onOutputLimit,
          timeout: DIFF_COMMAND_TIMEOUT,
        },
      )
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return { text: "", truncated: result.truncated, failed: true } satisfies Patch
      }
      if (result.failure) return { text: "", truncated: result.truncated, failed: true } satisfies Patch
      return { text: result.truncated ? "" : result.text(), truncated: result.truncated } satisfies Patch
    })

    const statUntracked = Effect.fn("Git.statUntracked")(function* (cwd: string, file: string) {
      if (!(yield* diffable(cwd, file))) return
      const bytes = yield* fs
        .readFile(path.resolve(cwd, file))
        .pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!bytes) return
      if (bytes.includes(0)) return
      let additions = 0
      if (bytes.length > 0) {
        for (let i = 0; i < bytes.length; i++) {
          if (bytes[i] === 0x0a) additions++
        }
        if (bytes[bytes.length - 1] !== 0x0a) additions++
      }
      return {
        file,
        additions,
        deletions: 0,
      } satisfies Stat
    })

    const applyPatch = Effect.fn("Git.applyPatch")(function* (cwd: string, patch: string) {
      return yield* run(["apply", "-"], { cwd, stdin: stdin(patch) })
    })

    return Service.of({
      run,
      branch,
      prefix,
      defaultBranch,
      hasHead,
      mergeBase,
      show,
      status,
      diff,
      diffFiles,
      stats,
      patch,
      patchAll,
      patchUntracked,
      statUntracked,
      applyPatch,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(AppProcess.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
)

export * as Git from "."
