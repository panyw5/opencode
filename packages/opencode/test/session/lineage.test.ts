import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { BackgroundJob } from "@/background/job"
import { Bus } from "@/bus"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Storage } from "@/storage/storage"
import { Database, asc, eq } from "@/storage/db"
import { SyncEvent } from "@/sync"
import { EventTable } from "@/sync/event.sql"
import { Session } from "@/session/session"
import { SessionHistory } from "@/session/history"
import { SessionStatus } from "@/session/status"
import { SessionLineage } from "@/session/lineage"
import { testEffect } from "../lib/effect"

for (const experimentalWorkspaces of [false, true])
  for (const experimentalEventSystem of [false, true]) {
    const flags = RuntimeFlags.layer({ experimentalWorkspaces, experimentalEventSystem })
    const sync = SyncEvent.layer.pipe(Layer.provide([flags, Bus.layer]))
    const lineage = SessionLineage.layer.pipe(Layer.provide(sync))
    const sessions = Session.layer.pipe(
      Layer.provide([
        BackgroundJob.defaultLayer,
        Bus.layer,
        Storage.defaultLayer,
        flags,
        sync,
        lineage,
        SessionHistory.defaultLayer,
        SessionStatus.defaultLayer,
      ]),
    )
    const it = testEffect(sessions)
    it.instance(
      `lineage events are durable with workspaces=${experimentalWorkspaces}, v2=${experimentalEventSystem}`,
      () =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const a = yield* session.create({})
          const b = yield* session.fork({ sessionID: a.id })
          const info = SessionLineage.byTarget(b.id)!
          yield* session.remove(a.id)
          const events = Database.use((db) =>
            db.select().from(EventTable).where(eq(EventTable.aggregate_id, info.id)).orderBy(asc(EventTable.seq)).all(),
          )
          expect(events.map((row) => row.seq)).toEqual(events.map((_, i) => i))
          expect(events[0].type).toBe("session.fork.prepared.1")
          expect(events.at(-1)?.type).toBe("session.fork.endpoint.deleted.1")
          expect(events.length).toBeGreaterThan(2)
          expect((yield* session.get(b.id)).id).toBe(b.id)
        }),
    )
  }
