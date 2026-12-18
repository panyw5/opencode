import { parse } from "jsonc-parser"
import { AcpAgentClient } from "../src/agent-backend/acp-client"

// Read adapter commands only. Never dump config, credentials or production sessions.
const config = parse(await Bun.file(process.argv[2]).text())
const cwd = process.argv[3]
if (!cwd) throw new Error("Usage: validate-fork-adapters.ts config.jsonc isolated-directory [advisor]")
for (const advisor of process.argv[4] ? [process.argv[4]] : ["codex", "pi", "claude"]) {
  const selection = config.agent_backends?.[advisor]
  if (selection?.type !== "acp") continue
  const client = new AcpAgentClient({
    config: { type: "acp", command: selection.command },
    cwd,
    onEvent: () => {},
    requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  })
  try {
    await client.start(AbortSignal.timeout(25_000), { initializeOnly: true })
    console.log(JSON.stringify({ advisor, managed: selection.managed, capabilities: client.capabilities }))
  } catch (error) {
    console.log(JSON.stringify({ advisor, error: error instanceof Error ? error.message : String(error) }))
    process.exitCode = 1
  } finally {
    await client.stop()
  }
}
