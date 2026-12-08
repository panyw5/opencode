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

test("deduplicates requests, ignores late responses after invalidation, and isolates servers", async () => {
  const pending: ((page: SessionGraphPage) => void)[] = []
  const cache = createSessionGraphCache({ fetch: () => new Promise((resolve) => pending.push(resolve)) })
  const stop = cache.watch(query, () => {})
  const old = cache.next(query)
  await tick()
  expect(pending).toHaveLength(1)
  cache.event(query.server, query.domain, { type: "session.created" })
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
      if (cursor) throw { code: "GRAPH_SNAPSHOT_EXPIRED" }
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
