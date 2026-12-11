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
      const question = text.includes("ACP_QUESTION_FIXTURE")
      if (question) assert.match(text, /use the question tool from the opencode-tools MCP server/)
      else {
        assert.match(text, /For @claude, use the claude_consult tool/)
        assert.match(text, /ACP_PARENT_ONLY_MARKER/)
      }
      const client = new Client({ name: "acp-bridge-fixture", version: "1.0.0" })
      try {
        await client.connect(new StdioClientTransport({
          command: bridge.command,
          args: bridge.args,
          env: Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])),
          stderr: "inherit",
        }))
        const { tools } = await client.listTools()
        if (question) {
          assert.ok(tools.some((tool) => tool.name === "question"))
          const result = await client.callTool({ name: "question", arguments: {
            timeout: 2,
            questions: [{ header: "Next step", question: "Which check should run next?", options: [
              { label: "Unit tests", description: "Run the unit tests." },
              { label: "Review changes", description: "Review the current diff." },
            ] }],
          } })
          if (text.includes("ACP_QUESTION_FIXTURE_REJECT")) {
            assert.equal(result.isError, true)
          } else {
            assert.ok(!result.isError, JSON.stringify(result.content))
            assert.match(JSON.stringify(result.content), /Review changes/)
          }
        } else {
          assert.ok(tools.some((tool) => tool.name === "claude_consult"))
          const result = await client.callTool({ name: "claude_consult", arguments: {
            prompt: "Suggest a concise title for the fixture README.",
          } })
          assert.ok(!result.isError, JSON.stringify(result.content))
          assert.match(JSON.stringify(result.content), /ACP_REPLY_1: complete/)
        }
      } finally {
        await client.close()
      }
      send({ method: "session/update", params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: question ? "ACP_BRIDGE_QUESTION_OK" : "ACP_BRIDGE_CONSULT_OK" } },
      } })
      send({ id, result: { stopReason: "end_turn" } })
    }
  } catch (error) {
    send({ id, error: { code: -32603, message: String(error) } })
  }
}
