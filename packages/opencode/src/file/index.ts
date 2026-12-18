import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { serviceUse } from "@/effect/service-use"
import { InstanceState } from "@/effect/instance-state"

import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Git } from "@/git"
import { Effect, Layer, Context, Schema, Scope, Semaphore } from "effect"
import * as Stream from "effect/Stream"
import { opendir } from "node:fs/promises"
import { MAX_ATTACHMENT_BYTES, readBytes } from "@/util/file-bounds"
import { previewDiff } from "./safe-diff"
import { guardMemory } from "@/tool/memory"
import fuzzysort from "fuzzysort"
import ignore from "ignore"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { containsPath } from "../project/instance-context"
import * as Log from "@opencode-ai/core/util/log"
import { Protected } from "./protected"
import { Ripgrep } from "./ripgrep"
import { FileWatcher } from "./watcher"
import { NonNegativeInt, type DeepMutable } from "@opencode-ai/core/schema"

export const Info = Schema.Struct({
  path: Schema.String,
  added: NonNegativeInt,
  removed: NonNegativeInt,
  status: Schema.Literals(["added", "deleted", "modified"]),
}).annotate({ identifier: "File" })
export type Info = DeepMutable<Schema.Schema.Type<typeof Info>>

export const Node = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  absolute: Schema.String,
  type: Schema.Literals(["file", "directory"]),
  ignored: Schema.Boolean,
}).annotate({ identifier: "FileNode" })
export type Node = DeepMutable<Schema.Schema.Type<typeof Node>>

const Hunk = Schema.Struct({
  oldStart: NonNegativeInt,
  oldLines: NonNegativeInt,
  newStart: NonNegativeInt,
  newLines: NonNegativeInt,
  lines: Schema.Array(Schema.String),
})

const Patch = Schema.Struct({
  oldFileName: Schema.String,
  newFileName: Schema.String,
  oldHeader: Schema.optional(Schema.String),
  newHeader: Schema.optional(Schema.String),
  hunks: Schema.Array(Hunk),
  index: Schema.optional(Schema.String),
})

export const Content = Schema.Struct({
  type: Schema.Literals(["text", "binary"]),
  content: Schema.String,
  diff: Schema.optional(Schema.String),
  patch: Schema.optional(Patch),
  encoding: Schema.optional(Schema.Literal("base64")),
  mimeType: Schema.optional(Schema.String),
}).annotate({ identifier: "FileContent" })
export type Content = DeepMutable<Schema.Schema.Type<typeof Content>>

export const Event = {
  Edited: BusEvent.define(
    "file.edited",
    Schema.Struct({
      file: Schema.String,
    }),
  ),
}

const log = Log.create({ service: "file" })

const binary = new Set([
  "exe",
  "dll",
  "pdb",
  "bin",
  "so",
  "dylib",
  "o",
  "a",
  "lib",
  "wav",
  "mp3",
  "ogg",
  "oga",
  "ogv",
  "ogx",
  "flac",
  "aac",
  "wma",
  "m4a",
  "weba",
  "mp4",
  "avi",
  "mov",
  "wmv",
  "flv",
  "webm",
  "mkv",
  "zip",
  "tar",
  "gz",
  "gzip",
  "bz",
  "bz2",
  "bzip",
  "bzip2",
  "7z",
  "rar",
  "xz",
  "lz",
  "z",
  "pdf",
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "dmg",
  "iso",
  "img",
  "vmdk",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "eot",
  "sqlite",
  "db",
  "mdb",
  "apk",
  "ipa",
  "aab",
  "xapk",
  "app",
  "pkg",
  "deb",
  "rpm",
  "snap",
  "flatpak",
  "appimage",
  "msi",
  "msp",
  "jar",
  "war",
  "ear",
  "class",
  "kotlin_module",
  "dex",
  "vdex",
  "odex",
  "oat",
  "art",
  "wasm",
  "wat",
  "bc",
  "ll",
  "s",
  "ko",
  "sys",
  "drv",
  "efi",
  "rom",
  "com",
])

const image = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "bmp",
  "webp",
  "ico",
  "tif",
  "tiff",
  "svg",
  "svgz",
  "avif",
  "apng",
  "jxl",
  "heic",
  "heif",
  "raw",
  "cr2",
  "nef",
  "arw",
  "dng",
  "orf",
  "raf",
  "pef",
  "x3f",
])

const text = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "mtsx",
  "ctsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "psm1",
  "cmd",
  "bat",
  "json",
  "jsonc",
  "json5",
  "yaml",
  "yml",
  "toml",
  "md",
  "mdx",
  "txt",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "graphql",
  "gql",
  "sql",
  "ini",
  "cfg",
  "conf",
  "env",
])

const textName = new Set([
  "dockerfile",
  "makefile",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".npmrc",
  ".nvmrc",
  ".prettierrc",
  ".eslintrc",
])

const mime: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  webp: "image/webp",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  svgz: "image/svg+xml",
  avif: "image/avif",
  apng: "image/apng",
  jxl: "image/jxl",
  heic: "image/heic",
  heif: "image/heif",
}

type Entry = { files: string[]; dirs: string[] }

const ext = (file: string) => path.extname(file).toLowerCase().slice(1)
const name = (file: string) => path.basename(file).toLowerCase()
const isImageByExtension = (file: string) => image.has(ext(file))
const isTextByExtension = (file: string) => text.has(ext(file))
const isTextByName = (file: string) => textName.has(name(file))
const isBinaryByExtension = (file: string) => binary.has(ext(file))
const isImage = (mimeType: string) => mimeType.startsWith("image/")
const getImageMimeType = (file: string) => mime[ext(file)] || "image/" + ext(file)

function shouldEncode(mimeType: string) {
  const type = mimeType.toLowerCase()
  log.debug("shouldEncode", { type })
  if (!type) return false
  if (type.startsWith("text/")) return false
  if (type.includes("charset=")) return false
  const top = type.split("/", 2)[0]
  return ["image", "audio", "video", "font", "model", "multipart"].includes(top)
}

const hidden = (item: string) => {
  const normalized = item.replaceAll("\\", "/").replace(/\/+$/, "")
  return normalized.split("/").some((part) => part.startsWith(".") && part.length > 1)
}

const sortHiddenLast = (items: string[], prefer: boolean) => {
  if (prefer) return items
  const visible: string[] = []
  const hiddenItems: string[] = []
  for (const item of items) {
    if (hidden(item)) hiddenItems.push(item)
    else visible.push(item)
  }
  return [...visible, ...hiddenItems]
}

// Stale-while-revalidate window for the workspace file cache. Searches within
// the TTL reuse the in-memory list; the first search after expiry serves the
// stale list immediately and refreshes it in the background. Observed file
// changes (tool writes, watcher events) reset `scannedAt` so the next search
// always reflects them.
const SCAN_TTL_MS = 2_000
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024
const MAX_DIFF_BYTES = 2 * 1024 * 1024
const previewSlots = Semaphore.makeUnsafe(3)
const scanSlots = Semaphore.makeUnsafe(2)

// Directory listings, including Home and the sidebar, must be bounded before
// constructing an array. Opening a path directly remains possible after a cut.
const directoryEntries = (directory: string) =>
  Effect.tryPromise(async (signal) => {
    const dir = await opendir(directory)
    const entries = []
    for await (const item of dir) {
      signal.throwIfAborted()
      if (entries.length >= 25_000) {
        log.warn("directory list truncated", { directory, count: entries.length })
        break
      }
      entries.push({ name: item.name, type: item.isDirectory() ? "directory" : "file" })
    }
    return entries
  }).pipe(Effect.orElseSucceed(() => []))

export function indexBudget(maxEntries = 150_000, maxBytes = 16 * 1024 * 1024) {
  let count = 0
  let bytes = 0
  return (name: string) => {
    bytes += Buffer.byteLength(name)
    if (++count <= maxEntries && bytes <= maxBytes) return true
    log.warn("workspace index truncated", { count, bytes })
    return false
  }
}

interface State {
  scope: Scope.Scope
  cache: Entry
  scannedAt: number
  inflight: Effect.Effect<void> | undefined
  lock: Semaphore.Semaphore
  disposed: boolean
}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly status: () => Effect.Effect<Info[]>
  readonly read: (file: string) => Effect.Effect<Content>
  readonly list: (dir?: string) => Effect.Effect<Node[]>
  readonly search: (input: {
    query: string
    limit?: number
    dirs?: boolean
    type?: "file" | "directory"
  }) => Effect.Effect<string[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/File") {}

export const use = serviceUse(Service)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const appFs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service
    const git = yield* Git.Service
    const bus = yield* Bus.Service
    const scope = yield* Scope.Scope

    const state = yield* InstanceState.make<State>(
      Effect.fn("File.state")(() =>
        Effect.gen(function* () {
          const s: State = {
            scope: yield* Scope.Scope,
            cache: { files: [], dirs: [] },
            scannedAt: 0,
            inflight: undefined,
            lock: Semaphore.makeUnsafe(1),
            disposed: false,
          }
          // InstanceState.get may hand out a state object whose entry was
          // already invalidated (dispose races). Treat such stale state as
          // unscanned so a search can never serve a disposed cache.
          yield* Effect.addFinalizer(() => Effect.sync(() => (s.disposed = true)))
          const dirty = Effect.sync(() => (s.scannedAt = 0))
          yield* (yield* bus.subscribe(FileWatcher.Event.Updated)).pipe(
            Stream.runForEach(() => dirty),
            Effect.forkScoped,
          )
          yield* (yield* bus.subscribe(FileWatcher.Event.Invalidated)).pipe(
            Stream.runForEach(() => dirty),
            Effect.forkScoped,
          )
          return s
        }),
      ),
    )

    const scan = Effect.fn("File.scan")(function* (s: State) {
      const ctx = yield* InstanceState.context
      const started = Date.now()
      log.info("scan started", { directory: ctx.directory })
      if (ctx.directory === path.parse(ctx.directory).root) return
      const isGlobalHome = ctx.directory === Global.Path.home && ctx.project.id === "global"
      const next: Entry = { files: [], dirs: [] }
      const accept = indexBudget()

      if (isGlobalHome) {
        const dirs = new Set<string>()
        const protectedNames = Protected.names()
        const ignoreNested = new Set(["node_modules", "dist", "build", "target", "vendor"])
        const shouldIgnoreName = (name: string) => name.startsWith(".") || protectedNames.has(name)
        const shouldIgnoreNested = (name: string) => name.startsWith(".") || ignoreNested.has(name)
        const top = yield* directoryEntries(ctx.directory)

        home: for (const entry of top) {
          if (entry.type !== "directory") continue
          if (shouldIgnoreName(entry.name)) continue
          if (!accept(entry.name)) break
          dirs.add(entry.name + "/")

          const base = path.join(ctx.directory, entry.name)
          const children = yield* directoryEntries(base)
          for (const child of children) {
            if (child.type !== "directory") continue
            if (shouldIgnoreNested(child.name)) continue
            const nested = entry.name + "/" + child.name + "/"
            if (!accept(nested)) break home
            dirs.add(nested)
          }
        }

        next.dirs = Array.from(dirs).toSorted()
      } else {
        const seen = new Set<string>()
        yield* rg.files({ cwd: ctx.directory }).pipe(
          Stream.takeWhile((file) => {
            if (!accept(file)) return false
            next.files.push(file)
            let current = file
            while (true) {
              const dir = path.dirname(current)
              if (dir === ".") break
              if (dir === current) break
              current = dir
              if (seen.has(dir)) break
              if (!accept(dir)) return false
              seen.add(dir)
              next.dirs.push(dir + "/")
            }
            return true
          }),
          Stream.runDrain,
        )
      }

      s.cache = next
      s.scannedAt = Date.now()
      log.info("scan completed", {
        directory: ctx.directory,
        files: next.files.length,
        dirs: next.dirs.length,
        durationMs: Date.now() - started,
      })
    })

    // Resolves the state backing `search`. Callers must read `cache` off the
    // returned object — a second InstanceState.get may resolve a different
    // entry across dispose boundaries.
    const ensure = Effect.fn("File.ensure")(function* () {
      const s = yield* InstanceState.get(state)
      if (s.disposed) s.scannedAt = 0
      if (s.scannedAt !== 0 && Date.now() - s.scannedAt < SCAN_TTL_MS) return s
      const pending = yield* s.lock.withPermits(1)(
        Effect.gen(function* () {
          if (!s.inflight) {
            s.inflight = yield* Effect.cached(
              scan(s).pipe(
                Effect.timeout("30 seconds"),
                scanSlots.withPermits(1),
                Effect.catchCause(() =>
                  Effect.sync(() => {
                    log.warn("workspace scan failed or interrupted", { disposed: s.disposed })
                    s.scannedAt = Date.now()
                  }),
                ),
                Effect.ensuring(Effect.sync(() => (s.inflight = undefined))),
              ),
            )
            yield* s.inflight.pipe(Effect.forkIn(s.scope))
          }
          return s.inflight
        }),
      )
      if (s.scannedAt === 0 && pending) yield* pending
      return s
    })

    const gitText = Effect.fnUntraced(function* (args: string[]) {
      return (yield* git.run(args, { cwd: (yield* InstanceState.context).directory })).text()
    })

    const init = Effect.fn("File.init")(function* () {
      yield* ensure().pipe(Effect.forkIn(scope))
    })

    const status = Effect.fn("File.status")(function* () {
      const ctx = yield* InstanceState.context
      if (ctx.project.vcs !== "git") return []

      const diffOutput = yield* gitText([
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotepath=false",
        "diff",
        "--numstat",
        "HEAD",
      ])

      const changed: Info[] = []

      if (diffOutput.trim()) {
        for (const line of diffOutput.trim().split("\n")) {
          const [added, removed, file] = line.split("\t")
          changed.push({
            path: file,
            added: added === "-" ? 0 : parseInt(added, 10),
            removed: removed === "-" ? 0 : parseInt(removed, 10),
            status: "modified",
          })
        }
      }

      const untrackedOutput = yield* gitText([
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotepath=false",
        "ls-files",
        "--others",
        "--exclude-standard",
      ])

      if (untrackedOutput.trim()) {
        const files = untrackedOutput.trim().split("\n")
        const counted = yield* Effect.all(
          files.map((file) =>
            Effect.gen(function* () {
              // Stream-count newlines instead of materializing the whole file.
              const newlines = yield* appFs.stream(path.join(ctx.directory, file)).pipe(
                Stream.runFold(
                  () => 0,
                  (count, chunk) => {
                    for (let i = 0; i < chunk.length; i++) if (chunk[i] === 10) count++
                    return count
                  },
                ),
              )
              return {
                path: file,
                added: newlines + 1,
                removed: 0,
                status: "added" as const,
              }
            }).pipe(Effect.catch(() => Effect.succeed(undefined))),
          ),
          { concurrency: 8 },
        )
        for (const item of counted) {
          if (item) changed.push(item)
        }
      }

      const deletedOutput = yield* gitText([
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotepath=false",
        "diff",
        "--name-only",
        "--diff-filter=D",
        "HEAD",
      ])

      if (deletedOutput.trim()) {
        for (const file of deletedOutput.trim().split("\n")) {
          changed.push({
            path: file,
            added: 0,
            removed: 0,
            status: "deleted",
          })
        }
      }

      return changed.map((item) => {
        const full = path.isAbsolute(item.path) ? item.path : path.join(ctx.directory, item.path)
        return {
          ...item,
          path: path.relative(ctx.directory, full),
        }
      })
    })

    const read: Interface["read"] = Effect.fn("File.read")(
      function* (file: string) {
        using _ = log.time("read", { file })
        const ctx = yield* InstanceState.context
        const full = path.join(ctx.directory, file)

        if (!containsPath(full, ctx)) {
          throw new Error("Access denied: path escapes project directory")
        }

        if (isImageByExtension(file)) {
          const exists = yield* appFs.existsSafe(full)
          if (exists) {
            const bytes = yield* readBytes(appFs, full, { limit: MAX_ATTACHMENT_BYTES, kind: "Image preview" }).pipe(
              Effect.orDie,
            )
            return {
              type: "text" as const,
              content: bytes.toString("base64"),
              mimeType: getImageMimeType(file),
              encoding: "base64" as const,
            }
          }
          return { type: "text" as const, content: "" }
        }

        const knownText = isTextByExtension(file) || isTextByName(file)

        if (isBinaryByExtension(file) && !knownText) return { type: "binary" as const, content: "" }

        const exists = yield* appFs.existsSafe(full)
        if (!exists) return { type: "text" as const, content: "" }

        const mimeType = AppFileSystem.mimeType(full)
        const encode = knownText ? false : shouldEncode(mimeType)

        if (encode && !isImage(mimeType)) return { type: "binary" as const, content: "", mimeType }

        if (encode) {
          const bytes = yield* readBytes(appFs, full, { limit: MAX_ATTACHMENT_BYTES, kind: "Image preview" }).pipe(
            Effect.orDie,
          )
          return {
            type: "text" as const,
            content: bytes.toString("base64"),
            mimeType,
            encoding: "base64" as const,
          }
        }

        // Preview selections use source line numbers, including leading blank lines.
        const bytes = yield* readBytes(appFs, full, { limit: MAX_PREVIEW_BYTES, kind: "Text preview" }).pipe(
          Effect.orDie,
        )
        const content = new TextDecoder().decode(bytes)

        if (ctx.project.vcs === "git" && bytes.length <= MAX_DIFF_BYTES) {
          // Do not materialize a full git diff just to check for changes.
          const changed = (...args: string[]) =>
            git
              .run(["-c", "core.fsmonitor=false", "diff", "--quiet", "--no-ext-diff", ...args, "--", file], {
                cwd: ctx.directory,
                maxOutputBytes: 4096,
              })
              .pipe(Effect.map((result) => result.exitCode))
          const code = yield* changed("HEAD")
          if (code === 1 || (code > 1 && ((yield* changed()) === 1 || (yield* changed("--staged")) === 1))) {
            const ref = path.relative(ctx.worktree, full).replaceAll("\\", "/")
            const original = yield* git.run(["show", `HEAD:${ref}`], {
              cwd: ctx.directory,
              maxOutputBytes: MAX_DIFF_BYTES,
            })
            if (!original.failure && !original.truncated && !original.stdout.includes(0)) {
              const diff = yield* previewDiff(file, original.text(), content).pipe(Effect.option)
              if (diff._tag === "Some")
                return { type: "text" as const, content, patch: diff.value.detail, diff: diff.value.patch }
            }
            log.warn("preview omitted unsafe diff", { file, truncated: original.truncated })
          }
        }

        return { type: "text" as const, content }
      },
      (work) => previewSlots.withPermits(1)(guardMemory("read", work)),
    )

    const list = Effect.fn("File.list")(function* (dir?: string) {
      const ctx = yield* InstanceState.context
      const exclude = [".git", ".DS_Store"]
      let ignored = (_: string) => false
      if (ctx.project.vcs === "git") {
        const ig = ignore()
        const gitignore = path.join(ctx.worktree, ".gitignore")
        const readIgnore = (file: string) =>
          readBytes(appFs, file, { limit: 1024 * 1024, kind: "Ignore file" }).pipe(
            Effect.map((bytes) => bytes.toString()),
            Effect.orElseSucceed(() => ""),
          )
        const gitignoreText = yield* readIgnore(gitignore)
        if (gitignoreText) ig.add(gitignoreText)
        const ignoreFile = path.join(ctx.worktree, ".ignore")
        const ignoreText = yield* readIgnore(ignoreFile)
        if (ignoreText) ig.add(ignoreText)
        ignored = ig.ignores.bind(ig)
      }

      const resolved = dir ? path.join(ctx.directory, dir) : ctx.directory
      if (!containsPath(resolved, ctx)) {
        throw new Error("Access denied: path escapes project directory")
      }

      const entries = yield* directoryEntries(resolved)

      const nodes: Node[] = []
      for (const entry of entries) {
        if (exclude.includes(entry.name)) continue
        const absolute = path.join(resolved, entry.name)
        const file = path.relative(ctx.directory, absolute)
        const type = entry.type === "directory" ? "directory" : "file"
        nodes.push({
          name: entry.name,
          path: file,
          absolute,
          type,
          ignored: ignored(type === "directory" ? file + "/" : file),
        })
      }
      return nodes.sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1
        return a.name.localeCompare(b.name)
      })
    })

    const search = Effect.fn("File.search")(function* (input: {
      query: string
      limit?: number
      dirs?: boolean
      type?: "file" | "directory"
    }) {
      const started = Date.now()
      log.info("search started", { query: input.query, directory: (yield* InstanceState.context).directory })
      const { cache } = yield* ensure()

      const query = input.query.trim()
      const limit = input.limit ?? 100
      const kind = input.type ?? (input.dirs === false ? "file" : "all")
      log.info("search", { query, kind })

      const preferHidden = query.startsWith(".") || query.includes("/.")

      if (!query) {
        if (kind === "file") return cache.files.slice(0, limit)
        return sortHiddenLast(cache.dirs.toSorted(), preferHidden).slice(0, limit)
      }

      const items = kind === "file" ? cache.files : kind === "directory" ? cache.dirs : [...cache.files, ...cache.dirs]

      const searchLimit = kind === "directory" && !preferHidden ? limit * 20 : limit
      const sorted = fuzzysort.go(query, items, { limit: searchLimit }).map((item) => item.target)
      const output = kind === "directory" ? sortHiddenLast(sorted, preferHidden).slice(0, limit) : sorted

      log.info("search", { query, kind, results: output.length, durationMs: Date.now() - started })
      return output
    })

    log.info("init")
    return Service.of({ init, status, read, list, search })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Ripgrep.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Git.defaultLayer),
  Layer.provide(Bus.defaultLayer),
)

export * as File from "."
