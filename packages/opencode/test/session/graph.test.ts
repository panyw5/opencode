import { expect } from "bun:test"
import { Effect, Layer, Exit } from "effect"
import { Session } from "@/session/session"
import { SessionGraph } from "@/session/graph"
import { SessionStatus } from "@/session/status"
import { SessionLineage } from "@/session/lineage"
import { SessionForkTable } from "@/session/lineage.sql"
import { SessionTable, SessionMessageTable } from "@/session/session.sql"
import { SessionMessage } from "@opencode-ai/core/session-message"
import { SessionID, MessageID, PartID } from "@/session/schema"
import { ProjectID, LocationID } from "@/project/schema"
import { Database, eq, sql } from "@/storage/db"
import { endpointScope } from "@/session/graph-scope"
import { SyncScope } from "@/sync/scope"
import { SyncEvent } from "@/sync"
import { testEffect } from "../lib/effect"
import { ProjectTable } from "@/project/project.sql"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, SessionStatus.defaultLayer, SyncEvent.defaultLayer))

it.instance("CLI graph advertises message cuts separately from deferred tail creation", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const scope = yield* SessionGraph.currentScope()
    for (const advisor of ["grok", "droid", "codex", "pi", "claude", "dsh"] as const) {
      const source = yield* sessions.create({ channel: { kind: "cli", advisor } })
      const node = SessionGraph.query({ focus: source.id, limit: 1, depth: 0 }, scope).nodes[0]
      expect(node.kind).toBe("cli")
      const strategies = node.capabilities.strategies
      const native = strategies.find(s => s.strategy === "cli-native")
      expect(native?.availability).toBe("check-required")
      expect(native?.anchors).toEqual(["before", "after", "local-snapshot"])
      expect(native?.reason).toBe(["grok", "droid"].includes(advisor) ? "TAIL_FORK_ON_FIRST_INPUT" : "HISTORY_VALIDATION_REQUIRED")
      const acp = SessionGraph.capabilities("acp", undefined, advisor).strategies.find(s => s.strategy === "acp-native")
      expect(acp?.anchors).toEqual(["codex", "claude", "pi"].includes(advisor)
        ? ["before", "after", "local-snapshot", "agent-tail"] : ["agent-tail"])
      expect(strategies.find(s => s.strategy === "context-seed")?.availability).toBe("check-required")
    }
  }),
)

it.instance(
  "unrelated project writes and runtime changes cannot expire scoped cursors, but boundary authorization changes do",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const a = yield* sessions.create({ title: "private boundary title" })
      const b = yield* sessions.fork({ sessionID: a.id })
      yield* sessions.setTitle({ sessionID: b.id, title: "visible branch" })
      const scope = yield* SessionGraph.currentScope()
      for (const side of ["source", "target"] as const) {
        const plan = Database.use((db) =>
          db.all<{ detail: string }>(
            sql`EXPLAIN QUERY PLAN SELECT ${SessionForkTable.id} FROM ${SessionForkTable} WHERE ${endpointScope(scope, side)}`,
          ),
        )
        expect(plan.some((step) => step.detail.includes(`session_fork_${side}_scope_idx`))).toBe(true)
      }
      const query = { focus: b.id, limit: 1, depth: 0 }
      const first = SessionGraph.query(query, scope)
      expect(first.nextCursor).toBeString()
      const otherID = SessionID.make(`ses_other_${a.id}`)
      const otherProject = ProjectID.make(`other_${a.projectID}`)
      Database.transaction((db) => {
        const project = db.select().from(ProjectTable).where(eq(ProjectTable.id, a.projectID)).get()!
        db.insert(ProjectTable)
          .values({ ...project, id: otherProject, worktree: "/other-graph-project" })
          .run()
        const base = db.select().from(SessionTable).where(eq(SessionTable.id, a.id)).get()!
        db.insert(SessionTable)
          .values({
            ...base,
            id: otherID,
            project_id: otherProject,
            directory: "/other-graph-project",
            title: "unrelated",
          })
          .run()
      })
      for (let i = 0; i < 5; i++) {
        Database.use((db) =>
          db
            .update(SessionTable)
            .set({ title: `other-update-${i}` })
            .where(eq(SessionTable.id, otherID))
            .run(),
        )
        const page = SessionGraph.query(
          { ...query, cursor: first.nextCursor },
          scope,
          new Map([[otherID, { type: "busy" }]]),
        )
        expect(page.snapshotVersion).toBe(first.snapshotVersion)
        expect(page.nodes[0].id).toBe(a.id)
      }
      Database.use((db) =>
        db
          .update(SessionTable)
          .set({ project_id: otherProject, directory: "/other-graph-project" })
          .where(eq(SessionTable.id, a.id))
          .run(),
      )
      expect(() => SessionGraph.query({ ...query, cursor: first.nextCursor }, scope)).toThrow("Graph changed")
      const fresh = SessionGraph.query({ focus: b.id }, scope)
      expect(fresh.nodes.find((node) => node.id === a.id)?.access).toBe("restricted")
      expect(JSON.stringify(fresh)).not.toContain("private boundary title")
    }),
)

it.instance("deep ancestor paths stop at 32 and expose continuation counts, respecting relation filters", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const root = yield* session.create({})
    const base = Database.use((db) => db.select().from(SessionTable).where(eq(SessionTable.id, root.id)).get()!)
    let last = root.id
    Database.transaction((db) => {
      for (let i = 1; i <= 40; i++) {
        const id = SessionID.make(`ses_deep_${i.toString().padStart(4, "0")}`)
        db.insert(SessionTable)
          .values({ ...base, id, parent_id: last })
          .run()
        last = id
      }
    })
    const scope = yield* SessionGraph.currentScope()
    const graph = SessionGraph.query({ focus: last, depth: 0 }, scope)
    expect(graph.nodes).toHaveLength(33)
    expect(graph.ancestors).toHaveLength(33)
    expect(graph.ancestorsTruncated).toBe(true)
    expect(graph.nodes.at(-1)?.unexpanded.incoming).toBe(1)
    const filtered = SessionGraph.query({ focus: last, relationTypes: "fork" }, scope)
    expect(filtered.nodes).toHaveLength(1)
    expect(filtered.edges).toHaveLength(0)
  }),
)

it.instance("metadata graph distinguishes fork, subagent, consultation and ACP without guessing old titles", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const a = yield* session.create({ title: "Original (fork #2)" })
    const b = yield* session.fork({ sessionID: a.id })
    const c = yield* session.create({ parentID: a.id, title: "worker" })
    const external = yield* session.create({
      parentID: a.id,
      external: {
        advisor: "codex",
        sourceMessageID: MessageID.ascending(),
        sourcePartID: PartID.ascending(),
        callID: "call",
        historical: true,
      },
    })
    const acp = yield* session.create({ channel: { kind: "acp", advisor: "codex", acpSessionID: "remote" } })
    const page = SessionGraph.query({}, yield* SessionGraph.currentScope())
    expect(page.nodes).toHaveLength(5)
    expect(page.edges.map((e) => e.type).sort()).toEqual(["consultation", "fork", "subagent"])
    expect(page.nodes.find((n) => n.id === c.id)?.kind).toBe("subagent")
    expect(page.nodes.find((n) => n.id === external.id)?.kind).toBe("consultation")
    expect(
      page.nodes.find((n) => n.id === acp.id)?.capabilities.strategies.find((s) => s.strategy === "acp-native")
        ?.availability,
    ).toBe("check-required")
    const fork = page.edges.find((e) => e.target === b.id)!
    expect(fork.anchor).toEqual({ kind: "end", basis: "local-snapshot" })
    expect(JSON.stringify(page)).not.toContain("remoteSessionID")
    expect(JSON.stringify(page)).not.toContain("requestHash")
  }),
)

it.instance("bounded pages prioritize ancestry, merge boundary edges, reject stale/scope/tampered cursors", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const a = yield* session.create({})
    const b = yield* session.fork({ sessionID: a.id })
    const c = yield* session.fork({ sessionID: b.id })
    const scope = yield* SessionGraph.currentScope()
    const request = { focus: c.id, depth: 0, limit: 2 }
    const first = SessionGraph.query(request, scope)
    expect(first.nodes.map((n) => n.id)).toEqual([c.id, b.id])
    expect(first.nodes.find((n) => n.id === b.id)?.unexpanded.incoming).toBe(1)
    expect(first.nextCursor).toBeDefined()
    const second = SessionGraph.query({ ...request, cursor: first.nextCursor }, scope)
    expect(second.nodes.map((n) => n.id)).toEqual([a.id])
    expect(second.edges.some((e) => e.source === a.id && e.target === b.id)).toBe(true)
    expect(() => SessionGraph.query({ ...request, limit: 3, cursor: first.nextCursor }, scope)).toThrow(
      "another graph query",
    )
    expect(() => SessionGraph.query({ ...request, cursor: first.nextCursor + "x" }, scope)).toThrow(
      "Invalid graph cursor",
    )
    yield* session.setTitle({ sessionID: a.id, title: "new name" })
    expect(() => SessionGraph.query({ ...request, cursor: first.nextCursor }, scope)).toThrow("Graph changed")
    expect(() => SessionGraph.query({ depth: 33 }, scope)).toThrow()
    expect(() => SessionGraph.query({ limit: 1001 }, scope)).toThrow()
  }),
)

it.instance("archive/delete preserve graph; moved out-of-directory endpoints are redacted and not traversed", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const a = yield* session.create({ title: "secret source" })
    const b = yield* session.fork({ sessionID: a.id })
    const c = yield* session.fork({ sessionID: b.id })
    const scope = yield* SessionGraph.currentScope()
    Database.use((db) =>
      db.update(SessionTable).set({ directory: "/private/hidden" }).where(eq(SessionTable.id, a.id)).run(),
    )
    const redacted = SessionGraph.query({ focus: c.id }, scope)
    const boundary = redacted.nodes.find((n) => n.id === a.id)!
    expect(boundary.access).toBe("restricted")
    expect(boundary.title).toBeUndefined()
    expect(boundary.directory).toBeUndefined()
    expect(redacted.edges.find((e) => e.source === a.id)?.anchor).toBeUndefined()
    expect(() => SessionGraph.query({ focus: a.id }, scope)).toThrow()
    yield* session.setArchived({ sessionID: b.id, time: 1 })
    expect(SessionGraph.query({}, scope).nodes.find((n) => n.id === b.id)?.archived).toBe(true)
    yield* session.remove(b.id)
    const deleted = SessionGraph.query({ focus: c.id }, scope).nodes.find((n) => n.id === b.id)!
    expect(deleted.access).toBe("deleted")
    expect(deleted.title).toBeUndefined()
    expect((yield* session.get(c.id)).id).toBe(c.id)
    expect(SessionGraph.query({ focus: c.id }, scope).edges).toHaveLength(2)
  }),
)

it.instance("v2-only nodes disable native-copy without reading body data and invalidate storage-kind cursors", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const source = yield* session.create({})
    yield* session.create({})
    const scope = yield* SessionGraph.currentScope()
    const first = SessionGraph.query({ limit: 1 }, scope)
    Database.use((db) =>
      db
        .insert(SessionMessageTable)
        .values({
          id: SessionMessage.ID.create(),
          session_id: source.id,
          type: "user",
          seq: 0,
          time_created: 1,
          data: { text: "PRIVATE BODY", files: [], agents: [], references: [], time: { created: 1 } },
        })
        .run(),
    )
    const page = SessionGraph.query({ focus: source.id }, scope)
    expect(page.nodes[0].kind).toBe("v2")
    expect(page.nodes[0].capabilities.strategies.find((item) => item.strategy === "native-copy")?.availability).toBe(
      "unavailable",
    )
    expect(JSON.stringify(page)).not.toContain("PRIVATE BODY")
    expect(() => SessionGraph.query({ limit: 1, cursor: first.nextCursor }, scope)).toThrow("Graph changed")
  }),
)

it.instance("query validates project/location ownership and scope-limits history and retained fork watermarks", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const a = yield* session.create({})
    const b = yield* session.fork({ sessionID: a.id })
    const info = SessionLineage.byTarget(b.id)!
    const scope = yield* SessionGraph.currentScope()
    for (const query of [{ projectID: ProjectID.make("other") }, { locationID: LocationID.make("loc_missing") }]) {
      const result = yield* Effect.exit(SessionGraph.currentScope(query))
      expect(Exit.isFailure(result)).toBe(true)
    }
    const known = SyncScope.watermarks(scope)
    expect(known[info.id]).toBeGreaterThan(0)
    expect(SyncScope.history(scope, known)).toHaveLength(0)
    expect(SyncScope.history({ ...scope, projectID: ProjectID.make("other") }, {})).toHaveLength(0)
    yield* session.remove(a.id)
    expect(SyncScope.history(scope, {}).some((e) => e.aggregate_id === info.id)).toBe(true)
    const events = SyncScope.history(scope, {})
      .filter((e) => e.aggregate_id === info.id)
      .map((e) => ({ ...e, aggregateID: e.aggregate_id }))
    expect(() => SyncScope.authorizeReplay({ ...scope, directory: "/other" }, events)).toThrow("scope")
    expect(SyncScope.grouped([...events].reverse())[0].map((e) => e.seq)).toEqual(events.map((e) => e.seq))
  }),
)

it.instance("100/500/1000 node metadata baseline and hard page limits", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const root = yield* session.create({})
    const base = Database.use((db) => db.select().from(SessionTable).where(eq(SessionTable.id, root.id)).get()!)
    Database.transaction((db) => {
      for (let i = 1; i < 1000; i++)
        db.insert(SessionTable)
          .values({ ...base, id: SessionID.make(`ses_graph_${i.toString().padStart(4, "0")}`), parent_id: root.id })
          .run()
    })
    const scope = yield* SessionGraph.currentScope()
    for (const limit of [100, 500, 1000]) {
      const start = performance.now()
      const page = SessionGraph.query({ focus: root.id, limit }, scope)
      console.info(
        `graph metadata baseline limit=${limit} nodes=${page.nodes.length} ms=${(performance.now() - start).toFixed(1)}`,
      )
      expect(page.nodes).toHaveLength(limit)
      expect(page.edges).toHaveLength(limit - 1)
    }
  }),
)
