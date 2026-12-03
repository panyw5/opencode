// Minimal ACP agent that connects to the `opencode-tools` MCP server it is handed
// in session/new and calls tools on demand. Prompt format: `bridge <tool> <json args>`;
// `bridge-list` only reports the tool names the bridge offers.
import { createInterface } from "node:readline"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const sessionId = `acp-bridge-${process.pid}`
let servers = []
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n")
const reply = (id, result) => send({ id, result })
const update = (value) => send({ method: "session/update", params: { sessionId, update: value } })
const text = (value) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })

async function withBridge(fn) {
  const server = servers.find((item) => item.name === "opencode-tools")
  if (!server) return text("NO_BRIDGE")
  const env = { ...process.env, ...Object.fromEntries(server.env.map((item) => [item.name, item.value])) }
  const client = new Client({ name: "fixture", version: "1" })
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env }))
  try {
    await fn(client)
  } finally {
    await client.close()
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  const { id, method, params } = request
  if (method === "initialize") {
    reply(id, { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "bridge-fixture", version: "1" } })
  } else if (method === "session/new") {
    servers = params.mcpServers ?? []
    reply(id, { sessionId })
  } else if (method === "session/prompt") {
    const prompt = params.prompt[0].text
    try {
      if (!prompt.startsWith("bridge ") && prompt.includes("bridge-list")) {
        await withBridge(async (client) => {
          const { tools } = await client.listTools()
          text(
            `TOOLS=${
              tools
                .map((tool) => tool.name)
                .sort()
                .join(",") || "none"
            }`,
          )
        })
      } else if (prompt.startsWith("bridge ")) {
        const [, name, ...rest] = prompt.split(" ")
        await withBridge(async (client) => {
          update({
            sessionUpdate: "tool_call",
            toolCallId: "b1",
            title: `mcp__opencode-tools__${name}`,
            kind: "other",
            status: "in_progress",
          })
          const result = await client.callTool({ name, arguments: JSON.parse(rest.join(" ") || "{}") })
          const out = result.content.map((item) => (item.type === "text" ? item.text : `[${item.type}]`)).join("\n")
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "b1",
            status: result.isError ? "failed" : "completed",
            content: [{ type: "content", content: { type: "text", text: out } }],
          })
          text(`RESULT error=${Boolean(result.isError)}: ${out}`)
        })
      } else text("IDLE")
    } catch (error) {
      text(`FIXTURE_ERROR ${error?.message ?? error}`)
    }
    reply(id, { stopReason: "end_turn" })
  }
}
