import type { FileContent } from "@opencode-ai/sdk/v2/client"

const CACHE_TTL_MS = 30_000
const CACHE_MAX_ENTRIES = 120

type SizeCacheEntry = {
  size: number | undefined
  at: number
}

const sizeCache = new Map<string, SizeCacheEntry>()
const inflight = new Map<string, Promise<number | undefined>>()
const encoder = new TextEncoder()

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ""
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ["KB", "MB", "GB", "TB"]
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const fixed = value >= 100 ? value.toFixed(0) : value.toFixed(1)
  return `${fixed.replace(/\.0$/, "")} ${units[unit]}`
}

export function contentByteSize(content: Pick<FileContent, "content" | "encoding">): number {
  if (content.encoding === "base64") {
    const clean = content.content.replace(/\s+/g, "").replace(/=+$/, "")
    return Math.floor((clean.length * 3) / 4)
  }
  return encoder.encode(content.content).byteLength
}

function cacheGet(key: string): SizeCacheEntry | undefined {
  const entry = sizeCache.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    sizeCache.delete(key)
    return undefined
  }
  return entry
}

function cacheSet(key: string, size: number | undefined) {
  if (sizeCache.has(key)) sizeCache.delete(key)
  sizeCache.set(key, { size, at: Date.now() })
  while (sizeCache.size > CACHE_MAX_ENTRIES) {
    const oldest = sizeCache.keys().next().value
    if (oldest === undefined) break
    sizeCache.delete(oldest)
  }
}

export function clearFileSizeCache() {
  sizeCache.clear()
  inflight.clear()
}

export function getCachedFileByteSize(directory: string, normalizedPath: string): number | undefined {
  return cacheGet(`${directory}\0${normalizedPath}`)?.size
}

export async function loadFileByteSize(input: {
  directory: string
  normalizedPath: string
  read: (path: string) => Promise<FileContent | undefined>
}): Promise<number | undefined> {
  const key = `${input.directory}\0${input.normalizedPath}`
  const cached = cacheGet(key)
  if (cached) return cached.size

  const pending = inflight.get(key)
  if (pending) return pending

  const promise = input
    .read(input.normalizedPath)
    .then((content) => {
      const size = content ? contentByteSize(content) : undefined
      cacheSet(key, size)
      console.debug(`[file-context-card] size loaded path=${input.normalizedPath} bytes=${size ?? "none"}`)
      return size
    })
    .catch((error) => {
      cacheSet(key, undefined)
      console.debug(`[file-context-card] size load failed path=${input.normalizedPath}`, error)
      return undefined
    })
    .finally(() => {
      inflight.delete(key)
    })

  inflight.set(key, promise)
  return promise
}
