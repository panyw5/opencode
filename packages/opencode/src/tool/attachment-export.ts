import { createHash, randomUUID } from "node:crypto"
import { constants, lstatSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync, type Stats } from "node:fs"
import { open } from "node:fs/promises"
import { crc32 } from "node:zlib"
import os from "node:os"
import path from "node:path"
import { Effect, Semaphore } from "effect"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "tool.attachment_export" })

export const MAX_PNG_BYTES = 20 * 1024 * 1024
export const MAX_PNG_DIMENSION = 32_768
export const MAX_PNG_PIXELS = 100_000_000
const MAX_BASE64_CHARS = 4 * Math.ceil(MAX_PNG_BYTES / 3)
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const ROOT_PREFIX = "attachment-export-"

// ---------------------------------------------------------------------------
// PNG data URL validation
// ---------------------------------------------------------------------------

export class InvalidAttachmentError extends Error {
  constructor(readonly code: string) {
    super(`Attachment is not an exportable PNG (${code})`)
  }
}

const VALID_BIT_DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
}

export type DecodedPng = {
  bytes: Buffer
  width: number
  height: number
  sha256: string
}

/** Decode and structurally validate a PNG data URL. Throws InvalidAttachmentError with a safe code. */
export function decodePngDataUrl(input: { mime: unknown; url: unknown }): DecodedPng {
  if (typeof input.mime !== "string" || input.mime.trim().toLowerCase() !== "image/png") {
    throw new InvalidAttachmentError("mime_not_png")
  }
  if (typeof input.url !== "string") throw new InvalidAttachmentError("url_missing")
  const prefix = /^data:image\/png;base64,/i.exec(input.url)
  if (!prefix)
    throw new InvalidAttachmentError(input.url.startsWith("data:") ? "data_url_not_png_base64" : "not_data_url")
  const encoded = input.url.slice(prefix[0].length)
  if (encoded.length > MAX_BASE64_CHARS) throw new InvalidAttachmentError("too_large")
  if (encoded.length === 0 || !BASE64.test(encoded)) throw new InvalidAttachmentError("base64_malformed")
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0
  const expected = (encoded.length / 4) * 3 - padding
  if (expected > MAX_PNG_BYTES) throw new InvalidAttachmentError("too_large")
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.byteLength !== expected || bytes.toString("base64") !== encoded) {
    throw new InvalidAttachmentError("base64_non_canonical")
  }
  const { width, height } = validatePng(bytes)
  return { bytes, width, height, sha256: createHash("sha256").update(bytes).digest("hex") }
}

function validatePng(bytes: Buffer) {
  if (bytes.byteLength < PNG_SIGNATURE.length + 25 + 12) throw new InvalidAttachmentError("png_truncated")
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw new InvalidAttachmentError("png_signature")
  let offset = 8
  let index = 0
  let width = 0
  let height = 0
  let idat = false
  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) throw new InvalidAttachmentError("png_chunk_truncated")
    const length = bytes.readUInt32BE(offset)
    if (length > 0x7fffffff || offset + 12 + length > bytes.byteLength) {
      throw new InvalidAttachmentError("png_chunk_truncated")
    }
    const type = bytes.toString("latin1", offset + 4, offset + 8)
    if (!/^[A-Za-z]{4}$/.test(type)) throw new InvalidAttachmentError("png_chunk_type")
    const crc = bytes.readUInt32BE(offset + 8 + length)
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== crc) throw new InvalidAttachmentError("png_crc")
    if (index === 0) {
      if (type !== "IHDR" || length !== 13) throw new InvalidAttachmentError("png_ihdr")
      const data = bytes.subarray(offset + 8, offset + 21)
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const depth = data.readUInt8(8)
      const color = data.readUInt8(9)
      if (width < 1 || height < 1 || width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
        throw new InvalidAttachmentError("png_dimensions")
      }
      if (width * height > MAX_PNG_PIXELS) throw new InvalidAttachmentError("png_dimensions")
      if (!VALID_BIT_DEPTHS[color]?.includes(depth) || data[10] !== 0 || data[11] !== 0 || data.readUInt8(12) > 1) {
        throw new InvalidAttachmentError("png_ihdr")
      }
    } else if (type === "IHDR") {
      throw new InvalidAttachmentError("png_ihdr")
    }
    if (type === "IDAT") idat = true
    offset += 12 + length
    index++
    if (type === "IEND") {
      if (length !== 0 || offset !== bytes.byteLength) throw new InvalidAttachmentError("png_trailing_data")
      if (!idat) throw new InvalidAttachmentError("png_no_idat")
      return { width, height }
    }
  }
  throw new InvalidAttachmentError("png_no_iend")
}

/** Reduce an untrusted attachment name to a short, inert stem. Never used to choose a directory. */
export function safeStem(filename: unknown) {
  const base = typeof filename === "string" ? path.posix.basename(filename.replaceAll("\\", "/")) : ""
  const stem = base
    .replace(/\.png$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 64)
    .replace(/[._-]+$/, "")
  return stem || "attachment"
}

// ---------------------------------------------------------------------------
// Private export store
// ---------------------------------------------------------------------------

export type Exported = {
  id: string
  path: string
  bytes: number
}

type Identity = Pick<Stats, "dev" | "ino">
type Directory = { path: string; identity: Identity }
type Entry = {
  id: string
  key?: string
  root: Directory
  dir: Directory
  file: string
  identity?: Stats
  bytes: number
  created: number
  ready: boolean
}

export type StoreOptions = {
  /** Parent directory candidates; the first one that passes the ownership check is used. */
  bases?: string[]
  ttlMs?: number
  maxEntries?: number
  maxBytes?: number
  now?: () => number
  registerExit?: boolean
}

export interface Store {
  /** Writes one PNG or reuses an intact export of the same attachment. */
  readonly write: (input: { bytes: Buffer; stem: string; key?: string }) => Effect.Effect<Exported, Error>
  readonly purgeExpired: () => Effect.Effect<number>
  readonly root: () => Effect.Effect<string | undefined>
  readonly entries: () => Effect.Effect<readonly { id: string; path: string; ready: boolean }[]>
  /** Synchronous best-effort cleanup of every tracked export and the root. */
  readonly disposeSync: () => void
}

function ownedSafeDirectory(info: { isDirectory(): boolean; isSymbolicLink(): boolean; uid: number; mode: number }) {
  if (!info.isDirectory() || info.isSymbolicLink()) return false
  const uid = process.getuid?.()
  if (uid !== undefined && info.uid !== uid) return false
  // Group/other writable parents allow another account to swap our directory unless sticky.
  return (info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0
}

function sharedSafeDirectory(info: { isDirectory(): boolean; isSymbolicLink(): boolean; uid: number; mode: number }) {
  if (!info.isDirectory() || info.isSymbolicLink()) return false
  const uid = process.getuid?.()
  if (uid !== undefined && info.uid !== uid && info.uid !== 0) return false
  return (info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0
}

function sameIdentity(a: Identity, b: Identity) {
  return a.dev === b.dev && a.ino === b.ino
}

function privateDirectory(stat: Stats) {
  return ownedSafeDirectory(stat) && (stat.mode & 0o077) === 0
}

function matchesDirectory(dir: Directory) {
  const stat = lstatSync(dir.path, { throwIfNoEntry: false })
  return !!stat && privateDirectory(stat) && sameIdentity(stat, dir.identity)
}

function intact(entry: Entry) {
  if (!entry.ready || !entry.identity || !matchesDirectory(entry.root) || !matchesDirectory(entry.dir)) return false
  const stat = lstatSync(entry.file, { throwIfNoEntry: false })
  return (
    !!stat &&
    stat.isFile() &&
    sameIdentity(stat, entry.identity) &&
    stat.size === entry.bytes &&
    stat.mtimeMs === entry.identity.mtimeMs &&
    stat.ctimeMs === entry.identity.ctimeMs &&
    (stat.mode & 0o077) === 0
  )
}

/** Remove only the file and directories we created; never enumerate a directory during cleanup. */
function removeEntry(entry: Entry) {
  if (!matchesDirectory(entry.root) || !matchesDirectory(entry.dir)) return false
  const stat = lstatSync(entry.file, { throwIfNoEntry: false })
  if (stat) {
    if (!entry.identity || !stat.isFile() || !sameIdentity(stat, entry.identity)) return false
    unlinkSync(entry.file)
  }
  rmdirSync(entry.dir.path)
  return true
}

export function makeStore(options: StoreOptions = {}): Store {
  const ttl = options.ttlMs ?? 60 * 60 * 1000
  const maxEntries = options.maxEntries ?? 256
  const maxBytes = options.maxBytes ?? 1024 * 1024 * 1024
  const now = options.now ?? Date.now
  const lock = Semaphore.makeUnsafe(1)
  const entries = new Map<string, Entry>()
  let root: Directory | undefined
  let exitRegistered = false

  const drop = (entry: Entry) => {
    try {
      if (!removeEntry(entry)) {
        log.warn("export identity changed; leaving files untouched")
        // Keep accounting for a directory that may still occupy disk space.
        return false
      }
      entries.delete(entry.id)
      return true
    } catch {
      log.warn("export cleanup deferred")
      return false
    }
  }

  const disposeSync = () => {
    for (const entry of entries.values()) drop(entry)
    try {
      if (root && matchesDirectory(root)) rmdirSync(root.path)
      root = undefined
    } catch {
      log.warn("export root left in place")
    }
  }

  const ensureRoot = () => {
    if (root) {
      if (matchesDirectory(root)) return root
      log.warn("export root changed or vanished, refusing to reuse it")
      root = undefined
    }
    const bases = options.bases ?? [Global.Path.tmp, os.tmpdir()]
    for (const [index, base] of bases.entries()) {
      try {
        const info = lstatSync(base)
        if (!(index === 0 ? ownedSafeDirectory(info) : sharedSafeDirectory(info))) {
          log.warn("export base rejected", { primary: index === 0 })
          continue
        }
        const dir = mkdtempSync(path.join(base, `${ROOT_PREFIX}${process.pid}-`))
        const stat = lstatSync(dir)
        if (!privateDirectory(stat)) {
          rmdirSync(dir)
          continue
        }
        root = { path: dir, identity: stat }
      } catch {
        log.warn("export base rejected", { base: index === 0 ? "primary" : "fallback" })
        continue
      }
      if (options.registerExit !== false && !exitRegistered) {
        exitRegistered = true
        process.once("exit", disposeSync)
      }
      log.info("export root created", { primary: index === 0 })
      return root
    }
    throw new Error("No private temporary directory is available for attachment export")
  }

  const purgeLocked = () => {
    const cutoff = now() - ttl
    let purged = 0
    for (const entry of entries.values()) {
      if (entry.created <= cutoff && drop(entry)) purged++
    }
    if (purged) log.info("expired exports purged", { purged })
    return purged
  }

  const write: Store["write"] = (input) =>
    lock.withPermits(1)(
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          let created: Entry | undefined
          return Effect.gen(function* () {
            purgeLocked()
            for (const entry of entries.values()) {
              if (input.key === undefined || entry.key !== input.key || !intact(entry)) continue
              entry.created = now()
              log.info("attachment export reused")
              return { id: entry.id, path: entry.file, bytes: entry.bytes }
            }
            const bytes = input.bytes.byteLength
            const used = [...entries.values()].reduce((sum, item) => sum + item.bytes, 0)
            if (entries.size >= maxEntries || used + bytes > maxBytes) {
              return yield* Effect.fail(new Error("Attachment export capacity reached; retry later"))
            }
            const dirRoot = ensureRoot()
            const id = randomUUID()
            const dir = path.join(dirRoot.path, id)
            mkdirSync(dir, { mode: 0o700 })
            const identity = lstatSync(dir)
            if (!privateDirectory(identity)) return yield* Effect.fail(new Error("Export directory is not private"))
            const file = path.join(dir, `${safeStem(input.stem)}.png`)
            const entry: Entry = {
              id,
              key: input.key,
              root: dirRoot,
              dir: { path: dir, identity },
              file,
              bytes,
              created: now(),
              ready: false,
            }
            created = entry
            entries.set(id, entry)
            // Finish opening and close the handle before releasing the lock or cleaning up.
            yield* Effect.tryPromise({
              try: async () => {
                const handle = await open(
                  file,
                  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
                  0o600,
                )
                try {
                  entry.identity = await handle.stat()
                  // The mask keeps the lock until writing and closing settle.
                  await handle.writeFile(input.bytes)
                  entry.identity = await handle.stat()
                } finally {
                  await handle.close()
                }
              },
              catch: () => new Error("Unable to write attachment export"),
            })
            yield* restore(Effect.void)
            entry.ready = true
            entry.created = now()
            return { id, path: file, bytes }
          }).pipe(
            Effect.catchDefect(() => Effect.fail(new Error("Unable to prepare attachment export"))),
            Effect.ensuring(
              Effect.sync(() => {
                if (created && !created.ready) drop(created)
              }),
            ),
          )
        }),
      ),
    )

  return {
    write,
    purgeExpired: () => lock.withPermits(1)(Effect.sync(purgeLocked)),
    root: () => Effect.sync(() => root?.path),
    entries: () =>
      Effect.sync(() => [...entries.values()].map((entry) => ({ id: entry.id, path: entry.file, ready: entry.ready }))),
    disposeSync,
  }
}

export * as AttachmentExport from "./attachment-export"
