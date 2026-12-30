import { describe, expect, test } from "bun:test"
import { RequestError } from "@agentclientprotocol/sdk"
import { Effect, Layer } from "effect"
import path from "node:path"
import { chmod, writeFile } from "node:fs/promises"
import { AcpChannelError } from "@/agent-backend/channel-error"
import { McpServers } from "@/agent-backend/mcp-servers"
import type { Config } from "@/config/config"
import { Server } from "@/server/server"
import { Advisor } from "@/session/external-schema"
import { SessionLineage } from "@/session/lineage"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"

const it = testEffect(Layer.empty)
const llmIt = testEffect(TestLLMServer.layer)
const fixture = `${import.meta.dir}/../fixture/acp-agent.mjs`

const config = {
  agent_backends: {
    codex: { type: "acp", command: [process.execPath, fixture] },
    claude: { type: "acp", command: [process.execPath, fixture] },
  },
  agent_channels: { idle_timeout_ms: 60_000 },
  mcp: { "test-mcp": { type: "local", command: [process.execPath, fixture] } },
} satisfies Partial<Config.Info>

const listConfig = {
  agent_backends: {
    codex: {
      type: "acp",
      command: [process.execPath, fixture],
      env: {
        ACP_FIXTURE_LIST_SESSIONS: "1",
        ACP_FIXTURE_LOAD_SESSION: "1",
        ACP_FIXTURE_REPLAY: "1",
      },
    },
  },
  agent_channels: { idle_timeout_ms: 60_000 },
} satisfies Partial<Config.Info>

const allowAll = [{ permission: "*", pattern: "*", action: "allow" as const }]

function call(instance: { directory: string }, route: string, init?: { method?: string; body?: unknown }) {
  return Effect.promise(async () => {
    const response = await Server.Default().app.request(route, {
      method: init?.method ?? "GET",
      headers: { "x-opencode-directory": instance.directory, "content-type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await response.text()
    let body: any
    try {
      body = text ? JSON.parse(text) : undefined
    } catch {
      body = text
    }
    return { status: response.status, body, text }
  })
}

const create = (instance: { directory: string }) =>
  call(instance, "/session", {
    method: "POST",
    body: { channel: { kind: "acp", advisor: "codex" }, permission: allowAll },
  })

const prompt = (instance: { directory: string }, sessionID: string, parts: unknown[]) =>
  call(instance, `/session/${sessionID}/message`, {
    method: "POST",
    body: { messageID: MessageID.ascending(), parts },
  })

const textPart = (text: string) => ({ id: PartID.ascending(), type: "text", text })

const textOf = (message: any) =>
  (message?.parts ?? [])
    .filter((part: any) => part.type === "text")
    .map((part: any) => part.text)
    .join("")

const messages = (instance: { directory: string }, sessionID: string) =>
  call(instance, `/session/${sessionID}/message`).pipe(Effect.map((result) => result.body as any[]))

describe("session-level external channel", () => {
  it.instance("CLI permissions are session scoped and only supported changes persist", () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const createCli = () => call(instance, "/session", { method: "POST", body: { channel: {kind:"cli",advisor:"codex"} } })
      const a = yield* createCli()
      const b = yield* createCli()
      const route = `/session/${a.body.id}/channel`
      const initial = yield* call(instance, route)
      expect(initial.body.mode).toBe("restricted")
      expect(initial.body.modes).toContainEqual({id:"workspace-write", name:"workspace-write"})
      expect((yield* call(instance, route, { method:"PATCH", body:{ mode:"workspace-write" } })).status).toBe(200)
      expect((yield* call(instance, route, { method:"PATCH", body:{ mode:"ask" } })).status).toBe(400)
      expect((yield* call(instance, route)).body.mode).toBe("workspace-write")
      expect((yield* call(instance, `/session/${b.body.id}/channel`)).body.mode).toBe("restricted")
      expect((yield* call(instance, route, { method:"PATCH", body:{ mode:"restricted" } })).status).toBe(200)
      expect((yield* call(instance, route)).body.mode).toBe("restricted")
    }),
  )
  it.instance("CLI rejects foreign identities, unsupported advisors and mixed channel state", () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      for (const channel of [
        { kind: "cli", advisor: "codex", cliSessionID: "foreign-id" },
        { kind: "cli", advisor: "codex", acpSessionID: "foreign-id" },
        { kind: "cli", advisor: "codex", mode: "other" },
        { kind: "cli", advisor: "devin" },
        { kind: "acp", advisor: "claude", cliSessionID: "foreign-id" },
      ]) {
        const result = yield* call(instance, "/session", { method: "POST", body: { channel } })
        expect(result.status).toBe(400)
      }
    }),
  )

  if (process.platform !== "win32") it.instance("CLI runs as a top-level session alongside ACP, binds one ID and resumes only its own history", () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const binary = path.join(instance.directory, "fixture-codex")
      const previous = process.env.OPENCODE_EXTERNAL_AGENTS
      yield* Effect.acquireRelease(
        Effect.sync(() => { process.env.OPENCODE_EXTERNAL_AGENTS = JSON.stringify({codex:{binaryPath: binary}}) }),
        () => Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_EXTERNAL_AGENTS
          else process.env.OPENCODE_EXTERNAL_AGENTS = previous
        }),
      )
      yield* Effect.promise(async () => {
        await writeFile(binary, `#!/usr/bin/env bun
const args = process.argv.slice(2)
// This fixture speaks only exec JSONL. Refuse history RPC without waiting for EOF.
if (args[0] === "app-server") process.exit(1)
const input = await Bun.stdin.text()
const seeded = input.includes("Reference history from an independent fork")
const id = seeded ? crypto.randomUUID() : args.includes("resume") ? args.at(-2) : "018f46a1-e696-7675-85b2-f3940ecca706"
const resumed = args.includes("resume") && args.includes(id)
console.log(JSON.stringify({ type: "thread.started", thread_id: id }))
if (input.endsWith("fail after bind")) process.exit(1)
console.log(JSON.stringify({ type: "item.completed", item: { id: "reply", type: "agent_message", text: seeded ? "seeded" : resumed ? "resumed" : "first" } }))
console.log(JSON.stringify({ type: "turn.completed" }))
`)
        await chmod(binary, 0o700)
      })
      const createCli = () => call(instance, "/session", { method: "POST", body: { title: "CLI", channel: { kind: "cli", advisor: "codex" } } })
      const created = yield* createCli()
      expect(created.status).toBe(200)
      expect(created.body.parentID).toBeUndefined()
      expect(created.body.external).toBeUndefined()
      const id = created.body.id
      expect((yield* call(instance, `/session/${id}/channel`)).body.sessionImport).toBe(false)
      const first = yield* prompt(instance, id, [textPart("first turn")])
      expect(first.status).toBe(200)
      expect(textOf(first.body)).toBe("first")
      const channel = (yield* call(instance, `/session/${id}`)).body.channel
      expect(channel).toMatchObject({ kind: "cli", advisor: "codex", cliSessionID: "018f46a1-e696-7675-85b2-f3940ecca706" })
      expect(channel.acpSessionID).toBeUndefined()
      expect(textOf((yield* prompt(instance, id, [textPart("second turn")])).body)).toBe("resumed")
      const other = yield* createCli()
      expect((yield* prompt(instance, other.body.id, [textPart("collision")])).status).not.toBe(200)
      expect((yield* call(instance, `/session/${other.body.id}`)).body.channel.cliSessionID).toBeUndefined()
      expect((yield* messages(instance, id)).map(textOf)).toEqual(["first turn", "first", "second turn", "resumed"])
      const makeBranch = (requestID: string) => Effect.gen(function* () {
        const request = { requestID, strategy: "context-seed", target: { backend: "cli", advisor: "codex" }, anchor: {kind: "end", basis: "local-snapshot"} }
        const preview = yield* call(instance, `/session/${id}/fork-preview`, {method: "POST", body: request})
        expect(preview.status).toBe(200)
        const branch = yield* call(instance, `/session/${id}/fork`, {method: "POST", body: {...request, expectedSnapshot:preview.body.snapshot, seedConsent:{previewHash:preview.body.previewHash,acceptOmissions:true}}})
        expect(branch.status).toBe(200)
        expect(branch.body.channel).toEqual({kind:"cli",advisor:"codex"})
        return branch.body.id
      })
      const branch = yield* makeBranch("cli-seed-success")
      expect(textOf((yield* prompt(instance, branch, [textPart("branch first")])).body)).toBe("seeded")
      expect(textOf((yield* prompt(instance, branch, [textPart("branch next")])).body)).toBe("resumed")
      expect(SessionLineage.byTarget(branch)?.seed?.delivery).toBe("admitted")
      expect((yield* call(instance, `/session/${branch}`)).body.channel.cliSessionID).not.toBe(channel.cliSessionID)
      const uncertain = yield* makeBranch("cli-seed-failure")
      expect((yield* prompt(instance, uncertain, [textPart("fail after bind")])).status).not.toBe(200)
      expect(SessionLineage.byTarget(uncertain)?.seed?.delivery).toBe("unknown")
      expect((yield* prompt(instance, uncertain, [textPart("retry")])).status).toBe(409)
    }), { config },
  )
  it.instance(
    "reports authentication required before the ACP session starts",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        expect(created.status).toBe(200)
        const failed = yield* prompt(instance, created.body.id, [textPart("hello")])
        expect(failed.status).toBe(400)
        expect(failed.body.message).toContain("Authentication is required for codex")
      }),
    {
      config: {
        ...config,
        agent_backends: {
          codex: { ...config.agent_backends.codex, env: { ACP_FIXTURE_AUTH: "1" } },
        },
      },
    },
  )

  it.instance(
    "publishes actionable ACP errors without persisting or returning vendor details",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        expect(created.status).toBe(200)
        for (const [scenario, hint] of [
          ["fixture-acp-reauth", "Authentication is required for codex"],
          ["fixture-acp-forbidden", "codex denied access"],
          ["fixture-acp-unknown", "codex ACP failed while processing the message"],
        ]) {
          const failed = yield* prompt(instance, created.body.id, [textPart(scenario)])
          expect(failed.status).toBe(400)
          expect(failed.body.message).toContain(hint)
          expect(failed.text).not.toContain("fixture-private")
          const history = JSON.stringify(yield* messages(instance, created.body.id))
          expect(history).toContain(hint)
          expect(history).not.toContain("fixture-private")
        }
      }),
    { config },
  )
  for (const advisor of Advisor.literals) {
    it.instance(
      `creates and sends the first message through the shared ACP channel (${advisor})`,
      () =>
        Effect.gen(function* () {
          const instance = yield* TestInstance
          const channel = { kind: "acp", advisor }
          const created = yield* call(instance, "/session", { method: "POST", body: { channel } })
          expect(created.status).toBe(200)
          expect(created.body.channel).toEqual(channel)
          const sessionID = created.body.id
          const sent = yield* call(instance, `/session/${sessionID}/prompt_async`, {
            method: "POST",
            body: { agent: advisor, messageID: MessageID.ascending(), parts: [textPart("hello")] },
          })
          expect(sent.status).toBe(204)
          yield* pollWithTimeout(
            Effect.gen(function* () {
              const list = yield* messages(instance, sessionID)
              return list.some(
                (message) =>
                  message.info.role === "assistant" &&
                  message.info.agent === advisor &&
                  textOf(message) === "ACP_REPLY_1: complete",
              ) ? true : undefined
            }),
            `first ACP reply for ${advisor}`,
          )
          const persisted = yield* call(instance, `/session/${sessionID}`)
          expect(persisted.body.channel).toMatchObject({ ...channel, acpSessionID: expect.any(String) })
        }),
      {
        config: {
          external_agents: { [advisor]: { enabled: true } },
          agent_backends: { [advisor]: { type: "acp", command: [process.execPath, fixture], tools: [] } },
          agent_channels: { mcp: [] },
        },
      },
    )
  }

  it.instance(
    "runs prompts through the selected ACP channel and exposes configured MCP servers",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        expect(created.status).toBe(200)
        expect(created.body.channel).toMatchObject({ kind: "acp", advisor: "codex" })
        const sessionID = created.body.id as string

        const first = yield* prompt(instance, sessionID, [textPart("hello")])
        expect(first.status).toBe(200)
        expect(first.body.info.role).toBe("assistant")
        expect(textOf(first.body)).toContain("ACP_REPLY_1: complete")
        expect(first.body.parts.some((part: any) => part.type === "tool" && part.tool === "external_tool")).toBe(true)

        const second = yield* prompt(instance, sessionID, [textPart("second")])
        expect(textOf(second.body)).toContain("ACP_REPLY_2: complete")

        const mcp = yield* prompt(instance, sessionID, [textPart("mcp")])
        expect(textOf(mcp.body)).toContain("MCP=test-mcp")
      }),
    { config },
  )

  it.instance(
    "stops a running channel turn without killing the session process",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        const sessionID = created.body.id as string

        const started = yield* call(instance, `/session/${sessionID}/prompt_async`, {
          method: "POST",
          body: { messageID: MessageID.ascending(), parts: [textPart("hang")] },
        })
        expect(started.status).toBe(204)

        // The user message is written before the agent starts; wait until the
        // startup phase ends so this stops a running turn, not the startup.
        yield* pollWithTimeout(
          Effect.gen(function* () {
            const list = yield* messages(instance, sessionID)
            const status = (yield* call(instance, "/session/status")).body?.[sessionID]
            return status?.type === "busy" && !status.phase && list.some(
              (message) =>
                message.info.role === "user" &&
                message.parts?.some((part: any) => part.type === "text" && part.text === "hang"),
            )
              ? true
              : undefined
          }),
          "hang prompt was not accepted",
          10000,
        )

        const aborted = yield* call(instance, `/session/${sessionID}/abort`, { method: "POST" })
        expect(aborted.status).toBe(200)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const list = yield* messages(instance, sessionID)
            const assistant = list.find((message) => message.info.role === "assistant")
            return assistant?.info.time.completed ? true : undefined
          }),
          "aborted channel turn did not finalize",
          10000,
        )

        const after = yield* prompt(instance, sessionID, [textPart("after")])
        expect(textOf(after.body)).toContain("ACP_REPLY_2: complete")
      }),
    { config },
  )

  it.instance(
    "exposes and updates the external agent model",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        const sessionID = created.body.id as string

        const first = yield* prompt(instance, sessionID, [textPart("hello")])
        expect(first.status).toBe(200)

        const options = yield* call(instance, `/session/${sessionID}/channel`)
        expect(options.status).toBe(200)
        expect(options.body.advisor).toBe("codex")
        expect(options.body.models.map((item: any) => item.id)).toEqual(["fixture/default", "fixture/other"])
        expect(options.body.model).toBe("fixture/default")

        const updated = yield* call(instance, `/session/${sessionID}/channel`, {
          method: "PATCH",
          body: { model: "fixture/other" },
        })
        expect(updated.status).toBe(200)
        expect(updated.body).toBe(true)

        const after = yield* call(instance, `/session/${sessionID}/channel`)
        expect(after.body.model).toBe("fixture/other")

        const reply = yield* prompt(instance, sessionID, [textPart("after model switch")])
        expect(textOf(reply.body)).toContain("ACP_REPLY_2: complete")
      }),
    { config },
  )

  for (const scenario of [
    {
      name: "guides the channel agent to call the exposed consult tool with a curated prompt",
      mention: "claude",
      tools: ["claude_consult"],
      guidance: [/for @claude, use the claude_consult tool/i, /self-contained prompt.*in your own words/i],
    },
    {
      name: "explains when the mentioned advisor's consult tool is not exposed",
      mention: "claude",
      tools: [],
      guidance: [/@claude.*claude_consult.*not exposed/i],
    },
    {
      name: "treats a self-mention as referring to the current channel agent",
      mention: "codex",
      tools: ["codex_consult"],
      guidance: [/@codex.*current agent.*do not start a separate consultation/i],
    },
  ]) {
    it.instance(
      scenario.name,
      () =>
        Effect.gen(function* () {
          const instance = yield* TestInstance
          // The in-process HTTP harness does not set a bridge URL. The fixture never connects to it.
          McpServers.setBridgeBaseUrl(new URL("http://127.0.0.1:1"))
          const created = yield* call(instance, "/session", {
            method: "POST",
            body: { title: "ACP mention fixture", channel: { kind: "acp", advisor: "codex" }, permission: allowAll },
          })
          expect(created.status).toBe(200)
          const sessionID = created.body.id as string
          const mention = `@${scenario.mention}`
          const text = `${mention} suggest a title for the readme`

          const result = yield* prompt(instance, sessionID, [
            textPart(text),
            {
              id: PartID.ascending(),
              type: "agent",
              name: scenario.mention,
              source: { value: mention, start: 0, end: mention.length },
            },
          ])
          expect(result.status).toBe(200)
          expect(textOf(result.body)).toBe("ACP_REPLY_1: complete")

          // The fixture never calls the MCP bridge. Only its own sample tool should be recorded.
          const history = yield* messages(instance, sessionID)
          expect(
            history.flatMap((message) => message.parts.filter((part: { type: string }) => part.type === "tool")),
          ).toEqual([expect.objectContaining({ tool: "external_tool" })])
          const children = yield* call(instance, `/session/${sessionID}/children`)
          expect(children.status).toBe(200)
          expect(children.body).toEqual([])

          // Inspect what reached the real ACP transport, rather than the persisted user text.
          const requests = yield* Effect.promise(async () => {
            const log = await Bun.file(path.join(instance.directory, "codex-acp.jsonl")).text()
            return log
              .trim()
              .split("\n")
              .map((line) => {
                const request: {
                  method: string
                  params?: { prompt?: { text?: string }[]; mcpServers?: { name: string }[] }
                } = JSON.parse(line)
                return request
              })
          })
          expect(requests.filter((request) => request.method === "initialize")).toHaveLength(1)
          const servers = requests.find((request) => request.method === "session/new")?.params?.mcpServers ?? []
          expect(servers.some((server) => server.name === "opencode-tools")).toBe(scenario.tools.length > 0)
          const prompts = requests.filter((request) => request.method === "session/prompt")
          expect(prompts).toHaveLength(1)
          const sent = prompts[0]?.params?.prompt?.map((block) => block.text ?? "").join("\n") ?? ""
          expect(sent).toContain(text)
          for (const guidance of scenario.guidance) expect(sent).toMatch(guidance)
          expect(
            yield* Effect.promise(() => Bun.file(path.join(instance.directory, "claude-acp.jsonl")).exists()),
          ).toBe(false)
        }),
      {
        config: {
          ...config,
          agent_backends: {
            codex: {
              ...config.agent_backends.codex,
              tools: scenario.tools,
              env: { ACP_FIXTURE_LOG: "codex-acp.jsonl" },
            },
            claude: { ...config.agent_backends.claude, env: { ACP_FIXTURE_LOG: "claude-acp.jsonl" } },
          },
        },
      },
    )
  }

  it.instance(
    "lists the agent's existing sessions for the workspace",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const listed = yield* call(instance, "/agent-backend/agent-sessions", {
          method: "POST",
          body: { advisor: "codex" },
        })
        expect(listed.status).toBe(200)
        expect(listed.body.supported).toBe(true)
        expect(listed.body.loadable).toBe(true)
        expect(listed.body.sessions.map((session: any) => session.id)).toEqual([
          "fixture-session-1",
          "fixture-session-2",
        ])
      }),
    { config: listConfig },
  )

  it.instance(
    "loads an existing agent session and replays its history",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* call(instance, "/session", {
          method: "POST",
          body: {
            channel: { kind: "acp", advisor: "codex", acpSessionID: "fixture-session-1" },
            permission: allowAll,
          },
        })
        expect(created.status).toBe(200)
        const sessionID = created.body.id as string

        const first = yield* prompt(instance, sessionID, [textPart("loaded")])
        expect(first.status).toBe(200)
        expect(textOf(first.body)).toContain("SESSION=fixture-session-1")

        const list = yield* messages(instance, sessionID)
        const users = list.filter((message) => message.info.role === "user")
        const assistants = list.filter((message) => message.info.role === "assistant")
        expect(users.some((message) => textOf(message).includes("replayed question"))).toBe(true)
        expect(users.some((message) => textOf(message).includes("replayed followup"))).toBe(true)
        expect(assistants.some((message) => textOf(message).includes("replayed answer"))).toBe(true)
        expect(assistants.some((message) => textOf(message).includes("replayed followup answer"))).toBe(true)
        // Replayed history precedes the live turn's user message.
        const order = users.map((message) => textOf(message))
        expect(order.findIndex((text) => text.includes("replayed question"))).toBeLessThan(
          order.findIndex((text) => text.includes("loaded")),
        )
      }),
    { config: listConfig },
  )

  llmIt.instance("auto-generates and manually regenerates titles for ACP channel sessions via fallback provider", () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const llm = yield* TestLLMServer
      const channelWithProvider = {
        ...config,
        model: "test/test-model",
        provider: {
          test: {
            name: "Test",
            id: "test",
            env: [],
            npm: "@ai-sdk/openai-compatible",
            models: {
              "test-model": {
                id: "test-model",
                name: "Test Model",
                attachment: false,
                reasoning: false,
                temperature: false,
                tool_call: true,
                release_date: "2025-01-01",
                limit: { context: 100000, output: 10000 },
                cost: { input: 0, output: 0 },
                options: {},
              },
            },
            options: {
              apiKey: "test-key",
              baseURL: llm.url,
            },
          },
        },
      }
      yield* Effect.promise(() =>
        writeFile(path.join(instance.directory, "opencode.json"), JSON.stringify(channelWithProvider, null, 2)),
      )

      const created = yield* create(instance)
      expect(created.status).toBe(200)
      const sessionID = created.body.id as string
      expect(created.body.title).toMatch(/^New session - /)

      // First turn auto-generates title in the background using the fallback provider.
      // TestLLMServer automatically replies "E2E Title" to title-generation requests.
      const first = yield* prompt(instance, sessionID, [textPart("investigate ACP channel title generation")])
      expect(first.status).toBe(200)

      const autoTitled = yield* pollWithTimeout(
        Effect.gen(function* () {
          const info = yield* call(instance, `/session/${sessionID}`)
          return info.body?.title === "E2E Title" ? info.body : undefined
        }),
        "ACP channel session did not auto-generate title",
        10000,
      )
      expect(autoTitled.title).toBe("E2E Title")

      // Rename the session, send a second turn, then trigger manual title regeneration.
      const renamed = yield* call(instance, `/session/${sessionID}`, {
        method: "PATCH",
        body: { title: "Manual Placeholder Title" },
      })
      expect(renamed.status).toBe(200)
      expect(renamed.body.title).toBe("Manual Placeholder Title")

      const second = yield* prompt(instance, sessionID, [textPart("add fallback model coverage")])
      expect(second.status).toBe(200)

      const regenerated = yield* call(instance, `/session/${sessionID}/generate_title`, { method: "POST" })
      expect(regenerated.status).toBe(200)
      expect(regenerated.body.title).toBe("E2E Title")

      const inputs = yield* llm.inputs
      expect(inputs.length).toBeGreaterThanOrEqual(2)
      const manualBody = JSON.stringify(inputs[inputs.length - 1])
      expect(manualBody).toContain("investigate ACP channel title generation")
      expect(manualBody).toContain("add fallback model coverage")
    }),
    // The agent gets a 5s window to publish its own title before OpenCode takes over.
    30_000,
  )

  llmIt.instance("lets OpenCode replace an ACP title that only echoes the first prompt", () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const llm = yield* TestLLMServer
      const echoed = "echo takeover check"
      yield* Effect.promise(() =>
        writeFile(
          path.join(instance.directory, "opencode.json"),
          JSON.stringify(
            {
              ...config,
              agent_backends: {
                codex: { type: "acp", command: [process.execPath, fixture], env: { ACP_FIXTURE_SESSION_TITLE: echoed } },
              },
              model: "test/test-model",
              provider: {
                test: {
                  name: "Test",
                  id: "test",
                  env: [],
                  npm: "@ai-sdk/openai-compatible",
                  models: {
                    "test-model": {
                      id: "test-model",
                      name: "Test Model",
                      attachment: false,
                      reasoning: false,
                      temperature: false,
                      tool_call: true,
                      release_date: "2025-01-01",
                      limit: { context: 100000, output: 10000 },
                      cost: { input: 0, output: 0 },
                      options: {},
                    },
                  },
                  options: { apiKey: "test-key", baseURL: llm.url },
                },
              },
            },
            null,
            2,
          ),
        ),
      )
      const created = yield* create(instance)
      expect(created.status).toBe(200)
      const sessionID = created.body.id as string
      const reply = yield* prompt(instance, sessionID, [textPart(echoed)])
      expect(reply.status).toBe(200)
      const echo = yield* pollWithTimeout(
        Effect.gen(function* () {
          const info = yield* call(instance, `/session/${sessionID}`)
          return info.body?.title === echoed ? info.body : undefined
        }),
        "ACP echo title was not used as the provisional title",
        10000,
      )
      expect(echo.title).toBe(echoed)
      const titled = yield* pollWithTimeout(
        Effect.gen(function* () {
          const info = yield* call(instance, `/session/${sessionID}`)
          return info.body?.title === "E2E Title" ? info.body : undefined
        }),
        "OpenCode did not take over the echoed ACP title",
        15000,
      )
      expect(titled.title).toBe("E2E Title")
    }),
    30_000,
  )

  it.instance(
    "applies ACP session_info_update titles for default-titled sessions without overwriting custom titles",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        expect(created.status).toBe(200)
        const sessionID = created.body.id as string

        const first = yield* prompt(instance, sessionID, [textPart("hello from acp")])
        expect(first.status).toBe(200)

        const synced = yield* pollWithTimeout(
          Effect.gen(function* () {
            const info = yield* call(instance, `/session/${sessionID}`)
            return info.body?.title === "ACP Reported Title" ? info.body : undefined
          }),
          "ACP session_info_update title was not synced",
          10000,
        )
        expect(synced.title).toBe("ACP Reported Title")

        // Custom title must not be overwritten by subsequent session_info_update events.
        const custom = yield* call(instance, "/session", {
          method: "POST",
          body: {
            title: "User Pinned Title",
            channel: { kind: "acp", advisor: "codex" },
            permission: allowAll,
          },
        })
        expect(custom.status).toBe(200)
        const customID = custom.body.id as string
        const reply = yield* prompt(instance, customID, [textPart("hello again")])
        expect(reply.status).toBe(200)
        const after = yield* call(instance, `/session/${customID}`)
        expect(after.body.title).toBe("User Pinned Title")
      }),
    {
      config: {
        agent_backends: {
          codex: {
            type: "acp",
            command: [process.execPath, fixture],
            env: { ACP_FIXTURE_SESSION_TITLE: "ACP Reported Title" },
          },
        },
        agent_channels: { idle_timeout_ms: 60_000 },
      },
    },
  )
})

describe("ACP error classification", () => {
  test("does not treat generic -32000 errors as authentication failures", () => {
    const error = AcpChannelError.from(
      "codex",
      "start",
      new RequestError(-32000, "fixture-private: server unavailable"),
    )
    expect(error.reason).toBe("adapter_error")
    expect(error.rpcCode).toBe(-32000)
    expect(error.message).not.toContain("fixture-private")
  })

  test("classifies authentication hints in RPC details", () => {
    const error = AcpChannelError.from("codex", "start", new RequestError(-32000, "fixture-private", { details: "Authentication is required" }))
    expect(error.reason).toBe("authentication")
    expect(error.message).not.toContain("fixture-private")
  })

  test("uses ordinary Error messages and string errors", () => {
    for (const error of [
      new Error("Authentication is required: fixture-private"),
      "Please sign in: fixture-private",
    ]) {
      const classified = AcpChannelError.from("codex", "start", error)
      expect(classified.reason).toBe("authentication")
      expect(classified.message).not.toContain("fixture-private")
    }

    expect(AcpChannelError.from("codex", "prompt", new Error("HTTP 403: fixture-private")).reason).toBe("access_denied")
    expect(AcpChannelError.from("codex", "start", new Error("connection refused")).reason).toBe("adapter_error")
  })
})

describe("channel creation and startup cancellation", () => {
  const gated = {
    ...config,
    agent_backends: {
      codex: {
        type: "acp",
        command: [
          process.execPath,
          "-e",
          `
            const fs = require("node:fs");
            fs.writeFileSync("acp-started", "1");
            const wait = () => fs.existsSync("acp-release") ? import(${JSON.stringify(fixture)}) : setTimeout(wait, 10);
            wait();
          `,
        ],
      },
    },
  } satisfies Partial<Config.Info>
  const started = (instance: { directory: string }) =>
    pollWithTimeout(
      Effect.promise(async () => ((await Bun.file(path.join(instance.directory, "acp-started")).exists()) ? true : undefined)),
      "ACP startup did not begin",
      10000,
    )
  it.instance(
    "writes the user message before the agent starts and reports the starting phase",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        expect(created.status).toBe(200)
        const sessionID = created.body.id as string
        const messageID = MessageID.ascending()
        const [reply, during] = yield* Effect.all(
          [
            call(instance, `/session/${sessionID}/message`, {
              method: "POST",
              body: { messageID, parts: [textPart("first while starting")] },
            }),
            Effect.gen(function* () {
              yield* started(instance)
              const status = yield* pollWithTimeout(
                call(instance, "/session/status").pipe(
                  Effect.map((result) => (result.body?.[sessionID]?.type === "busy" ? result.body[sessionID] : undefined)),
                ),
                "busy status was not published",
                10000,
              )
              const history = yield* messages(instance, sessionID)
              yield* Effect.promise(() => writeFile(path.join(instance.directory, "acp-release"), "1"))
              return { status, history }
            }),
          ],
          { concurrency: "unbounded" },
        )
        expect(during.status.phase).toBe("starting")
        expect(during.status.execution?.activeUserMessageID).toBe(messageID)
        expect(during.history.map((message: any) => message.info.id)).toEqual([messageID])
        expect(textOf(during.history[0])).toBe("first while starting")
        expect(reply.status).toBe(200)
        expect(textOf(reply.body)).toContain("ACP_REPLY_1")
        const after = yield* messages(instance, sessionID)
        expect(after.filter((message: any) => message.info.role === "user").map((message: any) => message.info.id)).toEqual([
          messageID,
        ])
        const status = (yield* call(instance, "/session/status")).body?.[sessionID]
        expect(status?.phase).toBeUndefined()
        const second = yield* prompt(instance, sessionID, [textPart("second")])
        expect(second.status).toBe(200)
        expect(textOf(second.body)).toContain("ACP_REPLY_2")
      }),
    { config: gated },
  )
  it.instance(
    "records one user message with an errored reply when the agent fails to start",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        expect(created.status).toBe(200)
        const sessionID = created.body.id as string
        const messageID = MessageID.ascending()
        const parts = [
          textPart("start will fail"),
          { id: PartID.ascending(), type: "file", mime: "image/png", filename: "a.png", url: "data:image/png;base64,AA==" },
        ]
        yield* call(instance, `/session/${sessionID}/message`, {
          method: "POST",
          body: { messageID, parts },
        })
        const history = yield* messages(instance, sessionID)
        const users = history.filter((message: any) => message.info.role === "user")
        expect(users.map((message: any) => message.info.id)).toEqual([messageID])
        expect(textOf(users[0])).toBe("start will fail")
        expect(users[0].parts.map((part: any) => part.id)).toEqual(parts.map((part) => part.id))
        const replies = history.filter((message: any) => message.info.role === "assistant")
        expect(replies).toHaveLength(1)
        expect(replies[0].info.parentID).toBe(messageID)
        expect(replies[0].info.error).toBeDefined()
      }),
    {
      config: {
        ...config,
        agent_backends: { codex: { type: "acp", command: [process.execPath, "-e", "process.exit(3)"] } },
      },
    },
  )
  it.instance(
    "returns the same persisted session for concurrent client-minted IDs",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const id = SessionID.descending()
        const body = {
          id,
          title: "Concurrent create",
          channel: { kind: "acp", advisor: "codex" },
        }
        const results = yield* Effect.all(
          Array.from({ length: 24 }, () => call(instance, "/session", { method: "POST", body })),
          { concurrency: "unbounded" },
        )

        for (const result of results) {
          expect(result.status).toBe(200)
          expect(result.body.id).toBe(id)
          expect(result.body).toEqual(results[0].body)
        }

        const replay = yield* call(instance, "/session", {
          method: "POST",
          body: { ...body, title: "Must not overwrite" },
        })
        expect(replay.status).toBe(200)
        expect(replay.body).toEqual(results[0].body)
      }),
    { config },
  )

  it.instance(
    "aborts a pending start without reporting adapter failure and allows retry",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const created = yield* create(instance)
        expect(created.status).toBe(200)
        const sessionID = created.body.id

        const [stopped, aborted] = yield* Effect.all(
          [
            prompt(instance, sessionID, [textPart("cancel during startup")]),
            Effect.gen(function* () {
              yield* pollWithTimeout(
                Effect.promise(async () =>
                  (await Bun.file(path.join(instance.directory, "acp-started")).exists()) ? true : undefined,
                ),
                "ACP startup did not begin",
                10000,
              )
              return yield* call(instance, `/session/${sessionID}/abort`, {
                method: "POST",
              })
            }),
          ],
          { concurrency: "unbounded" },
        )

        expect(aborted.status).toBe(200)
        expect(stopped.text).not.toContain("Check the adapter configuration")
        expect(stopped.text).not.toContain("AcpChannelError")

        const history = JSON.stringify(yield* messages(instance, sessionID))
        expect(history).not.toContain("Check the adapter configuration")

        const after = yield* prompt(instance, sessionID, [textPart("retry")])
        expect(after.status).toBe(200)
        expect(textOf(after.body)).toContain("ACP_REPLY_1: complete")
      }),
    {
      config: {
        ...config,
        agent_backends: {
          codex: {
            type: "acp",
            command: [
              process.execPath,
              "-e",
              `
                const fs = require("node:fs");
                if (fs.existsSync("acp-started")) {
                  import(${JSON.stringify(fixture)});
                } else {
                  fs.writeFileSync("acp-started", "1");
                  process.stdin.resume();
                  setInterval(() => {}, 1000);
                }
              `,
            ],
          },
        },
      },
    },
  )
})
