import { describe, expect, test } from "bun:test"
import type { SessionStatus } from "./types"
import { applyDirectoryEvent } from "./event-reducer"
import { setSessionStatusPending } from "./session-status-refresh"
import { createSessionStatusService } from "./session-status-service"
import { createSessionControllerHarness, deferred } from "./session-service-test-utils"

const busy = (revision: number): SessionStatus => ({
  type: "busy",
  execution: { revision, activeUserMessageID: "user", queuedUserMessageIDs: ["queued"] },
})
const idle = (revision: number): SessionStatus => ({ type: "idle", execution: { revision, queuedUserMessageIDs: [] } })

describe("session status controller", () => {
  test("reconnect pulls a fresh active-only list and retains the revision of omitted sessions", async () => {
    const directory = "/status-reconnect"
    const first = deferred<{ data: Record<string, SessionStatus> }>()
    const second = deferred<{ data: Record<string, SessionStatus> }>()
    let calls = 0
    const harness = createSessionControllerHarness(
      { status: () => (++calls === 1 ? first.promise : second.promise) },
      directory,
    )
    const service = createSessionStatusService(harness.deps)
    const oldRefresh = service.refresh(directory)
    const reconnect = service.refresh(directory, "server-connected")
    first.resolve({ data: { session: busy(100) } })
    await oldRefresh
    expect(service.get(directory, "session")).toEqual(busy(100))
    second.resolve({ data: { startedWhileDisconnected: busy(101) } })
    await reconnect
    expect(calls).toBe(2)
    expect(service.all(directory)).toEqual({ session: idle(100), startedWhileDisconnected: busy(101) })
    service.set(directory, "session", busy(100))
    expect(service.get(directory, "session")).toEqual(idle(100))
  })

  test("compares server revisions across a refresh and intervening SSE updates", async () => {
    const directory = "/status-revisions"
    const first = deferred<{ data: Record<string, SessionStatus> }>()
    const second = deferred<{ data: Record<string, SessionStatus> }>()
    let calls = 0
    const harness = createSessionControllerHarness(
      { status: () => (++calls === 1 ? first.promise : second.promise) },
      directory,
    )
    const service = createSessionStatusService(harness.deps)
    const event = (status: SessionStatus) =>
      applyDirectoryEvent({
        event: { type: "session.status", properties: { sessionID: "session", status } },
        directory,
        directoryKey: harness.deps.key(directory),
        store: harness.child[0],
        setStore: harness.child[1],
        push() {},
        loadLsp() {},
      })

    event(busy(100))
    const stale = service.refresh(directory)
    event(idle(102))
    first.resolve({ data: { session: busy(101) } })
    await stale
    expect(service.get(directory, "session")).toEqual(idle(102))

    const fresh = service.refresh(directory)
    event(busy(103))
    const updated: SessionStatus = {
      type: "busy",
      execution: { revision: 104, activeAssistantMessageID: "assistant", queuedUserMessageIDs: [] },
    }
    second.resolve({ data: { session: updated } })
    await fresh
    expect(service.get(directory, "session")).toEqual(updated)
  })

  test("protects overlapping local sends and leaves a newer server snapshot intact on failure", async () => {
    const directory = "/status-submit"
    const sessionID = "session"
    const service = createSessionStatusService(createSessionControllerHarness({}, directory).deps)
    const pending = (token: string, value: boolean) => setSessionStatusPending(directory, sessionID, value, token)
    const set = (status: SessionStatus) => service.set(directory, sessionID, status)
    const get = () => service.get(directory, sessionID)

    set(idle(100))
    pending("first", true)
    set({ type: "busy" })
    pending("second", true)
    set({ type: "busy" })
    await service.refresh(directory)
    expect(get()).toEqual({ ...idle(100), type: "busy" })
    pending("first", false)
    set({ type: "idle" })
    expect(get()?.type).toBe("busy")
    pending("second", false)
    set({ type: "idle" })
    expect(get()).toEqual(idle(100))

    pending("third", true)
    set({ type: "busy" })
    set(busy(101))
    pending("third", false)
    set({ type: "idle" })
    expect(get()).toEqual(busy(101))
  })

  test("dedupes concurrent refresh calls", async () => {
    const request = deferred<{ data?: Record<string, SessionStatus> }>()
    let calls = 0
    const harness = createSessionControllerHarness({
      status: async () => {
        calls += 1
        return request.promise
      },
    })
    const service = createSessionStatusService(harness.deps)
    const first = service.refresh("/project")
    const second = service.refresh("/project")
    expect(calls).toBe(1)
    request.resolve({ data: { session: { type: "busy" } } })
    await Promise.all([first, second])
    expect(service.get("/project", "session")).toEqual({ type: "busy" })
    expect(service.inspect()).toEqual({ inflight: 0 })
  })

  test("reset lets a new refresh start and stale finally keeps it registered", async () => {
    const first = deferred<{ data?: Record<string, SessionStatus> }>()
    const second = deferred<{ data?: Record<string, SessionStatus> }>()
    let calls = 0
    const harness = createSessionControllerHarness({
      status: async () => (++calls === 1 ? first.promise : second.promise),
    })
    const service = createSessionStatusService(harness.deps)
    const stale = service.refresh("/project")
    harness.reset()
    service.clearDirectory("/project")
    const fresh = service.refresh("/project")
    expect(calls).toBe(2)
    first.resolve({ data: { session: { type: "busy" } } })
    await stale
    const joined = service.refresh("/project")
    expect(calls).toBe(2)
    second.resolve({ data: { session: { type: "retry", attempt: 1, message: "wait", next: 2 } } })
    await Promise.all([fresh, joined])
    expect(service.get("/project", "session")?.type).toBe("retry")
    expect(service.inspect()).toEqual({ inflight: 0 })
  })

  test("refresh reloads an active assistant transcript when its local busy status is omitted", async () => {
    const harness = createSessionControllerHarness({ status: async () => ({ data: {} }) })
    harness.child[1]("session_status", "session", { type: "busy" } as SessionStatus)
    harness.child[1]("message", "session", [
      {
        id: "msg_active",
        sessionID: "session",
        role: "assistant",
        time: { created: 1 },
      } as never,
    ])
    const reconciled: string[] = []
    const service = createSessionStatusService({
      ...harness.deps,
      reconcileMessages: async (_directory, sessionID) => {
        reconciled.push(sessionID)
      },
    })

    await service.refresh("/project")

    expect(service.get("/project", "session")).toBeUndefined()
    expect(reconciled).toEqual(["session"])
  })
})
