import { describe, expect, mock, spyOn, test } from "bun:test"
import { listBackgroundShells, type BackgroundShellInfo } from "../background-shell-api"
import {
  createBackgroundShellRefresh,
  sameBackgroundShellScope,
  watchBackgroundShellRefresh,
} from "./background-shell-refresh"

function shell(id: string, sessionID: string, status: BackgroundShellInfo["status"] = "running"): BackgroundShellInfo {
  return { id, sessionID, status, command: "example", cwd: "/example", background: true, startedAt: 1 }
}

function refreshHarness(kind: "list" | "detail") {
  type Snapshot = BackgroundShellInfo | BackgroundShellInfo[]
  const requests: { signal: AbortSignal; resolve: (value: Snapshot) => void; reject: (error: Error) => void }[] = []
  const apply = mock((_value: Snapshot) => {})
  const onLoading = mock((_loading: boolean) => {})
  const onError = mock((_error: unknown) => {})
  const controller = createBackgroundShellRefresh<Snapshot>({
    kind,
    load: (signal) => new Promise((resolve, reject) => requests.push({ signal, resolve, reject })),
    apply,
    onLoading,
    onError,
  })
  return { ...controller, requests, apply, onLoading, onError }
}

describe("background Shell refresh", () => {
  test("ignores an old list response after a newer event refresh", async () => {
    const list = refreshHarness("list")
    const original = list.refresh("visible")
    const updated = list.refresh("event", { replace: true })
    const completed = shell("job", "session", "completed")
    expect(list.requests[0].signal.aborted).toBe(true)

    list.requests[1].resolve([completed])
    await updated
    list.requests[0].resolve([shell("job", "session")])
    await original

    expect(list.apply.mock.calls).toEqual([[[completed]]])
    expect(list.onError).not.toHaveBeenCalled()
  })

  test("retains the last successful list on failure and retries without overlapping polls", async () => {
    const list = refreshHarness("list")
    const row = shell("job", "session")
    const initial = list.refresh("visible")
    list.requests[0].resolve([row])
    await initial

    const failed = list.refresh("poll")
    await list.refresh("poll")
    expect(list.requests).toHaveLength(2)
    list.requests[1].reject(new Error("temporary failure"))
    await failed
    expect(list.apply.mock.calls).toEqual([[[row]]])
    expect(list.onLoading.mock.calls.at(-1)).toEqual([false])

    const retry = list.refresh("poll")
    list.requests[2].resolve([])
    await retry
    expect(list.apply.mock.calls).toEqual([[[row]], [[]]])
  })

  test("ignores a canceled session's list and detail after switching sessions", async () => {
    const previousList = refreshHarness("list")
    const previousDetail = refreshHarness("detail")
    const nextList = refreshHarness("list")
    const list = previousList.refresh("visible")
    const detail = previousDetail.refresh("poll")
    previousList.cancel()
    previousDetail.cancel()

    const next = nextList.refresh("visible")
    const current = shell("current", "next")
    nextList.requests[0].resolve([current])
    previousList.requests[0].resolve([shell("old", "previous")])
    previousDetail.requests[0].reject(new Error("late failure"))
    await Promise.all([next, list, detail])

    expect(previousList.apply).not.toHaveBeenCalled()
    expect(previousDetail.onError).not.toHaveBeenCalled()
    expect(nextList.apply.mock.calls).toEqual([[[current]]])
  })

  test("ignores a pre-stop output response after refreshing the dialog", async () => {
    const detail = refreshHarness("detail")
    const poll = detail.refresh("poll")
    detail.cancel()
    const stop = detail.refresh("stop")
    const stopped = shell("job", "session", "stopped")
    detail.requests[1].resolve(stopped)
    await stop
    detail.requests[0].resolve(shell("job", "session"))
    await poll
    expect(detail.apply.mock.calls).toEqual([[stopped]])
  })

  test("polls a visible session without events, refreshes on focus, and stops when hidden or detached", () => {
    let hidden = false
    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden")
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden })
    const intervals = new Map<number, () => void>()
    let nextInterval = 0
    const clock: Window = window
    const set = spyOn(clock, "setInterval").mockImplementation((callback) => {
      if (typeof callback !== "function") throw new Error("Expected an interval callback")
      const id = ++nextInterval
      intervals.set(id, () => callback())
      return id
    })
    const clear = spyOn(clock, "clearInterval").mockImplementation((id) => {
      if (id !== undefined) intervals.delete(id)
    })
    const refresh = mock((_reason: string) => {})
    const cancel = mock(() => {})
    const unwatch = watchBackgroundShellRefresh({ interval: 15_000, refresh, cancel })
    try {
      expect(refresh.mock.calls).toEqual([["visible"]])
      expect(set.mock.calls[0][1]).toBe(15_000)
      for (const tick of intervals.values()) tick()
      window.dispatchEvent(new Event("focus"))
      expect(refresh.mock.calls).toEqual([["visible"], ["poll"], ["focus"]])

      hidden = true
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
      expect(intervals.size).toBe(0)
      expect(refresh).toHaveBeenCalledTimes(3)
      expect(cancel).toHaveBeenCalledTimes(1)

      hidden = false
      document.dispatchEvent(new Event("visibilitychange"))
      expect(refresh.mock.calls.at(-1)).toEqual(["visible"])
      expect(intervals.size).toBe(1)
      unwatch()
      window.dispatchEvent(new Event("focus"))
      document.dispatchEvent(new Event("visibilitychange"))
      expect(intervals.size).toBe(0)
      expect(refresh).toHaveBeenCalledTimes(4)
    } finally {
      unwatch()
      set.mockRestore()
      clear.mockRestore()
      if (originalHidden) Object.defineProperty(document, "hidden", originalHidden)
      else Reflect.deleteProperty(document, "hidden")
    }
  })

  test("requests a fresh snapshot for the captured server, directory and session only", async () => {
    const current = shell("current", "session")
    const other = shell("other", "another-session")
    const controller = new AbortController()
    const fetcher = mock(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json([current, other]))

    const entries = await listBackgroundShells({
      sdk: { url: "http://localhost:4096", directory: "/example path" },
      platform: { fetch: fetcher },
      sessionID: current.sessionID,
      signal: controller.signal,
    })

    const [url, init] = fetcher.mock.calls[0]
    const request = new URL(String(url))
    expect(request.origin).toBe("http://localhost:4096")
    expect(request.pathname).toBe("/background-shell")
    expect(request.searchParams.get("directory")).toBe("/example path")
    expect(request.searchParams.get("sessionID")).toBe("session")
    expect(init?.cache).toBe("no-store")
    expect(init?.signal).toBe(controller.signal)
    expect(entries).toEqual([current])
  })

  test("treats rebuilt connection objects for the same session as the same scope", () => {
    const platform = {}
    const scopeOf = (sessionID: string, password = "secret") => ({
      sessionID,
      sdk: { url: "http://localhost:4096", directory: "/repo" },
      platform,
      auth: { url: "http://localhost:4096", username: "opencode", password },
    })
    expect(sameBackgroundShellScope(scopeOf("a"), scopeOf("a"))).toBe(true)
    expect(sameBackgroundShellScope(scopeOf("a"), scopeOf("b"))).toBe(false)
    expect(sameBackgroundShellScope(scopeOf("a"), scopeOf("a", "rotated"))).toBe(false)
    expect(sameBackgroundShellScope(scopeOf("a"), undefined)).toBe(false)
  })
})
