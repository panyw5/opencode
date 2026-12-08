import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"

const base = process.env.FORK_TEST_URL ?? "http://127.0.0.1:4196"
const root = process.env.FORK_TEST_ROOT ?? "/private/tmp/opencode-fork-validation"
assert.ok(root.startsWith("/private/tmp/"), "Use an isolated temporary root")
assert.equal(new URL(base).hostname, "127.0.0.1", "Use an isolated loopback backend")
const directory = `${root}/project`
const kind = process.argv[2] ?? "native"
const seed = process.argv[3] === "context-seed"
const nativeTarget = kind === "native" || process.argv.includes("--native-target")
const suffix = `${kind}${seed ? "-seed" : ""}${nativeTarget && kind !== "native" ? "-native-target" : ""}`
const report =
  process.env.FORK_TEST_REPORT ??
  (process.env.FORK_TEST_ROOT ? `${root}/live-${suffix}.json` : `/tmp/opencode-fork-validation-live-${suffix}.json`)
assert.ok(report.startsWith("/private/tmp/") || report.startsWith("/tmp/"), "Keep reports in the isolated temporary area")
const events: unknown[] = []
async function request(route: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { "x-opencode-directory": directory, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(150_000),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${JSON.stringify(result)}`)
  return result
}
const config = await Bun.file(`${root}/config/opencode/opencode.json`).json()
const [providerID, ...name] = config.model.split("/")
const model = { providerID, modelID: name.join("/") }
async function prompt(id: string, text: string) {
  const result = await request(`/session/${id}/message`, {
    ...(nativeTarget ? { model } : {}),
    parts: [{ type: "text", text }],
  })
  const answer =
    result.parts
      ?.filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("\n") ?? ""
  const event = { session: id, prompt: text, answer, error: result.info?.error }
  events.push(event)
  console.log(JSON.stringify(event))
  if (result.info?.error) throw new Error(JSON.stringify(result.info.error))
  assert.ok(answer.length, "Actual assistant text must be received")
  return result
}
try {
  if (process.argv.includes("--resume")) {
    const prior = await Bun.file(report).json()
    events.push(...prior.events)
    const branch = prior.events.find((event: any) => event.branch)
    assert.ok(branch, "Run creation test before restart verification")
    const session = await request(`/session/${branch.branch}`)
    assert.deepEqual(session.channel, branch.channel)
    const result = await prompt(
      branch.branch,
      "Do not use tools. After restarting, give ROOT_TOKEN and BRANCH_ONLY from prior conversation. No explanation.",
    )
    const text = result.parts
      .filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("\n")
    assert.ok(text.includes("amber-73") && text.includes("indigo-81"))
    events.push({ restart: "passed", branch: branch.branch })
    console.log(`PASS ${kind} restart same identity and actual recalled context`)
  } else {
    const source = await request("/session", {
      title: `fork acceptance ${kind}`,
      ...(kind === "native"
        ? { model: { providerID, id: model.modelID } }
        : { channel: { kind: "acp", advisor: kind } }),
      permission: [{ permission: "*", pattern: "*", action: "deny" }],
    })
    events.push({ source: source.id })
    const root = await prompt(
      source.id,
      "Do not use tools. In this test remember ROOT_TOKEN=amber-73. Reply exactly ACK.",
    )
    const payload = {
      requestID: `live-${kind}-${source.id}`,
      strategy: seed ? "context-seed" : kind === "native" ? "native-copy" : "acp-native",
      anchor: { kind: "end", basis: kind === "native" || seed ? "local-snapshot" : "agent-tail" },
      target: nativeTarget ? { backend: "native" } : { backend: "acp", advisor: kind },
    }
    if (seed) {
      const preview = await request(`/session/${source.id}/fork-preview`, payload)
      Object.assign(payload, { seedConsent: { previewHash: preview.previewHash, acceptOmissions: true } })
    }
    const branch = await request(`/session/${source.id}/fork`, payload)
    const again = await request(`/session/${source.id}/fork`, payload)
    assert.equal(branch.id, again.id)
    assert.equal(branch.parentID, undefined)
    if (!nativeTarget)
      assert.notEqual(branch.channel.acpSessionID, (await request(`/session/${source.id}`)).channel.acpSessionID)
    events.push({ branch: branch.id, channel: branch.channel, fork: branch.fork, rootAssistant: root.info.id })
    await prompt(source.id, "Do not use tools. Remember SOURCE_ONLY=coral-29. Reply exactly ACK.")
    const recall = await prompt(
      branch.id,
      "Do not use tools. Give ROOT_TOKEN and SOURCE_ONLY from prior conversation. For any tag absent in prior conversation say UNKNOWN. Do not invent values.",
    )
    const text = recall.parts
      .filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("\n")
    assert.ok(text.includes("amber-73"), "Fork must recall its source prefix")
    assert.ok(!text.includes("coral-29"), "Fork must not recall later source context")
    await prompt(branch.id, "Do not use tools. Remember BRANCH_ONLY=indigo-81. Reply exactly ACK.")
    await request(`/session/${source.id}`, { time: { archived: Date.now() } }, "PATCH")
    await request(`/session/${source.id}`, undefined, "DELETE")
    const survivor = await prompt(
      branch.id,
      "Do not use tools. Give ROOT_TOKEN and BRANCH_ONLY from prior conversation. No explanation.",
    )
    const survivorText = survivor.parts
      .filter((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join("\n")
    assert.ok(survivorText.includes("amber-73") && survivorText.includes("indigo-81"))
    const graph = await request(`/session/graph?focus=${branch.id}&relationTypes=fork`)
    assert.equal(graph.nodes.find((n: any) => n.id === source.id).access, "deleted")
    console.log(`PASS ${kind} independent branch=${branch.id}; source archived/deleted; actual replies verified`)
  }
} catch (error) {
  events.push({ error: error instanceof Error ? error.message : String(error) })
  console.error(events.at(-1))
  const target = events.find((event: any) => event.branch) as { branch: string } | undefined
  if (target) {
    try {
      const session = await request(`/session/${target.branch}`)
      const operation = session.fork ? await request(`/session/fork/${session.fork.id}`) : undefined
      const diagnostic = {
        failedTarget: target.branch,
        channel: session.channel,
        fork: session.fork,
        operation: operation && {
          id: operation.id,
          status: operation.status,
          phase: operation.phase,
          remoteSessionID: operation.remoteSessionID,
          remoteOutcome: operation.remoteOutcome,
        },
      }
      events.push(diagnostic)
      console.error(JSON.stringify(diagnostic))
    } catch (diagnosticError) {
      console.error(`Failure diagnostics unavailable: ${String(diagnosticError)}`)
    }
  }
  process.exitCode = 1
} finally {
  await writeFile(report, JSON.stringify({ kind, base, directory, events }, null, 2))
  console.log(`Evidence ${report}`)
}
