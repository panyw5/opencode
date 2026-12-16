import { reconcile } from "solid-js/store"
import {
  clearSessionStatusTracking,
  isNewerSessionStatus,
  mergeSessionStatusRefresh,
  pendingSessionStatusIDs,
  sessionsToReconcileMessagesAfterStatusRefresh,
  sessionStatusRevisionSnapshot,
  sessionStatusValueSnapshot,
  bumpSessionStatusRevision,
  type SessionStatusRefreshReason,
} from "./session-status-refresh"
import type { SessionChildStore, SessionControllerDeps } from "./session-service-types"
import type { SessionStatus } from "./types"

export function createSessionStatusService(deps: SessionControllerDeps) {
  const inflight = new Map<string, Promise<void>>()
  const optimisticBusy = new Map<string, Map<string, number>>()

  const pendingIDs = (directory: string, key: string, store: SessionChildStore[0]) => [
    ...new Set([directory, key, store.path.directory].flatMap(pendingSessionStatusIDs)),
  ]

  const get = (directory: string, sessionID: string) => {
    if (!deps.key(directory) || !sessionID) return
    return deps.child(directory)[0].session_status[sessionID]
  }

  const all = (directory: string) => {
    if (!deps.key(directory)) return {} as Record<string, SessionStatus | undefined>
    return deps.child(directory)[0].session_status
  }

  const refresh = async (
    directory: string,
    reason: SessionStatusRefreshReason = "manual",
    options?: { strict?: boolean },
  ): Promise<void> => {
    const key = deps.key(directory)
    if (!key || deps.isolated(directory)) return
    const pending = inflight.get(key)
    if (pending) {
      if (!options?.strict && reason !== "server-connected") return pending
      const child = deps.child(directory)
      const revision = deps.revision(directory)
      await pending.catch(() => undefined)
      if (!deps.current(directory, child, revision)) return
      return refresh(directory, reason, options)
    }

    deps.pin(directory)
    const child = deps.child(directory)
    const revision = deps.revision(directory)
    const statusAtStart = sessionStatusValueSnapshot(child[0].session_status)
    const revisionsAtStart = sessionStatusRevisionSnapshot(key)
    console.debug(`[global-sync] session-status refresh directory=${directory} reason=${reason}`)
    const promise = deps
      .sdk(directory)
      .session.status()
      .then(async (response) => {
        if (inflight.get(key) !== promise || !deps.current(directory, child, revision)) return
        if (response.error) throw response.error
        const previous = { ...child[0].session_status }
        const next = mergeSessionStatusRefresh(
          child[0].session_status,
          response.data,
          child[0].message,
          pendingIDs(directory, key, child[0]),
          statusAtStart,
          revisionsAtStart,
          sessionStatusRevisionSnapshot(key),
        )
        const transcripts = sessionsToReconcileMessagesAfterStatusRefresh(previous, next, child[0].message)
        child[1]("session_status", reconcile(next))
        if (!deps.reconcileMessages) return
        await Promise.all(
          transcripts.map(async (sessionID) => {
            console.debug(
              `[global-sync] stale assistant transcript reconcile start directory=${directory} session=${sessionID}`,
            )
            try {
              await deps.reconcileMessages!(directory, sessionID)
              console.debug(
                `[global-sync] stale assistant transcript reconcile finish directory=${directory} session=${sessionID}`,
              )
            } catch (error) {
              console.debug(
                `[global-sync] stale assistant transcript reconcile failed directory=${directory} session=${sessionID} err=${error instanceof Error ? error.message : String(error)}`,
              )
            }
          }),
        )
      })
      .catch((error) => {
        console.debug(
          `[global-sync] refresh session status failed directory=${directory} reason=${reason} err=${error instanceof Error ? error.message : String(error)}`,
        )
        if (options?.strict) throw error
      })
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key)
        deps.unpin(directory)
      })
    inflight.set(key, promise)
    return promise
  }

  return {
    get,
    all,
    set(directory: string, sessionID: string, status: SessionStatus) {
      const key = deps.key(directory)
      if (!key || !sessionID) return
      const [store, setStore] = deps.child(directory)
      const current = store.session_status[sessionID]
      const execution = current?.execution
      let next = status
      if (status.execution) {
        if (!isNewerSessionStatus(current, status)) return
      } else {
        const pending = pendingIDs(directory, key, store).includes(sessionID)
        if (status.type === "idle" && pending) return
        if (execution) {
          // A failed submit can only roll back the busy state it put over this idle snapshot.
          let optimistic = optimisticBusy.get(key)
          if (status.type === "busy" && current?.type === "idle" && pending) {
            if (!optimistic) optimisticBusy.set(key, (optimistic = new Map()))
            optimistic.set(sessionID, execution.revision)
          } else if (status.type === "idle" && optimistic?.get(sessionID) === execution.revision) {
            optimistic.delete(sessionID)
          } else {
            return
          }
          next = { ...status, execution }
        }
      }
      bumpSessionStatusRevision(key, sessionID)
      setStore("session_status", sessionID, reconcile(next))
      console.debug(
        `[global-sync] status set directory=${directory} session=${sessionID} type=${next.type} revision=${next.execution?.revision ?? "legacy"}`,
      )
    },
    refresh,
    clearDirectory(directory: string) {
      const key = deps.key(directory)
      inflight.delete(key)
      optimisticBusy.delete(key)
      clearSessionStatusTracking(key)
      clearSessionStatusTracking(directory)
    },
    inspect() {
      return { inflight: inflight.size }
    },
  }
}
