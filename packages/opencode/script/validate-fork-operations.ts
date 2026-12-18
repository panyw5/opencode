import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"

const base = "http://127.0.0.1:4196"
const directory = "/private/tmp/opencode-fork-validation/project"
const results: unknown[] = []
async function api(route: string, body?: unknown, scope = directory, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(base + route, {
    method,
    headers: { "x-opencode-directory": scope, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  })
  return { status: response.status, data: await response.json() }
}
try {
  for (const kind of ["codex", "claude"]) {
    const prior = await Bun.file(`/tmp/opencode-fork-validation-live-${kind}-seed.json`).json()
    const failure = prior.events.find((event: any) => event.error).error as string
    const id = failure.match(/fork_[a-f0-9-]+/)![0]
    const before = (await api(`/session/fork/${id}`)).data
    const retry = await api(`/session/fork/${id}/retry`, {})
    const after = (await api(`/session/fork/${id}`)).data
    if (before.phase === "cancelled") {
      results.push({ kind, id, alreadyCancelled: true, retryStatus: retry.status })
      continue
    }
    assert.equal(retry.status, 409)
    assert.equal(after.targetSessionID, before.targetSessionID)
    assert.equal(after.remoteSessionID, before.remoteSessionID)
    assert.equal(after.attempt, before.attempt + 1)
    const cancelled = await api(`/session/fork/${id}/cancel`, {})
    assert.equal(cancelled.status, 200)
    const blocked = await api(`/session/${before.targetSessionID}/message`, {
      parts: [{ type: "text", text: "must not send" }],
    })
    assert.notEqual(blocked.status, 200)
    results.push({
      kind,
      id,
      retryStatus: retry.status,
      sameTarget: true,
      sameRemote: true,
      cancelStatus: cancelled.status,
      inputStatus: blocked.status,
    })
  }
  const source = (await api("/session", { title: "Real Pi unsupported fork", channel: { kind: "acp", advisor: "pi" } }))
    .data
  const options = await api(`/session/${source.id}/channel`)
  results.push({
    piOptionsStatus: options.status,
    piSource: source.id,
    piError: options.status === 200 ? undefined : options.data,
  })
  if (options.status === 200) {
    const unsupported = await api(`/session/${source.id}/fork`, {
      requestID: `pi-${source.id}`,
      strategy: "acp-native",
      anchor: { kind: "end", basis: "agent-tail" },
      target: { backend: "acp", advisor: "pi" },
    })
    assert.equal(unsupported.status, 409)
    assert.equal(unsupported.data.code, "FORK_UNSUPPORTED")
    const payload = { requestID: `pi-seed-${source.id}`, strategy: "context-seed", target: { backend: "native" } }
    const preview = (await api(`/session/${source.id}/fork-preview`, payload)).data
    const branch = await api(`/session/${source.id}/fork`, {
      ...payload,
      seedConsent: { previewHash: preview.previewHash, acceptOmissions: true },
    })
    assert.equal(branch.status, 200)
    assert.equal(branch.data.channel, undefined)
    results.push({ piNativeError: unsupported.data.code, explicitSeedBranch: branch.data.id })
  }
  const native = await Bun.file("/tmp/opencode-fork-validation-live-native.json").json()
  const branch = native.events.find((event: any) => event.branch).branch
  const target = "/private/tmp/opencode-fork-validation/transfer-target"
  const moved = "/private/tmp/opencode-fork-validation/transfer-moved"
  for (const scope of [target, moved]) {
    await mkdir(scope, { recursive: true })
    assert.equal((await api("/project/open", {}, scope)).status, 200)
  }
  const copy = await api(`/session/${branch}/transfer`, { mode: "copy", targetDirectory: target })
  if (copy.status !== 200) results.push({ transferError: copy.data })
  assert.equal(copy.status, 200)
  assert.notEqual(copy.data.id, branch)
  const move = await api(`/session/${copy.data.id}/transfer`, { mode: "move", targetDirectory: moved }, target)
  assert.equal(move.status, 200)
  assert.equal(move.data.id, copy.data.id)
  const answer = await api(
    `/session/${copy.data.id}/message`,
    {
      model: { providerID: "axonhub-nsfw", modelID: "deepseek-v4.1-flash" },
      parts: [
        {
          type: "text",
          text: "Do not use tools. Give ROOT_TOKEN and BRANCH_ONLY from prior conversation. No explanation.",
        },
      ],
    },
    moved,
  )
  assert.equal(answer.status, 200)
  const text = answer.data.parts
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("\n")
  assert.ok(text.includes("amber-73") && text.includes("indigo-81"))
  const graph = (await api(`/session/graph?focus=${copy.data.id}`, undefined, moved)).data
  assert.equal(graph.nodes.find((n: any) => n.id === branch).access, "restricted")
  assert.equal((await api(`/session/${branch}`)).status, 200)
  results.push({
    transferCopy: copy.data.id,
    moveIdentityPreserved: true,
    sourceSurvives: true,
    restrictedSource: true,
    answer: text,
  })
  console.log(
    "PASS checked retry/cancel and transfer copy/move with actual follow-up; adapter limits are recorded below",
  )
} catch (error) {
  results.push({ error: error instanceof Error ? error.message : String(error) })
  process.exitCode = 1
} finally {
  console.log(JSON.stringify(results))
  await writeFile("/tmp/opencode-fork-validation-operations.json", JSON.stringify(results, null, 2))
}
