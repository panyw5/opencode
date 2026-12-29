import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { ChannelLifecycle } from "@/agent-backend/channel-lifecycle"
import { SessionChannel } from "@/agent-backend/channel"
import { Bus } from "@/bus"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { MessageID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { requireInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))
const instanceStore = InstanceStore.defaultLayer.pipe(Layer.provide(noopBootstrap))

const it = testEffect(
  Layer.mergeAll(
    SessionChannel.defaultLayer,
    Session.defaultLayer,
    SessionStatus.defaultLayer,
    Bus.defaultLayer,
    LocationLifecycle.defaultLayer.pipe(Layer.provide(instanceStore)),
  ),
)

const fixtureConfig = {
  agent_backends: {
    antigravity: {
      type: "acp" as const,
      command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
      permission: "opencode" as const,
    },
  },
}

const replyText = (message: { parts: Array<{ type: string; text?: string }> }) =>
  message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("")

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

it.instance(
  "publishes queuedUserMessageIDs for queued ACP prompts and supports deleting queued messages",
  () =>
    Effect.gen(function* () {
      yield* requireInstance
      const sessions = yield* Session.Service
      const statuses = yield* SessionStatus.Service
      const bus = yield* Bus.Service
      const channel = yield* SessionChannel.Service
      const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })

      const seenQueued: string[][] = []
      const unsub = yield* bus.subscribeCallback(SessionStatus.Event.Status, (event) => {
        if (event.properties.sessionID !== session.id) return
        if (event.properties.status.type === "busy" && event.properties.status.execution) {
          seenQueued.push([...event.properties.status.execution.queuedUserMessageIDs])
        }
      })
      yield* Effect.addFinalizer(() => Effect.sync(unsub))

      const firstID = MessageID.ascending()
      const queuedID = MessageID.ascending()
      const keptID = MessageID.ascending()

      const first = yield* channel
        .prompt({ sessionID: session.id, messageID: firstID, parts: [{ type: "text", text: "stall-ack" }] })
        .pipe(Effect.forkChild)

      yield* pollWithTimeout(
        statuses.get(session.id).pipe(
          Effect.map((s) => (s.type === "busy" && s.execution?.activeAssistantMessageID ? true : undefined)),
        ),
        "first ACP turn did not become active",
      )

      const queued = yield* channel
        .prompt({ sessionID: session.id, messageID: queuedID, parts: [{ type: "text", text: "cancel-me" }] })
        .pipe(Effect.forkChild)

      const kept = yield* channel
        .prompt({ sessionID: session.id, messageID: keptID, parts: [{ type: "text", text: "pid" }] })
        .pipe(Effect.forkChild)

      yield* pollWithTimeout(
        statuses.get(session.id).pipe(
          Effect.map((s) =>
            s.type === "busy" &&
            s.execution?.queuedUserMessageIDs.includes(queuedID) &&
            s.execution?.queuedUserMessageIDs.includes(keptID)
              ? s
              : undefined,
          ),
        ),
        "queued ACP prompts did not appear in SessionStatus.execution.queuedUserMessageIDs",
      )

      const removed = yield* channel.deleteQueuedMessage(
        session.id,
        queuedID,
        sessions.removeMessage({ sessionID: session.id, messageID: queuedID }),
      )
      expect(removed).toBe(true)

      const afterDelete = yield* statuses.get(session.id)
      expect(afterDelete.type).toBe("busy")
      if (afterDelete.type === "busy") {
        expect(afterDelete.execution?.queuedUserMessageIDs).toEqual([keptID])
      }

      // Flush interrupts the active turn and immediately runs the remaining queued turn.
      yield* channel.flush(session.id)

      const queuedExit = yield* Fiber.await(queued)
      expect(Exit.isFailure(queuedExit)).toBe(true)
      yield* Fiber.await(first)
      const keptReply = yield* Fiber.join(kept)
      expect(replyText(keptReply)).toMatch(/^PID=\d+$/)
      expect(seenQueued.some((ids) => ids.includes(queuedID) && ids.includes(keptID))).toBe(true)

      const messages = yield* sessions.messages({ sessionID: session.id })
      expect(messages.some((m) => m.info.id === queuedID)).toBe(false)
      expect(messages.some((m) => m.info.id === keptID)).toBe(true)
      yield* channel.dispose(session.id)
    }),
  { git: true, config: fixtureConfig },
  { timeout: 30000 },
)
