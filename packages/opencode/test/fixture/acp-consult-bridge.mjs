import assert from "node:assert/strict"
import { createInterface } from "node:readline"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const sessionId = "acp-bridge-fixture"
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
let bridge

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  try {
    if (method === "initialize") {
      send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
    } else if (method === "session/new") {
      bridge = params.mcpServers.find((server) => server.name === "opencode-tools")
      send({ id, result: { sessionId } })
    } else if (method === "session/prompt") {
      assert.ok(bridge, "Expected the configured MCP bridge")
      const text = params.prompt[0].text
      assert.match(text, /For @claude, use the claude_consult tool/)
      assert.match(text, /ACP_PARENT_ONLY_MARKER/)
      const client = new Client({ name: "acp-bridge-fixture", version: "1.0.0" })
      try {
        await client.connect(new StdioClientTransport({
          command: bridge.command,
          args: bridge.args,
          env: Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])),
          stderr: "inherit",
        }))
        const { tools } = await client.listTools()
        assert.ok(tools.some((tool) => tool.name === "claude_consult"))
        const result = await client.callTool({ name: "claude_consult", arguments: {
          prompt: "Suggest a concise title for the fixture README.",
        } })
        assert.ok(!result.isError, JSON.stringify(result.content))
        assert.match(JSON.stringify(result.content), /ACP_REPLY_1: complete/)
      } finally {
        await client.close()
      }
      send({ method: "session/update", params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP_BRIDGE_CONSULT_OK" } },
      } })
      send({ id, result: { stopReason: "end_turn" } })
    }
  } catch (error) {
    send({ id, error: { code: -32603, message: String(error) } })
  }
}
