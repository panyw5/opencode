import { describe, expect, beforeEach, afterAll } from "bun:test"
import { provideTmpdirInstance } from "../fixture/fixture"
import { Deferred, Effect, Layer, Schema } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Bus } from "../../src/bus"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { SyncEvent } from "../../src/sync"
import { Database, eq } from "@/storage/db"
import { EventSequenceTable, EventTable } from "../../src/sync/event.sql"
import { MessageID } from "../../src/session/schema"
import { initProjectors } from "../../src/server/projectors"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { RuntimeFlags } from "@/effect/runtime-flags"

const it = testEffect(
  Layer.mergeAll(
    SyncEvent.layer.pipe(
      Layer.provide(RuntimeFlags.layer({ experimentalWorkspaces: true })),
      Layer.provideMerge(Bus.layer),
    ),
    CrossSpawnSpawner.defaultLayer,
  ),
)

beforeEach(() => {
  Database.close()
})

describe("SyncEvent", () => {
  function setup() {
    SyncEvent.reset()

    const Created = SyncEvent.define({
      type: "item.created",
      version: 1,
      aggregate: "id",
      schema: Schema.Struct({ id: Schema.String, name: Schema.String }),
    })
    const Sent = SyncEvent.define({
      type: "item.sent",
      version: 1,
      aggregate: "item_id",
      schema: Schema.Struct({ item_id: Schema.String, to: Schema.String }),
    })

    SyncEvent.init({
      projectors: [SyncEvent.project(Created, () => {}), SyncEvent.project(Sent, () => {})],
    })

    return { Created, Sent }
  }

  function expectDefect<A, E, R>(effect: Effect.Effect<A, E, R>, pattern: RegExp) {
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(effect)
      if (exit._tag === "Success") throw new Error("Expected effect to fail")
      expect(String(exit.cause)).toMatch(pattern)
    })
  }

  afterAll(() => {
    SyncEvent.reset()
    initProjectors()
  })

  it.live(
    "verified batch certification failure rolls back its entire journal and owner",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { Created } = setup()
        const sync = yield* SyncEvent.Service
        yield* sync.run(Created, { id: "atomic-import", name: "before" })
        const before = Database.use((db) => ({
          sequence: db
            .select()
            .from(EventSequenceTable)
            .where(eq(EventSequenceTable.aggregate_id, "atomic-import"))
            .get(),
          events: db.select().from(EventTable).where(eq(EventTable.aggregate_id, "atomic-import")).all(),
        }))
        const original = before.events[0]
        const event = { ...original, id: original.id!, aggregateID: original.aggregate_id }
        yield* expectDefect(
          sync.replayAll(
            [
              event,
              { ...event, id: "evt_atomic_suffix", seq: event.seq + 1, data: { id: "atomic-import", name: "after" } },
            ],
            {
              publish: false,
              ownerID: "workspace",
              verifyPrefix: true,
              verified: () => {
                throw new Error("certification rejected")
              },
            },
          ),
          /certification rejected/,
        )
        expect(
          Database.use((db) => ({
            sequence: db
              .select()
              .from(EventSequenceTable)
              .where(eq(EventSequenceTable.aggregate_id, "atomic-import"))
              .get(),
            events: db.select().from(EventTable).where(eq(EventTable.aggregate_id, "atomic-import")).all(),
          })),
        ).toEqual(before)
      }),
    ),
  )

  it.live(
    "verified imports reject a divergent event at an acknowledged sequence without changing the journal",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { Created } = setup()
        const sync = yield* SyncEvent.Service
        yield* sync.run(Created, { id: "strict-history", name: "authority" })
        const stored = Database.use(
          (db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, "strict-history")).get()!,
        )
        const original = { ...stored, id: stored.id!, aggregateID: stored.aggregate_id }
        yield* sync.replayAll([original], { publish: false, verifyPrefix: true })
        yield* sync.replayAll([{ ...original, data: { name: "authority", id: "strict-history" } }], {
          publish: false,
          verifyPrefix: true,
        })
        yield* expectDefect(
          sync.replayAll([{ ...original, id: "evt_divergent", data: { ...original.data, name: "local version" } }], {
            publish: false,
            verifyPrefix: true,
          }),
          /conflict|diverg/i,
        )
        yield* expectDefect(
          sync.replayAll([{ ...original, data: { ...original.data, name: "same ID changed body" } }], {
            publish: false,
            verifyPrefix: true,
          }),
          /conflict|diverg/i,
        )
        expect(
          Database.use((db) => db.select().from(EventTable).where(eq(EventTable.id, stored.id!)).get()?.data.name),
        ).toBe("authority")
        yield* sync.claim("strict-history", "local-owner")
        yield* expectDefect(
          sync.replayAll([original], { publish: false, ownerID: "foreign-owner", verifyPrefix: true }),
          /conflict/i,
        )
        Database.use((db) => db.delete(EventTable).where(eq(EventTable.id, stored.id!)).run())
        yield* expectDefect(
          sync.replayAll([original], { publish: false, ownerID: "local-owner", verifyPrefix: true }),
          /conflict/i,
        )
        // Live checkpoint streams may legitimately cover history without a log;
        // that old no-op behavior is not an ownership-import acknowledgement.
        yield* sync.replayAll([original], { publish: false })
      }),
    ),
  )

  it.live(
    "verified imports adopt an unclaimed destination before workspace metadata changes",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { Created } = setup()
        const sync = yield* SyncEvent.Service
        yield* sync.run(Created, { id: "strict-adoption", name: "initial" })
        const stored = Database.use(
          (db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, "strict-adoption")).get()!,
        )
        const original = { ...stored, id: stored.id!, aggregateID: stored.aggregate_id }
        yield* sync.replayAll(
          [
            original,
            { ...original, id: "evt_new_owner", seq: stored.seq + 1, data: { ...original.data, name: "next" } },
          ],
          { publish: false, ownerID: "workspace-owner", verifyPrefix: true },
        )
        expect(
          Database.use(
            (db) =>
              db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, "strict-adoption")).get()
                ?.owner_id,
          ),
        ).toBe("workspace-owner")
      }),
    ),
  )

  describe("run", () => {
    it.live(
      "inserts event row",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          yield* SyncEvent.use.run(Created, { id: "evt_1", name: "first" })
          const rows = Database.use((db) => db.select().from(EventTable).all())
          expect(rows).toHaveLength(1)
          expect(rows[0].type).toBe("item.created.1")
          expect(rows[0].aggregate_id).toBe("evt_1")
        }),
      ),
    )

    it.live(
      "increments seq per aggregate",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          yield* SyncEvent.use.run(Created, { id: "evt_1", name: "first" })
          yield* SyncEvent.use.run(Created, { id: "evt_1", name: "second" })
          const rows = Database.use((db) => db.select().from(EventTable).all())
          expect(rows).toHaveLength(2)
          expect(rows[1].seq).toBe(rows[0].seq + 1)
        }),
      ),
    )

    it.live(
      "uses custom aggregate field from agg()",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Sent } = setup()
          yield* SyncEvent.use.run(Sent, { item_id: "evt_1", to: "james" })
          const rows = Database.use((db) => db.select().from(EventTable).all())
          expect(rows).toHaveLength(1)
          expect(rows[0].aggregate_id).toBe("evt_1")
        }),
      ),
    )

    it.live(
      "emits events",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          const events: Array<{
            type: string
            properties: { id: string; name: string }
          }> = []
          let resolve = () => {}
          const received = new Promise<void>((done) => {
            resolve = done
          })
          const bus = yield* Bus.Service
          const dispose = yield* bus.subscribeAllCallback((event) => {
            events.push(event)
            resolve()
          })
          try {
            yield* SyncEvent.use.run(Created, { id: "evt_1", name: "test" })
            yield* Effect.promise(() => received)
            expect(events).toHaveLength(1)
            expect(events[0]).toMatchObject({
              type: "item.created",
              properties: {
                id: "evt_1",
                name: "test",
              },
            })
          } finally {
            dispose()
          }
        }),
      ),
    )

    // Regression for the EffectBridge migration. GlobalBus.emit used to fire
    // synchronously inside the Database.effect post-commit callback. After the
    // migration it fires inside the forked publish Effect, AFTER bus.publish
    // completes. Consumers don't care about microsecond-level ordering, but
    // we still need to prove the emit actually fires.
    it.live(
      "emits sync events to GlobalBus after publishing to ProjectBus",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          // Filter for OUR specific event in the handler so we ignore any
          // stray sync events from other tests' lingering forks.
          const received = yield* Deferred.make<GlobalEvent>()
          const handler = (evt: GlobalEvent) => {
            if (evt.payload?.type === "sync" && evt.payload?.syncEvent?.type === "item.created.1") {
              Deferred.doneUnsafe(received, Effect.succeed(evt))
            }
          }
          GlobalBus.on("event", handler)
          try {
            yield* SyncEvent.use.run(Created, { id: "evt_global_1", name: "global" })
            const event = yield* awaitWithTimeout(
              Deferred.await(received),
              "timed out waiting for sync event on GlobalBus",
              "2 seconds",
            )
            expect(event.payload).toMatchObject({
              type: "sync",
              syncEvent: { type: "item.created.1", data: { id: "evt_global_1", name: "global" } },
            })
          } finally {
            GlobalBus.off("event", handler)
          }
        }),
      ),
    )
  })

  describe("replay", () => {
    it.live(
      "inserts event from external payload",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const id = MessageID.ascending()
          yield* SyncEvent.use.replay({
            id: "evt_1",
            type: "item.created.1",
            seq: 0,
            aggregateID: id,
            data: { id, name: "replayed" },
          })
          const rows = Database.use((db) => db.select().from(EventTable).all())
          expect(rows).toHaveLength(1)
          expect(rows[0].aggregate_id).toBe(id)
        }),
      ),
    )

    it.live(
      "throws on sequence mismatch",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const id = MessageID.ascending()
          yield* SyncEvent.use.replay({
            id: "evt_1",
            type: "item.created.1",
            seq: 0,
            aggregateID: id,
            data: { id, name: "first" },
          })
          yield* expectDefect(
            SyncEvent.use.replay({
              id: "evt_1",
              type: "item.created.1",
              seq: 5,
              aggregateID: id,
              data: { id, name: "bad" },
            }),
            /Sequence mismatch/,
          )
        }),
      ),
    )

    it.live(
      "throws on unknown event type",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          yield* expectDefect(
            SyncEvent.use.replay({
              id: "evt_1",
              type: "unknown.event.1",
              seq: 0,
              aggregateID: "x",
              data: {},
            }),
            /Unknown event type/,
          )
        }),
      ),
    )

    it.live(
      "replayAll accepts later chunks after the first batch",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          const id = MessageID.ascending()

          const one = yield* SyncEvent.use.replayAll([
            {
              id: "evt_1",
              type: SyncEvent.versionedType(Created.type, Created.version),
              seq: 0,
              aggregateID: id,
              data: { id, name: "first" },
            },
            {
              id: "evt_2",
              type: SyncEvent.versionedType(Created.type, Created.version),
              seq: 1,
              aggregateID: id,
              data: { id, name: "second" },
            },
          ])

          const two = yield* SyncEvent.use.replayAll([
            {
              id: "evt_3",
              type: SyncEvent.versionedType(Created.type, Created.version),
              seq: 2,
              aggregateID: id,
              data: { id, name: "third" },
            },
            {
              id: "evt_4",
              type: SyncEvent.versionedType(Created.type, Created.version),
              seq: 3,
              aggregateID: id,
              data: { id, name: "fourth" },
            },
          ])

          expect(one).toBe(id)
          expect(two).toBe(id)

          const rows = Database.use((db) => db.select().from(EventTable).all())
          expect(rows.map((row) => row.seq)).toEqual([0, 1, 2, 3])
        }),
      ),
    )

    it.live(
      "claims unowned event sequence on replay with ownerID",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          const id = MessageID.ascending()

          yield* SyncEvent.use.replay(
            {
              id: "evt_1",
              type: SyncEvent.versionedType(Created.type, Created.version),
              seq: 0,
              aggregateID: id,
              data: { id, name: "owned" },
            },
            { publish: false, ownerID: "owner-1" },
          )

          const row = Database.use((db) =>
            db
              .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
              .from(EventSequenceTable)
              .get(),
          )
          expect(row).toEqual({ seq: 0, ownerID: "owner-1" })
        }),
      ),
    )

    it.live(
      "ignores replay from a different owner after sequence is claimed",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          const id = MessageID.ascending()

          yield* SyncEvent.use.replay(
            {
              id: "evt_1",
              type: SyncEvent.versionedType(Created.type, Created.version),
              seq: 0,
              aggregateID: id,
              data: { id, name: "first" },
            },
            { publish: false, ownerID: "owner-1" },
          )
          yield* SyncEvent.use.replay(
            {
              id: "evt_2",
              type: SyncEvent.versionedType(Created.type, Created.version),
              seq: 1,
              aggregateID: id,
              data: { id, name: "ignored" },
            },
            { publish: false, ownerID: "owner-2" },
          )

          const events = Database.use((db) => db.select().from(EventTable).all())
          const sequence = Database.use((db) =>
            db
              .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
              .from(EventSequenceTable)
              .get(),
          )
          expect(events).toHaveLength(1)
          expect(events[0].id).toBe("evt_1")
          expect(sequence).toEqual({ seq: 0, ownerID: "owner-1" })
        }),
      ),
    )

    it.live(
      "claim updates the event sequence owner",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          const id = MessageID.ascending()

          yield* SyncEvent.use.run(Created, { id, name: "claimed" }, { publish: false })
          yield* SyncEvent.use.claim(id, "owner-1")
          yield* SyncEvent.use.claim(id, "owner-2")

          const row = Database.use((db) =>
            db
              .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
              .from(EventSequenceTable)
              .where(eq(EventSequenceTable.aggregate_id, id))
              .get(),
          )
          expect(row).toEqual({ seq: 0, ownerID: "owner-2" })
        }),
      ),
    )
    it.live(
      "guarded claim drains pending events before checking the ownership watermark",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const { Created } = setup()
          const sync = yield* SyncEvent.Service
          const id = "guarded"
          yield* sync.run(Created, { id, name: "initial" }, { publish: false })
          yield* sync.claim(id, "old-owner")
          const result = yield* Effect.all(
            [
              sync.run(Created, { id, name: "queued change" }, { publish: false }),
              sync.claimChecked(
                id,
                "new-owner",
                (db) =>
                  db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).get()?.seq === 0,
              ),
            ],
            { concurrency: "unbounded" },
          )
          expect(result[1]).toBe(false)
          expect(
            Database.use((db) =>
              db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).get(),
            ),
          ).toMatchObject({ seq: 1, owner_id: "old-owner" })
          expect(yield* sync.claimChecked(id, "new-owner", () => true)).toBe(true)
        }),
      ),
    )
  })
})
