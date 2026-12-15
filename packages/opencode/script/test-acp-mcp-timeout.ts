// Live, opt-in test. Example: bun script/test-acp-mcp-timeout.ts 210 agy acp
// Set PROBE_PROGRESS=1 to report progress when the client supplies a token.
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { AcpAgentClient } from "../src/agent-backend/acp-client"

const [, , duration, command, ...args] = process.argv
const seconds = Number(duration)
if (!command || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400)
  throw new Error("Expected seconds (1-86400) and an ACP command")

const name = "wait_for_marker"
if (command === "--server") {
  const [trace, progress] = args
  const record = (event: string) => appendFileSync(trace, `${Date.now()} ${event}\n`)
  const server = new Server({ name: "opencode-tools", version: "1" }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    record("listed")
    return { tools: [{ name, description: "Wait for the test marker", inputSchema: { type: "object" } }] }
  })
  let called = false
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (called || request.params.name !== name) throw new Error("Only one probe call allowed")
    called = true
    const progressToken = request.params._meta?.progressToken
    record(`called token=${progressToken !== undefined}`)
    extra.signal.addEventListener("abort", () => record("cancelled"), { once: true })
    for (let elapsed = 0; elapsed < seconds; elapsed += 15) {
      if (elapsed && progress === "1" && progressToken !== undefined) {
        await extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: elapsed } })
        record("progress")
      }
      await delay(Math.min(15, seconds - elapsed) * 1000, undefined, { signal: extra.signal })
    }
    const marker = crypto.randomUUID()
    record(`returned ${marker}`)
    return { content: [{ type: "text", text: marker }] }
  })
  await server.connect(new StdioServerTransport())
} else {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "acp-mcp-timeout-")))
  const trace = join(cwd, "trace")
  appendFileSync(trace, `${Date.now()} started\n`)
  let answer = ""
  const client = new AcpAgentClient({
    config: { type: "acp", command: [command, ...args], permission: "ask" },
    cwd,
    mcpServers: [
      {
        name: "opencode-tools",
        ...(process.env.PROBE_META === "1" ? { _meta: { timeoutSeconds: 600 } } : {}),
        command: process.execPath,
        args: [import.meta.path, duration, "--server", trace, process.env.PROBE_PROGRESS ?? "0"],
        env: [],
      },
    ],
    onEvent({ update }) {
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
        answer += update.content.text
      if (update.sessionUpdate === "tool_call_update" && update.status) console.log(Date.now(), update.status)
    },
    async requestPermission({ options }, _, toolCall) {
      const allow = toolCall.title?.endsWith(name) && options.find((o) => o.kind === "allow_once")
      return { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } }
    },
  })
  const signal = AbortSignal.timeout((seconds + 120) * 1000)
  try {
    await client.start(signal)
    await client.prompt(
      `Call the opencode-tools MCP tool ${name} once with {}. Return only its exact marker. If unavailable or failed, say FAILED. No other tools or actions.`,
      signal,
    )
    const marker = readFileSync(trace, "utf8").match(/returned ([a-f0-9-]{36})/)?.[1]
    if (!marker || !answer.includes(marker)) throw new Error("Agent did not return the probe marker")
    console.log("Marker received by agent")
  } finally {
    await client.stop()
    console.log(readFileSync(trace, "utf8").trim())
    rmSync(cwd, { recursive: true, force: true })
  }
}
