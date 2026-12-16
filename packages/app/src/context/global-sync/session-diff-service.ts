import type { SnapshotFileDiff as FileDiff } from "@opencode-ai/sdk/v2"
import { retry } from "@opencode-ai/core/util/retry"
import { reconcile } from "solid-js/store"
import type { SessionControllerDeps } from "./session-service-types"

export function createSessionDiffService(deps: SessionControllerDeps) {
  const inflight = new Map<string, Promise<FileDiff[] | undefined>>()
  const revision = new Map<string, number>()
  const loadedAt = new Map<string, number>()
  const keyFor = (directory: string, sessionID: string) => `${deps.key(directory)}\n${sessionID}`
  const rev = (directory: string, sessionID: string) => revision.get(keyFor(directory, sessionID)) ?? 0
  const bump = (directory: string, sessionID: string) => {
    const key = keyFor(directory, sessionID)
    revision.set(key, (revision.get(key) ?? 0) + 1)
  }

  const get = (directory: string, sessionID: string) => {
    return deps.child(directory)[0].session_diff[sessionID]
  }

  const load = (directory: string, sessionID: string, force = false) => {
    const child = deps.child(directory)
    const existing = child[0].session_diff[sessionID]
    if (deps.provisional?.(directory, sessionID)) return Promise.resolve(existing)
    if (existing !== undefined && !force) return Promise.resolve(existing)
    const key = keyFor(directory, sessionID)
    const pending = inflight.get(key)
    if (pending) return pending
    const directoryRevision = deps.revision(directory)
    const eventRevision = rev(directory, sessionID)
    console.debug(`[session-diff] load-start directory=${directory} sid=${sessionID} revision=${eventRevision}`)
    const promise = retry(() => deps.sdk(directory).session.diff({ sessionID }))
      .then((response) => {
        if (inflight.get(key) !== promise || !deps.current(directory, child, directoryRevision)) {
          console.debug(`[session-diff] discard directory=${directory} sid=${sessionID} reason=invalidated-request`)
          return
        }
        if (rev(directory, sessionID) !== eventRevision) return child[0].session_diff[sessionID]
        const list = response.data ?? []
        console.debug(`[session-diff] commit directory=${directory} sid=${sessionID} count=${list.length}`)
        child[1]("session_diff", sessionID, reconcile(list, { key: "file" }))
        loadedAt.set(keyFor(directory, sessionID), Date.now())
        return list
      })
      .finally(() => {
        const current = inflight.get(key)
        if (current && current !== promise) return
        if (current === promise) inflight.delete(key)
        if (!inflight.has(key)) revision.delete(key)
      })
    inflight.set(key, promise)
    return promise
  }

  return {
    get,
    ensure(directory: string, sessionID: string) {
      return load(directory, sessionID)
    },
    refresh(directory: string, sessionID: string) {
      return load(directory, sessionID, true)
    },
    loadedAt(directory: string, sessionID: string) {
      return loadedAt.get(keyFor(directory, sessionID))
    },
    event: bump,
    clear(directory: string, sessionIDs: string[]) {
      for (const sessionID of sessionIDs) {
        const key = keyFor(directory, sessionID)
        const pending = inflight.get(key)
        console.debug(`[session-diff] clear directory=${directory} sid=${sessionID} pending=${!!pending}`)
        bump(directory, sessionID)
        inflight.delete(key)
        loadedAt.delete(key)
        if (!pending) revision.delete(key)
      }
    },
    clearDirectory(directory: string) {
      const prefix = `${deps.key(directory)}\n`
      for (const key of inflight.keys()) {
        if (key.startsWith(prefix)) inflight.delete(key)
      }
      for (const key of revision.keys()) {
        if (key.startsWith(prefix)) revision.delete(key)
      }
      for (const key of loadedAt.keys()) {
        if (key.startsWith(prefix)) loadedAt.delete(key)
      }
    },
    inspect() {
      return { inflight: inflight.size, revision: revision.size }
    },
  }
}
