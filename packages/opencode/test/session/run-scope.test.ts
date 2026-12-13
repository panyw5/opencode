import { expect } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Session } from "@/session/session"
import { MessageID, PartID } from "@/session/schema"
import { ModelID, ProviderID } from "@/provider/schema"
import * as RunScope from "@/session/run-scope"
import * as RunOwner from "@/session/run-owner"
import { EffectBridge } from "@/effect/bridge"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, CrossSpawnSpawner.defaultLayer))

it.instance("only a verifiable PID mismatch permits recovery, and old releases cannot close a new run", () =>
  Effect.gen(function* () {
    const session = yield* (yield* Session.Service).create({})
    const first = RunOwner.acquire(session.id, "acp")
    if (!first) throw new Error("Missing initial run")
    expect(RunOwner.acquire(session.id, "native")).toBeUndefined()
    expect(RunOwner.confirmedDead({ ...first, ownerID: "legacy" })).toBe(false)
    if (!first.ownerID.endsWith(":unknown")) {
      expect(RunOwner.confirmedDead({ ...first, ownerID: "previous:1" })).toBe(true)
    }
    expect(RunOwner.release(first)).toBe(true)
    const next = RunOwner.acquire(session.id, "acp")
    if (!next) throw new Error("Missing next run")
    expect(next.epoch).toBe(first.epoch + 1)
    expect(RunOwner.release(first)).toBe(false)
    expect(RunOwner.active(session.id)).toEqual(next)
    expect(RunOwner.release(next)).toBe(true)
  }),
)

it.instance("recovery cannot borrow a parent run to finalize a live child", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({})
    const child = yield* sessions.create({ parentID: parent.id })
    const writes: string[] = []
    yield* RunScope.execute(
      child.id,
      "acp",
      RunScope.execute(
        parent.id,
        "native",
        Effect.gen(function* () {
          yield* RunScope.recover(
            child.id,
            Effect.sync(() => {
              writes.push("child")
            }),
          )
          yield* RunScope.recover(
            parent.id,
            Effect.sync(() => {
              writes.push("parent")
            }),
          )
          expect(writes).toEqual(["parent"])
          expect(RunOwner.active(child.id)).toBeDefined()
        }),
      ),
    )
    expect(RunOwner.active(parent.id)).toBeUndefined()
    expect(RunOwner.active(child.id)).toBeUndefined()
  }),
)

it.instance("a callback from an older run cannot overwrite messages or parts after handoff", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const session = yield* sessions.create({})
    const message = {
      id: MessageID.ascending(),
      sessionID: session.id,
      role: "user" as const,
      time: { created: Date.now() },
      agent: "build",
      model: { providerID: ProviderID.make("fixture"), modelID: ModelID.make("fixture") },
    }
    const part = { id: PartID.ascending(), messageID: message.id, sessionID: session.id, type: "text" as const }
    const old = yield* RunScope.execute(
      session.id,
      "native",
      Effect.gen(function* () {
        yield* sessions.updateMessage(message)
        yield* sessions.updatePart({ ...part, text: "before" })
        return yield* EffectBridge.make()
      }),
    )
    yield* RunScope.execute(
      session.id,
      "native",
      Effect.gen(function* () {
        yield* sessions.updatePart({ ...part, text: "current" })
        const late = yield* Effect.exit(old.run(sessions.updatePart({ ...part, text: "stale" })))
        expect(Exit.isFailure(late)).toBe(true)
        const overwrite = yield* Effect.exit(old.run(sessions.updateMessage({ ...message, agent: "stale" })))
        expect(Exit.isFailure(overwrite)).toBe(true)
        const rows = yield* sessions.messages({ sessionID: session.id })
        expect(rows[0]?.info.agent).toBe("build")
        expect(rows[0]?.parts[0]).toMatchObject({ text: "current" })
      }),
    )
    expect(RunOwner.active(session.id)).toBeUndefined()
  }),
)
