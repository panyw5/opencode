import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import path from "node:path"
import { writeFile } from "node:fs/promises"
import { McpServers } from "@/agent-backend/mcp-servers"
import type { Config } from "@/config/config"
import { Server } from "@/server/server"
import { Advisor } from "@/session/external-schema"
import { MessageID, PartID } from "../../src/session/schema"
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

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const list = yield* messages(instance, sessionID)
            return list.some(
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
