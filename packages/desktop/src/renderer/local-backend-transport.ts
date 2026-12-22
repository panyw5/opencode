import { createRequestFetch, LocalBackendUnavailableError, type FetchLike } from "@opencode-ai/app/services/transport"
import type { LocalBackendState } from "../preload/types"

const READY_TIMEOUT_MS = 30_000

export function createLocalBackendTransport(fetcher: FetchLike, log?: (line: string) => void) {
  let origin: string | undefined
  let state: LocalBackendState = "ready"
  let generation = new AbortController()
  let recovery: ReturnType<typeof Promise.withResolvers<void>> | undefined

  const setState = (next: LocalBackendState) => {
    if (state === next) return
    state = next
    log?.(`[local-backend] renderer transport state=${state}`)
    if (next === "restarting") {
      recovery = Promise.withResolvers<void>()
      generation.abort(new LocalBackendUnavailableError("The local backend restarted during the request"))
      return
    }
    if (next === "stopping") {
      generation.abort(new LocalBackendUnavailableError("The local backend is stopping"))
    }
    if (next === "ready") generation = new AbortController()
    recovery?.resolve()
    recovery = undefined
  }

  const waitForRecovery = async (request: Request, pending: Promise<void>) => {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(READY_TIMEOUT_MS)])
    signal.throwIfAborted()
    const cancel = Promise.withResolvers<void>()
    const abort = () => cancel.reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    try {
      await Promise.race([pending, cancel.promise])
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }

  return {
    setOrigin(url: string) {
      origin = new URL(url).origin
    },
    setState,
    fetch: createRequestFetch(async (input) => {
      const request = input as Request
      if (!origin || new URL(request.url).origin !== origin) return fetcher(request)

      if (recovery && (request.method === "GET" || request.method === "HEAD")) {
        // Fresh reads can confirm if a failed write reached the old process.
        // Never repeat a write or defer a new one across a restart.
        await waitForRecovery(request, recovery.promise)
      }
      if (state !== "ready") throw new LocalBackendUnavailableError("The local backend is unavailable")
      const backendSignal = generation.signal
      const signal = AbortSignal.any([request.signal, backendSignal])
      signal.throwIfAborted()
      try {
        return await fetcher(new Request(request, { signal }))
      } catch (error) {
        if (!request.signal.aborted) backendSignal.throwIfAborted()
        throw error
      }
    }, log),
  }
}
