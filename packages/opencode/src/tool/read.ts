import { Effect, Option, Schema, Scope, Stream } from "effect"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import * as path from "path"
import { opendir } from "node:fs/promises"
import * as Tool from "./tool"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { LSP } from "@/lsp/lsp"
import DESCRIPTION from "./read.txt"
import { InstanceState } from "@/effect/instance-state"
import { assertExternalDirectoryEffect } from "./external-directory"
import { Instruction } from "../session/instruction"
import { isPdfAttachment, sniffAttachmentMime } from "@/util/media"
import { Reference } from "@/reference/reference"
import { abortable, MAX_ATTACHMENT_BYTES, MAX_MUTATION_BYTES, readBytes } from "@/util/file-bounds"
import * as Log from "@opencode-ai/core/util/log"

const DEFAULT_READ_LIMIT = 2000
const MAX_LINE_LENGTH = 2000
const MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`
const MAX_BYTES = 50 * 1024
const MAX_BYTES_LABEL = `${MAX_BYTES / 1024} KB`
const SAMPLE_BYTES = 4096
const MAX_SCAN_BYTES = 32 * 1024 * 1024
const MAX_DIRECTORY_ENTRIES = 25_000
const MAX_DIRECTORY_NAME_BYTES = 4 * 1024 * 1024
const SUPPORTED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"])
const log = Log.create({ service: "tool.read" })

class ReadStop extends Schema.TaggedErrorClass<ReadStop>()("ReadStop", {}) {}

function directoryEntries<A>(
  filepath: string,
  signal: AbortSignal,
  read: (dir: Awaited<ReturnType<typeof opendir>>, signal: AbortSignal) => Promise<A>,
) {
  return abortable(
    Effect.tryPromise({
      try: async (interrupted) => {
        const dir = await opendir(filepath, { bufferSize: 128 })
        try {
          return await read(dir, AbortSignal.any([signal, interrupted]))
        } finally {
          await dir.close()
        }
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    }),
    signal,
  )
}

// `offset` and `limit` were originally `z.coerce.number()` — the runtime
// coercion was useful when the tool was called from a shell but serves no
// purpose in the LLM tool-call path (the model emits typed JSON). The JSON
// Schema output is identical (`type: "number"`), so the LLM view is
// unchanged; purely CLI-facing uses must now send numbers rather than strings.
export const Parameters = Schema.Struct({
  filePath: Schema.String.annotate({ description: "The absolute path to the file or directory to read" }),
  offset: Schema.optional(NonNegativeInt).annotate({
    description: "The line number to start reading from (1-indexed)",
  }),
  limit: Schema.optional(NonNegativeInt).annotate({
    description: "The maximum number of lines to read (defaults to 2000)",
  }),
})

export const ReadTool = Tool.define(
  "read",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const instruction = yield* Instruction.Service
    const lsp = yield* LSP.Service
    const reference = yield* Reference.Service
    const scope = yield* Scope.Scope

    const miss = Effect.fn("ReadTool.miss")(function* (filepath: string, signal: AbortSignal) {
      const dir = path.dirname(filepath)
      const base = path.basename(filepath).toLowerCase()
      const items = yield* directoryEntries(dir, signal, async (entries, signal) => {
        const matches: string[] = []
        for (let count = 0; count < MAX_DIRECTORY_ENTRIES && matches.length < 3; count++) {
          signal.throwIfAborted()
          const item = await entries.read()
          if (!item) break
          const name = item.name.toLowerCase()
          if (name.includes(base) || base.includes(name)) matches.push(path.join(dir, item.name))
        }
        return matches
      }).pipe(Effect.catch(() => Effect.succeed([] as string[])))

      if (items.length > 0) {
        return yield* Effect.fail(
          new Error(`File not found: ${filepath}\n\nDid you mean one of these?\n${items.join("\n")}`),
        )
      }

      return yield* Effect.fail(new Error(`File not found: ${filepath}`))
    })

    const list = Effect.fn("ReadTool.list")(function* (filepath: string, signal: AbortSignal) {
      log.debug("directory listing starting", { filepath, maxEntries: MAX_DIRECTORY_ENTRIES })
      const items = yield* directoryEntries(filepath, signal, async (entries, signal) => {
        const items = []
        let nameBytes = 0
        while (true) {
          signal.throwIfAborted()
          const item = await entries.read()
          if (!item) return items
          nameBytes += Buffer.byteLength(item.name)
          if (items.length >= MAX_DIRECTORY_ENTRIES || nameBytes > MAX_DIRECTORY_NAME_BYTES) {
            log.warn("directory listing limit exceeded", { filepath, entries: items.length, nameBytes })
            throw new Error(`Directory listing too large: ${filepath}. Use glob with a narrower pattern.`)
          }
          items.push(item)
        }
      })
      const names = Effect.forEach(
        items,
        Effect.fnUntraced(function* (item) {
          if (item.isDirectory()) return item.name + "/"
          if (!item.isSymbolicLink()) return item.name

          const target = yield* fs.stat(path.join(filepath, item.name)).pipe(Effect.catch(() => Effect.void))
          if (target?.type === "Directory") return item.name + "/"
          return item.name
        }),
        { concurrency: 8 },
      ).pipe(Effect.map((items: string[]) => items.sort((a, b) => a.localeCompare(b))))
      return yield* abortable(names, signal)
    })

    const warm = Effect.fn("ReadTool.warm")(function* (filepath: string) {
      yield* lsp.touchFile(filepath).pipe(Effect.ignore, Effect.forkIn(scope))
    })

    const readSample = Effect.fn("ReadTool.readSample")(function* (
      filepath: string,
      fileSize: number,
      sampleSize: number,
    ) {
      if (fileSize === 0) return new Uint8Array()

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(filepath, { flag: "r" })
          return Option.getOrElse(yield* file.readAlloc(Math.min(sampleSize, fileSize)), () => new Uint8Array())
        }),
      )
    })

    const lines = Effect.fn("ReadTool.lines")(function* (
      filepath: string,
      opts: { limit: number; offset: number; signal: AbortSignal },
    ) {
      const start = opts.offset - 1
      const raw: string[] = []
      let count = 0
      let scannedBytes = 0
      let outputBytes = 0
      let cut = false
      let more = false
      let scanCapped = false
      let prefix = ""
      let endedInCR = false
      const decoder = new TextDecoder("utf-8")
      const retain = (text: string, from: number, to: number) => {
        // Only retain a prefix of the current line, even when its terminator is many chunks away.
        const remaining = MAX_LINE_LENGTH + 1 - prefix.length
        if (remaining > 0) prefix += text.slice(from, Math.min(to, from + remaining))
      }
      const finishLine = () => {
        let line = prefix
        prefix = ""
        count++
        if (count <= start) return true
        if (raw.length >= opts.limit) {
          more = true
          return true
        }
        if (line.length > MAX_LINE_LENGTH) {
          const boundary = line.charCodeAt(MAX_LINE_LENGTH - 1)
          const length = boundary >= 0xd800 && boundary <= 0xdbff ? MAX_LINE_LENGTH - 1 : MAX_LINE_LENGTH
          line = line.slice(0, length) + MAX_LINE_SUFFIX
        }
        const size = Buffer.byteLength(line) + String(count).length + 3
        if (outputBytes + size > MAX_BYTES) {
          cut = more = true
          return false
        }
        raw.push(line)
        outputBytes += size
        return true
      }
      const consume = (text: string) => {
        if (!text) return true
        let from = endedInCR && text.startsWith("\n") ? 1 : 0
        endedInCR = text.endsWith("\r")
        const breaks = /\r\n?|\n/g
        breaks.lastIndex = from
        for (let match = breaks.exec(text); match; match = breaks.exec(text)) {
          retain(text, from, match.index)
          if (!finishLine()) return false
          from = breaks.lastIndex
        }
        retain(text, from, text.length)
        return true
      }
      log.debug("text scan starting", { filepath, offset: opts.offset, limit: opts.limit, maxBytes: MAX_SCAN_BYTES })
      yield* abortable(
        fs.stream(filepath, { bytesToRead: MAX_SCAN_BYTES + 1 }).pipe(
          Stream.runForEach((bytes) => {
            const take = Math.min(bytes.byteLength, MAX_SCAN_BYTES - scannedBytes)
            scannedBytes += take
            if (!consume(decoder.decode(bytes.subarray(0, take), { stream: true }))) return Effect.fail(new ReadStop())
            if (bytes.byteLength === take) return Effect.void
            scanCapped = true
            return Effect.fail(new ReadStop())
          }),
          Effect.catchTag("ReadStop", () => Effect.void),
        ),
        opts.signal,
      )
      if (!cut && !scanCapped && consume(decoder.decode()) && prefix.length > 0) finishLine()
      if (scanCapped && prefix.length > MAX_LINE_LENGTH && raw.length < opts.limit) finishLine()
      log.debug("text scan completed", { filepath, scannedBytes, outputBytes, count, cut, more, scanCapped })
      return { raw, count, cut, more, scanCapped, offset: opts.offset }
    })

    const isBinaryFile = (filepath: string, bytes: Uint8Array) => {
      const ext = path.extname(filepath).toLowerCase()
      switch (ext) {
        case ".zip":
        case ".tar":
        case ".gz":
        case ".exe":
        case ".dll":
        case ".so":
        case ".class":
        case ".jar":
        case ".war":
        case ".7z":
        case ".doc":
        case ".docx":
        case ".xls":
        case ".xlsx":
        case ".ppt":
        case ".pptx":
        case ".odt":
        case ".ods":
        case ".odp":
        case ".bin":
        case ".dat":
        case ".obj":
        case ".o":
        case ".a":
        case ".lib":
        case ".wasm":
        case ".pyc":
        case ".pyo":
          return true
      }

      if (bytes.length === 0) return false

      let nonPrintableCount = 0
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0) return true
        if (bytes[i] < 9 || (bytes[i] > 13 && bytes[i] < 32)) {
          nonPrintableCount++
        }
      }

      return nonPrintableCount / bytes.length > 0.3
    }

    const run = Effect.fn("ReadTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      const instance = yield* InstanceState.context
      let filepath = params.filePath
      if (!path.isAbsolute(filepath)) {
        filepath = path.resolve(instance.directory, filepath)
      }
      if (process.platform === "win32") {
        filepath = AppFileSystem.normalizePath(filepath)
      }
      yield* reference.ensure(filepath)
      const title = path.relative(instance.worktree, filepath)

      const stat = yield* fs.stat(filepath).pipe(
        Effect.catchIf(
          (err) => "reason" in err && err.reason._tag === "NotFound",
          () => Effect.succeed(undefined),
        ),
      )

      yield* assertExternalDirectoryEffect(ctx, filepath, {
        bypass: Boolean(ctx.extra?.["bypassCwdCheck"]) || (yield* reference.contains(filepath)),
        kind: stat?.type === "Directory" ? "directory" : "file",
      })

      yield* ctx.ask({
        permission: "read",
        patterns: [path.relative(instance.worktree, filepath)],
        always: ["*"],
        metadata: {},
      })

      if (!stat) return yield* miss(filepath, ctx.abort)

      if (stat.type === "Directory") {
        const items = yield* list(filepath, ctx.abort)
        const limit = params.limit ?? DEFAULT_READ_LIMIT
        const offset = params.offset || 1
        const start = offset - 1
        const sliced: string[] = []
        let bytes = 0
        for (let i = start; i < items.length && sliced.length < limit; i++) {
          const item = items[i]
          bytes += Buffer.byteLength(item) + 1
          if (bytes > MAX_BYTES) break
          sliced.push(item)
        }
        const truncated = start + sliced.length < items.length
        log.debug("directory listing completed", {
          filepath,
          entries: items.length,
          returned: sliced.length,
          truncated,
        })

        return {
          title,
          data: { type: "directory", path: filepath, entries: sliced, offset, truncated, total: items.length },
          output: [
            `<path>${filepath}</path>`,
            `<type>directory</type>`,
            `<entries>`,
            sliced.join("\n"),
            truncated
              ? `\n(Showing ${sliced.length} of ${items.length} entries. Use 'offset' parameter to read beyond entry ${offset + sliced.length})`
              : `\n(${items.length} entries)`,
            `</entries>`,
          ].join("\n"),
          metadata: {
            preview: sliced.slice(0, 20).join("\n"),
            truncated,
            loaded: [] as string[],
          },
        }
      }

      if (stat.type !== "File") return yield* Effect.fail(new Error(`Expected a regular file: ${filepath}`))
      const loaded = yield* instruction.resolve(ctx.messages, filepath, ctx.messageID)
      const sample = yield* readSample(filepath, Number(stat.size), SAMPLE_BYTES)

      const mime = sniffAttachmentMime(sample, AppFileSystem.mimeType(filepath))
      const isImage = SUPPORTED_IMAGE_MIMES.has(mime)

      if (isImage || isPdfAttachment(mime)) {
        const bytes = yield* readBytes(fs, filepath, {
          limit: MAX_ATTACHMENT_BYTES,
          kind: `Attachment (${filepath})`,
          signal: ctx.abort,
        })
        const msg = isPdfAttachment(mime) ? "PDF read successfully" : "Image read successfully"
        return {
          title,
          output: msg,
          data: { type: "attachment", path: filepath, mime },
          instructions: loaded,
          metadata: {
            preview: msg,
            truncated: false,
            loaded: loaded.map((item) => item.filepath),
          },
          attachments: [
            {
              type: "file" as const,
              mime,
              url: `data:${mime};base64,${bytes.toString("base64")}`,
            },
          ],
        }
      }

      if (isBinaryFile(filepath, sample)) {
        return yield* Effect.fail(new Error(`Cannot read binary file: ${filepath}`))
      }

      const file = yield* lines(filepath, {
        limit: params.limit ?? DEFAULT_READ_LIMIT,
        offset: params.offset || 1,
        signal: ctx.abort,
      })
      if (file.count < file.offset && !(file.count === 0 && file.offset === 1)) {
        if (file.scanCapped) {
          return yield* Effect.fail(new Error(`Offset ${file.offset} was not reached within the 32 MB read scan limit`))
        }
        return yield* Effect.fail(
          new Error(`Offset ${file.offset} is out of range for this file (${file.count} lines)`),
        )
      }

      let output = [`<path>${filepath}</path>`, `<type>file</type>`, "<content>\n"].join("\n")
      output += file.raw.map((line, i) => `${i + file.offset}: ${line}`).join("\n")

      const last = file.offset + file.raw.length - 1
      const next = last + 1
      const truncated = file.more || file.cut || file.scanCapped
      const nextOffset = file.more ? next : undefined
      if (file.cut) {
        output += `\n\n(Output capped at ${MAX_BYTES_LABEL}. Showing lines ${file.offset}-${last}. Use offset=${next} to continue.)`
      } else if (file.scanCapped) {
        output += "\n\n(Stopped at the 32 MB read scan limit. Total line count is unavailable.)"
        if (nextOffset !== undefined) output += ` Use offset=${nextOffset} to continue.`
      } else if (file.more) {
        output += `\n\n(Showing lines ${file.offset}-${last} of ${file.count}. Use offset=${next} to continue.)`
      } else {
        output += `\n\n(End of file - total ${file.count} lines)`
      }
      output += "\n</content>"

      if (stat.size <= MAX_MUTATION_BYTES) yield* warm(filepath)
      else log.debug("skipping LSP warmup for large file", { filepath, size: Number(stat.size) })

      if (loaded.length > 0) {
        output += `\n\n<system-reminder>\n${loaded.map((item) => item.content).join("\n\n")}\n</system-reminder>`
      }

      return {
        title,
        output,
        data: {
          type: "file",
          path: filepath,
          lines: file.raw.map((text, index) => ({ line: file.offset + index, text })),
          offset: file.offset,
          nextOffset,
          totalLines: file.cut || file.scanCapped ? undefined : file.count,
          truncated,
        },
        instructions: loaded,
        metadata: {
          preview: file.raw.slice(0, 20).join("\n"),
          truncated,
          loaded: loaded.map((item) => item.filepath),
        },
      }
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        abortable(run(params, ctx), ctx.abort).pipe(Effect.orDie),
    }
  }),
)
