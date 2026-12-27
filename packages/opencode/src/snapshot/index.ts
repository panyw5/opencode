import { Cause, Duration, Effect, Layer, Schedule, Schema, Semaphore, Context } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import path from "path"
import { AppProcess } from "@opencode-ai/core/process"
import { InstanceState } from "@/effect/instance-state"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Hash } from "@opencode-ai/core/util/hash"
import { Config } from "@/config/config"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import { Flock } from "@opencode-ai/core/util/flock"
import { randomUUID } from "node:crypto"
import { Path } from "@opencode-ai/core/util/path"
import { localPathContext } from "@/project/instance-context"

export const Patch = Schema.Struct({
  hash: Schema.String,
  files: Schema.mutable(Schema.Array(Schema.String)),
})
export type Patch = typeof Patch.Type

export const FileDiff = Schema.Struct({
  // Optional because legacy/imported `summary_diffs` on disk may omit
  // file details and patch text. Required Schema rejected the whole
  // session response and broke session loading on Desktop.
  file: Schema.optional(Schema.String),
  patch: Schema.optional(Schema.String),
  additions: Schema.Finite,
  deletions: Schema.Finite,
  // Byte size of the file after the change (before-side size for deletions).
  // Optional so legacy/imported `summary_diffs` on disk without it still parse.
  size: Schema.optional(Schema.Finite),
  status: Schema.optional(Schema.Literals(["added", "deleted", "modified"])),
  attribution: Schema.optional(Schema.Literals(["verified", "legacy"])),
  incomplete: Schema.optional(Schema.Boolean),
  operations: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          patch: Schema.optional(Schema.String),
          additions: Schema.Finite,
          deletions: Schema.Finite,
        }),
      ),
    ),
  ),
}).annotate({ identifier: "SnapshotFileDiff" })
export type FileDiff = typeof FileDiff.Type

const log = Log.create({ service: "snapshot" })
const patchGeneration = Semaphore.makeUnsafe(1)
const prune = "7.days"
const limit = 2 * 1024 * 1024
const maxGitOutputBytes = 8 * 1024 * 1024
const maxPatchBytes = 10_000_000
const maxTreeOutputBytes = 512 * 1024
const gitTimeout = Duration.seconds(30)
const captureTimeoutCooldownMs = 60_000
const core = ["-c", "core.longpaths=true", "-c", "core.symlinks=true"]
const cfg = ["-c", "core.autocrlf=false", ...core]
const quote = [...cfg, "-c", "core.quotepath=false"]

function unquotePath(input: string) {
  if (!input.startsWith('"') || !input.endsWith('"')) return input
  const bytes: number[] = []
  for (let i = 1; i < input.length - 1; i++) {
    const char = input[i]!
    if (char !== "\\") {
      const codePoint = String.fromCodePoint(input.codePointAt(i)!)
      bytes.push(...Buffer.from(codePoint))
      i += codePoint.length - 1
      continue
    }
    const next = input[++i]
    if (!next) break
    if (next >= "0" && next <= "7") {
      const match = input.slice(i, i + 3).match(/^[0-7]{1,3}/)?.[0]
      if (match) {
        bytes.push(parseInt(match, 8))
        i += match.length - 1
        continue
      }
    }
    bytes.push(
      ...Buffer.from(
        next === "n"
          ? "\n"
          : next === "r"
            ? "\r"
            : next === "t"
              ? "\t"
              : next === "b"
                ? "\b"
                : next === "f"
                  ? "\f"
                  : next === "v"
                    ? "\v"
                    : next,
      ),
    )
  }
  return Buffer.from(bytes).toString()
}

function gitPatchPath(patch: string) {
  const header = patch.slice(0, patch.indexOf("\n"))
  const body = header.slice("diff --git ".length)
  for (let i = 1; i < body.length; i++) {
    if (body[i] === " " && body.slice(0, i) === body.slice(i + 1)) return unquotePath(body.slice(0, i))
  }
  return undefined
}

interface GitResult {
  readonly code: ChildProcessSpawner.ExitCode
  readonly text: string
  readonly stderr: string
  readonly outputLimited?: boolean
  readonly timedOut?: boolean
}

class CaptureError extends Schema.TaggedErrorClass<CaptureError>()("SnapshotCaptureError", {
  operation: Schema.String,
}) {}

export interface RevertProgress {
  readonly completed: number
  readonly total: number
}

export interface RevertOptions {
  readonly onProgress?: (progress: RevertProgress) => Effect.Effect<void>
}

type State = Omit<Interface, "init">

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly cleanup: () => Effect.Effect<void>
  readonly track: () => Effect.Effect<string | undefined>
  readonly patch: (hash: string, to?: string) => Effect.Effect<Patch>
  readonly restore: (snapshot: string) => Effect.Effect<void>
  readonly revert: (patches: Patch[], options?: RevertOptions) => Effect.Effect<void>
  readonly diff: (hash: string, files?: ReadonlyArray<string>) => Effect.Effect<string>
  readonly diffFull: (from: string, to: string, files?: ReadonlySet<string>) => Effect.Effect<FileDiff[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Snapshot") {}

export const layer: Layer.Layer<Service, never, AppFileSystem.Service | AppProcess.Service | Config.Service> =
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* AppFileSystem.Service
      const appProcess = yield* AppProcess.Service
      const config = yield* Config.Service
      const locks = new Map<string, Semaphore.Semaphore>()

      const lock = (key: string) => {
        const hit = locks.get(key)
        if (hit) return hit

        const next = Semaphore.makeUnsafe(1)
        locks.set(key, next)
        return next
      }

      const state = yield* InstanceState.make<State>(
        Effect.fn("Snapshot.state")(function* (ctx) {
          const projectDirectory = Path.storageName(ctx.project.id, localPathContext)
          const state = {
            directory: ctx.directory,
            worktree: ctx.worktree,
            gitdir: path.join(Global.Path.data, "snapshot", projectDirectory, Hash.fast(ctx.worktree)),
            vcs: ctx.project.vcs,
          }
          log.info(
            `snapshot storage resolved projectID=${ctx.project.id} projectDirectory=${projectDirectory} cwd=${state.directory} gitdir=${state.gitdir} vcs=${state.vcs ?? "none"}`,
          )
          const patchCache = new Map<string, { patch: string; bytes: number }>()
          const snapshotDiffCache = new Map<string, { patch?: string; size?: number; binary: boolean; bytes: number }>()
          let patchCacheBytes = 0
          let snapshotDiffCacheBytes = 0
          const patchCacheMaxEntries = 128
          const patchCacheMaxBytes = 4 * 1024 * 1024
          const patchKey = (file: string, status: string, before: string, after: string) =>
            `${file}\0${status}\0${before}\0${after}\0git-full-v2`
          const rememberPatch = (key: string, patch: string) => {
            const bytes = Buffer.byteLength(patch)
            if (bytes > patchCacheMaxBytes) return
            const previous = patchCache.get(key)
            if (previous) patchCacheBytes -= previous.bytes
            patchCache.delete(key)
            patchCache.set(key, { patch, bytes })
            patchCacheBytes += bytes
            while (patchCache.size > patchCacheMaxEntries || patchCacheBytes > patchCacheMaxBytes) {
              const oldest = patchCache.entries().next().value as [string, { patch: string; bytes: number }] | undefined
              if (!oldest) break
              patchCache.delete(oldest[0])
              patchCacheBytes -= oldest[1].bytes
            }
          }
          const rememberSnapshotDiff = (key: string, value: { patch?: string; size?: number; binary: boolean }) => {
            const bytes = Buffer.byteLength(value.patch ?? "") + 64
            if (bytes > patchCacheMaxBytes) return
            const previous = snapshotDiffCache.get(key)
            if (previous) snapshotDiffCacheBytes -= previous.bytes
            snapshotDiffCache.delete(key)
            snapshotDiffCache.set(key, { ...value, bytes })
            snapshotDiffCacheBytes += bytes
            while (snapshotDiffCache.size > patchCacheMaxEntries || snapshotDiffCacheBytes > patchCacheMaxBytes) {
              const oldest = snapshotDiffCache.entries().next().value as
                | [string, { patch?: string; size?: number; binary: boolean; bytes: number }]
                | undefined
              if (!oldest) break
              snapshotDiffCache.delete(oldest[0])
              snapshotDiffCacheBytes -= oldest[1].bytes
            }
          }

          const args = (cmd: string[]) => ["--git-dir", state.gitdir, "--work-tree", state.worktree, ...cmd]
          let activeIndex: string | undefined
          let captureCooldownUntil = 0

          const armCaptureCooldown = (operation: string) => {
            captureCooldownUntil = Date.now() + captureTimeoutCooldownMs
            log.warn("snapshot capture cooldown armed", {
              operation,
              cwd: state.directory,
              cooldownMs: captureTimeoutCooldownMs,
            })
          }

          const isCaptureCoolingDown = () => {
            const remainingMs = captureCooldownUntil - Date.now()
            if (remainingMs <= 0) return false
            log.warn("snapshot capture skipped", {
              reason: "timeout-cooldown",
              cwd: state.directory,
              remainingMs,
            })
            return true
          }

          const feed = (list: string[]) => list.join("\0") + "\0"

          const git = Effect.fnUntraced(
            function* (
              cmd: string[],
              opts?: {
                cwd?: string
                env?: Record<string, string>
                stdin?: string
                timeout?: Duration.Input
                maxOutputBytes?: number
              },
            ): Effect.fn.Return<GitResult, AppProcess.AppProcessError> {
              const result = yield* appProcess.run(
                ChildProcess.make("git", ["--no-pager", ...cmd], {
                  cwd: opts?.cwd,
                  env: {
                    ...opts?.env,
                    ...(activeIndex && (cmd.includes(state.gitdir) || opts?.env?.GIT_DIR === state.gitdir)
                      ? { GIT_INDEX_FILE: activeIndex }
                      : {}),
                  },
                  extendEnv: true,
                }),
                {
                  stdin: opts?.stdin,
                  timeout: opts?.timeout ?? gitTimeout,
                  maxOutputBytes: opts?.maxOutputBytes ?? maxGitOutputBytes,
                  onOutputLimit: "fail",
                },
              )
              return {
                code: ChildProcessSpawner.ExitCode(result.exitCode),
                text: result.stdout.toString("utf8"),
                stderr: result.stderr.toString("utf8"),
              } satisfies GitResult
            },
            Effect.catch((err) =>
              Effect.sync(() => {
                log.warn("snapshot git subprocess failed", {
                  timeout: err.timedOut,
                  maxOutputBytes: err.outputLimit,
                })
                return {
                  code: ChildProcessSpawner.ExitCode(1),
                  text: "",
                  stderr:
                    err.outputLimit !== undefined
                      ? `Git output exceeded ${err.outputLimit} bytes`
                      : err.timedOut
                        ? "Git command timed out"
                        : "Git could not start or finish",
                  outputLimited: err.outputLimit !== undefined,
                  timedOut: err.timedOut,
                } satisfies GitResult
              }),
            ),
          )

          const requiredText = Effect.fnUntraced(function* (operation: string, result: GitResult) {
            if (result.code !== 0) {
              log.warn("snapshot diff git command failed", {
                operation,
                exitCode: result.code,
                stderr: result.stderr,
              })
              return yield* Effect.die(new Error(`snapshot diff ${operation} failed`))
            }
            return result.text
          })

          const ignore = Effect.fnUntraced(function* (files: string[]) {
            if (!files.length) return new Set<string>()
            const check = yield* git(
              [
                ...quote,
                "--git-dir",
                path.join(state.worktree, ".git"),
                "--work-tree",
                state.worktree,
                "check-ignore",
                "--no-index",
                "--stdin",
                "-z",
              ],
              {
                cwd: state.directory,
                stdin: feed(files),
              },
            )
            if (check.code !== 0 && check.code !== 1) return new Set<string>()
            return new Set(check.text.split("\0").filter(Boolean))
          })

          const drop = Effect.fnUntraced(function* (files: string[]) {
            if (!files.length) return
            const result = yield* git([...cfg, ...args(["update-index", "--force-remove", "-z", "--stdin"])], {
              cwd: state.directory,
              stdin: feed(files),
            })
            if (result.code !== 0) {
              log.warn("failed to remove snapshot files", { exitCode: result.code, stderr: result.stderr })
              return yield* new CaptureError({ operation: "drop" })
            }
          })

          const stage = Effect.fnUntraced(function* (files: string[]) {
            if (!files.length) return
            const result = yield* git(
              [...cfg, ...args(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"])],
              {
                cwd: state.directory,
                stdin: feed(files),
              },
            )
            if (result.code === 0) return
            if (result.timedOut) armCaptureCooldown("stage")
            log.warn("failed to add snapshot files", {
              exitCode: result.code,
              stderr: result.stderr,
            })
            return yield* new CaptureError({ operation: "stage" })
          })

          const exists = (file: string) => fs.exists(file).pipe(Effect.orDie)
          const read = (file: string) => fs.readFileString(file).pipe(Effect.catch(() => Effect.succeed("")))
          const remove = (file: string) => fs.remove(file).pipe(Effect.catch(() => Effect.void))
          const locked = <A, E, R>(fx: Effect.Effect<A, E, R>) =>
            lock(state.gitdir).withPermits(1)(
              Effect.gen(function* () {
                yield* Flock.effect(`snapshot:${state.gitdir}`)
                return yield* fx
              }).pipe(Effect.scoped),
            )

          // A killed writer may leave index.lock. Write through a private index
          // and only publish it after success, leaving the original index intact.
          const withTemporaryIndex = <A, E, R>(fx: Effect.Effect<A, E, R>) =>
            Effect.acquireUseRelease(
              Effect.gen(function* () {
                const index = `${state.gitdir}.index-${randomUUID()}`
                log.info(`snapshot temporary index preparing cwd=${state.directory} index=${index}`)
                yield* fs.ensureDir(path.dirname(index)).pipe(Effect.orDie)
                const current = path.join(state.gitdir, "index")
                if (yield* exists(current)) yield* fs.copyFile(current, index).pipe(Effect.orDie)
                activeIndex = index
                log.info(`snapshot temporary index prepared cwd=${state.directory} index=${index}`)
                return index
              }).pipe(
                Effect.tapCause((cause) =>
                  Effect.sync(() =>
                    log.error(
                      `snapshot temporary index preparation failed cwd=${state.directory} cause=${Cause.pretty(cause)}`,
                    ),
                  ),
                ),
              ),
              (index) =>
                Effect.gen(function* () {
                  const result = yield* fx
                  if (yield* exists(index)) {
                    log.info(`snapshot temporary index installing cwd=${state.directory} index=${index}`)
                    yield* fs
                      .rename(index, path.join(state.gitdir, "index"))
                      .pipe(Effect.retry({ times: 3, schedule: Schedule.spaced("20 millis") }), Effect.orDie)
                    log.info(`snapshot temporary index installed cwd=${state.directory} index=${index}`)
                  }
                  return result
                }),
              (index) =>
                Effect.gen(function* () {
                  activeIndex = undefined
                  yield* remove(index)
                  yield* remove(`${index}.lock`)
                  log.info(`snapshot temporary index removed cwd=${state.directory} index=${index}`)
                }),
            )

          const enabled = Effect.fnUntraced(function* () {
            if (state.vcs !== "git") {
              log.info(`snapshot skipped reason=non-git cwd=${state.directory}`)
              return false
            }
            if ((yield* config.get()).snapshot === false) {
              log.info(`snapshot skipped reason=disabled cwd=${state.directory}`)
              return false
            }
            return true
          })

          let cachedExcludePath: string | null | undefined

          const excludes = Effect.fnUntraced(function* () {
            if (cachedExcludePath === undefined) {
              const result = yield* git(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
                cwd: state.worktree,
              })
              cachedExcludePath = result.text.trim() || null
            }
            if (!cachedExcludePath) return
            if (!(yield* exists(cachedExcludePath))) return
            return cachedExcludePath
          })

          const sync = Effect.fnUntraced(function* (list: string[] = []) {
            const file = yield* excludes()
            const target = path.join(state.gitdir, "info", "exclude")
            const text = [
              file ? (yield* read(file)).trimEnd() : "",
              ...list.map((item) => `/${item.replaceAll("\\", "/")}`),
            ]
              .filter(Boolean)
              .join("\n")
            yield* fs.ensureDir(path.join(state.gitdir, "info")).pipe(Effect.orDie)
            yield* fs.writeFileString(target, text ? `${text}\n` : "").pipe(Effect.orDie)
          })

          const add = Effect.fnUntraced(function* () {
            yield* sync()
            const [diff, other] = yield* Effect.all(
              [
                git([...quote, ...args(["diff-files", "--name-only", "-z", "--", "."])], {
                  cwd: state.directory,
                }),
                git([...quote, ...args(["ls-files", "--others", "--exclude-standard", "-z", "--", "."])], {
                  cwd: state.directory,
                }),
              ],
              { concurrency: 2 },
            )
            if (diff.code !== 0 || other.code !== 0) {
              if (diff.timedOut || other.timedOut) armCaptureCooldown("list")
              log.warn("failed to list snapshot files", {
                diffCode: diff.code,
                diffStderr: diff.stderr,
                otherCode: other.code,
                otherStderr: other.stderr,
              })
              return yield* new CaptureError({ operation: "list" })
            }

            const tracked = diff.text.split("\0").filter(Boolean)
            const untracked = other.text.split("\0").filter(Boolean)
            const all = Array.from(new Set([...tracked, ...untracked]))
            if (!all.length) return

            // Resolve source-repo ignore rules against the exact candidate set.
            // --no-index keeps this pattern-based even when a path is already tracked.
            const ignored = yield* ignore(all)

            // Remove newly-ignored files from snapshot index to prevent re-adding
            if (ignored.size > 0) {
              const ignoredFiles = Array.from(ignored)
              log.info("removing gitignored files from snapshot", { count: ignoredFiles.length })
              yield* drop(ignoredFiles)
            }

            const allow = all.filter((item) => !ignored.has(item))
            if (!allow.length) return

            const large = new Set(
              (yield* Effect.all(
                allow.map((item) =>
                  fs
                    .stat(path.join(state.directory, item))
                    .pipe(Effect.catch(() => Effect.void))
                    .pipe(
                      Effect.map((stat) => {
                        if (!stat || stat.type !== "File") return
                        const size = typeof stat.size === "bigint" ? Number(stat.size) : stat.size
                        return size > limit ? item : undefined
                      }),
                    ),
                ),
                { concurrency: 8 },
              )).filter((item): item is string => Boolean(item)),
            )
            const block = new Set(untracked.filter((item) => large.has(item)))
            yield* sync(Array.from(block))
            // Stage only the allowed candidate paths so snapshot updates stay scoped.
            yield* stage(allow.filter((item) => !block.has(item)))
            captureCooldownUntil = 0
          })

          const cleanup = Effect.fnUntraced(function* () {
            if (!(yield* enabled())) return
            return yield* locked(
              Effect.gen(function* () {
                if (!(yield* exists(state.gitdir))) return
                const result = yield* git(args(["gc", `--prune=${prune}`]), {
                  cwd: state.directory,
                  timeout: Duration.minutes(2),
                })
                if (result.code !== 0) {
                  log.warn("cleanup failed", {
                    exitCode: result.code,
                    stderr: result.stderr,
                  })
                  return
                }
                log.info("cleanup", { prune })
              }),
            )
          })

          const track = Effect.fnUntraced(function* () {
            // Check before acquiring a lock or preparing the temporary index:
            // disabled/non-git snapshots must not touch snapshot storage at all.
            if (!(yield* enabled())) return
            if (isCaptureCoolingDown()) return
            log.info(`snapshot capture starting cwd=${state.directory} gitdir=${state.gitdir}`)
            return yield* locked(
              Effect.gen(function* () {
                const initialized = yield* exists(path.join(state.gitdir, "HEAD"))
                yield* fs.ensureDir(state.gitdir).pipe(Effect.orDie)
                if (!initialized) {
                  const initResult = yield* git(["init"], {
                    env: { GIT_DIR: state.gitdir, GIT_WORK_TREE: state.worktree },
                  })
                  if (initResult.code !== 0) {
                    log.warn("snapshot initialization failed", {
                      exitCode: initResult.code,
                      stderr: initResult.stderr,
                    })
                    return yield* new CaptureError({ operation: "init" })
                  }
                  yield* git(["--git-dir", state.gitdir, "config", "core.autocrlf", "false"])
                  yield* git(["--git-dir", state.gitdir, "config", "core.longpaths", "true"])
                  yield* git(["--git-dir", state.gitdir, "config", "core.symlinks", "true"])
                  yield* git(["--git-dir", state.gitdir, "config", "core.fsmonitor", "false"])
                  log.info("initialized")
                }
                yield* add()
                const result = yield* git(args(["write-tree"]), { cwd: state.directory })
                const hash = result.text.trim()
                if (result.code !== 0 || !/^[0-9a-f]{40,64}$/.test(hash)) {
                  log.warn("snapshot tree capture failed", { exitCode: result.code, stderr: result.stderr })
                  return yield* new CaptureError({ operation: "write-tree" })
                }
                log.info("tracking", { hash, cwd: state.directory, git: state.gitdir })
                return hash
              }).pipe(withTemporaryIndex),
            ).pipe(
              Effect.catchTag("SnapshotCaptureError", (error) =>
                Effect.sync(() => {
                  log.warn("snapshot capture skipped", { operation: error.operation, cwd: state.directory })
                  return undefined
                }),
              ),
            )
          })

          const patch = Effect.fnUntraced(function* (hash: string, to?: string) {
            // Fast path: when the caller already captured the post-step tree
            // hash, skip copying the temporary index and re-scanning the
            // workspace. Identical hashes mean zero file changes (0ms).
            if (to !== undefined) {
              if (to === hash) {
                log.info("snapshot patch skipped reason=unchanged-tree", { hash, cwd: state.directory })
                return { hash, files: [] }
              }
              const result = yield* git(
                [...quote, ...args(["diff", "--no-ext-diff", "--name-only", "-z", hash, to, "--", "."])],
                { cwd: state.directory },
              )
              if (result.code !== 0) {
                log.warn("failed to diff snapshot trees", { hash, to, exitCode: result.code })
                return { hash, files: [] }
              }
              const files = result.text.split("\0").filter(Boolean)
              const ignored = yield* ignore(files)
              return {
                hash,
                files: files
                  .filter((item) => !ignored.has(item))
                  .map((x) => path.join(state.worktree, x).replaceAll("\\", "/")),
              }
            }

            return yield* locked(
              Effect.gen(function* () {
                yield* add()
                const result = yield* git(
                  [...quote, ...args(["diff", "--cached", "--no-ext-diff", "--name-only", "-z", hash, "--", "."])],
                  {
                    cwd: state.directory,
                  },
                )
                if (result.code !== 0) {
                  log.warn("failed to get diff", { hash, exitCode: result.code })
                  return { hash, files: [] }
                }
                const files = result.text.split("\0").filter(Boolean)

                // Hide ignored-file removals from the user-facing patch output.
                const ignored = yield* ignore(files)

                return {
                  hash,
                  files: files
                    .filter((item) => !ignored.has(item))
                    .map((x) => path.join(state.worktree, x).replaceAll("\\", "/")),
                }
              }).pipe(withTemporaryIndex),
            ).pipe(Effect.catchTag("SnapshotCaptureError", () => Effect.succeed({ hash, files: [] })))
          })

          const restore = Effect.fnUntraced(function* (snapshot: string) {
            return yield* locked(
              Effect.gen(function* () {
                log.info("restore", { commit: snapshot })
                const result = yield* git([...core, ...args(["read-tree", snapshot])], { cwd: state.worktree })
                if (result.code === 0) {
                  const checkout = yield* git([...core, ...args(["checkout-index", "-a", "-f"])], {
                    cwd: state.worktree,
                  })
                  if (checkout.code === 0) return
                  log.error("failed to restore snapshot", {
                    snapshot,
                    exitCode: checkout.code,
                    stderr: checkout.stderr,
                  })
                  return
                }
                log.error("failed to restore snapshot", {
                  snapshot,
                  exitCode: result.code,
                  stderr: result.stderr,
                })
              }).pipe(withTemporaryIndex),
            )
          })

          const revert = Effect.fnUntraced(function* (patches: Patch[], options?: RevertOptions) {
            const ops: { hash: string; file: string; rel: string }[] = []
            const seen = new Set<string>()
            for (const item of patches) {
              for (const file of item.files) {
                if (seen.has(file)) continue
                seen.add(file)
                ops.push({
                  hash: item.hash,
                  file,
                  rel: path.relative(state.worktree, file).replaceAll("\\", "/"),
                })
              }
            }
            if (!ops.length) return

            return yield* locked(
              Effect.gen(function* () {
                const total = ops.length
                let completed = 0
                const reportProgress = () =>
                  options?.onProgress ? options.onProgress({ completed, total }) : Effect.void

                yield* reportProgress()

                const single = Effect.fnUntraced(function* (op: (typeof ops)[number]) {
                  log.info("reverting", { file: op.file, hash: op.hash })
                  const result = yield* git([...core, ...args(["checkout", op.hash, "--", op.file])], {
                    cwd: state.worktree,
                  })
                  if (result.code === 0) return
                  const tree = yield* git([...core, ...args(["ls-tree", op.hash, "--", op.rel])], {
                    cwd: state.worktree,
                  })
                  if (tree.code === 0 && tree.text.trim()) {
                    log.info("file existed in snapshot but checkout failed, keeping", { file: op.file, hash: op.hash })
                    return
                  }
                  log.info("file did not exist in snapshot, deleting", { file: op.file, hash: op.hash })
                  yield* remove(op.file)
                })

                const clash = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

                for (let i = 0; i < ops.length; ) {
                  const first = ops[i]!
                  const run = [first]
                  let j = i + 1
                  // Only batch adjacent files when their paths cannot affect each other.
                  while (j < ops.length && run.length < 100) {
                    const next = ops[j]!
                    if (next.hash !== first.hash) break
                    if (run.some((item) => clash(item.rel, next.rel))) break
                    run.push(next)
                    j += 1
                  }

                  if (run.length === 1) {
                    yield* single(first)
                    completed += 1
                    yield* reportProgress()
                    i = j
                    continue
                  }

                  const tree = yield* git(
                    [...core, ...args(["ls-tree", "--name-only", first.hash, "--", ...run.map((item) => item.rel)])],
                    {
                      cwd: state.worktree,
                    },
                  )

                  if (tree.code !== 0) {
                    log.info("batched ls-tree failed, falling back to single-file revert", {
                      hash: first.hash,
                      files: run.length,
                    })
                    for (const op of run) {
                      yield* single(op)
                      completed += 1
                      yield* reportProgress()
                    }
                    i = j
                    continue
                  }

                  const have = new Set(
                    tree.text
                      .trim()
                      .split("\n")
                      .map((item) => item.trim())
                      .filter(Boolean),
                  )
                  const list = run.filter((item) => have.has(item.rel))
                  if (list.length) {
                    log.info("reverting", { hash: first.hash, files: list.length })
                    const result = yield* git(
                      [...core, ...args(["checkout", first.hash, "--", ...list.map((item) => item.file)])],
                      {
                        cwd: state.worktree,
                      },
                    )
                    if (result.code !== 0) {
                      log.info("batched checkout failed, falling back to single-file revert", {
                        hash: first.hash,
                        files: list.length,
                      })
                      for (const op of run) {
                        yield* single(op)
                        completed += 1
                        yield* reportProgress()
                      }
                      i = j
                      continue
                    }
                  }

                  for (const op of run) {
                    if (have.has(op.rel)) continue
                    log.info("file did not exist in snapshot, deleting", { file: op.file, hash: op.hash })
                    yield* remove(op.file)
                  }

                  completed += run.length
                  yield* reportProgress()
                  i = j
                }
              }).pipe(withTemporaryIndex),
            )
          })

          const diff = Effect.fnUntraced(function* (hash: string, files?: ReadonlyArray<string>) {
            const scoped =
              files === undefined
                ? undefined
                : Array.from(
                    new Set(
                      files
                        .map((file) =>
                          path.isAbsolute(file)
                            ? path.relative(state.worktree, file).replaceAll("\\", "/")
                            : file.replaceAll("\\", "/"),
                        )
                        .filter((rel) => Boolean(rel) && !rel.startsWith("../") && rel !== ".."),
                    ),
                  )
            if (scoped !== undefined && scoped.length === 0) return ""
            if (scoped === undefined && isCaptureCoolingDown()) return ""

            return yield* locked(
              Effect.gen(function* () {
                if (scoped !== undefined) {
                  yield* stage(scoped)
                } else {
                  yield* add()
                }
                const pathspecs = scoped !== undefined ? scoped : ["."]
                const result = yield* git(
                  [...quote, ...args(["diff", "--cached", "--no-ext-diff", "--no-textconv", hash, "--", ...pathspecs])],
                  { cwd: state.worktree, maxOutputBytes: maxPatchBytes },
                )
                if (result.code !== 0) {
                  log.warn("failed to get diff", {
                    hash,
                    exitCode: result.code,
                    stderr: result.stderr,
                  })
                  return ""
                }
                return result.text.trim()
              }).pipe(withTemporaryIndex),
            ).pipe(Effect.catchTag("SnapshotCaptureError", () => Effect.succeed("")))
          })

          const diffFull = Effect.fnUntraced(function* (from: string, to: string, files?: ReadonlySet<string>) {
            return yield* locked(
              Effect.gen(function* () {
                if (files && files.size === 0) return []
                const started = performance.now()
                let snapshotCacheHits = 0
                type Row = {
                  file: string
                  status: "added" | "deleted" | "modified"
                  binary: boolean
                  additions: number
                  deletions: number
                }

                type Blob = { identity: string; size?: number }

                const load = Effect.fnUntraced(function* (tree: string, paths: string[]) {
                  const blobs = new Map<string, Blob>()
                  if (!paths.length) return blobs
                  // Keep blob contents inside Git. The patch cache and size check
                  // only need the object ID, mode and byte count.
                  const entries = yield* git(
                    [
                      ...cfg,
                      ...args(["--literal-pathspecs", "ls-tree", "-l", "-z", "--full-tree", tree, "--", ...paths]),
                    ],
                    { cwd: state.directory, maxOutputBytes: maxTreeOutputBytes },
                  )
                  const output = yield* requiredText("ls-tree", entries)
                  const requested = new Set(paths)
                  for (const entry of output.split("\0")) {
                    const header = /^([0-7]+) (blob|commit) ([0-9a-f]+) +(\d+|-)\t/.exec(entry)
                    if (!header) continue
                    const file = entry.slice(header[0].length)
                    if (!requested.has(file)) continue
                    const size = header[4] === "-" ? undefined : Number(header[4])
                    blobs.set(file, { identity: header[1] + ":" + header[3], size })
                  }
                  if (blobs.size !== requested.size) {
                    log.warn("snapshot diff is missing tree entries", { requested: requested.size, found: blobs.size })
                    return yield* Effect.die(new Error("snapshot diff is missing tree entries"))
                  }
                  return blobs
                })

                const result: FileDiff[] = []
                let patchBytes = 0
                let patchBudgetExhausted = false
                const status = new Map<string, "added" | "deleted" | "modified">()

                const statuses = yield* git(
                  [
                    ...quote,
                    ...args(["diff", "--no-ext-diff", "--name-status", "--no-renames", "-z", from, to, "--", "."]),
                  ],
                  { cwd: state.directory },
                )
                const statusFields = (yield* requiredText("name-status", statuses)).split("\0")

                for (let i = 0; i + 1 < statusFields.length; i += 2) {
                  const [code, file] = [statusFields[i], statusFields[i + 1]]
                  if (!code || !file) continue
                  status.set(file, code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified")
                }

                const numstat = yield* git(
                  [
                    ...quote,
                    ...args([
                      "diff",
                      "--no-ext-diff",
                      "--no-textconv",
                      "--no-renames",
                      "--numstat",
                      "-z",
                      from,
                      to,
                      "--",
                      ".",
                    ]),
                  ],
                  { cwd: state.directory },
                )

                let rows = (yield* requiredText("numstat", numstat))
                  .split("\0")
                  .filter(Boolean)
                  .flatMap((line) => {
                    const addEnd = line.indexOf("\t")
                    const delEnd = line.indexOf("\t", addEnd + 1)
                    if (addEnd === -1 || delEnd === -1) return []
                    const adds = line.slice(0, addEnd)
                    const dels = line.slice(addEnd + 1, delEnd)
                    const file = line.slice(delEnd + 1)
                    if (!file) return []
                    const binary = adds === "-" && dels === "-"
                    const additions = binary ? 0 : parseInt(adds)
                    const deletions = binary ? 0 : parseInt(dels)
                    return [
                      {
                        file,
                        status: status.get(file) ?? "modified",
                        binary,
                        additions: Number.isFinite(additions) ? additions : 0,
                        deletions: Number.isFinite(deletions) ? deletions : 0,
                      } satisfies Row,
                    ]
                  })

                // Hide ignored-file removals from the user-facing diff output.
                const ignored = yield* ignore(rows.map((r) => r.file))
                if (ignored.size > 0) rows = rows.filter((r) => !ignored.has(r.file))
                if (files) {
                  const owned = new Set([...files].map((file) => path.resolve(file)))
                  rows = rows.filter((row) => owned.has(path.resolve(state.worktree, row.file)))
                }

                const step = 100
                const snapshotDiffKey = (file: string) => `${from}\0${to}\0${file}\0git-full-v1`

                for (let i = 0; i < rows.length; i += step) {
                  const run = rows.slice(i, i + step)
                  const ready = new Map<string, FileDiff>()
                  const work = run.filter((row) => {
                    const key = snapshotDiffKey(row.file)
                    const cached = snapshotDiffCache.get(key)
                    if (!cached || cached.binary !== row.binary) {
                      if (cached) {
                        snapshotDiffCache.delete(key)
                        snapshotDiffCacheBytes -= cached.bytes
                      }
                      return true
                    }
                    snapshotDiffCache.delete(key)
                    snapshotDiffCache.set(key, cached)
                    snapshotCacheHits++
                    ready.set(row.file, {
                      file: row.file,
                      patch: cached.patch,
                      additions: row.additions,
                      deletions: row.deletions,
                      status: row.status,
                      ...(cached.size === undefined ? {} : { size: cached.size }),
                    })
                    return false
                  })
                  const [before, after] = yield* Effect.all(
                    [
                      load(
                        from,
                        work.filter((row) => !row.binary && row.status !== "added").map((row) => row.file),
                      ),
                      load(
                        to,
                        work.filter((row) => !row.binary && row.status !== "deleted").map((row) => row.file),
                      ),
                    ],
                    { concurrency: 2 },
                  )
                  const patches = new Map<string, string>()
                  const cacheKeys = new Map<string, string>()
                  let cacheHits = 0
                  const patchRows = work.filter((row) => {
                    if (row.binary) return false
                    const previous = before.get(row.file)
                    const current = after.get(row.file)
                    if ((previous?.size ?? 0) > limit || (current?.size ?? 0) > limit) return false
                    const key = patchKey(row.file, row.status, previous?.identity ?? "", current?.identity ?? "")
                    cacheKeys.set(row.file, key)
                    const cached = patchCache.get(key)
                    if (cached) {
                      patchCache.delete(key)
                      patchCache.set(key, cached)
                      patches.set(row.file, cached.patch)
                      cacheHits++
                      return false
                    }
                    return true
                  })

                  if (patchRows.length && !patchBudgetExhausted) {
                    const started = performance.now()
                    const patchResult = yield* patchGeneration.withPermits(1)(
                      git(
                        [
                          ...quote,
                          ...args([
                            "--literal-pathspecs",
                            "diff",
                            "--no-ext-diff",
                            "--no-textconv",
                            "--no-renames",
                            "--no-prefix",
                            "--unified=2147483647",
                            from,
                            to,
                            "--",
                            ...patchRows.map((row) => row.file),
                          ]),
                        ],
                        { cwd: state.directory, maxOutputBytes: maxPatchBytes - patchBytes },
                      ),
                    )
                    if (patchResult.outputLimited) {
                      log.warn("snapshot diff exceeded patch byte budget", { maxPatchBytes, patchBytes })
                      patchBudgetExhausted = true
                    } else if (patchResult.code !== 0) {
                      log.warn("snapshot diff patch generation failed", {
                        from,
                        to,
                        files: patchRows.length,
                        exitCode: patchResult.code,
                        stderr: patchResult.stderr,
                      })
                      return yield* Effect.die(new Error("snapshot diff patch generation failed"))
                    } else {
                      const parsed = patchResult.text.split(/(?=^diff --git )/m).filter(Boolean)
                      const byFile = new Map(
                        parsed.flatMap((patch) => {
                          const file = gitPatchPath(patch)
                          return file ? [[file, patch] as const] : []
                        }),
                      )
                      for (const row of patchRows) {
                        const patch = byFile.get(row.file)
                        if (patch !== undefined) {
                          patches.set(row.file, patch)
                          const key = cacheKeys.get(row.file)
                          if (key) rememberPatch(key, patch)
                          continue
                        }
                        if ((before.get(row.file)?.size ?? 0) === 0 && (after.get(row.file)?.size ?? 0) === 0) {
                          patches.set(row.file, "")
                          rememberPatch(cacheKeys.get(row.file)!, "")
                          continue
                        }
                        log.warn("snapshot diff patch missing for changed file", { from, to })
                        return yield* Effect.die(new Error("snapshot diff patch missing for changed file"))
                      }
                      log.info("snapshot diff patches generated", {
                        from,
                        to,
                        files: patchRows.length,
                        cacheHits,
                        bytes: Buffer.byteLength(patchResult.text),
                        elapsedMs: Math.round(performance.now() - started),
                      })
                    }
                  }

                  for (const row of work) {
                    const size = (row.status === "deleted" ? before : after).get(row.file)?.size
                    const diff = {
                      file: row.file,
                      patch: row.binary ? "" : patches.get(row.file),
                      additions: row.additions,
                      deletions: row.deletions,
                      status: row.status,
                      ...(size === undefined ? {} : { size }),
                    } satisfies FileDiff
                    ready.set(row.file, diff)
                    if (diff.patch !== undefined || !cacheKeys.has(row.file)) {
                      rememberSnapshotDiff(snapshotDiffKey(row.file), { ...diff, binary: row.binary })
                    }
                  }
                  for (const row of run) {
                    const item = ready.get(row.file)!
                    const bytes = Buffer.byteLength(item.patch ?? "")
                    if (patchBytes + bytes > maxPatchBytes) {
                      if (!patchBudgetExhausted) {
                        log.warn("snapshot diff exceeded patch byte budget", { maxPatchBytes, patchBytes })
                      }
                      patchBudgetExhausted = true
                      result.push({ ...item, patch: undefined })
                      continue
                    }
                    patchBytes += bytes
                    result.push(item)
                  }
                }

                log.info("snapshot diff completed", {
                  from,
                  to,
                  files: result.length,
                  cacheHits: snapshotCacheHits,
                  elapsedMs: Math.round(performance.now() - started),
                })
                return result
              }),
            )
          })

          yield* cleanup().pipe(
            Effect.catchCause((cause) => {
              log.error("cleanup loop failed", { cause: Cause.pretty(cause) })
              return Effect.void
            }),
            Effect.repeat(Schedule.spaced(Duration.hours(1))),
            Effect.delay(Duration.minutes(1)),
            Effect.forkScoped,
          )

          return { cleanup, track, patch, restore, revert, diff, diffFull }
        }),
      )

      return Service.of({
        init: Effect.fn("Snapshot.init")(function* () {
          yield* InstanceState.get(state)
        }),
        cleanup: Effect.fn("Snapshot.cleanup")(function* () {
          return yield* InstanceState.useEffect(state, (s) => s.cleanup())
        }),
        track: Effect.fn("Snapshot.track")(function* () {
          return yield* InstanceState.useEffect(state, (s) => s.track())
        }),
        patch: Effect.fn("Snapshot.patch")(function* (hash: string, to?: string) {
          return yield* InstanceState.useEffect(state, (s) => s.patch(hash, to))
        }),
        restore: Effect.fn("Snapshot.restore")(function* (snapshot: string) {
          return yield* InstanceState.useEffect(state, (s) => s.restore(snapshot))
        }),
        revert: Effect.fn("Snapshot.revert")(function* (patches: Patch[], options?: RevertOptions) {
          return yield* InstanceState.useEffect(state, (s) => s.revert(patches, options))
        }),
        diff: Effect.fn("Snapshot.diff")(function* (hash: string, files?: ReadonlyArray<string>) {
          return yield* InstanceState.useEffect(state, (s) => s.diff(hash, files))
        }),
        diffFull: Effect.fn("Snapshot.diffFull")(function* (from: string, to: string, files?: ReadonlySet<string>) {
          return yield* InstanceState.useEffect(state, (s) => s.diffFull(from, to, files))
        }),
      })
    }),
  )

export const defaultLayer = layer.pipe(
  Layer.provide(AppProcess.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Config.defaultLayer),
)

export * as Snapshot from "."
