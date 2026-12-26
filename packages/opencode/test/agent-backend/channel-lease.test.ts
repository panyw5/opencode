import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { SessionChannel } from "@/agent-backend/channel"
import { Permission } from "@/permission"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { requireInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const fixtureCommand = [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`]

const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ run: Effect.void }),
)

const instanceStore = InstanceStore.defaultLayer.pipe(Layer.provide(noopBootstrap))

const it = testEffect(
  Layer.mergeAll(
    SessionChannel.defaultLayer,
    Session.defaultLayer,
    SessionStatus.defaultLayer,
    Permission.defaultLayer,
    LocationLifecycle.defaultLayer,
  ).pipe(Layer.provideMerge(instanceStore), Layer.provide(noopBootstrap)),
)

const leaseCount = (lifecycle: LocationLifecycle.Interface, locationID: Parameters<typeof lifecycle.snapshot>[0]) =>
  lifecycle.snapshot(locationID).pipe(
    Effect.map((snap) => (snap.runtime.tag === "stopped" || snap.runtime.tag === "stopping" ? 0 : snap.runtime.leases)),
    Effect.catch(() => Effect.succeed(0)),
  )

const expectLeases = (
  lifecycle: LocationLifecycle.Interface,
  locationID: Parameters<typeof lifecycle.snapshot>[0],
  expected: number,
) =>
  pollWithTimeout(
    leaseCount(lifecycle, locationID).pipe(Effect.map((leases) => (leases === expected ? true : undefined))),
    `lease count did not become ${expected}`,
  )

const fixtureConfig = {
  agent_backends: {
    antigravity: {
      type: "acp",
      command: fixtureCommand,
      permission: "ask",
    },
  },
}

describe("SessionChannel location lease", () => {
  it.instance(
    "holds a location lease across an ACP turn and prevents idle disposal while awaiting permission",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const lifecycle = yield* LocationLifecycle.Service
        const sessions = yield* Session.Service
        const permission = yield* Permission.Service
        const channel = yield* SessionChannel.Service

        const original = LocationLifecycle.config.idleDisposalMs
        LocationLifecycle.config.idleDisposalMs = 80

        try {
          // Simulate the initial http-request admission releasing before the
          // forked ACP prompt runs so an idle timer would otherwise fire.
          yield* lifecycle.provide({ directory: ctx.directory, purpose: "http-request" }, Effect.void)

          const session = yield* sessions.create({
            channel: { kind: "acp", advisor: "antigravity" },
          })

          const promptFiber = yield* channel
            .prompt({
              sessionID: session.id,
              parts: [{ type: "text", text: "permission" }],
            })
            .pipe(Effect.forkChild)

          const req = yield* pollWithTimeout(
            permission.list().pipe(
              Effect.map((list) => list.find((item) => item.sessionID === session.id)),
            ),
            "pending ACP permission request did not appear",
          )

          yield* expectLeases(lifecycle, ctx.location.id, 1)

          // Wait well past idleDisposalMs while awaiting user permission:
          // the active session-run lease must keep the runtime alive.
          yield* Effect.sleep("260 millis")

          const snap = yield* lifecycle.snapshot(ctx.location.id)
          expect(snap.runtime.tag).toBe("running")
          if (snap.runtime.tag === "running") {
            expect(snap.runtime.leases).toBe(1)
          }

          yield* permission.reply({ requestID: req.id, reply: "once" })

          const result = yield* Fiber.join(promptFiber)
          const text = result.parts
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("")
          expect(text).toContain("PERMISSION_allow")

          yield* expectLeases(lifecycle, ctx.location.id, 0)
          yield* channel.dispose(session.id)
        } finally {
          LocationLifecycle.config.idleDisposalMs = original
        }
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )

  it.instance(
    "releases the location lease when an ACP turn is cancelled",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const lifecycle = yield* LocationLifecycle.Service
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const channel = yield* SessionChannel.Service

        const session = yield* sessions.create({
          channel: { kind: "acp", advisor: "antigravity" },
        })

        const promptFiber = yield* channel
          .prompt({
            sessionID: session.id,
            parts: [{ type: "text", text: "hang" }],
          })
          .pipe(Effect.forkChild)

        // Busy also covers initialization, and the user message is written before
        // the agent starts. Wait for the startup phase to end so this exercises
        // cancelling a running turn, not aborting startup.
        yield* pollWithTimeout(
          Effect.gen(function* () {
            const rows = yield* sessions.messages({ sessionID: session.id })
            const current = yield* status.get(session.id)
            return rows.some((row) => row.info.role === "user") && current.type === "busy" && !current.phase
              ? true
              : undefined
          }),
          "ACP channel did not start the turn",
        )
        expect((yield* status.get(session.id)).type).toBe("busy")
        yield* expectLeases(lifecycle, ctx.location.id, 1)
        yield* channel.recover(session.id)
        expect((yield* status.get(session.id)).type).toBe("busy")

        yield* channel.cancel(session.id)
        yield* Fiber.join(promptFiber)

        yield* expectLeases(lifecycle, ctx.location.id, 0)
        yield* channel.dispose(session.id)
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )

  it.instance(
    "recovers a persisted unfinished reply without replaying the prompt, and can send a new turn",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const channel = yield* SessionChannel.Service

        for (const action of ["read", "stop"] as const) {
          const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })
          const first = yield* channel.prompt({ sessionID: session.id, parts: [{ type: "text", text: "first" }] })
          if (first.info.role !== "assistant") throw new Error("Expected an ACP assistant reply")
          yield* channel.dispose(session.id)
          // A sidecar killed mid-stream leaves this persisted shape without an owner.
          yield* sessions.updateMessage({ ...first.info, time: { created: first.info.time.created } })
          if (action === "read") yield* channel.recover(session.id)
          else {
            yield* channel.options(session.id) // The UI may have loaded an idle client already.
            yield* channel.cancel(session.id)
          }

          const recovered = yield* sessions.messages({ sessionID: session.id })
          expect(recovered).toHaveLength(2)
          const reply = recovered.find((item) => item.info.id === first.info.id)
          if (reply?.info.role !== "assistant") throw new Error("Expected the original ACP reply")
          expect(reply.info.error?.name).toBe("MessageAbortedError")
          expect(reply.info.time.completed).toBeNumber()
          expect(reply.parts).toEqual(first.parts)

          const next = yield* channel.prompt({ sessionID: session.id, parts: [{ type: "text", text: "loaded" }] })
          expect(next.info.id).not.toBe(first.info.id)
          const acpSessionID = (yield* sessions.get(session.id)).channel?.acpSessionID
          expect(acpSessionID).toBeString()
          expect(next.parts.some((part) => part.type === "text" && part.text === `SESSION=${acpSessionID}`)).toBe(true)
          yield* channel.dispose(session.id)
        }
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )

  it.instance(
    "releases the location lease when ACP startup fails",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const lifecycle = yield* LocationLifecycle.Service
        const sessions = yield* Session.Service
        const channel = yield* SessionChannel.Service

        const session = yield* sessions.create({
          channel: { kind: "acp", advisor: "antigravity" },
        })

        const exit = yield* channel
          .prompt({
            sessionID: session.id,
            parts: [{ type: "text", text: "hello" }],
          })
          .pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
        yield* expectLeases(lifecycle, ctx.location.id, 0)
      }),
    {
      git: true,
      config: {
        agent_backends: {
          antigravity: {
            type: "acp",
            command: ["/nonexistent/acp-fixture-binary"],
          },
        },
      },
    },
    { timeout: 30000 },
  )

  it.instance(
    "honors explicit agent_channels.timeout_ms and releases the lease on timeout",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const lifecycle = yield* LocationLifecycle.Service
        const sessions = yield* Session.Service
        const channel = yield* SessionChannel.Service

        const session = yield* sessions.create({
          channel: { kind: "acp", advisor: "antigravity" },
        })

        const exit = yield* channel
          .prompt({
            sessionID: session.id,
            parts: [{ type: "text", text: "hang" }],
          })
          .pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
        yield* expectLeases(lifecycle, ctx.location.id, 0)
      }),
    {
      git: true,
      config: {
        ...fixtureConfig,
        agent_channels: { timeout_ms: 120 },
      },
    },
    { timeout: 30000 },
  )
})
