import { expect, test } from "bun:test"
import type { SessionGraphPage, SessionGraphNode } from "@opencode-ai/sdk/v2/client"
import { createSessionGraphCache, graphKey, type GraphQuery } from "./session-graph-cache"

const query: GraphQuery = { server: "http://one#1", domain: "main", directory: "/repo", focus: "ses_a" }
const node = (id: string): SessionGraphNode => ({
  id,
  access: "live",
  kind: "native",
  title: id,
  openable: true,
  archived: false,
  runtime: "idle",
  capabilities: { strategies: [], warnings: [], revalidateOnCreate: true },
  unexpanded: { incoming: 0, outgoing: 0 },
})
const page = (id: string, version = "v1"): SessionGraphPage => ({
  nodes: [node(id)],
  edges: [],
  ancestors: [id],
  ancestorEdges: [],
  ancestorsTruncated: false,
  snapshotVersion: version,
  truncated: false,
})
const tick = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

test("status, title, archive and fork revisions rebuild the expanded window without dropping b", async () => {
  let version = 1
  let runtime: "busy" | "idle" = "idle"
  let title = "a"
  let archived = false
  const q = { ...query, limit: 1 }
  const cache = createSessionGraphCache({
    fetch: async (_, cursor) => ({
      ...page(cursor ? "b" : "a", `v${version}`),
      nodes: [{ ...node(cursor ? "b" : "a"), runtime, title: cursor ? "b" : title, archived }],
      nextCursor: cursor ? undefined : `next-${version}`,
    }),
  })
  const stop = cache.watch(q, () => {})
  await tick()
  await cache.next(q)
  expect(cache.read(q).page?.nodes.map((node) => node.id)).toEqual(["a", "b"])
  for (const event of [
    { type: "session.status", properties: { sessionID: "a", status: { type: "busy" } } },
    { type: "session.updated", properties: { info: { id: "a", title: "renamed" } } },
    { type: "session.updated", properties: { info: { id: "a", time: { archived: 1 } } } },
    { type: "session.fork.changed", properties: { forkID: "f", info: { sourceSessionID: "a", targetSessionID: "b" } } },
  ]) {
    version++
    if (event.type === "session.status") runtime = "busy"
    if (event.type === "session.updated" && event.properties.info && "title" in event.properties.info) title = "renamed"
    if (event.type === "session.updated" && event.properties.info && "time" in event.properties.info) archived = true
    cache.event(q.server, q.domain, event)
    await tick()
    await tick()
    expect(cache.read(q).page?.nodes.map((node) => node.id)).toEqual(["a", "b"])
    expect(cache.read(q).page?.nodes[0]).toMatchObject({ runtime, title, archived })
    expect(cache.read(q).page?.snapshotVersion).toBe(`v${version}`)
  }
  stop()
  cache.dispose()
})

test("failed expanded-window rebuild retains the safe snapshot and retries all loaded pages coherently", async () => {
  let version = 1
  let fail = false
  const q = { ...query, limit: 1 }
  const calls: string[] = []
  const cache = createSessionGraphCache({
    fetch: async (_, cursor) => {
      calls.push(`v${version}:${cursor ?? "first"}`)
      if (cursor && fail) throw new Error("second page offline")
      return { ...page(cursor ? "b" : "a", `v${version}`), nextCursor: cursor ? undefined : `next-${version}` }
    },
  })
  const stop = cache.watch(q, () => {})
  try {
    await cache.refresh(q)
    await cache.next(q)
    version = 2
    fail = true
    cache.event(q.server, q.domain, {
      type: "session.status",
      properties: { sessionID: "a", status: { type: "busy" } },
    })
    await tick()
    await tick()
    expect(cache.read(q).page?.nodes.map((node) => node.id)).toEqual(["a", "b"])
    expect(cache.read(q).page?.snapshotVersion).toBe("v1")
    expect(cache.read(q).stale).toBe(true)
    expect(cache.read(q).error).toBeInstanceOf(Error)
    const failedCalls = calls.length
    await tick()
    expect(calls).toHaveLength(failedCalls)
    version = 3
    fail = false
    await cache.refresh(q)
    expect(cache.read(q).page?.nodes.map((node) => node.id)).toEqual(["a", "b"])
    expect(cache.read(q).page?.snapshotVersion).toBe("v3")
    expect(cache.read(q).error).toBeUndefined()
    expect(calls.slice(-2)).toEqual(["v3:first", "v3:next-3"])
  } finally {
    stop()
    cache.dispose()
  }
})

test("unlogged legacy seq=0 duplicates and scoped foreign sequence gaps cannot blank a loaded graph", async () => {
  let calls = 0
  const scoped = { ...query, projectID: "project-a", scope: "project" as const }
  const cache = createSessionGraphCache({
    fetch: async () => {
      calls++
      return page("a")
    },
  })
  const stop = cache.watch(scoped, () => {})
  await tick()
  cache.event(query.server, query.domain, {
    type: "session.created",
    properties: { sessionID: "foreign", info: { id: "foreign", projectID: "project-b", directory: "/other" } },
  })
  const sync = (seq: number) => ({
    type: "sync",
    syncEvent: { aggregateID: "foreign", seq, data: { sessionID: "foreign", info: { title: "update" } } },
  })
  for (let i = 0; i < 20; i++) cache.event(query.server, query.domain, sync(0))
  cache.event(query.server, query.domain, sync(5))
  await tick()
  expect(cache.read(scoped).page?.nodes[0].id).toBe("a")
  expect(calls).toBe(1)
  stop()
  cache.dispose()
})

test("relevant event bursts coalesce without aborting reads or clearing the last safe page; sustained writes make progress", async () => {
  const pending: { resolve: (page: SessionGraphPage) => void; signal: AbortSignal }[] = []
  const scoped = { ...query, projectID: "project-a", scope: "project" as const }
  const cache = createSessionGraphCache({
    fetch: (_, __, signal) => new Promise((resolve) => pending.push({ resolve, signal })),
  })
  const stop = cache.watch(scoped, () => {})
  await tick()
  pending[0].resolve(page("initial"))
  await tick()
  const event = {
    type: "session.fork.changed",
    properties: {
      forkID: "fork-new",
      info: {
        sourceSessionID: "new-source",
        targetSessionID: "new-target",
        source: { projectID: "project-a", directory: "/repo" },
        target: { projectID: "project-b", directory: "/else" },
      },
    },
  }
  for (let i = 0; i < 100; i++) cache.event(query.server, query.domain, event)
  expect(cache.read(scoped).page?.nodes[0].id).toBe("initial")
  await tick()
  expect(pending).toHaveLength(2)
  for (let i = 0; i < 10; i++) {
    cache.event(query.server, query.domain, event)
    await tick()
  }
  expect(pending).toHaveLength(2)
  expect(pending[1].signal.aborted).toBe(false)
  pending[1].resolve(page("progress", "v2"))
  await tick()
  expect(cache.read(scoped).page?.nodes[0].id).toBe("progress")
  expect(pending).toHaveLength(3)
  pending[2].resolve(page("settled", "v3"))
  await tick()
  expect(cache.read(scoped).stale).toBe(false)
  expect(cache.read(scoped).page?.nodes[0].id).toBe("settled")
  stop()
  cache.dispose()
})

test("fork scope uses both endpoints and workspace/location; deletion redacts immediately and stale responses cannot restore it", async () => {
  const pending: ((page: SessionGraphPage) => void)[] = []
  const scoped = { ...query, workspace: "w1", projectID: "project-a", locationID: "l1", scope: "location" as const }
  const cache = createSessionGraphCache({ fetch: () => new Promise((resolve) => pending.push(resolve)) })
  const stop = cache.watch(scoped, () => {})
  await tick()
  pending[0](page("a"))
  await tick()
  const changed = (workspaceID: string, locationID: string) => ({
    type: "session.fork.changed",
    properties: {
      forkID: "fork-f",
      info: {
        source: { projectID: "project-a", workspaceID, locationID },
        target: { projectID: "project-b", workspaceID, locationID },
      },
    },
  })
  cache.event(query.server, query.domain, changed("w2", "l1"))
  cache.event(query.server, query.domain, changed("w1", "l2"))
  await tick()
  expect(pending).toHaveLength(1)
  cache.event(query.server, query.domain, changed("w1", "l1"))
  await tick()
  expect(pending).toHaveLength(2)
  cache.event(query.server, query.domain, { type: "session.deleted", properties: { sessionID: "a" } })
  expect(cache.read(scoped).page).toBeUndefined()
  await tick()
  expect(pending).toHaveLength(3)
  pending[1](page("a"))
  await tick()
  expect(cache.read(scoped).page).toBeUndefined()
  pending[2](page("redacted"))
  await tick()
  expect(cache.read(scoped).page?.nodes[0].id).toBe("redacted")
  stop()
  cache.dispose()
})

test("fork changes wholly outside an explicit project scope do not clear or restart its graph", async () => {
  let calls = 0
  const scoped = { ...query, projectID: "project-a", scope: "project" as const }
  const cache = createSessionGraphCache({
    fetch: async () => {
      calls++
      return page("a")
    },
  })
  const stop = cache.watch(scoped, () => {})
  await tick()
  cache.event(query.server, query.domain, {
    type: "session.fork.changed",
    properties: {
      forkID: "fork-other",
      previousRevision: 0,
      info: {
        sourceSessionID: "other-source",
        targetSessionID: "other-target",
        source: { projectID: "project-b", directory: "/other" },
        target: { projectID: "project-b", directory: "/other" },
      },
    },
  })
  expect(cache.read(scoped).page?.nodes[0].id).toBe("a")
  await tick()
  expect(calls).toBe(1)
  stop()
  cache.dispose()
})

test("request admission project timestamp touches cannot self-invalidate the graph forever", async () => {
  let calls = 0
  const cache = createSessionGraphCache({
    fetch: async () => {
      calls++
      return page("a")
    },
  })
  const stop = cache.watch(query, () => {})
  await tick()
  for (let updated = 1; updated < 8; updated++) {
    cache.event(query.server, query.domain, {
      type: "project.updated",
      properties: { id: "p", worktree: "/repo", sandboxes: [], time: { updated } },
    })
    await tick()
  }
  expect(calls).toBe(2)
  cache.event(query.server, query.domain, {
    type: "project.updated",
    properties: { id: "p", worktree: "/new", sandboxes: [], time: { updated: 9 } },
  })
  await tick()
  expect(calls).toBe(3)
  stop()
  cache.dispose()
})

test("unseen session token accounting does not repeatedly invalidate graphs; v2 history creation does", async () => {
  let calls = 0
  const cache = createSessionGraphCache({
    fetch: async () => {
      calls++
      return page("a")
    },
  })
  const stop = cache.watch(query, () => {})
  await tick()
  for (let cost = 1; cost < 5; cost++) {
    cache.event(query.server, query.domain, {
      type: "session.updated",
      properties: { info: { id: "unseen", title: "same", directory: "/repo", cost, time: { updated: cost } } },
    })
    await tick()
  }
  expect(calls).toBe(2)
  cache.event(query.server, query.domain, { type: "session.next.text.delta" })
  await tick()
  expect(calls).toBe(2)
  cache.event(query.server, query.domain, { type: "session.next.prompted" })
  await tick()
  expect(calls).toBe(3)
  stop()
  cache.dispose()
})

test("keys isolate server/domain/project/location/directory/workspace/filters with canonical relation defaults", () => {
  for (const patch of [
    { server: "two" },
    { domain: "other" },
    { directory: "/else" },
    { workspace: "w" },
    { projectID: "p" },
    { locationID: "l" },
    { scope: "project" as const },
    { focus: "other" },
    { direction: "ancestors" as const },
    { depth: 3 },
    { limit: 10 },
    { relationTypes: "fork" },
  ]) {
    expect(graphKey({ ...query, ...patch })).not.toBe(graphKey(query))
  }
  expect(graphKey({ ...query, relationTypes: "subagent,consultation,fork,fork" })).toBe(graphKey(query))
})

test("deduplicates requests, ignores late responses after hard deletion invalidation, and isolates servers", async () => {
  const pending: ((page: SessionGraphPage) => void)[] = []
  const cache = createSessionGraphCache({ fetch: () => new Promise((resolve) => pending.push(resolve)) })
  const stop = cache.watch(query, () => {})
  const old = cache.next(query)
  await tick()
  expect(pending).toHaveLength(1)
  cache.event(query.server, query.domain, { type: "session.deleted" })
  await tick()
  pending[1](page("new"))
  await tick()
  pending[0](page("stale"))
  await old
  expect(cache.read(query).page?.nodes[0].id).toBe("new")
  cache.event("other", query.domain, { type: "session.deleted" })
  expect(cache.read(query).stale).toBe(false)
  stop()
  cache.dispose()
})

test("merges boundary edges/counts and restarts exactly once when a cursor expires", async () => {
  let calls = 0
  const cache = createSessionGraphCache({
    fetch: async (_, cursor) => {
      calls++
      if (calls === 1)
        return {
          ...page("a"),
          nextCursor: "c",
          truncated: true,
          nodes: [{ ...node("a"), unexpanded: { incoming: 0, outgoing: 1 } }],
        }
      if (calls === 2)
        return { ...page("b"), nextCursor: "d", edges: [{ id: "ab", source: "a", target: "b", type: "fork" as const }] }
      if (cursor) throw new Error("Graph changed", { cause: { body: { code: "GRAPH_SNAPSHOT_EXPIRED" }, status: 409 } })
      return page("fresh", "v2")
    },
  })
  await cache.refresh(query)
  await cache.next(query)
  expect(cache.read(query).page?.nodes.map((n) => n.id)).toEqual(["a", "b"])
  expect(cache.read(query).page?.nodes[0].unexpanded.outgoing).toBe(0)
  await cache.next(query)
  expect(calls).toBe(4)
  expect(cache.read(query).page?.nodes.map((n) => n.id)).toEqual(["fresh"])
  cache.dispose()
})

test("lifecycle/fork events and reconnects reconcile; streaming text and non-graph metadata do not", async () => {
  let calls = 0
  const cache = createSessionGraphCache({
    fetch: async () => {
      calls++
      return page("a")
    },
  })
  const stop = cache.watch(query, () => {})
  await tick()
  cache.event(query.server, query.domain, { type: "message.part.delta" })
  cache.event(query.server, query.domain, {
    type: "session.updated",
    properties: { info: { id: "a", title: "a", time: { updated: 123 }, cost: 30 } },
  })
  await tick()
  expect(calls).toBe(1)
  for (const event of [
    { type: "session.updated", properties: { info: { id: "a", title: "renamed" } } },
    { type: "session.updated", properties: { info: { id: "a", time: { archived: 1 } } } },
    { type: "session.status", properties: { sessionID: "a", status: { type: "busy" } } },
    { type: "session.fork.changed" },
    { type: "session.deleted" },
    { type: "server.connected" },
  ]) {
    cache.event(query.server, query.domain, event)
    await tick()
  }
  expect(calls).toBe(7)
  cache.event(query.server, query.domain, { type: "sync", syncEvent: { aggregateID: "fork_f", seq: 0 } })
  cache.event(query.server, query.domain, { type: "sync", syncEvent: { aggregateID: "fork_f", seq: 2 } })
  await tick()
  expect(calls).toBe(8)
  cache.event(query.server, query.domain, { type: "sync", syncEvent: { aggregateID: "fork_f", seq: 1 } })
  await tick()
  expect(calls).toBe(9)
  stop()
  cache.dispose()
})

test("evicts idle entries, limits active queries and makes fetch failures visible without retry loops", async () => {
  const cache = createSessionGraphCache({
    maxEntries: 1,
    fetch: async () => {
      throw new Error("offline")
    },
  })
  const stop = cache.watch(query, () => {})
  await tick()
  expect(cache.read(query).stale).toBe(true)
  expect(cache.read(query).error).toBeInstanceOf(Error)
  expect(() => cache.read({ ...query, server: "two" })).toThrow("Too many active")
  stop()
  expect(cache.read({ ...query, server: "two" }).page).toBeUndefined()
  cache.dispose()
})
