export type StopAttempt = {
  mode: "full" | "pause"
  startedAt: number
  controller: AbortController
  promise: Promise<void>
  superseded: boolean
}

// A stop waits for the sends already started on this connection, never for a
// later send which is itself waiting for the stop.
export function createSessionTransport() {
  const dispatches = new Set<Promise<boolean>>()
  const waiting = new Set<{ abort: AbortController; cleanup: VoidFunction }>()
  return {
    stop: undefined as StopAttempt | undefined,
    waiting,
    drain: () => Promise.allSettled([...dispatches]),
    track(dispatch: Promise<boolean>) {
      dispatches.add(dispatch)
      return dispatch.finally(() => dispatches.delete(dispatch))
    },
  }
}
