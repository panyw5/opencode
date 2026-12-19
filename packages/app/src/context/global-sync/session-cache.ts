import type {
  SnapshotFileDiff as FileDiff,
  Message,
  Part,
  PermissionRequest,
  QuestionRequest,
  SessionStatus,
  Todo,
} from "@opencode-ai/sdk/v2/client"
import { unwrap } from "solid-js/store"
import type { SessionHistoryMeta } from "./types"

export const SESSION_CACHE_LIMIT = 8
const extraSessions = 2
const extraSessionBytes = 4 * 1024 * 1024

type SessionCache = {
  session_status: Record<string, SessionStatus | undefined>
  session_diff: Record<string, FileDiff[] | undefined>
  todo: Record<string, Todo[] | undefined>
  message: Record<string, Message[] | undefined>
  part: Record<string, Part[] | undefined>
  permission: Record<string, PermissionRequest[] | undefined>
  question: Record<string, QuestionRequest[] | undefined>
  session_history?: Record<string, SessionHistoryMeta>
}

type CoolableSessionCache = Pick<SessionCache, "message" | "part" | "session_diff" | "todo" | "session_history">

// Estimate only eviction candidates, never stringify a history or encode a data URL.
// Bound the work even for deeply nested tool metadata. The store contains JSON data.
function fitsExtraSlot(store: CoolableSessionCache, id: string) {
  const messages = store.message[id]
  if (!messages || messages.length > 100) return false
  let bytes = extraSessionBytes
  let remaining = 32_000
  function fits(value: unknown, depth = 0): boolean {
    if (--remaining < 0 || depth > 20) return false
    bytes -= typeof value === "string" ? 24 + value.length * 2 : 16
    if (bytes < 0) return false
    if (!value || typeof value !== "object") return true
    if (Array.isArray(value)) {
      for (const item of value) if (!fits(item, depth + 1)) return false
      return true
    }
    for (const key in value) {
      if (!fits(Reflect.get(value, key), depth + 1)) return false
    }
    return true
  }
  for (const message of messages) {
    if (!fits(message) || !fits(store.part[message.id])) return false
  }
  return fits(store.session_diff[id]) && fits(store.todo[id])
}

export function canCoolSessionCache(store: SessionCache, sessionID: string) {
  const status = store.session_status[sessionID]
  if (status && status.type !== "idle") return false
  if ((store.permission[sessionID]?.length ?? 0) > 0) return false
  if ((store.question[sessionID]?.length ?? 0) > 0) return false

  const last = store.message[sessionID]?.at(-1)
  if (last?.role === "assistant" && typeof last.time.completed !== "number") return false
  return true
}

/** Drop heavy history while retaining metadata, status, and pending requests. */
export function coolSessionCaches(store: CoolableSessionCache, sessionIDs: Iterable<string>) {
  const stale = new Set(Array.from(sessionIDs).filter(Boolean))
  if (stale.size === 0) return

  for (const key of Object.keys(store.part)) {
    const parts = store.part[key]
    if (!parts?.some((part) => stale.has(part?.sessionID ?? ""))) continue
    delete store.part[key]
  }

  for (const sessionID of stale) {
    delete store.message[sessionID]
    delete store.todo[sessionID]
    delete store.session_diff[sessionID]
    delete store.session_history?.[sessionID]
  }
}

export function dropSessionCaches(store: SessionCache, sessionIDs: Iterable<string>) {
  const stale = new Set(Array.from(sessionIDs).filter(Boolean))
  if (stale.size === 0) return

  for (const key of Object.keys(store.part)) {
    const parts = store.part[key]
    if (!parts?.some((part) => stale.has(part?.sessionID ?? ""))) continue
    delete store.part[key]
  }

  for (const sessionID of stale) {
    delete store.message[sessionID]
    delete store.todo[sessionID]
    delete store.session_diff[sessionID]
    delete store.session_status[sessionID]
    delete store.permission[sessionID]
    delete store.question[sessionID]
    delete store.session_history?.[sessionID]
  }
}

export function pickSessionCacheEvictions(input: {
  seen: Set<string>
  keep: string
  limit: number
  preserve?: Iterable<string>
  overflowStore?: () => CoolableSessionCache
}) {
  const stale: string[] = []
  const keep = new Set([input.keep, ...Array.from(input.preserve ?? [])])
  if (input.seen.has(input.keep)) input.seen.delete(input.keep)
  input.seen.add(input.keep)
  const excess = input.seen.size - input.limit
  if (excess <= 0) return stale
  // Read the raw Solid store once so an LRU touch doesn't subscribe to streaming parts.
  const store = input.overflowStore && unwrap(input.overflowStore())
  let retained = 0
  for (const id of input.seen) {
    if (stale.length + retained >= excess) break
    if (keep.has(id)) continue
    if (store && excess - stale.length <= extraSessions && fitsExtraSlot(store, id)) {
      retained++
      continue
    }
    stale.push(id)
  }
  if (store) console.debug(`[session-cache] overflow=${excess} retained=${retained} evicted=${stale.length}`)
  for (const id of stale) {
    input.seen.delete(id)
  }
  return stale
}
