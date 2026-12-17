type ShellScope = {
  sessionID: string
  sdk: { url: string; directory: string }
  platform: unknown
  auth?: { url?: string; username?: string; password?: string }
}

/**
 * Connection objects are rebuilt when the server list updates. Treat scopes
 * with the same session, server, directory and credentials as one scope so the
 * list request is not canceled and re-sent for the same session.
 */
export function sameBackgroundShellScope(a: ShellScope | undefined, b: ShellScope | undefined) {
  if (a === b) return true
  if (!a || !b) return false
  const same =
    a.sessionID === b.sessionID &&
    a.sdk.url === b.sdk.url &&
    a.sdk.directory === b.sdk.directory &&
    a.platform === b.platform &&
    a.auth?.url === b.auth?.url &&
    a.auth?.username === b.auth?.username &&
    a.auth?.password === b.auth?.password
  if (!same) console.debug(`[background-shell] scope changed session=${a.sessionID}->${b.sessionID}`)
  return same
}

type RefreshReason = "visible" | "focus" | "poll" | "event" | "manual" | "stop"

export function createBackgroundShellRefresh<T>(options: {
  kind: "list" | "detail"
  load: (signal: AbortSignal) => Promise<T>
  apply: (value: T) => void
  onLoading: (loading: boolean) => void
  onError?: (error: unknown) => void
}) {
  let pending: AbortController | undefined

  const cancel = () => {
    pending?.abort()
    pending = undefined
    options.onLoading(false)
  }

  const refresh = async (reason: RefreshReason, { replace = false, quiet = false } = {}) => {
    if (pending && !replace) return
    pending?.abort()
    const request = new AbortController()
    const timeout = setTimeout(() => request.abort(), 10_000)
    pending = request
    options.onLoading(!quiet)
    if (reason !== "poll") console.debug(`[background-shell] ${options.kind} refresh started (${reason})`)
    try {
      const value = await options.load(request.signal)
      request.signal.throwIfAborted()
      if (pending !== request) return
      options.apply(value)
      if (reason !== "poll") console.debug(`[background-shell] ${options.kind} refresh succeeded (${reason})`)
    } catch (error) {
      if (pending !== request) return
      console.debug(`[background-shell] ${options.kind} refresh failed (${reason})`)
      options.onError?.(error)
    } finally {
      clearTimeout(timeout)
      if (pending === request) {
        pending = undefined
        options.onLoading(false)
      }
    }
  }

  return { refresh, cancel }
}

// The caller owns this watcher only while its session panel is visible.
export function watchBackgroundShellRefresh(options: {
  interval: number
  refresh: (reason: "visible" | "focus" | "poll") => void
  cancel: () => void
}) {
  let timer: number | undefined
  const pause = () => {
    window.clearInterval(timer)
    timer = undefined
    options.cancel()
  }
  const visibility = () => {
    if (document.hidden) {
      pause()
      return
    }
    if (timer !== undefined) return
    options.refresh("visible")
    timer = window.setInterval(() => {
      if (!document.hidden) options.refresh("poll")
    }, options.interval)
  }
  const focus = () => {
    if (!document.hidden) options.refresh("focus")
  }

  document.addEventListener("visibilitychange", visibility)
  window.addEventListener("focus", focus)
  visibility()
  return () => {
    document.removeEventListener("visibilitychange", visibility)
    window.removeEventListener("focus", focus)
    pause()
  }
}
