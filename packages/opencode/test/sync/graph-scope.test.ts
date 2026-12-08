import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { WorkspaceID } from "@/control-plane/schema"
import { LocationID } from "@/project/schema"
import { WorkspaceRef } from "@/effect/instance-ref"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { SessionLineage } from "@/session/lineage"
import { SessionGraph } from "@/session/graph"
import { SessionForkTable } from "@/session/lineage.sql"
import { SessionTable } from "@/session/session.sql"
import { Database, eq, inArray } from "@/storage/db"
import { SyncEvent } from "@/sync"
import { SyncScope } from "@/sync/scope"
import { EventTable, EventSequenceTable } from "@/sync/event.sql"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, SyncEvent.defaultLayer))

it.instance("retained remote tombstones replay without a local location registry or session history", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const sync = yield* SyncEvent.Service
    const a = yield* session.create({})
    const b = yield* session.fork({ sessionID: a.id })
    const fork = SessionLineage.byTarget(b.id)!
    yield* session.remove(a.id)
    yield* session.remove(b.id)
    const scope = yield* SessionGraph.currentScope()
    const remote = LocationID.make("location_remote_namespace")
    const events = SyncScope.history(scope, {})
      .filter((row) => row.aggregate_id === fork.id)
      .map((row) => {
        const data = JSON.parse(JSON.stringify(row.data))
        if (data.info) data.info.target.locationID = remote
        if (data.target) data.target.locationID = remote
        return { ...row, aggregateID: row.aggregate_id, data }
      })
    Database.transaction((db) => {
      db.delete(SessionForkTable).where(eq(SessionForkTable.id, fork.id)).run()
      db.delete(EventTable).where(eq(EventTable.aggregate_id, fork.id)).run()
      db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, fork.id)).run()
    })
    SyncScope.authorizeReplay(scope, events)
    yield* sync.replayAll(events)
    expect(SessionLineage.get(fork.id)?.target.locationID).toBe(remote)
    const graph = SessionGraph.query({ focus: b.id }, scope)
    expect(graph.nodes.map((node) => node.access)).toEqual(["deleted", "deleted"])
  }),
)

it.instance("replica endpoint updates/deletes do not mint events for a remote-owned fork aggregate", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const sync = yield* SyncEvent.Service
    const source = yield* session.create({})
    const target = yield* session.fork({ sessionID: source.id })
    const fork = SessionLineage.byTarget(target.id)!
    yield* sync.claim(fork.id, "remote-owner")
    const before = Database.use(
      (db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, fork.id)).all().length,
    )
    yield* sync.run(Session.Event.Updated, { sessionID: source.id, info: { directory: "/replica/relocated" } })
    yield* session.remove(source.id)
    expect(SessionLineage.get(fork.id)?.revision).toBe(fork.revision)
    expect(SessionLineage.get(fork.id)?.sourceDeleted).toBeUndefined()
    expect(
      Database.use((db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, fork.id)).all().length),
    ).toBe(before)
    expect((yield* session.get(target.id)).id).toBe(target.id)
  }),
)

it.instance("authorized grouped fork history roundtrips missing sources, duplicate replay and sequence gaps", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const sync = yield* SyncEvent.Service
    const a = yield* session.create({})
    const b = yield* session.fork({ sessionID: a.id })
    const fork = SessionLineage.byTarget(b.id)!
    yield* session.remove(a.id)
    const scope = yield* SessionGraph.currentScope()
    const events = SyncScope.history(scope, {}).map((row) => ({ ...row, aggregateID: row.aggregate_id }))
    const ids = [...new Set(events.map((event) => event.aggregateID))]
    Database.transaction((db) => {
      db.delete(SessionForkTable).where(eq(SessionForkTable.id, fork.id)).run()
      db.delete(SessionTable).where(eq(SessionTable.id, b.id)).run()
      db.delete(EventTable).where(inArray(EventTable.aggregate_id, ids)).run()
      db.delete(EventSequenceTable).where(inArray(EventSequenceTable.aggregate_id, ids)).run()
    })
    const groups = SyncScope.grouped([...events].reverse())
    for (const group of groups) {
      SyncScope.authorizeReplay(scope, group)
      yield* sync.replayAll(group)
      yield* sync.replayAll(group)
    }
    const restored = SessionLineage.get(fork.id)!
    expect(restored.status).toBe("ready")
    expect(restored.sourceDeleted).toBeNumber()
    expect((yield* session.get(b.id)).id).toBe(b.id)
    expect(SessionGraph.query({ focus: b.id }, scope).nodes.find((node) => node.id === a.id)?.access).toBe("deleted")
    const event = groups.find((group) => group[0].aggregateID === fork.id)!.at(-1)!
    expect((yield* Effect.exit(sync.replay({ ...event, id: "gap", seq: event.seq + 2 })))._tag).toBe("Failure")
    expect(SyncScope.history(scope, SyncScope.watermarks(scope))).toHaveLength(0)
  }),
)

it.instance("workspace watermarks and raw history never include another workspace's session or fork", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const one = WorkspaceID.ascending()
    const two = WorkspaceID.ascending()
    const create = (workspace: WorkspaceID) =>
      Effect.gen(function* () {
        const source = yield* session.create({})
        const target = yield* session.fork({ sessionID: source.id })
        return { source, target, fork: SessionLineage.byTarget(target.id)! }
      }).pipe(Effect.provideService(WorkspaceRef, workspace))
    const a = yield* create(one)
    const b = yield* create(two)
    const base = yield* SessionGraph.currentScope({ scope: "project" })
    const scope = { ...base, workspaceID: one }
    const ids = SyncScope.aggregates(scope)
    expect(ids).toContain(a.source.id)
    expect(ids).toContain(a.fork.id)
    expect(ids).not.toContain(b.source.id)
    expect(ids).not.toContain(b.fork.id)
    expect(() => SyncScope.history(scope, { [b.fork.id]: 0 })).toThrow("SYNC_CHECKPOINT_REQUIRED")
    const history = SyncScope.history(scope, {})
    expect(history.every((event) => ids.includes(event.aggregate_id))).toBe(true)
    const foreign = SyncScope.history({ ...scope, workspaceID: two }, {})
      .filter((event) => event.aggregate_id === b.fork.id)
      .map((event) => ({ ...event, aggregateID: event.aggregate_id }))
    expect(() => SyncScope.authorizeReplay(scope, foreign)).toThrow("scope")
    const sync = yield* SyncEvent.Service
    yield* sync.run(Session.Event.Updated, { sessionID: a.source.id, info: { workspaceID: two } })
    expect(SessionLineage.get(a.fork.id)?.source.workspaceID).toBe(two)
    expect(SyncScope.aggregates(scope)).not.toContain(a.fork.id)
    const graph = SessionGraph.query({ focus: a.target.id }, scope)
    expect(graph.nodes.find((node) => node.id === a.source.id)?.access).toBe("restricted")
    expect((yield* session.get(a.target.id)).id).toBe(a.target.id)
  }),
)

it.instance(
  "explicit workspace import accepts new project-owned sessions, not existing foreign identities or fork aggregates",
  () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const sync = yield* SyncEvent.Service
      const source = yield* session.create({})
      const base = yield* SessionGraph.currentScope({ scope: "project" })
      const workspace = WorkspaceID.ascending()
      const scope = { ...base, workspaceID: workspace }
      const id = SessionID.descending()
      const event = {
        id: "evt_workspace_import",
        aggregateID: id,
        seq: 0,
        type: SyncEvent.versionedType(Session.Event.Created.type, Session.Event.Created.version),
        data: { sessionID: id, info: JSON.parse(JSON.stringify({ ...source, id })) },
      }
      expect(() => SyncScope.authorizeReplay(scope, [event])).toThrow()
      SyncScope.authorizeReplay(scope, [event], { workspaceImport: true })
      yield* sync.replayAll([event], { publish: false, ownerID: workspace })
      const update = {
        id: "evt_workspace_import_update",
        aggregateID: id,
        seq: 1,
        type: SyncEvent.versionedType(Session.Event.Updated.type, Session.Event.Updated.version),
        data: { sessionID: id, info: { title: "import continued" } },
      }
      SyncScope.authorizeReplay(scope, [update], { workspaceImport: true })
      yield* sync.replayAll([update], { publish: false, ownerID: workspace })
      expect((yield* session.get(id)).title).toBe("import continued")
      expect(() =>
        SyncScope.authorizeReplay(
          scope,
          [{ ...event, aggregateID: source.id, data: { sessionID: source.id, info: source } }],
          { workspaceImport: true },
        ),
      ).toThrow()
      const target = yield* session.fork({ sessionID: source.id })
      const fork = SessionLineage.byTarget(target.id)!
      const forkEvents = SyncScope.history(base, {})
        .filter((event) => event.aggregate_id === fork.id)
        .map((event) => ({ ...event, aggregateID: event.aggregate_id }))
      expect(() => SyncScope.authorizeReplay(scope, forkEvents, { workspaceImport: true })).toThrow(
        "Cross-server lineage",
      )
    }),
)
