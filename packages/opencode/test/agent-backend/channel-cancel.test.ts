import { describe, expect } from "bun:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { config as acpClientConfig } from "@/agent-backend/acp-client"
import { SessionChannel } from "@/agent-backend/channel"
import { Bus } from "@/bus"
import { Permission } from "@/permission"
import type { PermissionID } from "@/permission/schema"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { LocationLifecycle } from "@/project/location-lifecycle"
import type { MessageV2 } from "@/session/message-v2"
import { SessionID } from "@/session/schema"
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
    Permission.defaultLayer,
    Bus.layer,
    LocationLifecycle.defaultLayer,
  ).pipe(Layer.provideMerge(instanceStore), Layer.provide(noopBootstrap)),
)

const LOG = "acp-cancel.jsonl"

const fixtureConfig = {
  agent_backends: {
    antigravity: {
      type: "acp",
      command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
      permission: "ask",
      env: { ACP_FIXTURE_LOG: LOG },
    },
  },
}

type Record = { method?: string; params?: { prompt?: Array<{ text?: string }> }; cancelled?: boolean }

/** Every JSON-RPC message the fixture agents received, across all spawned processes. */
const records = (directory: string) =>
  Effect.promise(() =>
    readFile(path.join(directory, LOG), "utf8")
      .catch(() => "")
      .then((raw) =>
        raw
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record),
      ),
  )

const prompts = (list: Record[]) => list.filter((item) => item.method === "session/prompt").map((item) => item.params?.prompt?.[0]?.text)
const cancels = (list: Record[]) => list.filter((item) => item.method === "session/cancel").length

const text = (message: MessageV2.WithParts) =>
  message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")

/** Starts a stalled turn and returns once the agent has received its prompt. */
const startStalled = (sessionID: SessionID, directory: string, prompt: "stall-ack" | "stall-ignore") =>
  Effect.gen(function* () {
    const channel = yield* SessionChannel.Service
    const fiber = yield* channel.prompt({ sessionID, parts: [{ type: "text", text: prompt }] }).pipe(Effect.forkChild)
    yield* pollWithTimeout(
      records(directory).pipe(Effect.map((list) => (prompts(list).includes(prompt) ? true : undefined))),
      `fixture did not receive ${prompt}`,
    )
    return fiber
  })

describe("SessionChannel Stop", () => {
  it.instance(
    "waits for the cancelled prompt to settle before the next turn reuses the connection",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const channel = yield* SessionChannel.Service
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })

        const first = yield* startStalled(session.id, ctx.directory, "stall-ack")
        yield* channel.cancel(session.id)
        // A second Stop click (or the UI's abort plus cancel) must not send session/cancel again.
        yield* channel.cancel(session.id)
        const second = yield* channel
          .prompt({ sessionID: session.id, parts: [{ type: "text", text: "pid" }] })
          .pipe(Effect.forkChild)

        const old = yield* Fiber.join(first)
        const next = yield* Fiber.join(second)

        const pid = text(old).match(/OLD_A_START pid=(\d+)/)?.[1]
        expect(pid).toBeString()
        expect(text(old)).toContain("OLD_A_LATE")
        expect(text(next)).toBe(`PID=${pid}`)
        expect(text(next)).not.toContain("OLD_A")
        expect(next.info.role).toBe("assistant")
        if (next.info.role === "assistant") expect(next.info.error).toBeUndefined()

        const list = yield* records(ctx.directory)
        expect(cancels(list)).toBe(1)
        expect(prompts(list).filter((item) => item === "stall-ack")).toHaveLength(1)
        expect((yield* status.get(session.id)).type).toBe("idle")
        yield* channel.dispose(session.id)
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )

  it.instance(
    "retires a connection whose cancelled prompt never settles and serves the queued turn from a new one",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const channel = yield* SessionChannel.Service
        const original = acpClientConfig.cancelSettleMs
        acpClientConfig.cancelSettleMs = 300
        yield* Effect.addFinalizer(() => Effect.sync(() => (acpClientConfig.cancelSettleMs = original)))
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })

        const first = yield* startStalled(session.id, ctx.directory, "stall-ignore")
        yield* channel.cancel(session.id)
        // Queued behind the stalled turn: it must not reach the old process,
        // which would answer the cancelled prompt with stale text first.
        const second = yield* channel
          .prompt({ sessionID: session.id, parts: [{ type: "text", text: "pid" }] })
          .pipe(Effect.forkChild)

        const old = yield* Fiber.join(first)
        const next = yield* Fiber.join(second)

        const pid = text(old).match(/OLD_A_START pid=(\d+)/)?.[1]
        expect(pid).toBeString()
        expect(text(old)).not.toContain("OLD_A_LATE")
        expect(text(next)).toMatch(/^PID=\d+$/)
        expect(text(next)).not.toBe(`PID=${pid}`)
        if (old.info.role === "assistant") expect(old.info.time.completed).toBeNumber()

        const list = yield* records(ctx.directory)
        expect(cancels(list)).toBe(1)
        // The cancelled prompt is never re-sent to the replacement process.
        expect(prompts(list)).toEqual(["stall-ignore", "pid"])
        expect((yield* status.get(session.id)).type).toBe("idle")

        const again = yield* channel.prompt({ sessionID: session.id, parts: [{ type: "text", text: "pid" }] })
        expect(text(again)).toBe(text(next))
        yield* channel.dispose(session.id)
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )

  it.instance(
    "withdraws a pending ACP permission exactly once on Stop and the next turn succeeds",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessions = yield* Session.Service
        const permission = yield* Permission.Service
        const bus = yield* Bus.Service
        const channel = yield* SessionChannel.Service
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })

        const seen: Array<{ requestID: PermissionID; reply: Permission.Reply }> = []
        const unsub = yield* bus.subscribeCallback(Permission.Event.Replied, (event) => {
          seen.push({ requestID: event.properties.requestID, reply: event.properties.reply })
        })
        yield* Effect.addFinalizer(() => Effect.sync(unsub))

        const first = yield* channel
          .prompt({ sessionID: session.id, parts: [{ type: "text", text: "permission" }] })
          .pipe(Effect.forkChild)
        const request = yield* pollWithTimeout(
          permission.list().pipe(Effect.map((list) => list.find((item) => item.sessionID === session.id))),
          "pending ACP permission request did not appear",
        )

        yield* channel.cancel(session.id)
        yield* Fiber.join(first)
        expect(yield* permission.list()).toHaveLength(0)
        const late = yield* permission.reply({ requestID: request.id, reply: "once" }).pipe(Effect.exit)
        expect(late._tag).toBe("Failure")

        const next = yield* channel.prompt({ sessionID: session.id, parts: [{ type: "text", text: "pid" }] })
        expect(text(next)).toMatch(/^PID=\d+$/)

        // Bus delivery is ordered: once the sentinel arrives, every earlier event has too.
        const marker = "per_sentinel" as PermissionID
        yield* bus.publish(Permission.Event.Replied, {
          sessionID: SessionID.make("session_sentinel"),
          requestID: marker,
          reply: "reject",
        })
        yield* pollWithTimeout(
          Effect.sync(() => (seen.some((item) => item.requestID === marker) ? true : undefined)),
          "sentinel replied event was not delivered",
        )
        expect(seen.filter((item) => item.requestID !== marker)).toEqual([{ requestID: request.id, reply: "reject" }])
        expect(cancels(yield* records(ctx.directory))).toBe(1)
        yield* channel.dispose(session.id)
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )
})
