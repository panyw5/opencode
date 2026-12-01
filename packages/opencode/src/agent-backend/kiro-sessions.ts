import { constants } from "node:fs"
import { lstat, open, readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { AgentSession } from "@/session/channel-schema"
import type { TranscriptItem } from "@/session/transcript-projector"

// Only Kiro v3's local JSON store (schema 1.0.0); V1/V2 SQLite is out of scope.
const bucketName = /^[a-f0-9]{16}$/i
const sessionName = /^(?:sess_)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const maxMetadataBytes = 256 * 1024
// Keep the start of the history, including the original prompt. Skip oversized
// individual records so a large tool response does not hide later turns.
const maxTranscriptBytes = 32 * 1024 * 1024
const maxLineBytes = 512 * 1024
const maxTextItems = 10_000
const maxToolItems = 1_000

type Input = { cwd: string; home?: string; signal?: AbortSignal }
type Metadata = { id: string; title?: string; created: number; updated: number; model?: string }

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
}

function parse(value: Buffer) {
  try {
    return object(JSON.parse(value.toString("utf8")))
  } catch {
    return undefined
  }
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value))
    return undefined
  const result = Date.parse(value)
  if (Number.isFinite(result)) return result
}

async function canonical(value: string) {
  return realpath(value).catch(() => undefined)
}

async function directories(dir: string) {
  if ((await canonical(dir)) !== dir) return []
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

async function readFile(file: string, limit: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  try {
    if ((await canonical(path.dirname(file))) !== path.dirname(file)) return undefined
    const entry = await lstat(file)
    if (!entry.isFile()) return undefined
    // Reject leaf symlinks and avoid blocking if a file is replaced by a pipe.
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || (await canonical(file)) !== file)
        return undefined
      const buffer = Buffer.allocUnsafe(Math.min(stat.size, limit + 1))
      let offset = 0
      while (offset < buffer.length) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, offset, Math.min(64 * 1024, buffer.length - offset), offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      return buffer.subarray(0, offset)
    } finally {
      await handle.close()
    }
  } catch {
    // Kiro can remove or rewrite files while we scan. Cancellation is not a missing file.
    signal?.throwIfAborted()
    return undefined
  }
}

async function metadata(dir: string, id: string, cwd: string, signal?: AbortSignal): Promise<Metadata | undefined> {
  const buffer = await readFile(path.join(dir, "session.json"), maxMetadataBytes, signal)
  if (!buffer || buffer.length > maxMetadataBytes) return undefined
  const data = parse(buffer)
  if (data?.schemaVersion !== "1.0.0" || data.id !== id) return undefined
  const created = timestamp(data.createdAt)
  const updated = timestamp(data.lastModifiedAt)
  if (created === undefined || updated === undefined) return undefined

  // Match any registered root by exact realpath, never by ancestor or prefix.
  // workspacePaths is a fallback only when rootPaths is absent or empty.
  const roots = data.rootPaths
  const paths = roots === undefined || (Array.isArray(roots) && !roots.length) ? data.workspacePaths : roots
  if (!Array.isArray(paths) || !paths.every((entry) => typeof entry === "string" && path.isAbsolute(entry)))
    return undefined
  for (const entry of paths) {
    signal?.throwIfAborted()
    if ((await canonical(entry)) !== cwd) continue
    return {
      id,
      title: typeof data.title === "string" ? data.title : undefined,
      created,
      updated,
      model: typeof data.modelId === "string" ? data.modelId : undefined,
    }
  }
}

async function* sessions({ cwd, home, signal }: Input, sessionID?: string) {
  signal?.throwIfAborted()
  if (sessionID !== undefined && !sessionName.test(sessionID)) return
  const workspace = await canonical(cwd)
  const base = await canonical(home ?? homedir())
  signal?.throwIfAborted()
  if (!workspace || !base) return
  const root = path.join(base, ".kiro", "sessions")
  // The bucket hash is only a storage key; metadata decides workspace membership.
  for (const bucket of (await directories(root)).sort()) {
    signal?.throwIfAborted()
    if (!bucketName.test(bucket)) continue
    const parent = path.join(root, bucket)
    for (const id of sessionID === undefined ? await directories(parent) : [sessionID]) {
      signal?.throwIfAborted()
      if (!sessionName.test(id)) continue
      const dir = path.join(parent, id)
      const info = await metadata(dir, id, workspace, signal)
      if (info) yield { dir, info }
    }
  }
  signal?.throwIfAborted()
}

function transcript(buffer: Buffer, signal?: AbortSignal): TranscriptItem[] {
  const truncated = buffer.length > maxTranscriptBytes
  const data = buffer.subarray(0, maxTranscriptBytes)
  const items: TranscriptItem[] = []
  const seen = new Set<string>()
  const tools = new Map<string, string>()
  let toolCount = 0
  let textCount = 0
  for (let offset = 0; offset < data.length; ) {
    signal?.throwIfAborted()
    const newline = data.indexOf(10, offset)
    if (newline < 0 && truncated) break
    const end = newline < 0 ? data.length : newline
    const start = offset
    offset = end + 1
    if (end - start > maxLineBytes) continue
    const record = parse(data.subarray(start, end))
    if (typeof record?.id !== "string" || !record.id || seen.has(record.id)) continue
    const payload = object(record.payload)
    if (!payload) continue

    const { id } = record
    const time = timestamp(record.timestamp)
    const base = time === undefined ? { id } : { id, timestamp: time }
    if (payload.type === "user" || payload.type === "assistant") {
      if (typeof payload.content !== "string" || !payload.content || textCount >= maxTextItems) continue
      items.push({ ...base, kind: payload.type === "user" ? "user" : "message", text: payload.content })
      textCount++
    } else {
      if (typeof payload.toolCallId !== "string" || !payload.toolCallId || toolCount >= maxToolItems) continue
      if (payload.type === "tool_call" && typeof payload.toolName === "string") {
        tools.set(payload.toolCallId, payload.toolName)
        items.push({ ...base, kind: "tool", title: payload.toolName })
      } else if (payload.type === "tool_result" && typeof payload.content === "string") {
        items.push({
          ...base,
          kind: "tool",
          title: tools.get(payload.toolCallId) ?? "Tool result",
          text: payload.content,
          status: payload.success === false ? "error" : "completed",
        })
      } else continue
      toolCount++
    }
    seen.add(id)
  }
  return items
}

export async function listKiroSessions(input: Input): Promise<AgentSession[]> {
  const byID = new Map<string, Metadata>()
  for await (const { info } of sessions(input)) {
    if (info.updated > (byID.get(info.id)?.updated ?? -Infinity)) byID.set(info.id, info)
  }
  return [...byID.values()]
    .sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
    .map(({ id, title, updated }) => ({ id, title, cwd: input.cwd, updated: new Date(updated).toISOString() }))
}

export async function readKiroSession(
  input: Input & { sessionID: string },
): Promise<(Metadata & { items: TranscriptItem[] }) | undefined> {
  let match: { dir: string; info: Metadata } | undefined
  for await (const candidate of sessions(input, input.sessionID)) {
    if (!match || candidate.info.updated > match.info.updated) match = candidate
  }
  if (!match) return undefined
  const buffer = await readFile(path.join(match.dir, "messages.jsonl"), maxTranscriptBytes, input.signal)
  input.signal?.throwIfAborted()
  return { ...match.info, items: buffer ? transcript(buffer, input.signal) : [] }
}

export * as KiroSessions from "./kiro-sessions"
