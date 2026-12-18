import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { AcpAgentClient } from "../src/agent-backend/acp-client"

const root = process.env.FORK_TEST_ROOT
const base = process.env.FORK_TEST_URL
assert.ok(root?.startsWith("/private/tmp/"), "Pass an isolated temporary root")
assert.ok(base && new URL(base).hostname === "127.0.0.1", "Pass an isolated loopback backend")
const directory = `${root}/project`
const advisor = "claude"
const config = await Bun.file(`${root}/config/opencode/opencode.json`).json()
const evidence: unknown[] = []
async function api(route: string, body?: unknown) {
  const response = await fetch(base + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-opencode-directory": directory, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(150_000),
  })
  assert.equal(response.status, 200, `${route}: ${response.status}`)
  return response.json()
}
const client = new AcpAgentClient({
  config: config.agent_backends[advisor],
  cwd: directory,
  onEvent: () => {},
  requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
})
try {
  assert.equal((await api("/path")).home, `${root}/home`)
  await client.start(AbortSignal.timeout(30_000))
  const remote = client.sessionID!
  await client.prompt(
    "Do not use tools. Remember IMPORT_TOKEN=ochre-16. Reply exactly ACK.",
    AbortSignal.timeout(120_000),
  )
  await client.stop()
  console.log("IMPORT_CHECK remote session created independently and stopped")
  const listed = await api("/agent-backend/agent-sessions", { advisor })
  assert.ok(listed.supported && listed.loadable)
  assert.ok(
    listed.sessions.some((session: any) => session.id === remote),
    "Discovery must list the own remote session",
  )
  const preview = await api("/agent-backend/session-preview", { advisor, sessionID: remote })
  assert.ok(preview.supported && !preview.unavailable)
  assert.ok(JSON.stringify(preview.messages).includes("ochre-16"))
  // Same explicit bind + warm-channel calls as the import picker, not a transcript insertion.
  const source = await api("/session", {
    title: "Actual imported ACP fork validation",
    channel: {
      kind: "acp",
      advisor,
      acpSessionID: remote,
    },
  })
  await api(`/session/${source.id}/channel`)
  const history = await api(`/session/${source.id}/message`)
  assert.ok(JSON.stringify(history).includes("ochre-16"), "Strict load must replay real remote history")
  const request = {
    requestID: `import-${source.id}`,
    strategy: "acp-native",
    anchor: { kind: "end", basis: "agent-tail" },
    target: { backend: "acp", advisor },
  }
  const branch = await api(`/session/${source.id}/fork`, request)
  assert.notEqual(branch.channel.acpSessionID, remote)
  assert.equal(branch.parentID, undefined)
  const prompt = async (id: string, text: string) => {
    const reply = await api(`/session/${id}/message`, { parts: [{ type: "text", text }] })
    assert.equal(reply.info.error, undefined)
    return reply.parts
      .filter((part: any) => part.type === "text")
      .map((part: any) => part.text)
      .join("\n") as string
  }
  await prompt(source.id, "Do not use tools. Remember SOURCE_ONLY=cobalt-32. Reply ACK.")
  const sourceBefore = await api(`/session/${source.id}/message`)
  const answer = await prompt(
    branch.id,
    "Do not use tools. Give IMPORT_TOKEN and SOURCE_ONLY from prior conversation. Say UNKNOWN for any absent tag. Do not invent values.",
  )
  assert.ok(answer.includes("ochre-16") && !answer.includes("cobalt-32"))
  assert.deepEqual(await api(`/session/${source.id}/message`), sourceBefore)
  const graph = await api(`/session/graph?focus=${branch.id}`)
  assert.equal(graph.nodes.find((node: any) => node.id === source.id).kind, "acp")
  assert.ok(
    graph.edges.some((edge: any) => edge.type === "fork" && edge.source === source.id && edge.target === branch.id),
  )
  evidence.push({
    source: source.id,
    branch: branch.id,
    remote,
    targetRemote: branch.channel.acpSessionID,
    discovery: true,
    preview: true,
    historyReplay: true,
    answer,
    graph: true,
  })
  console.log(`IMPORT_PASS ${JSON.stringify(evidence[0])}`)
} catch (error) {
  evidence.push({ error: error instanceof Error ? error.message : String(error) })
  console.error(JSON.stringify(evidence.at(-1)))
  process.exitCode = 1
} finally {
  await client.stop()
  await writeFile(`${root}/import.json`, JSON.stringify(evidence, null, 2))
}
