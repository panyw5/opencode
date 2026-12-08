import type { Todo } from "@opencode-ai/sdk/v2/client"
import { retry } from "@opencode-ai/core/util/retry"
import { reconcile } from "solid-js/store"
import type { SessionControllerDeps } from "./session-service-types"

export function createSessionTodoService(deps: SessionControllerDeps) {
  const inflight = new Map<string, Promise<Todo[] | undefined>>()
  const revision = new Map<string, number>()
  const keyFor = (directory: string, sessionID: string) => `${deps.key(directory)}\n${sessionID}`
  const rev = (directory: string, sessionID: string) => revision.get(keyFor(directory, sessionID)) ?? 0
  const bump = (directory: string, sessionID: string) => {
    const key = keyFor(directory, sessionID)
    revision.set(key, (revision.get(key) ?? 0) + 1)
  }

  const get = (directory: string, sessionID: string) => {
    return deps.child(directory)[0].todo[sessionID]
  }

  const load = (directory: string, sessionID: string, force = false) => {
    const child = deps.child(directory)
    const existing = child[0].todo[sessionID]
    if (deps.provisional?.(directory, sessionID)) return Promise.resolve(existing)
    if (existing !== undefined && !force) return Promise.resolve(existing)

    const key = keyFor(directory, sessionID)
    const pending = inflight.get(key)
    if (pending) return pending
    const directoryRevision = deps.revision(directory)
    const eventRevision = rev(directory, sessionID)
    console.debug(`[session-todo] load-start directory=${directory} sid=${sessionID} revision=${eventRevision}`)
    const promise = retry((): Promise<{ data?: Todo[] }> => {
      // Attach to the in-flight session overview when a session open triggered
      // one; standalone todo refreshes keep the dedicated endpoint. Forced
      // refreshes only join a genuinely in-flight request.
      const attach = force ? deps.overview?.pending : deps.overview?.current
      const pending = attach?.(directory, sessionID)
      if (pending) return pending.then((overview) => ({ data: overview.todo }))
      return deps
        .sdk(directory)
        .session.todo({ sessionID })
        .then((response) => ({ data: response.data }))
    })
      .then((response) => {
        if (inflight.get(key) !== promise || !deps.current(directory, child, directoryRevision)) {
          console.debug(`[session-todo] discard directory=${directory} sid=${sessionID} reason=invalidated-request`)
          return
        }
        if (rev(directory, sessionID) !== eventRevision) return child[0].todo[sessionID]
        const list = response.data ?? []
        console.debug(`[session-todo] commit directory=${directory} sid=${sessionID} count=${list.length}`)
        child[1]("todo", sessionID, reconcile(list, { key: "id" }))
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
    set(directory: string, sessionID: string, todos: Todo[]) {
      deps.child(directory)[1]("todo", sessionID, reconcile(todos, { key: "id" }))
    },
    event: bump,
    clear(directory: string, sessionIDs: string[]) {
      for (const sessionID of sessionIDs) {
        const key = keyFor(directory, sessionID)
        const pending = inflight.get(key)
        console.debug(`[session-todo] clear directory=${directory} sid=${sessionID} pending=${!!pending}`)
        bump(directory, sessionID)
        inflight.delete(key)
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
    },
    inspect() {
      return { inflight: inflight.size, revision: revision.size }
    },
  }
}
