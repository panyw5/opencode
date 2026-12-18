import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Database, eq, gt, and } from "@/storage/db"
import { Session } from "@/session/session"
import { SessionLineage } from "@/session/lineage"
import { SessionGraph } from "@/session/graph"
import { SessionForkTable } from "@/session/lineage.sql"
import { SessionTable, SessionMessageTable, MessageTable, PartTable } from "@/session/session.sql"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { ProviderID, ModelID } from "@/provider/schema"
import { appendStreamingText, hasStreamingText } from "@/session/streaming-text"
import { SyncEvent } from "@/sync"
import { SyncScope } from "@/sync/scope"
import { EventTable, EventSequenceTable } from "@/sync/event.sql"
import { testEffect } from "../lib/effect"
import { ProjectID } from "@/project/schema"
import { WorkspaceID } from "@/control-plane/schema"
import { GlobalBus } from "@/bus/global"
import { SessionEvent } from "@opencode-ai/core/session-event"
import { EventV2Bridge } from "@/event-v2-bridge"
import * as DateTime from "effect/DateTime"
import type { Prompt } from "@opencode-ai/core/session-prompt"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, SyncEvent.defaultLayer))

it.instance("V2 journals use their milliseconds codec and replay canonical legacy ISO timestamps", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const sync = yield* SyncEvent.Service
    const source = yield* session.create({})
    const definition = EventV2Bridge.toSyncDefinition(SessionEvent.AgentSwitched)
    const wire: unknown[] = []
    const listener = (event: { payload: any }) => {
      if (event.payload.type === definition.type && event.payload.properties.sessionID === source.id)
        wire.push(event.payload.properties.timestamp)
    }
    GlobalBus.on("event", listener)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        GlobalBus.off("event", listener)
      }),
    )
    yield* sync.run(
      definition,
      { sessionID: source.id, timestamp: DateTime.makeUnsafe(1234), agent: "build" },
      { awaitPublish: true },
    )
    expect(wire).toEqual([1234])
    const scope = yield* SessionGraph.currentScope()
    const history = SyncScope.history(scope, {}).filter((row) => row.aggregate_id === source.id)
    const row = history.find((row) => row.type === "session.next.agent.switched.1")!
    expect(row.data.timestamp).toBe(1234)
    const legacy = { ...row, data: { ...row.data, timestamp: "1970-01-01T00:00:01.234Z" } }
    yield* sync.replayAll([{ ...legacy, id: legacy.id!, aggregateID: legacy.aggregate_id }], {
      publish: false,
      verifyPrefix: true,
    })
    Database.use((db) => db.update(EventTable).set({ data: legacy.data }).where(eq(EventTable.id, row.id)).run())
    expect(SyncScope.history(scope, {}).find((event) => event.id === row.id)?.data.timestamp).toBe(1234)
    Database.transaction((db) => {
      db.delete(EventTable).where(eq(EventTable.aggregate_id, source.id)).run()
      db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, source.id)).run()
      db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, source.id)).run()
      db.update(SessionTable).set({ agent: "old", time_updated: 0 }).where(eq(SessionTable.id, source.id)).run()
    })
    const replay = history.map((event) => ({
      ...(event.id === row.id ? legacy : event),
      aggregateID: event.aggregate_id,
    }))
    SyncScope.authorizeReplay(scope, replay)
    yield* sync.replayAll(replay)
    expect((yield* session.get(source.id)).agent).toBe("build")
    expect((yield* session.get(source.id)).time.updated).toBe(1234)
    expect(
      Database.use((db) => db.select().from(EventTable).where(eq(EventTable.id, row.id)).get()?.data.timestamp),
    ).toBe(1234)
    expect(() => SyncEvent.decodeData(row.type, { ...row.data, timestamp: "yesterday" })).toThrow()
    const prompted = EventV2Bridge.toSyncDefinition(SessionEvent.Prompted)
    yield* sync.run(prompted, {
      sessionID: source.id,
      timestamp: DateTime.makeUnsafe(2345),
      prompt: { text: "Bridge structural input", files: [], agents: [], references: [] } as Prompt,
    })
    const promptRow = SyncScope.history(scope, {}).find((event) => event.type === "session.next.prompted.1")!
    expect(promptRow.data.timestamp).toBe(2345)
    expect(promptRow.data.prompt).toMatchObject({ text: "Bridge structural input" })
  }),
)

it.instance("durable deltas precede the metadata notifications used to reread workspace projections", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const sync = yield* SyncEvent.Service
    const source = yield* session.create({})
    const seen: string[] = []
    const listener = (event: { payload: any }) => {
      const data = event.payload.syncEvent?.data ?? event.payload.properties
      if (data?.info?.title === "projection ordering marker") seen.push(event.payload.type)
    }
    GlobalBus.on("event", listener)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        GlobalBus.off("event", listener)
      }),
    )
    yield* sync.run(
      Session.Event.Updated,
      { sessionID: source.id, info: { title: "projection ordering marker" } },
      { awaitPublish: true },
    )
    expect(seen).toEqual(["sync", "session.updated"])
  }),
)

it.instance("transactional lineage relay waits for commit and drops rolled-back savepoint notifications", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const source = yield* session.create({})
    const target = yield* session.fork({ sessionID: source.id })
    const fork = SessionLineage.byTarget(target.id)!
    const received: number[] = []
    const listener = (event: { payload: any }) => {
      const sync = event.payload.syncEvent
      if (sync?.aggregateID === fork.id && sync.type === "session.fork.endpoint.located.1") received.push(sync.seq)
    }
    GlobalBus.on("event", listener)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        GlobalBus.off("event", listener)
      }),
    )
    Database.transaction((db) => {
      SessionLineage.append(db, SessionLineage.Event.EndpointLocated, {
        forkID: fork.id,
        sessionID: source.id,
        endpoint: fork.source,
        time: Date.now(),
      })
      expect(received).toHaveLength(0)
      expect(() =>
        Database.savepoint((savepoint) => {
          SessionLineage.append(savepoint, SessionLineage.Event.EndpointLocated, {
            forkID: fork.id,
            sessionID: source.id,
            endpoint: fork.source,
            time: Date.now(),
          })
          throw new Error("rollback nested outbox")
        }),
      ).toThrow("rollback nested outbox")
      expect(received).toHaveLength(0)
    })
    expect(received).toHaveLength(1)
    expect(SessionLineage.get(fork.id)?.revision).toBe(fork.revision + 1)
    expect(() =>
      Database.transaction((db) => {
        SessionLineage.append(db, SessionLineage.Event.EndpointLocated, {
          forkID: fork.id,
          sessionID: source.id,
          endpoint: fork.source,
          time: Date.now(),
        })
        throw new Error("rollback outer outbox")
      }),
    ).toThrow("rollback outer outbox")
    expect(received).toHaveLength(1)
    expect(SessionLineage.get(fork.id)?.revision).toBe(fork.revision + 1)
  }),
)

test("workspace relays filter metadata envelopes and fork endpoints, not only sync events", () => {
  const scope = { projectID: ProjectID.make("allowed"), workspaceID: WorkspaceID.make("wrk_allowed") }
  const endpoint = { ...scope, directory: "/allowed" }
  const event = {
    project: scope.projectID,
    workspace: scope.workspaceID,
    payload: { type: "session.created", properties: { info: { ...endpoint, id: "ses_allowed" } } },
  }
  expect(SyncScope.allowsEvent(scope, event)).toBe(true)
  expect(SyncScope.allowsEvent(scope, { ...event, project: "other" })).toBe(false)
  expect(SyncScope.allowsEvent(scope, { ...event, workspace: "wrk_other" })).toBe(false)
  expect(SyncScope.allowsEvent(scope, { payload: event.payload })).toBe(false)
  expect(SyncScope.allowsEvent(scope, { payload: { type: "server.connected", properties: {} } })).toBe(true)
  expect(
    SyncScope.allowsEvent(scope, {
      ...event,
      payload: { type: "session.fork.changed", properties: { info: { source: endpoint, target: endpoint } } },
    }),
  ).toBe(true)
  expect(
    SyncScope.allowsEvent(scope, {
      ...event,
      payload: {
        type: "session.fork.changed",
        properties: { info: { source: endpoint, target: { ...endpoint, projectID: "private" } } },
      },
    }),
  ).toBe(false)
  expect(
    SyncScope.allowsEvent(scope, {
      ...event,
      payload: {
        type: "session.fork.endpoint.located",
        properties: { endpoint: { ...endpoint, projectID: "private" } },
      },
    }),
  ).toBe(false)
})

it.instance("reconnect applies the durable source tombstone to a stale replica, not just its edge", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const sync = yield* SyncEvent.Service
    const source = yield* session.create({ title: "Deleted source title" })
    const branch = yield* session.fork({ sessionID: source.id })
    yield* session.setTitle({ sessionID: branch.id, title: "Retained independent branch" })
    const fork = SessionLineage.byTarget(branch.id)!
    const message = yield* session.updateMessage({
      id: MessageID.ascending(),
      sessionID: source.id,
      role: "user",
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      time: { created: Date.now() },
    })
    const part = yield* session.updatePart({
      id: PartID.ascending(),
      sessionID: source.id,
      messageID: message.id,
      type: "text",
      text: "Deleted source body",
    })
    const stale = Database.use((db) => ({
      session: db.select().from(SessionTable).where(eq(SessionTable.id, source.id)).get()!,
      messages: db.select().from(MessageTable).where(eq(MessageTable.session_id, source.id)).all(),
      parts: db.select().from(PartTable).where(eq(PartTable.session_id, source.id)).all(),
      events: db.select().from(EventTable).where(eq(EventTable.aggregate_id, source.id)).all(),
      sequence: db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, source.id)).get()!,
      fork: db.select().from(SessionForkTable).where(eq(SessionForkTable.id, fork.id)).get()!,
      forkSequence: db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, fork.id)).get()!,
    }))
    yield* session.remove(source.id)
    const delta = SyncScope.history(yield* SessionGraph.currentScope(), { [fork.id]: stale.forkSequence.seq })
      .filter((row) => row.aggregate_id === fork.id)
      .map((row) => ({ ...row, aggregateID: row.aggregate_id }))
    expect(delta.map((event) => event.type)).toEqual(["session.fork.endpoint.deleted.1"])
    // Model a disconnected replica: it has the old rows, not the short-lived
    // session.deleted event that the authority removed with its session log.
    Database.transaction((db) => {
      db.insert(SessionTable).values(stale.session).run()
      db.insert(MessageTable).values(stale.messages).run()
      db.insert(PartTable).values(stale.parts).run()
      db.insert(EventSequenceTable).values(stale.sequence).run()
      db.insert(EventTable).values(stale.events).run()
      db.update(SessionForkTable).set(stale.fork).where(eq(SessionForkTable.id, fork.id)).run()
      db.delete(EventTable)
        .where(and(eq(EventTable.aggregate_id, fork.id), gt(EventTable.seq, stale.forkSequence.seq)))
        .run()
      db.update(EventSequenceTable).set(stale.forkSequence).where(eq(EventSequenceTable.aggregate_id, fork.id)).run()
    })
    const key = { sessionID: source.id, messageID: message.id, partID: part.id }
    appendStreamingText(key, "old", " transient content")
    SyncScope.authorizeReplay(yield* SessionGraph.currentScope(), delta)
    yield* sync.replayAll(delta)
    yield* sync.replayAll(delta)
    expect((yield* Effect.exit(session.get(source.id)))._tag).toBe("Failure")
    expect((yield* session.get(branch.id)).id).toBe(branch.id)
    const graph = SessionGraph.query({ focus: branch.id }, yield* SessionGraph.currentScope())
    expect(graph.nodes.find((node) => node.id === source.id)).toMatchObject({ access: "deleted", openable: false })
    expect(JSON.stringify(graph)).not.toContain("Deleted source title")
    expect(
      Database.use((db) => db.select().from(MessageTable).where(eq(MessageTable.session_id, source.id)).all()),
    ).toHaveLength(0)
    expect(
      Database.use((db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, source.id)).all()),
    ).toHaveLength(0)
    expect(hasStreamingText(key)).toBe(false)
    const scope = yield* SessionGraph.currentScope()
    const envelope = { project: scope.projectID, workspace: scope.workspaceID, directory: scope.directory }
    expect(
      SyncScope.allowsEvent(scope, {
        ...envelope,
        payload: {
          type: "session.updated",
          properties: { info: { id: source.id, title: "Late removed title" } },
        },
      }),
    ).toBe(false)
    expect(
      SyncScope.allowsEvent(scope, {
        ...envelope,
        payload: {
          type: "message.part.updated",
          properties: { part },
        },
      }),
    ).toBe(false)
    expect(
      SyncScope.allowsEvent(scope, {
        ...envelope,
        payload: {
          type: "session.deleted",
          properties: { sessionID: source.id },
        },
      }),
    ).toBe(true)
  }),
)

it.instance("sync updates cannot rewrite the session identity behind a fork endpoint", () =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const source = yield* session.create({})
    const branch = yield* session.fork({ sessionID: source.id })
    const event = {
      id: "evt_identity_rewrite",
      aggregateID: branch.id,
      seq: 1,
      type: SyncEvent.versionedType(Session.Event.Updated.type, Session.Event.Updated.version),
      data: { sessionID: branch.id, info: { id: SessionID.descending() } },
    }
    const scope = yield* SessionGraph.currentScope()
    expect(() => SyncScope.authorizeReplay(scope, [event])).toThrow()
    yield* session.updateMessage({
      id: MessageID.ascending(),
      sessionID: source.id,
      role: "user",
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      time: { created: Date.now() },
    })
    const messages = SyncScope.history(scope, {})
      .filter((row) => row.type.startsWith("message.updated."))
      .map((row) => ({ ...row, aggregateID: row.aggregate_id }))
    expect(messages).toHaveLength(1)
    expect(() => SyncScope.authorizeReplay(scope, messages)).not.toThrow()
  }),
)
