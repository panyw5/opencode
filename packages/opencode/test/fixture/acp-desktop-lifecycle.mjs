import assert from "node:assert/strict"
import { appendFileSync, existsSync } from "node:fs"
import { createInterface } from "node:readline"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const [trace] = process.argv.slice(2)
const sessionId = "acp-desktop-lifecycle"
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
const record = (event, scenario) => appendFileSync(trace, `${JSON.stringify({ event, scenario, pid: process.pid })}\n`)
const chunk = (text) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  })
let bridge
let active

async function prompt(turn) {
  const { scenario } = turn
  if (scenario === "chat" || scenario === "next") {
    chunk(`FIXTURE REPLY ${scenario.toUpperCase()}`)
    return
  }
  if (scenario === "stop-chat") {
    chunk("FIXTURE CHAT STILL RUNNING")
    await new Promise((resolve) => (turn.finish = resolve))
    return
  }
  assert.ok(bridge, "Missing opencode-tools bridge")
  if (scenario === "queued" || scenario === "queued-timeout") {
    chunk("FIXTURE READY FOR QUEUE")
    while (!existsSync(`${trace}.queued`) && !turn.cancelled) await new Promise((resolve) => setTimeout(resolve, 50))
    if (turn.cancelled) return
  }
  const client = new Client({ name: "acp-desktop-lifecycle", version: "1.0.0" })
  turn.client = client
  try {
    await client.connect(
      new StdioClientTransport({
        command: bridge.command,
        args: bridge.args,
        env: Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])),
        stderr: "inherit",
      }),
    )
    const timeout = scenario === "timeout" || scenario === "queued-timeout"
    const question = timeout || ["question", "stop-question", "queued"].includes(scenario)
    const background = scenario === "background"
    const tool = question ? "question" : background ? "gpt_pro_consult" : "project_task_list"
    const catalog = await client.listTools()
    assert.ok(
      catalog.tools.some(({ name }) => name === tool),
      `Missing MCP tool ${tool}`,
    )
    const result = await client.callTool({
      name: tool,
      arguments: question
        ? {
            ...(timeout ? { timeout: 1 } : {}),
            questions: [
              {
                header: "Fixture choice",
                question: "Which fixture option?",
                options: [
                  { label: "Review fixture", description: "Deterministic answer" },
                  { label: "Skip fixture", description: "Unused answer" },
                ],
              },
            ],
          }
        : background
          ? { prompt: "Fixture background consultation", background: true }
          : {},
    })
    if (turn.cancelled) return
    if (timeout) {
      assert.ok(result.isError && JSON.stringify(result.content).includes("timed out"))
      chunk("FIXTURE QUESTION EXPIRED")
      return
    }
    assert.ok(!result.isError, JSON.stringify(result.content))
    assert.ok(
      JSON.stringify(result.content).includes(
        question ? "Review fixture" : background ? "fixture-background-consult" : "[]",
      ),
    )
    chunk(`FIXTURE REPLY ${scenario.toUpperCase()}`)
  } finally {
    await client.close()
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (method === "session/new") {
    bridge = params.mcpServers.find((server) => server.name === "opencode-tools")
    send({ id, result: { sessionId } })
  } else if (method === "session/cancel") {
    if (!active) continue
    active.cancelled = true
    record("cancel", active.scenario)
    active.finish?.()
    void active.client?.close().catch(() => {})
  } else if (method === "session/prompt") {
    const text = params.prompt
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
    const scenario = text
      .match(/\bACP_FIXTURE_(CHAT|STOP_CHAT|NEXT|QUESTION|TIMEOUT|QUEUED|QUEUED_TIMEOUT|STOP_QUESTION|PERMISSION|STOP_PERMISSION|BACKGROUND)\b/)?.[1]
      .toLowerCase()
      .replace("_", "-")
    if (active || !scenario) {
      send({ id, error: { code: -32603, message: active ? "Overlapping ACP prompts" : "Unknown fixture prompt" } })
      continue
    }
    const turn = { scenario, cancelled: false, client: undefined }
    active = turn
    record("prompt", scenario)
    void (async () => {
      try {
        await prompt(turn)
        send({ id, result: { stopReason: turn.cancelled ? "cancelled" : "end_turn" } })
      } catch (error) {
        if (!turn.cancelled) process.stderr.write(`[acp fixture] ${scenario}: ${String(error)}\n`)
        if (turn.cancelled) send({ id, result: { stopReason: "cancelled" } })
        else send({ id, error: { code: -32603, message: String(error) } })
      } finally {
        active = undefined
      }
    })()
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: `Unsupported fixture method: ${method}` } })
  }
}
