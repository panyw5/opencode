export type PermissionReplyState = "manual" | "auto-pending" | "responding" | "auto-failed" | "manual-failed" | "resolved"

export type PermissionReconcilerOptions = {
  changed: () => void
  timeoutMs?: number
  resolvedTtlMs?: number
}

export type PermissionReconciler = {
  state(key: string): PermissionReplyState
  finish(key: string): void
  respond(key: string, automatic: boolean, send: (signal: AbortSignal) => Promise<void>): Promise<void>
  dispose(): void
}

type Flight = {
  controller: AbortController
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

type Entry =
  | { state: "auto-pending" | "responding"; automatic: boolean; flight: Flight }
  | { state: "auto-failed" | "manual-failed" }
  | { state: "resolved"; timer: ReturnType<typeof setTimeout> }

export class PermissionReplyTimeoutError extends Error {
  constructor(key: string, ms: number) {
    super(`Permission reply ${key} timed out after ${ms}ms`)
    this.name = "PermissionReplyTimeoutError"
  }
}

export class PermissionReconcilerDisposedError extends Error {
  constructor() {
    super("Permission reconciler disposed")
    this.name = "PermissionReconcilerDisposedError"
  }
}

export class PermissionAutoRetryError extends Error {
  constructor(key: string) {
    super(`Automatic reply for ${key} already failed; manual reply required`)
    this.name = "PermissionAutoRetryError"
  }
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_RESOLVED_TTL_MS = 60_000

export function createPermissionReconciler(options: PermissionReconcilerOptions): PermissionReconciler {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const ttlMs = options.resolvedTtlMs ?? DEFAULT_RESOLVED_TTL_MS
  const entries = new Map<string, Entry>()
  let disposed = false

  const notify = () => {
    if (!disposed) options.changed()
  }

  const stopFlight = (flight: Flight) => {
    if (flight.timer !== undefined) clearTimeout(flight.timer)
    flight.timer = undefined
    flight.controller.abort()
  }

  const clear = (entry: Entry | undefined) => {
    if (!entry) return
    if (entry.state === "resolved") clearTimeout(entry.timer)
    if (entry.state === "auto-pending" || entry.state === "responding") stopFlight(entry.flight)
  }

  const markResolved = (key: string) => {
    clear(entries.get(key))
    const timer = setTimeout(() => {
      const current = entries.get(key)
      if (current?.state !== "resolved" || current.timer !== timer) return
      entries.delete(key)
      notify()
    }, ttlMs)
    entries.set(key, { state: "resolved", timer })
  }

  const current = (key: string, flight: Flight) => {
    const entry = entries.get(key)
    return (entry?.state === "auto-pending" || entry?.state === "responding") && entry.flight === flight
  }

  const fail = (key: string, flight: Flight, automatic: boolean, error: unknown) => {
    if (!current(key, flight)) return
    stopFlight(flight)
    // A failed manual denial must never re-enter automatic approval, even if
    // the user changes the directory policy while a reply is in flight.
    entries.set(key, { state: automatic ? "auto-failed" : "manual-failed" })
    flight.reject(error)
    notify()
  }

  return {
    state(key) {
      return entries.get(key)?.state ?? "manual"
    },

    finish(key) {
      if (disposed) return
      const entry = entries.get(key)
      if (entry?.state === "resolved") return
      markResolved(key)
      if (entry?.state === "auto-pending" || entry?.state === "responding") entry.flight.resolve()
      notify()
    },

    respond(key, automatic, send) {
      if (disposed) return Promise.reject(new PermissionReconcilerDisposedError())
      const entry = entries.get(key)
      if (entry?.state === "resolved") return Promise.resolve()
      if (entry?.state === "auto-pending" || entry?.state === "responding") return entry.flight.promise
      if (entry && automatic) return Promise.reject(new PermissionAutoRetryError(key))

      let resolve!: () => void
      let reject!: (error: unknown) => void
      const promise = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      // Callers that ignore the promise must not trigger unhandled-rejection noise.
      promise.catch(() => {})
      const flight: Flight = { controller: new AbortController(), promise, resolve, reject, timer: undefined }
      entries.set(key, { state: automatic ? "auto-pending" : "responding", automatic, flight })
      flight.timer = setTimeout(
        () => fail(key, flight, automatic, new PermissionReplyTimeoutError(key, timeoutMs)),
        timeoutMs,
      )
      notify()

      const run = (() => {
        try {
          return Promise.resolve(send(flight.controller.signal))
        } catch (error) {
          return Promise.reject(error)
        }
      })()
      run.then(
        () => {
          if (!current(key, flight)) return
          markResolved(key)
          flight.resolve()
          notify()
        },
        (error) => fail(key, flight, automatic, error),
      )
      return promise
    },

    dispose() {
      if (disposed) return
      disposed = true
      for (const entry of entries.values()) {
        clear(entry)
        if (entry.state === "auto-pending" || entry.state === "responding")
          entry.flight.reject(new PermissionReconcilerDisposedError())
      }
      entries.clear()
    },
  }
}
