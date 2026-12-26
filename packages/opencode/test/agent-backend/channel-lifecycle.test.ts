import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { SessionChannel } from "@/agent-backend/channel"
import type { Config } from "@/config/config"
import { Permission } from "@/permission"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { LocationLifecycle } from "@/project/location-lifecycle"
import type { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { requireInstance } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const noopBootstrap = Layer.mock(InstanceBootstrap.Service, { run: Effect.void })
const instanceStore = InstanceStore.defaultLayer.pipe(Layer.provide(noopBootstrap))
const it = testEffect(
  Layer.mergeAll(
    SessionChannel.defaultLayer,
    Session.defaultLayer,
    SessionStatus.defaultLayer,
    LocationLifecycle.defaultLayer,
    Permission.defaultLayer,
  ).pipe(Layer.provideMerge(instanceStore), Layer.provide(noopBootstrap)),
)
const cliInstance = process.platform === "win32" ? it.instance.skip : it.instance

const acpLog = "fixture-acp.jsonl"
const cliReady = "fixture-cli.pid"
const config = {
  agent_backends: {
    antigravity: {
      type: "acp",
      command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
      env: { ACP_FIXTURE_LOG: acpLog, ACP_FIXTURE_CLOSE: "1", ACP_FIXTURE_LOAD_SESSION: "1" },
      permission: "ask",
    },
  },
  agent_channels: { max_processes: 1, idle_timeout_ms: 60_000, timeout_ms: 15_000 },
} satisfies Partial<Config.Info>
const instance = { git: true, config }
const timeout = { timeout: 30_000 }

const setup = Effect.fnUntraced(function* () {
  const { directory } = yield* requireInstance
  const channel = yield* SessionChannel.Service
  const sessions = yield* Session.Service
  const logPath = path.join(directory, acpLog)
  yield* Effect.promise(() => Bun.write(logPath, ""))
  const methods = Effect.promise(async () =>
    (await Bun.file(logPath).text()).split("\n").flatMap((line) => {
      const method = /"method":"([^"]+)"/.exec(line)?.[1]
      if (method) return [method]
      return line.includes('"id":"permission"') ? ["permission reply"] : []
    }),
  )
  const prompt = (sessionID: Session.Info["id"], text: string) =>
    channel.prompt({ sessionID, parts: [{ type: "text", text }] })
  return { channel, sessions, methods, prompt, directory }
})

const setupCli = Effect.fnUntraced(function* (directory: string) {
  const binary = path.join(directory, "fixture-codex")
  const readyPath = path.join(directory, cliReady)
  yield* Effect.promise(() =>
    writeFile(
      binary,
      `#!/usr/bin/env bun
if (process.argv[2] === "app-server") process.exit(1)
const prompt = await Bun.stdin.text()
if (prompt === "hold CLI") {
  await Bun.write(${JSON.stringify(readyPath)}, String(process.pid))
  setInterval(() => {}, 60_000)
} else {
  console.log(JSON.stringify({ type: "thread.started", thread_id: crypto.randomUUID() }))
  console.log(JSON.stringify({ type: "item.completed", item: { id: "reply", type: "agent_message", text: "CLI complete" } }))
  console.log(JSON.stringify({ type: "turn.completed" }))
}
`,
      { mode: 0o700 },
    ),
  )
  const previous = process.env.OPENCODE_EXTERNAL_AGENTS
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.env.OPENCODE_EXTERNAL_AGENTS = JSON.stringify({
        codex: { binaryPath: binary, configHome: path.join(directory, "codex-home") },
      })
    }),
    () =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.OPENCODE_EXTERNAL_AGENTS
        else process.env.OPENCODE_EXTERNAL_AGENTS = previous
      }),
  )
  return pollWithTimeout(
    Effect.promise(async () => {
      const ready = Bun.file(readyPath)
      if (!(await ready.exists())) return undefined
      const pid = Number(await ready.text())
      return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
    }),
    "CLI fixture did not receive its prompt",
  )
})

const textOf = (message: MessageV2.WithParts) =>
  message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")

const awaitQueuedTurn = Effect.fnUntraced(function* () {
  const { location } = yield* requireInstance
  const lifecycle = yield* LocationLifecycle.Service
  yield* pollWithTimeout(
    lifecycle
      .snapshot(location.id)
      .pipe(Effect.map(({ runtime }) => (runtime.tag === "running" && runtime.leases === 2 ? true : undefined))),
    "the queued ACP prompt did not acquire its location lease",
  )
})

describe("SessionChannel process lifecycle", () => {
  cliInstance(
    "rejects a new ACP process while CLI is active and admits it after CLI cancellation",
    () =>
      Effect.gen(function* () {
        const { channel, sessions, methods, prompt, directory } = yield* setup()
        const awaitCli = yield* setupCli(directory)
        const cli = yield* sessions.create({ channel: { kind: "cli", advisor: "codex" } })
        const acp = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })
        const running = yield* prompt(cli.id, "hold CLI").pipe(Effect.forkChild)
        const pid = yield* awaitCli.pipe(
          Effect.raceFirst(
            Fiber.join(running).pipe(Effect.andThen(Effect.fail(new Error("CLI finished before cancellation")))),
          ),
        )

        const blocked = yield* prompt(acp.id, "blocked").pipe(Effect.exit)
        expect(Exit.isFailure(blocked) ? Cause.squash(blocked.cause) : undefined).toMatchObject({
          message: expect.stringMatching(/process limit/i),
        })
        expect(yield* methods).toEqual([])
        // The user message is written before startup; the rejection is its reply.
        const rejected = yield* sessions.messages({ sessionID: acp.id })
        expect(rejected.map((row) => row.info.role)).toEqual(["user", "assistant"])
        expect(JSON.stringify(rejected[1].info.error)).toMatch(/process limit/i)
        expect(process.kill(pid, 0)).toBe(true)

        yield* channel.cancel(cli.id)
        yield* awaitWithTimeout(Fiber.join(running), "CLI turn did not settle after cancellation", "5 seconds")
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
        expect(textOf(yield* prompt(acp.id, "after cancellation"))).toContain("ACP_REPLY_1")
        expect((yield* methods).filter((method) => method === "initialize")).toHaveLength(1)
        yield* channel.dispose(acp.id)
      }),
    instance,
    timeout,
  )

  cliInstance(
    "reclaims an idle ACP process to admit CLI and restores ACP on the next turn",
    () =>
      Effect.gen(function* () {
        const { channel, sessions, methods, prompt, directory } = yield* setup()
        yield* setupCli(directory)
        const cli = yield* sessions.create({ channel: { kind: "cli", advisor: "codex" } })
        const acp = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })
        expect(textOf(yield* prompt(acp.id, "warm up ACP"))).toContain("ACP_REPLY_1")
        const bound = (yield* sessions.get(acp.id)).channel?.acpSessionID
        const pid = Number(/^acp-fixture-(\d+)$/.exec(bound ?? "")?.[1])
        expect(pid).toBeGreaterThan(0)
        expect(process.kill(pid, 0)).toBe(true)

        expect(textOf(yield* prompt(cli.id, "run CLI"))).toBe("CLI complete")
        expect(yield* methods).toContain("fixture/released")
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
        expect(textOf(yield* prompt(acp.id, "loaded"))).toBe(`SESSION=${bound}`)
        const restored = yield* methods
        expect(restored.filter((method) => method === "initialize")).toHaveLength(2)
        expect(restored).toContain("session/load")
        yield* channel.dispose(acp.id)
      }),
    instance,
    timeout,
  )

  it.instance(
    "serializes concurrent ACP prompts on the same process",
    () =>
      Effect.gen(function* () {
        const { channel, sessions, methods, prompt } = yield* setup()
        const permission = yield* Permission.Service
        const acp = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })
        const active = yield* prompt(acp.id, "permission").pipe(Effect.forkChild)
        const request = yield* pollWithTimeout(
          permission.list().pipe(Effect.map((list) => list.find((item) => item.sessionID === acp.id))),
          "ACP fixture did not request permission for the first prompt",
        )
        const queued = yield* prompt(acp.id, "queued turn").pipe(Effect.forkChild)
        yield* awaitQueuedTurn()
        expect((yield* methods).filter((method) => method === "session/prompt")).toHaveLength(1)

        yield* permission.reply({ requestID: request.id, reply: "once" })
        expect(textOf(yield* Fiber.join(active))).toContain("PERMISSION_allow")
        expect(textOf(yield* Fiber.join(queued))).toContain("ACP_REPLY_2")
        const protocol = yield* methods
        expect(protocol.filter((method) => method === "session/prompt" || method === "permission reply")).toEqual([
          "session/prompt",
          "permission reply",
          "session/prompt",
        ])
        expect(protocol.filter((method) => method === "initialize")).toHaveLength(1)
        yield* channel.dispose(acp.id)
      }),
    instance,
    timeout,
  )

  it.instance(
    "cancels both the active and queued ACP prompts and accepts a fresh turn",
    () =>
      Effect.gen(function* () {
        const { channel, sessions, methods, prompt } = yield* setup()
        const status = yield* SessionStatus.Service
        const acp = yield* sessions.create({ channel: { kind: "acp", advisor: "antigravity" } })
        const active = yield* prompt(acp.id, "hang").pipe(Effect.forkChild)
        yield* pollWithTimeout(
          methods.pipe(Effect.map((seen) => (seen.includes("session/prompt") ? true : undefined))),
          "ACP fixture did not receive the first prompt",
        ).pipe(
          Effect.raceFirst(
            Fiber.join(active).pipe(Effect.andThen(Effect.fail(new Error("ACP finished before cancellation")))),
          ),
        )
        const queued = yield* prompt(acp.id, "queued turn").pipe(Effect.forkChild)
        yield* awaitQueuedTurn()

        yield* channel.cancel(acp.id)
        yield* awaitWithTimeout(Fiber.join(active), "active ACP turn did not settle after cancellation", "5 seconds")
        const aborted = yield* awaitWithTimeout(Fiber.await(queued), "queued ACP turn did not settle", "5 seconds")
        const protocol = yield* methods
        if (Exit.isSuccess(aborted)) throw new Error(`queued input ran: ${protocol.join(",")} ${textOf(aborted.value)}`)
        const reason = Cause.squash(aborted.cause)
        expect(reason instanceof Error ? reason.name : String(reason)).toBe("AbortError")
        expect(protocol).toContain("session/cancel")
        expect(protocol.filter((method) => method === "session/prompt")).toHaveLength(1)
        expect((yield* status.get(acp.id)).type).toBe("idle")
        expect(textOf(yield* prompt(acp.id, "unicode after ACP cancellation"))).toContain("你好\u2028世界")
        yield* channel.dispose(acp.id)
      }),
    instance,
    timeout,
  )
})
