import { batch } from "solid-js"
import { produce, reconcile, type SetStoreFunction, type Store } from "solid-js/store"
import type { OpencodeClient, PermissionRequest, QuestionRequest } from "@opencode-ai/sdk/v2/client"
import type { State } from "./types"
import { cmp } from "./utils"

export type InteractionKind = "permission" | "question"
type Request = PermissionRequest | QuestionRequest
type Grouped<T extends Request> = Record<string, T[] | undefined>
type Child = [Store<State>, SetStoreFunction<State>]
type Event = { type: string; properties?: unknown }

export function interactionID(item: Pick<Request, "sessionID" | "id">) {
  return JSON.stringify([item.sessionID, item.id])
}

function index<T extends Request>(grouped: Grouped<T>) {
  return new Map(Object.values(grouped).flatMap((items) => (items ?? []).map((item) => [interactionID(item), item] as const)))
}

export function mergeInteractionSnapshot<T extends Request>(
  base: Set<string>,
  current: Grouped<T>,
  remote: T[],
  touched = new Set<string>(),
  finished = new Set<string>(),
) {
  const currentByID = index(current)
  const next = new Map(remote.filter((item) => item?.id && item.sessionID).map((item) => [interactionID(item), item]))
  for (const [id, item] of currentByID) {
    if (!base.has(id) || touched.has(id)) next.set(id, item)
  }
  for (const id of base) {
    if (!currentByID.has(id)) next.delete(id)
    // List only returns pending requests. An untouched omission completes a known request.
    else if (!touched.has(id) && !next.has(id)) finished.add(id)
  }
  const grouped: Record<string, T[]> = Object.create(null)
  for (const item of [...next.values()].sort((a, b) => cmp(a.id, b.id))) {
    if (finished.has(interactionID(item))) continue
    const items = (grouped[item.sessionID] ??= [])
    items.push(item)
  }
  return grouped
}

function write(child: Child, kind: InteractionKind, sessionID: string, requests: Request[] | undefined) {
  const [, setStore] = child
  if (!requests) {
    setStore(
      kind,
      produce((draft) => {
        delete draft[sessionID]
      }),
    )
    return
  }
  // Each caller reads from, or receives a payload for, the same kind it writes.
  if (kind === "permission") setStore(kind, sessionID, reconcile(requests as PermissionRequest[], { key: "id" }))
  else setStore(kind, sessionID, reconcile(requests as QuestionRequest[], { key: "id" }))
}

type Ledger = { finished: Set<string>; touched?: Set<string> }
// Bound replay protection per directory. Requests completed during an active
// snapshot are also fenced by its base/current comparison.
class FinishedRequests extends Set<string> {
  override add(key: string) {
    if (this.size >= 4096 && !this.has(key)) {
      const oldest = this.values().next().value
      if (oldest !== undefined) this.delete(oldest)
    }
    return super.add(key)
  }
}
export type InteractionScope = Record<InteractionKind, Ledger>

export function finishInteraction(
  child: Child | undefined,
  scope: InteractionScope | undefined,
  kind: InteractionKind,
  sessionID: string,
  requestID: string,
) {
  scope?.[kind].finished.add(interactionID({ sessionID, id: requestID }))
  const requests = child?.[0][kind][sessionID]
  console.debug(`[interaction-sync] finish kind=${kind} session=${sessionID} request=${requestID} tracked=${!!scope}`)
  if (!child || !requests?.some((item) => item.id === requestID)) return
  const remaining = requests.filter((item) => item.id !== requestID)
  write(child, kind, sessionID, remaining.length ? remaining : undefined)
}

function terminalKind(type: string): InteractionKind | undefined {
  if (type === "permission.replied" || type === "permission.rejected") return "permission"
  if (type === "question.replied" || type === "question.rejected") return "question"
}

export function applyInteractionEvent(event: Event, child?: Child, getScope?: () => InteractionScope | undefined) {
  const terminal = terminalKind(event.type)
  if (terminal) {
    const scope = getScope?.()
    if (getScope ? !scope : !child) return true
    const { sessionID, requestID } = event.properties as { sessionID: string; requestID: string }
    finishInteraction(child, scope, terminal, sessionID, requestID)
    return true
  }
  const kind =
    event.type === "permission.asked"
      ? "permission"
      : event.type === "question.asked" || event.type === "question.updated"
        ? "question"
        : undefined
  if (!kind) return false
  if (!child) return true
  const scope = getScope?.()
  if (getScope && !scope) return true
  const request = event.properties as Request
  const ledger = scope?.[kind]
  const id = interactionID(request)
  const finished = ledger?.finished.has(id)
  console.debug(
    `[interaction-sync] event type=${event.type} session=${request.sessionID} request=${request.id} finished=${!!finished}`,
  )
  if (finished) return true
  ledger?.touched?.add(id)
  const requests = child[0][kind][request.sessionID] ?? []
  const next = [...requests.filter((item) => item.id !== request.id), request].sort((a, b) => cmp(a.id, b.id))
  write(child, kind, request.sessionID, next)
  return true
}

type Refresh = {
  directory: string
  child: Child
  valid: () => boolean
  sdk: () => OpencodeClient
}

export function createInteractionSync() {
  // Keep terminal IDs across child eviction so replay also stays fenced on reopen.
  const scopes = new Map<string, { backend: string; scope: InteractionScope }>()
  const pending = new Map<
    string,
    { promise: Promise<void>; abort: AbortController; valid: () => boolean; started: boolean }
  >()
  const queue: Array<() => void> = []
  let active = 0

  function drain() {
    // Each directory uses at most two HTTP connections.
    while (active < 2 && queue.length) queue.shift()!()
  }

  function scope(directory: string, backend: string) {
    const previous = scopes.get(directory)
    if (previous?.backend === backend) return previous.scope
    const next: InteractionScope = { permission: { finished: new FinishedRequests() }, question: { finished: new FinishedRequests() } }
    scopes.set(directory, { backend, scope: next })
    return next
  }

  function cancel(directory: string) {
    const request = pending.get(directory)
    if (!request) return
    pending.delete(directory)
    console.debug(`[interaction-sync] cancel directory=${directory} started=${request.started}`)
    request.abort.abort()
  }

  function refresh(input: Refresh, ledger: InteractionScope, recover = false): Promise<void> {
    const { directory, child } = input
    const previous = pending.get(directory)
    if (previous?.valid() && (!recover || !previous.started)) return previous.promise
    cancel(directory)
    const abort = new AbortController()
    const valid = () => !abort.signal.aborted && input.valid()

    async function list(kind: InteractionKind, sdk: OpencodeClient) {
      const base = new Set(index<Request>(child[0][kind]).keys())
      const touched = new Set<string>()
      const state = ledger[kind]
      state.touched = touched
      console.debug(`[interaction-sync] list start directory=${directory} kind=${kind} pending=${base.size}`)
      try {
        const { data } = await sdk[kind].list(undefined, { signal: abort.signal })
        if (!valid()) {
          console.debug(`[interaction-sync] list discarded directory=${directory} kind=${kind}`)
          return
        }
        if (!data) throw new Error(`Missing ${kind} list response`)
        const grouped = mergeInteractionSnapshot<Request>(base, child[0][kind], data, touched, state.finished)
        batch(() => {
          const sessions = new Set([...Object.keys(child[0][kind]), ...Object.keys(grouped)])
          for (const sessionID of sessions) write(child, kind, sessionID, grouped[sessionID] ?? [])
        })
        console.debug(
          `[interaction-sync] list applied directory=${directory} kind=${kind} remote=${data.length} changed=${touched.size}`,
        )
      } finally {
        if (state.touched === touched) state.touched = undefined
      }
    }

    let started = false
    const promise = new Promise<void>((resolve, reject) => {
      queue.push(() => {
        if (!valid()) return resolve()
        started = true
        active++
        const timeoutError = new Error(`Interaction list timed out for ${directory}`)
        const timeout = setTimeout(() => abort.abort(timeoutError), 15_000)
        void Promise.resolve()
          .then(async () => {
            if (!valid()) return
            const sdk = input.sdk()
            const results = await Promise.allSettled([list("permission", sdk), list("question", sdk)])
            if (!input.valid()) return
            if (abort.signal.reason === timeoutError) throw timeoutError
            if (abort.signal.aborted) return
            const failure = results.find((result) => result.status === "rejected")
            if (failure) throw failure.reason
          })
          .then(resolve, reject)
          .finally(() => {
            clearTimeout(timeout)
            active--
            drain()
          })
      })
    }).finally(() => {
      if (pending.get(directory)?.promise === promise) pending.delete(directory)
    })
    pending.set(directory, {
      promise,
      abort,
      valid,
      get started() {
        return started
      },
    })
    drain()
    return promise
  }

  function dispose() {
    for (const directory of pending.keys()) cancel(directory)
    scopes.clear()
  }

  return { scope, refresh, cancel, dispose }
}
