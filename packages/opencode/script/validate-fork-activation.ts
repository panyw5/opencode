import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"

// Explicit opt-in live test: no automatic prompt retries or replacement IDs.
const root = process.env.FORK_TEST_ROOT ?? ""
const base = process.env.FORK_TEST_URL ?? "http://127.0.0.1:4192"
assert.ok(root.startsWith("/private/tmp/"))
assert.equal(new URL(base).hostname, "127.0.0.1")
const directory = `${root}/project`
const report = process.env.FORK_TEST_REPORT ?? `${root}/activation-concurrent.json`
assert.ok(report.startsWith("/private/tmp/") || report.startsWith("/tmp/"))
const events: unknown[] = []
async function request(route: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { "x-opencode-directory": directory, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(150_000),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(`${route}: ${response.status} ${JSON.stringify(result)}`)
  return result
}
async function prompt(id: string, text: string) {
  const started = Date.now()
  const result = await request(`/session/${id}/message`, { parts: [{ type: "text", text }] })
  const answer =
    result.parts
      ?.filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("\n") ?? ""
  const event = { session: id, prompt: text, answer, error: result.info?.error, elapsed: Date.now() - started }
  events.push(event)
  console.log(JSON.stringify(event))
  assert.ok(!result.info?.error && answer.length, "Actual assistant response required")
  return answer
}
try {
  if (process.argv.includes("--resume")) {
    const previous = await Bun.file(report).json()
    events.push(...previous.events)
    const branches = previous.events.filter((x: any) => x.branch)
    assert.equal(branches.length, 2)
    const results = await Promise.allSettled(
      branches.map(async (branch: any) => {
        assert.equal((await request(`/session/${branch.branch}`)).channel.acpSessionID, branch.remoteID)
        const answer = await prompt(
          branch.branch,
          "Do not use tools. Give ROOT_TOKEN from our previous conversation. No explanation.",
        )
        assert.ok(answer.includes("amber-73"))
      }),
    )
    for (const result of results) if (result.status === "rejected") events.push({ error: String(result.reason) })
    assert.ok(
      results.every((x) => x.status === "fulfilled"),
      "Every retained identity must restore after restart",
    )
    events.push({ restart: "passed" })
  } else {
    const source = await request("/session", {
      title: "concurrent activation acceptance",
      channel: { kind: "acp", advisor: "codex" },
      permission: [{ permission: "*", pattern: "*", action: "deny" }],
    })
    events.push({ source: source.id })
    await prompt(source.id, "Do not use tools. Remember ROOT_TOKEN=amber-73. Reply exactly ACK.")
    const sourceRemote = (await request(`/session/${source.id}`)).channel.acpSessionID
    // Capture both outcomes even if one fails; never hide a failure via fail-fast.
    const forks = await Promise.allSettled(
      [0, 1].map(async (index) => {
        const branch = await request(`/session/${source.id}/fork`, {
          requestID: `activation-${source.id}-${index}`,
          strategy: "acp-native",
          anchor: { kind: "end", basis: "agent-tail" },
          target: { backend: "acp", advisor: "codex" },
        })
        // Legacy fork response stays unchanged; GET adds the operation summary.
        const current = await request(`/session/${branch.id}`)
        assert.equal(current.fork.status, "ready")
        assert.notEqual(branch.channel.acpSessionID, sourceRemote)
        events.push({ branch: branch.id, remoteID: branch.channel.acpSessionID, forkID: current.fork.id })
        // Immediately after ready, with no sleep or source prompt to mask release.
        const answer = await prompt(
          branch.id,
          "Do not use tools. Give ROOT_TOKEN from our previous conversation. No explanation.",
        )
        assert.ok(answer.includes("amber-73"))
        return branch
      }),
    )
    for (const result of forks) if (result.status === "rejected") events.push({ error: String(result.reason) })
    assert.ok(
      forks.every((x) => x.status === "fulfilled"),
      "Every concurrent ready fork must activate immediately",
    )
    const branches = forks.map((x) => (x as PromiseFulfilledResult<any>).value)
    assert.notEqual(branches[0].channel.acpSessionID, branches[1].channel.acpSessionID)
    await prompt(source.id, "Do not use tools. Remember SOURCE_ONLY=coral-29. Reply exactly ACK.")
    await request(`/session/${source.id}`, { time: { archived: Date.now() } }, "PATCH")
    await request(`/session/${source.id}`, undefined, "DELETE")
    const results = await Promise.allSettled(
      branches.map(async (branch) => {
        const answer = await prompt(
          branch.id,
          "Do not use tools. Give ROOT_TOKEN and SOURCE_ONLY from prior conversation. For absent tags say UNKNOWN; never invent values.",
        )
        assert.ok(answer.includes("amber-73") && !answer.includes("coral-29"))
      }),
    )
    for (const result of results) if (result.status === "rejected") events.push({ error: String(result.reason) })
    assert.ok(results.every((x) => x.status === "fulfilled"))
    events.push({ immediate: "passed", sourceDeleted: source.id, branches: branches.map((b) => b.id) })
  }
  console.log("ACTIVATION_PASS")
} catch (error) {
  events.push({ error: String(error) })
  console.error(String(error))
  process.exitCode = 1
} finally {
  await writeFile(report, JSON.stringify({ base, directory, events }, null, 2))
  console.log(`Evidence ${report}`)
}
