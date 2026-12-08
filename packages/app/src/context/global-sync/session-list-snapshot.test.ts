import { describe, expect, test } from "bun:test"
import type { Session } from "@opencode-ai/sdk/v2/client"
import { createSessionListRequests, mergeSessionListSnapshot } from "./session-list-snapshot"
import { sessionInfo } from "./session-service-test-utils"
import { createStore } from "solid-js/store"
import { applyDirectoryEvent } from "./event-reducer"
import type { State } from "./types"

const event = (type: string, info: Session) => ({ type, properties: { info } })

describe("session list snapshots", () => {
  test("a renewed list grant is per identity and a newer revocation still fences that list", () => {
    const requests = createSessionListRequests()
    const a = sessionInfo("a")
    const b = sessionInfo("b")
    const branch = sessionInfo("branch")
    const revoke = (id: string) =>
      requests.record("/project", { type: "session.revoked", properties: { sessionID: id } })
    revoke(a.id)
    revoke(b.id)
    const renewed = requests.begin("/project")
    expect(requests.record("/project", event("session.updated", a))).toBe(false)
    // A current authorized list can regrant A, but another withdrawal of B
    // while it is in flight must win over B's captured authorized snapshot.
    revoke(b.id)
    expect(requests.reconcile("/project", renewed, [a, b, branch], [branch])).toEqual([a, branch])
    requests.finish("/project", renewed)
    expect(requests.record("/project", event("session.updated", a))).toBe(true)
    expect(requests.record("/project", event("session.created", b))).toBe(false)
    const denied = requests.begin("/project")
    expect(requests.reconcile("/project", denied, [a, branch], [a, branch])).toEqual([a, branch])
    requests.finish("/project", denied)
    expect(requests.record("/project", event("session.updated", b))).toBe(false)
    const retry = requests.begin("/project")
    expect(requests.reconcile("/project", retry, [a, b, branch], [a, branch])).toEqual([a, b, branch])
    expect(requests.record("/project", event("session.updated", b))).toBe(true)
    requests.finish("/project", retry)
    expect(requests.inspect()).toBe(0)
  })

  test("a failed post-revocation list does not regrant from metadata or a superseded request", () => {
    const requests = createSessionListRequests()
    const source = sessionInfo("source")
    const old = requests.begin("/project")
    requests.record("/project", { type: "session.revoked", properties: { sessionID: source.id } })
    const failed = requests.begin("/project")
    requests.finish("/project", old)
    expect(requests.current("/project", old)).toBe(false)
    expect(requests.current("/project", failed)).toBe(true)
    // The failed request never supplies an authorized snapshot to reconcile.
    requests.finish("/project", failed)
    expect(requests.record("/project", event("session.created", source))).toBe(false)
    expect(requests.record("/other", event("session.created", source))).toBe(true)
    const denied = requests.begin("/project")
    expect(requests.reconcile("/project", denied, [], [])).toEqual([])
    expect(requests.record("/project", event("session.updated", source))).toBe(false)
    requests.finish("/project", denied)
  })

  test("in-flight list cannot resurrect an ID-only revoked source, its private metadata or root count", () => {
    const requests = createSessionListRequests()
    const source = { ...sessionInfo("source"), title: "formerly authorized private title" }
    const branch = sessionInfo("branch")
    const [store, setStore] = createStore({
      session: [branch, source],
      sessionTotal: 2,
      session_status: {},
      session_diff: {},
      todo: {},
      permission: {},
      question: {},
      message: {},
      part: {},
    } as unknown as State)
    const pending = requests.begin("/project")
    const oldList = structuredClone([source, branch])
    const revoked = { type: "session.revoked", properties: { sessionID: source.id } }
    expect(requests.record("/project", revoked)).toBe(true)
    applyDirectoryEvent({ event: revoked, store, setStore, directory: "/project", push() {}, loadLsp() {} })
    expect(store.session.map((session) => session.id)).toEqual([branch.id])
    expect(requests.current("/project", pending)).toBe(true)
    expect(pending.changes.has(source.id)).toBe(true)
    const result = requests.reconcile("/project", pending, oldList, store.session)
    setStore("session", result)
    setStore("sessionTotal", result.filter((session) => !session.parentID).length)
    expect(store.session.map((session) => session.id)).toEqual([branch.id])
    expect(store.sessionTotal).toBe(1)
    expect(JSON.stringify(store.session)).not.toContain(source.title)
    requests.finish("/project", pending)
    expect(
      requests.record("/project", event("session.updated", { ...source, time: { ...source.time, updated: 99 } })),
    ).toBe(false)
    expect(requests.record("/project", event("session.created", source))).toBe(false)
    expect(
      requests.record("/project", { type: "message.part.updated", properties: { part: { sessionID: source.id } } }),
    ).toBe(false)
    expect(requests.record("/project", event("session.updated", branch))).toBe(true)
    expect(requests.record("/other", event("session.updated", source))).toBe(true)
    const renewed = requests.begin("/project")
    expect(requests.reconcile("/project", renewed, [source, branch], store.session)).toEqual([branch, source])
    expect(requests.record("/project", event("session.updated", source))).toBe(true)
  })
  test("a stale snapshot cannot restore a deleted root or remove a newly created root", () => {
    const requests = createSessionListRequests()
    const request = requests.begin("/project")
    const deleted = sessionInfo("deleted")
    const kept = sessionInfo("kept")
    const created = sessionInfo("new")
    requests.record("/project", event("session.deleted", deleted))
    requests.record("/project", event("session.created", created))
    expect(mergeSessionListSnapshot([deleted, kept], [kept, created], request.changes)).toEqual([kept, created])
    requests.finish("/project", request)
    expect(requests.inspect()).toBe(0)
  })

  test("keeps realtime metadata and archive changes over old snapshots", () => {
    const requests = createSessionListRequests()
    const request = requests.begin("/project")
    const old = sessionInfo("root", 1)
    const updated = { ...sessionInfo("root", 2), title: "new title", revert: { messageID: "boundary" } }
    requests.record("/project", event("session.updated", updated))
    expect(mergeSessionListSnapshot([old], [updated], request.changes)).toEqual([updated])
    requests.record("/project", event("session.updated", { ...updated, time: { ...updated.time, archived: 3 } }))
    expect(mergeSessionListSnapshot([old], [], request.changes)).toEqual([])
  })

  test("a later explicit restore wins over an earlier deletion or archive", () => {
    const requests = createSessionListRequests()
    const request = requests.begin("/project")
    const restored = sessionInfo("root", 3)
    requests.record("/project", event("session.deleted", sessionInfo("root")))
    requests.record("/project", event("session.updated", restored))
    expect(mergeSessionListSnapshot([], [restored], request.changes)).toEqual([restored])
  })

  test("preserves child sessions without duplicating a root moved under a parent", () => {
    const requests = createSessionListRequests()
    const request = requests.begin("/project")
    const child = { ...sessionInfo("child"), parentID: "root" }
    const root = sessionInfo("root")
    const moved = { ...sessionInfo("moved", 2), parentID: root.id }
    requests.record("/project", event("session.updated", moved))
    expect(mergeSessionListSnapshot([root, sessionInfo("moved")], [child, root, moved], request.changes)).toEqual([
      child,
      moved,
      root,
    ])
  })

  test("keeps newer existing metadata and drops roots absent from an authoritative snapshot", () => {
    const old = sessionInfo("root", 1)
    const current = sessionInfo("root", 2)
    expect(mergeSessionListSnapshot([old], [current, sessionInfo("gone")], new Map())).toEqual([current])
  })

  test("a newer cached archive cannot be restored by an older active snapshot", () => {
    const archived = { ...sessionInfo("root", 2), time: { created: 1, updated: 2, archived: 2 } }
    expect(mergeSessionListSnapshot([sessionInfo("root", 1)], [archived], new Map())).toEqual([])
  })

  test("retains the previous list's tolerance for gateway rows without timestamps", () => {
    const legacy = { id: "legacy" } as Session
    expect(mergeSessionListSnapshot([legacy], [], new Map())).toEqual([legacy])
  })

  test("request reset and stale cleanup cannot invalidate or alter a newer request", () => {
    const requests = createSessionListRequests()
    const old = requests.begin("/project")
    requests.clear("/project", "backend-reset")
    requests.clear("/project", "repeat-reset")
    const fresh = requests.begin("/project")
    requests.record("/project", event("session.deleted", sessionInfo("deleted")))
    requests.finish("/project", old)
    expect(requests.current("/project", old)).toBe(false)
    expect(requests.current("/project", fresh)).toBe(true)
    expect(old.changes.size).toBe(0)
    expect(fresh.changes.has("deleted")).toBe(true)
    requests.finish("/project", fresh)
    expect(requests.inspect()).toBe(0)
  })

  test("changes are scoped to active requests and their directory", () => {
    const requests = createSessionListRequests()
    const request = requests.begin("/project")
    requests.record("/other", event("session.deleted", sessionInfo("deleted")))
    expect(request.changes.size).toBe(0)
    requests.finish("/project", request)
    requests.record("/project", event("session.deleted", sessionInfo("deleted")))
    expect(request.changes.size).toBe(0)
    expect(requests.inspect()).toBe(0)
  })
})
