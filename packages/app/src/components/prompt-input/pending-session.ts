import type { Part, UserMessage } from "@opencode-ai/sdk/v2"
import { untrack } from "solid-js"
import { createStore } from "solid-js/store"

export type SessionCreationTarget = { directory: string; cwd?: string }
export type SessionCreationInput = Readonly<{
  channel?: Readonly<{ kind: "acp" | "cli"; advisor: string; profileID?: string; model?: string; mode?: string }>
  projectTask?: Readonly<{ taskID: string; inject: boolean }>
  target: Readonly<SessionCreationTarget> | Readonly<{ newWorktreeAt: string }>
}>

export type PendingSessionPhase = "creating-worktree" | "creating" | "sending" | "failed"

export type PendingSessionSubmission = {
  key: string
  directory: string
  draftID?: string
  creation: SessionCreationInput
  resolvedTarget?: SessionCreationTarget
  message: UserMessage
  parts: Part[]
  /**
   * Client-owned progress of the first message. After `finish` the server's
   * session status takes over (starting → waiting → reply).
   */
  phase: PendingSessionPhase
  /** Minted on submit and unchanged afterwards; unset only while a new worktree is created. */
  sessionID?: string
  sessionDirectory?: string
  // True once the backend acknowledged the session (create returned real info).
  // Until then the session exists only as the optimistic message: no server
  // request may target it, and "edit" goes back to a draft.
  created?: boolean
  error?: string
  retry: () => void
  edit: () => void
  interrupted?: () => void
  release?: VoidFunction
}

const [entries, setEntries] = createStore<Record<string, PendingSessionSubmission | undefined>>({})
// Shell submits on a draft never create an entry, yet still await session
// creation before clearing the input; this set covers that window.
const inFlight = new Map<string, () => boolean>()

export const pendingSessionKey = (server: string, directory: string, draftID?: string) =>
  JSON.stringify([server, directory, draftID])

export const pendingSessionSubmissions = {
  entries,
  /** Single new-session submit guard: an existing entry or an in-flight submit blocks the key. */
  claim(key: string, connected = () => true): { ok: true } | { ok: false; entry?: PendingSessionSubmission } {
    const entry = entries[key]
    if (entry) return { ok: false, entry }
    if (inFlight.has(key)) return { ok: false }
    inFlight.set(key, connected)
    return { ok: true }
  },
  release(key: string, connected?: () => boolean) {
    if (!connected || inFlight.get(key) === connected) inFlight.delete(key)
  },
  invalidate(server: string) {
    // Backend replacement invalidates requests even if the endpoint stayed the same.
    const prefix = `[${JSON.stringify(server)},`
    for (const key of inFlight.keys()) if (key.startsWith(prefix)) inFlight.delete(key)
    for (const [key, entry] of Object.entries(entries)) {
      if (!entry || !key.startsWith(prefix)) continue
      setEntries(key, undefined)
      entry.interrupted?.()
      entry.release?.()
    }
  },
  /** True while a client-minted session is not yet created on the server; callers skip server requests for it. */
  creating(server: string, directory: string, sessionID: string) {
    return untrack(() => {
      for (const key in entries) {
        const entry = entries[key]
        if (
          entry?.sessionID === sessionID &&
          entry.sessionDirectory === directory &&
          !entry.created &&
          key === pendingSessionKey(server, entry.directory, entry.draftID)
        ) {
          return true
        }
      }
      return false
    })
  },
  /** Reactive client phase for a first message, shown under it until the server's status takes over. */
  phaseOf(server: string, sessionID: string, messageID: string) {
    for (const key in entries) {
      const entry = entries[key]
      if (!entry || entry.message.id !== messageID || entry.sessionID !== sessionID) continue
      if (key !== pendingSessionKey(server, entry.directory, entry.draftID)) continue
      return entry.phase === "failed" ? undefined : entry.phase
    }
    return undefined
  },
  get(server: string, directory: string, route: { id?: string; draftID?: string }) {
    if (!route.id) return entries[pendingSessionKey(server, directory, route.draftID)]
    return Object.values(entries).find((entry) => {
      if (!entry || entry.key !== pendingSessionKey(server, entry.directory, entry.draftID)) return false
      return entry.sessionID === route.id && entry.sessionDirectory === directory
    })
  },
  /** Callers must hold `claim(key)`, which already rejects an existing entry. */
  begin(entry: PendingSessionSubmission) {
    console.debug(`[new-session-submit] begin key=${entry.key} message=${entry.message.id}`)
    setEntries(entry.key, entry)
  },
  retry(key: string) {
    if (entries[key]?.phase !== "failed") return false
    console.debug(`[new-session-submit] retry key=${key}`)
    const entry = entries[key]
    const phase = entry?.created ? "sending" : entry && !entry.sessionID ? "creating-worktree" : "creating"
    setEntries(key, { phase, error: undefined })
    return true
  },
  resolveTarget(key: string, target: SessionCreationTarget) {
    if (!entries[key]) return
    console.debug(`[new-session-submit] target resolved key=${key} directory=${target.directory}`)
    setEntries(key, { resolvedTarget: target, phase: "creating" })
  },
  /** Session minted for a new worktree once its directory is known. */
  assign(key: string, directory: string, sessionID: string) {
    if (!entries[key]) return
    console.debug(`[new-session-submit] assign key=${key} session=${sessionID} directory=${directory}`)
    setEntries(key, { sessionID, sessionDirectory: directory })
  },
  promote(key: string, directory: string, sessionID: string) {
    if (!entries[key]) return
    console.debug(`[new-session-submit] promote key=${key} session=${sessionID} directory=${directory}`)
    setEntries(key, { sessionID, sessionDirectory: directory, phase: "sending", created: true, error: undefined })
  },
  fail(key: string, error: string) {
    if (!entries[key]) return
    console.warn(`[new-session-submit] failed key=${key} error=${error}`)
    setEntries(key, { phase: "failed", error })
  },
  finish(key: string) {
    if (!entries[key]) return
    entries[key].release?.()
    console.debug(`[new-session-submit] finish key=${key}`)
    setEntries(key, undefined)
  },
}
