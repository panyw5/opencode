import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { Bus } from "@/bus"
import { Database } from "@/storage/db"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import * as RunMonitor from "@/session/run-monitor"
import * as RunOwner from "@/session/run-owner"
import { RunOwnerTable } from "@/session/run-owner.sql"
import { testEffect, pollWithTimeout } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, RunMonitor.defaultLayer, Bus.layer))

it.instance("first observation after a crash releases the dead owner and publishes a newer idle revision", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const target = yield* sessions.create({})
    const other = yield* sessions.create({})
    const live = RunOwner.acquire(other.id, "native")
    if (!live) throw new Error("missing live run")
    const revision = Date.now() * 1000 + 5_000_000
    const owner = RunOwner.acquire(target.id, "native")
    if (!owner) throw new Error("missing run")
    const exited = { ownerID: "old-desktop:unknown", pid: 2147483646 }
    expect(RunOwner.confirmedDead(exited)).toBe(true)
    Database.use((db) =>
      db
        .update(RunOwnerTable)
        .set({
          pid: exited.pid,
          owner_id: exited.ownerID,
          status_snapshot: {
            runID: owner.runID,
            status: { type: "busy", execution: { revision, queuedUserMessageIDs: [] } },
          },
        })
        .where(eq(RunOwnerTable.session_id, target.id))
        .run(),
    )
    const bus = yield* Bus.Service
    let idle: number | undefined
    yield* bus.subscribeCallback(SessionStatus.Event.Status, ({ properties }) => {
      if (properties.sessionID === target.id && properties.status.type === "idle")
        idle = properties.status.execution?.revision
    })
    yield* (yield* RunMonitor.Service).init()
    const after = yield* pollWithTimeout(
      Effect.sync(() => idle),
      "dead run never published idle",
    )
    expect(after).toBeGreaterThan(revision)
    expect(RunOwner.active(target.id)).toBeUndefined()
    expect(RunOwner.active(other.id)).toEqual(live)
    expect(RunOwner.release(live)).toBe(true)
  }),
)
