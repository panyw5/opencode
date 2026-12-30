import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { config as acpClientConfig } from "@/agent-backend/acp-client"
import { SessionChannel } from "@/agent-backend/channel"
import { AgentToolHost } from "@/agent-backend/tool-host"
import { AcpTurn } from "@/agent-backend/turn"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { Question } from "@/question"
import type { QuestionID } from "@/question/schema"
import { ScheduledTaskUnattended } from "@/scheduled-task/unattended"
import type { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { ToolRegistry } from "@/tool/registry"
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
    Question.defaultLayer,
    ToolRegistry.defaultLayer,
    Agent.defaultLayer,
    Plugin.defaultLayer,
    Config.defaultLayer,
    Bus.layer,
    LocationLifecycle.defaultLayer,
  ).pipe(Layer.provideMerge(instanceStore), Layer.provide(noopBootstrap)),
)

const LOG = "acp-turn.jsonl"

const fixtureConfig = {
  agent_backends: {
    antigravity: {
      type: "acp",
      command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
      permission: "ask",
      tools: ["question"],
      env: { ACP_FIXTURE_LOG: LOG },
    },
  },
}

type Record = { method?: string; pid?: number; params?: { prompt?: Array<{ text?: string }> } }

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

const prompts = (list: Record[]) =>
  list.filter((item) => item.method === "session/prompt").map((item) => item.params?.prompt?.[0]?.text)
const cancels = (list: Record[]) => list.filter((item) => item.method === "session/cancel").length

const text = (message: MessageV2.WithParts) =>
  message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")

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

const lastAssistant = (sessionID: SessionID) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const list = yield* sessions.messages({ sessionID })
    return list.filter((item) => item.info.role === "assistant").at(-1)!
  })

const questionArgs = {
  questions: [
    {
      question: "Which check should run next?",
      header: "Next check",
      options: [
        { label: "Tests", description: "Run tests" },
        { label: "Lint", description: "Run lint" },
      ],
    },
  ],
}

describe("SessionChannel turn lifecycle", () => {
  it.instance(
    "uses each scheduled permission mode on the same ACP connection and restores manual approval",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessions = yield* Session.Service
        const channel = yield* SessionChannel.Service
        const permission = yield* Permission.Service
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })
        const prompt = channel.prompt({ sessionID: session.id, parts: [{ type: "text", text: "permission" }] })
        const scheduled = (mode: "user" | "auto-internal" | "auto-all") =>
          prompt.pipe(Effect.provideService(ScheduledTaskUnattended.ModeRef, mode))
        const replyToRequest = Effect.fnUntraced(function* (turn: typeof prompt, mode: "user" | undefined) {
          const fiber = yield* turn.pipe(Effect.forkChild)
          const request = yield* pollWithTimeout(
            permission.list().pipe(Effect.map((list) => list.find((item) => item.sessionID === session.id))),
            "ACP permission did not reach the user",
          )
          expect(request.metadata.scheduledPermissionMode).toBe(mode)
          yield* permission.reply({ requestID: request.id, reply: "once" })
          expect(text(yield* Fiber.join(fiber))).toBe("PERMISSION_allow")
        })

        expect(text(yield* scheduled("auto-all"))).toBe("PERMISSION_allow")
        expect(text(yield* scheduled("auto-internal"))).toBe("PERMISSION_reject")
        yield* replyToRequest(scheduled("user"), "user")
        yield* replyToRequest(prompt, undefined)

        yield* sessions.setPermission({
          sessionID: session.id,
          permission: [{ permission: "external_directory", pattern: "*", action: "deny" }],
        })
        expect(text(yield* scheduled("auto-all"))).toBe("PERMISSION_reject")
        yield* sessions.setPermission({
          sessionID: session.id,
          permission: [{ permission: "external_agent_tool", pattern: "*", action: "deny" }],
        })
        expect(text(yield* scheduled("auto-all"))).toBe("PERMISSION_reject")

        const turns = (yield* records(ctx.directory)).filter((item) => item.method === "session/prompt")
        expect(turns).toHaveLength(6)
        expect(turns[0]?.pid).toBeNumber()
        expect(new Set(turns.map((item) => item.pid)).size).toBe(1)
        yield* channel.dispose(session.id)
      }),
    {
      git: true,
      config: {
        agent_backends: {
          antigravity: {
            ...fixtureConfig.agent_backends.antigravity,
            env: {
              ACP_FIXTURE_LOG: LOG,
              ACP_FIXTURE_SPARSE_PERMISSION: "1",
              ACP_FIXTURE_TARGET: "../outside-workspace/readme.md",
            },
          },
        },
      },
    },
    { timeout: 30000 },
  )

  test("only confirmed MCP limits constrain the question deadline", () => {
    expect(AgentToolHost.mcpTimeout("antigravity")).toBe(180_000)
    expect(AgentToolHost.mcpTimeout("codex")).toBe(300_000)
    expect(AgentToolHost.mcpTimeout("dsh")).toBe(60_000)
    expect(AgentToolHost.mcpTimeout("claude", "4000")).toBe(4000)
    expect(AgentToolHost.mcpTimeout("claude")).toBe(Infinity)
    expect(AgentToolHost.mcpTimeout("kiro", "4000")).toBe(Infinity)
  })

  it.instance(
    "persists the client's input parts under their client IDs",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessions = yield* Session.Service
        const channel = yield* SessionChannel.Service
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })
        const url = "data:image/png;base64,iVBORw0KGgo="
        const messageID = MessageID.ascending()
        const parts = [
          { id: PartID.ascending(), type: "text" as const, text: "pid" },
          { id: PartID.ascending(), type: "file" as const, mime: "image/png", filename: "a.png", url },
          { id: PartID.ascending(), type: "file" as const, mime: "image/png", filename: "b.png", url },
          {
            id: PartID.ascending(),
            type: "text" as const,
            text: "comment note",
            synthetic: true,
            metadata: { kind: "comment" },
          },
        ]

        yield* channel.prompt({ sessionID: session.id, messageID, parts })

        const users = (yield* sessions.messages({ sessionID: session.id })).filter((item) => item.info.role === "user")
        expect(users.map((item) => item.info.id)).toEqual([messageID])
        // The optimistic message the client rendered is exactly what was persisted.
        expect(users[0].parts.map(({ sessionID: _s, messageID: _m, ...part }) => part)).toEqual(parts)
        expect(prompts(yield* records(ctx.directory))).toEqual(["pid\n\nReferenced files:\n- a.png\n- b.png"])
        yield* channel.dispose(session.id)
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )

  it.instance(
    "Effect interruption closes the turn like Stop and only after the agent answered the prompt",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const channel = yield* SessionChannel.Service
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })

        const first = yield* startStalled(session.id, ctx.directory, "stall-ack")
        expect(AcpTurn.current(session.id)?.phase).toBe("open")
        yield* Fiber.interrupt(first)

        // Interrupt returned only after close: the fixture's late answer to the
        // cancelled prompt (sent 150ms after session/cancel) is already projected.
        expect(AcpTurn.current(session.id)).toBeUndefined()
        expect((yield* status.get(session.id)).type).toBe("idle")
        const old = yield* lastAssistant(session.id)
        expect(text(old)).toContain("OLD_A_LATE")
        if (old.info.role === "assistant") expect(old.info.time.completed).toBeNumber()
        const pid = text(old).match(/OLD_A_START pid=(\d+)/)?.[1]
        expect(pid).toBeString()

        const next = yield* channel.prompt({ sessionID: session.id, parts: [{ type: "text", text: "pid" }] })
        expect(text(next)).toBe(`PID=${pid}`)
        expect(cancels(yield* records(ctx.directory))).toBe(1)
        yield* channel.dispose(session.id)
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )

  it.instance(
    "a turn queued behind an interrupted turn never overlaps it, even when the connection is retired",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const channel = yield* SessionChannel.Service
        const original = acpClientConfig.cancelSettleMs
        acpClientConfig.cancelSettleMs = 300
        yield* Effect.addFinalizer(() => Effect.sync(() => (acpClientConfig.cancelSettleMs = original)))
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })
        const timeline: string[] = []
        const unsub = yield* bus.subscribeCallback(SessionStatus.Event.Status, (event) => {
          if (event.properties.sessionID === session.id) timeline.push(event.properties.status.type)
        })
        yield* Effect.addFinalizer(() => Effect.sync(unsub))

        const first = yield* startStalled(session.id, ctx.directory, "stall-ignore")
        const interrupting = yield* Fiber.interrupt(first).pipe(Effect.forkChild)
        const second = yield* channel
          .prompt({ sessionID: session.id, parts: [{ type: "text", text: "pid" }] })
          .pipe(Effect.forkChild)
        yield* Fiber.join(interrupting)
        const next = yield* Fiber.join(second)

        const old = yield* sessions.messages({ sessionID: session.id })
        const pid = old
          .map(text)
          .join("")
          .match(/OLD_A_START pid=(\d+)/)?.[1]
        expect(pid).toBeString()
        // The retired process never served the queued turn, so no stale text leaked.
        expect(text(next)).toMatch(/^PID=\d+$/)
        expect(text(next)).not.toBe(`PID=${pid}`)
        expect(text(next)).not.toContain("OLD_A")
        expect(prompts(yield* records(ctx.directory))).toEqual(["stall-ignore", "pid"])
        // Exactly one owner at a time: every busy is followed by an idle before the next busy.
        const collapsed = timeline.filter((item, index) => item !== timeline[index - 1])
        expect(collapsed).toEqual(["busy", "idle", "busy", "idle"])
        yield* channel.dispose(session.id)
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )

  it.instance(
    "Stop withdraws a host question exactly once even though the agent never cancels its MCP call",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const sessions = yield* Session.Service
        const question = yield* Question.Service
        const bus = yield* Bus.Service
        const channel = yield* SessionChannel.Service
        const session = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })

        const rejected: QuestionID[] = []
        const unsub = yield* bus.subscribeCallback(Question.Event.Rejected, (event) => {
          rejected.push(event.properties.requestID)
        })
        yield* Effect.addFinalizer(() => Effect.sync(unsub))

        const turn = yield* startStalled(session.id, ctx.directory, "stall-ack")
        const connection = AcpTurn.current(session.id)!.connection

        // A call from a different agent process is refused while the turn is open.
        const foreign = yield* AgentToolHost.call({
          advisor: "antigravity",
          sessionID: session.id,
          depth: 0,
          name: "question",
          arguments: questionArgs,
          connection: "retired-connection",
        })
        expect(foreign.isError).toBe(true)
        expect(foreign.text).toContain("retired agent connection")

        // The MCP request the agent leaves open: the fixture acks session/cancel
        // but never aborts this call.
        const startedAt = Date.now() - 3000
        const call = yield* AgentToolHost.call({
          advisor: "antigravity",
          startedAt,
          sessionID: session.id,
          depth: 0,
          name: "question",
          arguments: questionArgs,
          connection,
        }).pipe(Effect.forkChild)
        const asked = yield* pollWithTimeout(
          question.list().pipe(Effect.map((list) => list.find((item) => item.sessionID === session.id))),
          "host question did not appear",
        )
        expect(asked.expiresAt).toBe(startedAt + 178_000)
        expect(asked.fixedDeadline).toBe(true)
        expect(yield* question.focus({ requestID: asked.id, focused: true })).toEqual(asked)

        yield* channel.cancel(session.id)
        const result = yield* Fiber.join(call)
        yield* Fiber.join(turn)

        expect(result.isError).toBe(true)
        expect(result.text).toContain("turn ended")
        expect(yield* question.list()).toEqual([])
        const late = yield* question.reply({ requestID: asked.id, answers: [["Tests"]] }).pipe(Effect.exit)
        expect(late._tag).toBe("Failure")

        const parts = (yield* sessions.messages({ sessionID: session.id })).flatMap((item) => item.parts)
        const tool = parts.find((part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "question")
        expect(tool?.state.status).toBe("error")
        expect(JSON.stringify(tool?.state)).not.toContain("questionRequest")

        // A call that arrives after the turn closed never runs.
        const after = yield* AgentToolHost.call({
          advisor: "antigravity",
          sessionID: session.id,
          depth: 0,
          name: "question",
          arguments: questionArgs,
          connection,
        })
        expect(after.isError).toBe(true)
        expect(after.text).toContain("turn has ended")
        expect(yield* question.list()).toEqual([])

        const marker = "que_sentinel" as QuestionID
        yield* bus.publish(Question.Event.Rejected, { sessionID: SessionID.make("ses_sentinel"), requestID: marker })
        yield* pollWithTimeout(
          Effect.sync(() => (rejected.includes(marker) ? true : undefined)),
          "sentinel rejected event was not delivered",
        )
        expect(rejected.filter((id) => id !== marker)).toEqual([asked.id])
        yield* channel.dispose(session.id)
      }),
    { git: true, config: fixtureConfig },
    { timeout: 30000 },
  )
})
