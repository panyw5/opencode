import { Effect, Stream } from "effect"
import type { AppFileSystem } from "@opencode-ai/core/filesystem"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "file.bounds" })

export const MAX_MUTATION_BYTES = 2 * 1024 * 1024
export const MAX_MUTATION_LINES = 50_000
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

type Options = { limit: number; kind: string; signal?: AbortSignal }

export class SizeLimitError extends Error {
  constructor(kind: string, limit: number, bytes: number) {
    const label = limit % (1024 * 1024) === 0 ? `${limit / (1024 * 1024)} MB` : `${limit} bytes`
    super(`${kind} too large (exceeds ${label} limit)`)
    log.warn("byte limit exceeded", { kind, bytes, limit })
  }
}

export function assertSize(bytes: number, { limit, kind }: Options) {
  if (bytes > limit) throw new SizeLimitError(kind, limit, bytes)
}

export function abortable<A, E, R>(effect: Effect.Effect<A, E, R>, signal?: AbortSignal) {
  if (!signal) return effect
  const aborted = Effect.callback<never>((resume) => {
    const onAbort = () => resume(Effect.interrupt)
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", onAbort))
  })
  return Effect.suspend(() => (signal.aborted ? Effect.interrupt : Effect.raceFirst(effect, aborted)))
}

export const readStreamBytes = Effect.fn("FileBounds.readStreamBytes")(function* <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  options: Options,
) {
  const chunks: Uint8Array[] = []
  let size = 0
  yield* abortable(
    Stream.runForEach(stream, (chunk) => {
      const end = size + chunk.byteLength
      if (end > options.limit) return Effect.fail(new SizeLimitError(options.kind, options.limit, end))
      const blockSize = 64 * 1024
      while (size < end) {
        const offset = size % blockSize
        if (offset === 0) chunks.push(new Uint8Array(Math.min(blockSize, options.limit - size)))
        const block = chunks[chunks.length - 1]
        const copy = Math.min(end - size, block.byteLength - offset)
        const start = size - (end - chunk.byteLength)
        block.set(chunk.subarray(start, start + copy), offset)
        size += copy
      }
      return Effect.void
    }),
    options.signal,
  )
  log.debug("bounded byte read completed", { kind: options.kind, bytes: size })
  return Buffer.concat(chunks, size)
})

export const readBytes = Effect.fn("FileBounds.readBytes")(function* (
  fs: AppFileSystem.Interface,
  filePath: string,
  options: Options,
) {
  log.debug("bounded file read starting", { filePath, kind: options.kind, limit: options.limit })
  const stat = yield* abortable(fs.stat(filePath), options.signal)
  if (stat.type !== "File") return yield* Effect.fail(new Error(`Expected a regular file: ${filePath}`))
  if (stat.size > options.limit) {
    return yield* Effect.fail(new SizeLimitError(options.kind, options.limit, Number(stat.size)))
  }
  return yield* readStreamBytes(fs.stream(filePath, { bytesToRead: options.limit + 1 }), options)
})

export function assertMutationText(text: string, kind: string) {
  assertSize(Buffer.byteLength(text), { kind, limit: MAX_MUTATION_BYTES })
  let count = 1
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    if (++count <= MAX_MUTATION_LINES) continue
    log.warn("mutation line limit exceeded", { kind, limit: MAX_MUTATION_LINES })
    throw new Error(`${kind} has too many lines (exceeds ${MAX_MUTATION_LINES} line limit)`)
  }
}
