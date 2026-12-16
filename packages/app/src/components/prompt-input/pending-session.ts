import type { Part, UserMessage } from "@opencode-ai/sdk/v2"
import { untrack } from "solid-js"
import { createStore } from "solid-js/store"

export type SessionCreationTarget = { directory: string; cwd?: string }
export type SessionCreationInput = Readonly<{
  channel?: Readonly<{ kind: "acp" | "cli"; advisor: string; model?: string; mode?: string }>
  projectTask?: Readonly<{ taskID: string; inject: boolean }>
  target: Readonly<SessionCreationTarget> | Readonly<{ newWorktreeAt: string }>
}>

export type PendingSessionSubmission = {
  key: string
  directory: string
  draftID?: string
  creation: SessionCreationInput
  resolvedTarget?: SessionCreationTarget
  message: UserMessage
  parts: Part[]
  phase: "preparing" | "sending" | "failed"
  sessionID?: string
  sessionDirectory?: string
  // True once the backend acknowledged the session (create returned real info).
  // A failed entry without it means the session only exists as a local
  // provisional record and "edit" must go back to a draft, not the session
  // composer.
  created?: boolean
  error?: string
  retry: () => void
  edit: () => void
}

const [entries, setEntries] = createStore<Record<string, PendingSessionSubmission | undefined>>({})
// Shell submits on a draft never create an entry, yet still await session
// creation before clearing the input; this set covers that window.
const inFlight = new Set<string>()

export const pendingSessionKey = (server: string, directory: string, draftID?: string) =>
  JSON.stringify([server, directory, draftID])

export const pendingSessionSubmissions = {
  entries,
  /** Single new-session submit guard: an existing entry or an in-flight submit blocks the key. */
  claim(key: string): { ok: true } | { ok: false; entry?: PendingSessionSubmission } {
    const entry = entries[key]
    if (entry) return { ok: false, entry }
    if (inFlight.has(key)) return { ok: false }
    inFlight.add(key)
    return { ok: true }
  },
  release(key: string) {
    inFlight.delete(key)
  },
  provisional(server: string, directory: string, sessionID: string) {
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
    setEntries(key, { phase: entries[key]?.created ? "sending" : "preparing", error: undefined })
    return true
  },
  resolveTarget(key: string, target: SessionCreationTarget) {
    if (!entries[key]) return
    console.debug(`[new-session-submit] target resolved key=${key} directory=${target.directory}`)
    setEntries(key, "resolvedTarget", target)
  },
  send(key: string) {
    if (!entries[key]) return
    console.debug(`[new-session-submit] send key=${key}`)
    setEntries(key, { phase: "sending" })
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
    console.debug(`[new-session-submit] finish key=${key}`)
    setEntries(key, undefined)
  },
}
