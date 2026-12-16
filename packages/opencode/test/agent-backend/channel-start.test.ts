import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { SessionChannel } from "@/agent-backend/channel"
import { Permission } from "@/permission"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { testEffect } from "../lib/effect"

const fixtureCommand = [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`]
const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))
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

describe("SessionChannel startup", () => {
  it.instance(
    "keeps the user's message and records the error when ACP startup fails",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const channel = yield* SessionChannel.Service
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "kiro" } })
        const messageID = MessageID.ascending()

        const exit = yield* channel
          .prompt({ sessionID: session.id, messageID, parts: [{ type: "text", text: "hello" }] })
          .pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")

        const messages = yield* sessions.messages({ sessionID: session.id })
        expect(messages.map((msg) => msg.info.role)).toEqual(["user", "assistant"])
        expect(messages[0].info.id).toBe(messageID)
        expect(messages[0].parts).toMatchObject([{ type: "text", text: "hello" }])
        const reply = messages[1].info
        expect(reply.role === "assistant" && reply.parentID).toBe(messageID)
        expect(reply.role === "assistant" && reply.error).toMatchObject({
          name: "UnknownError",
          data: { message: expect.stringContaining("while starting the session") },
        })
      }),
    { git: true, config: { agent_backends: { kiro: { type: "acp", command: ["/nonexistent/acp-fixture-binary"] } } } },
    { timeout: 30000 },
  )

  it.instance(
    "waits for model options that arrive after session/new",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const channel = yield* SessionChannel.Service
        const session = yield* sessions.create({
          channel: { kind: "acp", advisor: "kiro", model: "fixture/other" },
        })
        const options = yield* channel.options(session.id)
        expect(options.model).toBe("fixture/other")
        yield* channel.dispose(session.id)
      }),
    {
      git: true,
      config: {
        agent_backends: {
          kiro: { type: "acp", command: fixtureCommand, env: { ACP_FIXTURE_CONFIG_OPTIONS: "late" } },
        },
      },
    },
    { timeout: 30000 },
  )
})
