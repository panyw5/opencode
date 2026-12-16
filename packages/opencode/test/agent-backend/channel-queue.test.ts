import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { ChannelLifecycle } from "@/agent-backend/channel-lifecycle"
import { SessionID } from "@/session/schema"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

it.effect("a new ACP turn cannot overtake the previous idle publication", () =>
  Effect.gen(function* () {
    const lifecycle = new ChannelLifecycle()
    const id = SessionID.descending()
    const publishing = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    const events: string[] = []
    const turn = () => lifecycle.turn(id, "acp", (_, queue) => Effect.sync(() => {
      expect(queue.busy).toBe(false)
      queue.busy = true
      events.push("busy")
    }), Effect.gen(function* () {
      yield* Deferred.succeed(publishing, undefined)
      yield* Deferred.await(resume)
      events.push("idle")
    }))
    const first = yield* turn().pipe(Effect.forkChild)
    yield* Deferred.await(publishing)
    expect(lifecycle.active(id)).toBe(true)
    const next = yield* turn().pipe(Effect.forkChild({ startImmediately: true }))
    expect(events).toEqual(["busy"])
    yield* Deferred.succeed(resume, undefined)
    yield* Fiber.join(first)
    yield* Fiber.join(next)
    expect(events).toEqual(["busy", "idle", "busy", "idle"])
    expect(lifecycle.active(id)).toBe(false)
  }),
)

it.effect("a failed reservation cannot release a different startup or bypass shutdown", () =>
  Effect.gen(function* () {
    const lifecycle = new ChannelLifecycle()
    const owner = new AbortController()
    const other = new AbortController()
    const reserve = (id: string, token: AbortController) => lifecycle.reserve(id, token, 1, () => Effect.succeed(false))
    yield* reserve("first", owner)
    expect(Exit.isFailure(yield* Effect.exit(reserve("first", other)))).toBe(true)
    lifecycle.release("first", other)
    expect(Exit.isFailure(yield* Effect.exit(reserve("next", other)))).toBe(true)
    lifecycle.release("first", owner)
    yield* reserve("next", other)
    yield* lifecycle.shutdown()
    lifecycle.release("next", other)
    expect(Exit.isFailure(yield* Effect.exit(reserve("first", owner)))).toBe(true)
  }),
)
