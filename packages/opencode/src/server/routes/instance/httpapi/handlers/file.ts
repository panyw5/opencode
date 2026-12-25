import * as InstanceState from "@/effect/instance-state"
import { File } from "@/file"
import { Ripgrep } from "@/file/ripgrep"
import { FileWatcher } from "@/file/watcher"
import { Bus } from "@/bus"
import { lock } from "@/tool/file-mutation"
import * as Bom from "@/util/bom"
import { MAX_MUTATION_BYTES, readBytes } from "@/util/file-bounds"
import { checksum } from "@opencode-ai/core/util/encode"
import * as Log from "@opencode-ai/core/util/log"
import { containsPath } from "@/project/instance-context"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Effect, Stream } from "effect"
import { subscribe } from "@/file/preview-watcher"
import { HttpServerResponse } from "effect/unstable/http"
import * as Sse from "effect/unstable/encoding/Sse"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import { lstat, readFile, realpath } from "fs/promises"
import path from "path"
import { InstanceHttpApi } from "../api"
import { ConflictError, PayloadTooLargeError } from "../errors"

const RAW_FILE_MAX_BYTES = 50 * 1024 * 1024
// Matches the File.read text preview limit, so any file the editor could load can be compared.
const WRITE_BASELINE_MAX_BYTES = 8 * 1024 * 1024
const log = Log.create({ service: "file.write" })

/** Text revision token shared with the app: `<length>:<checksum>` of the BOM-stripped text. */
export function fileTextRevision(text: string) {
  return `${text.length}:${checksum(text) ?? "0"}`
}
const unsafeInlineMime = new Set(["text/html", "application/xhtml+xml"])

function rawMime(file: string) {
  const mime = AppFileSystem.mimeType(file).toLowerCase()
  if (unsafeInlineMime.has(mime)) return "application/octet-stream"
  return mime
}

export const fileHandlers = HttpApiBuilder.group(InstanceHttpApi, "file", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* File.Service
    const ripgrep = yield* Ripgrep.Service
    const fs = yield* AppFileSystem.Service
    const bus = yield* Bus.Service

    const findText = Effect.fn("FileHttpApi.findText")(function* (ctx: { query: { pattern: string } }) {
      return (yield* ripgrep
        .search({ cwd: (yield* InstanceState.context).directory, pattern: ctx.query.pattern, limit: 10 })
        .pipe(Effect.orDie)).items
    })

    const findFile = Effect.fn("FileHttpApi.findFile")(function* (ctx: {
      query: { query: string; dirs?: "true" | "false"; type?: "file" | "directory"; limit?: number }
    }) {
      return yield* svc.search({
        query: ctx.query.query,
        limit: ctx.query.limit ?? 10,
        dirs: ctx.query.dirs !== "false",
        type: ctx.query.type,
      })
    })

    const findSymbol = Effect.fn("FileHttpApi.findSymbol")(function* () {
      return []
    })

    const list = Effect.fn("FileHttpApi.list")(function* (ctx: { query: { path: string } }) {
      return yield* svc.list(ctx.query.path)
    })

    const content = Effect.fn("FileHttpApi.content")(function* (ctx: { query: { path: string } }) {
      return yield* svc.read(ctx.query.path)
    })

    const raw = Effect.fn("FileHttpApi.raw")(function* (ctx: { query: { path: string } }) {
      const instance = yield* InstanceState.context
      if (path.isAbsolute(ctx.query.path) || /^[A-Za-z]:[\\/]/.test(ctx.query.path)) {
        return yield* new HttpApiError.Forbidden({})
      }

      const full = path.join(instance.nativeDirectory, ctx.query.path)
      if (!containsPath(full, instance)) return yield* new HttpApiError.Forbidden({})

      const stat = yield* Effect.promise(() => lstat(full).catch(() => undefined))
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) return yield* new HttpApiError.NotFound({})
      const real = yield* Effect.promise(() => realpath(full).catch(() => undefined))
      if (!real) return yield* new HttpApiError.NotFound({})
      if (!containsPath(real, instance)) return yield* new HttpApiError.Forbidden({})
      if (stat.size > RAW_FILE_MAX_BYTES) {
        return yield* new PayloadTooLargeError({
          message: `File exceeds the ${RAW_FILE_MAX_BYTES} byte raw read limit`,
          maxBytes: RAW_FILE_MAX_BYTES,
        })
      }

      const body = yield* Effect.promise(() => readFile(real).catch(() => undefined))
      if (!body) return yield* new HttpApiError.NotFound({})
      return HttpServerResponse.uint8Array(body, {
        contentType: rawMime(real),
        headers: {
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      })
    })

    const write = Effect.fn("FileHttpApi.write")(function* (ctx: {
      payload: { path: string; content: string; expected?: string }
    }) {
      const instance = yield* InstanceState.context
      const target = ctx.payload.path
      log.info("write requested", { path: target, chars: ctx.payload.content.length, expected: ctx.payload.expected })
      if (path.isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target)) {
        log.warn("write rejected absolute path", { path: target })
        return yield* new HttpApiError.Forbidden({})
      }
      const full = path.join(instance.nativeDirectory, target)
      if (!containsPath(full, instance)) {
        log.warn("write rejected path outside project", { path: target })
        return yield* new HttpApiError.Forbidden({})
      }
      const size = Buffer.byteLength(ctx.payload.content)
      if (size > MAX_MUTATION_BYTES) {
        log.warn("write rejected payload too large", { path: target, size })
        return yield* new PayloadTooLargeError({
          message: `Content exceeds the ${MAX_MUTATION_BYTES} byte write limit`,
          maxBytes: MAX_MUTATION_BYTES,
        })
      }
      const stat = yield* Effect.promise(() => lstat(full).catch(() => undefined))
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
        log.warn("write rejected missing or non-regular file", { path: target, exists: !!stat })
        return yield* new HttpApiError.NotFound({})
      }
      const real = yield* Effect.promise(() => realpath(full).catch(() => undefined))
      if (!real) return yield* new HttpApiError.NotFound({})
      if (!containsPath(real, instance)) {
        log.warn("write rejected real path outside project", { path: target })
        return yield* new HttpApiError.Forbidden({})
      }
      // Same per-file lock as the agent write/edit tools, so a save never interleaves with a tool write.
      return yield* lock(real).withPermits(1)(
        Effect.gen(function* () {
          const bytes = yield* readBytes(fs, real, { limit: WRITE_BASELINE_MAX_BYTES, kind: "File for write" }).pipe(
            Effect.orDie,
          )
          const current = Bom.split(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes))
          const revision = fileTextRevision(current.text)
          if (ctx.payload.expected !== undefined && ctx.payload.expected !== revision) {
            log.warn("write conflict", { path: target, expected: ctx.payload.expected, actual: revision })
            return yield* new ConflictError({ message: "File changed on disk since it was loaded", resource: target })
          }
          const next = Bom.split(ctx.payload.content)
          yield* fs.writeFileString(real, Bom.join(next.text, current.bom || next.bom)).pipe(Effect.orDie)
          yield* bus.publish(File.Event.Edited, { file: real })
          yield* bus.publish(FileWatcher.Event.Updated, { file: real, event: "change" })
          const written = fileTextRevision(next.text)
          log.info("write completed", { path: target, size, bom: current.bom || next.bom, revision: written })
          return { revision: written, size }
        }),
      )
    })
    const status = Effect.fn("FileHttpApi.status")(function* () {
      return yield* svc.status()
    })

    const watch = Effect.fn("FileHttpApi.watch")(function* (ctx: { query: { path: string } }) {
      const changes = yield* subscribe(ctx.query.path)
      const heartbeat = Stream.tick("10 seconds").pipe(
        Stream.drop(1),
        Stream.map(() => ({ type: "server.heartbeat" })),
      )
      return HttpServerResponse.stream(
        changes.pipe(
          Stream.merge(heartbeat, { haltStrategy: "left" }),
          Stream.map(
            (event): Sse.Event => ({ _tag: "Event", event: "message", id: undefined, data: JSON.stringify(event) }),
          ),
          Stream.pipeThroughChannel(Sse.encode()),
          Stream.encodeText,
        ),
        {
          contentType: "text/event-stream",
          headers: { "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" },
        },
      )
    })

    return handlers
      .handle("findText", findText)
      .handle("findFile", findFile)
      .handle("findSymbol", findSymbol)
      .handle("list", list)
      .handle("content", content)
      .handle("raw", raw)
      .handle("write", write)
      .handleRaw("watch", watch)
      .handle("status", status)
  }),
)
