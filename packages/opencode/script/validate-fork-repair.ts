import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"

// Opt-in local integration harness. Reads private config only to select the
// configured model; never prints credentials or uses production conversations.
const base = process.env.FORK_TEST_URL ?? "http://127.0.0.1:4198"
const root = process.env.FORK_REPAIR_ROOT ?? "/private/tmp/opencode-fork-r2"
assert.ok(root.startsWith("/private/tmp/"))
assert.ok(base.startsWith("http://127.0.0.1:"))
const mode = process.argv[2] ?? "fixture"
const directory = path.join(root, mode === "fixture" ? "graph-reader" : "project")
await mkdir(directory, { recursive: true })
async function call(url: string, body?: unknown, dir = directory) {
  const response = await fetch(base + url, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-opencode-directory": dir, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(150_000),
  })
  return { status: response.status, body: await response.json() }
}
async function api(url: string, body?: unknown, dir = directory) {
  const result = await call(url, body, dir)
  assert.equal(result.status, 200, `${url}: ${result.status} ${JSON.stringify(result.body)}`)
  return result.body
}
assert.equal((await api("/path")).home, path.join(root, "home"), "Use the isolated backend, never the installed app")
if (mode === "refresh") {
  const file = path.join(root, "repair.json")
  const manifest = await Bun.file(file).json()
  const page = await api(`/session/graph?focus=${manifest.source}&limit=1`, undefined, manifest.directory)
  await writeFile(
    file,
    JSON.stringify({ ...manifest, cursor: page.nextCursor, version: page.snapshotVersion }, null, 2),
  )
  console.log("Refreshed isolated cursor after backend restart")
} else if (mode === "restore") {
  const live = await Bun.file(path.join(root, "live-repair.json")).json()
  const results = []
  for (const advisor of ["codex", "claude"]) {
    const request = {
      requestID: `restore-${advisor}-${crypto.randomUUID()}`,
      strategy: "context-seed",
      target: { backend: "acp", advisor },
      anchor: { kind: "end", basis: "local-snapshot" },
    }
    const preview = await api(`/session/${live.source}/fork-preview`, request)
    const failed = await call(`/session/${live.source}/fork`, {
      ...request,
      seedConsent: { previewHash: preview.previewHash, acceptOmissions: true },
    })
    assert.equal(failed.status, 409)
    assert.equal(failed.body.code, "ACP_EMPTY_SESSION_UNRESTORABLE")
    const operation = await api(`/session/fork/${failed.body.forkID}`)
    const retry = await call(`/session/fork/${operation.id}/retry`, {})
    assert.equal(retry.status, 409)
    const same = await api(`/session/fork/${operation.id}`)
    assert.equal(same.targetSessionID, operation.targetSessionID)
    assert.equal(same.remoteSessionID, operation.remoteSessionID)
    await api(`/session/fork/${operation.id}/cancel`, {})
    results.push({
      advisor,
      code: failed.body.code,
      operation: operation.id,
      sameIdentityOnRetry: true,
      cancelled: true,
    })
  }
  await writeFile(path.join(root, "restore.json"), JSON.stringify(results, null, 2))
  console.log(JSON.stringify(results))
} else if (mode === "writer") {
  const dir = path.join(root, "other-project")
  await mkdir(dir, { recursive: true })
  const source = await api("/session", { title: "Unrelated continuous writer" }, dir)
  console.log(`WRITER_READY source=${source.id}`)
  for (let i = 0; i < 100_000; i++) {
    await api(`/session/${source.id}/fork`, { requestID: `writer-${source.id}-${i}` }, dir)
    if (i % 25 === 0) console.log(`WRITER_PROGRESS forks=${i + 1}`)
    await Bun.sleep(25)
  }
} else if (mode === "fixture") {
  const source = await api("/session", { title: "Repair graph reader" })
  const count = Number(process.env.FORK_REPAIR_NODES ?? 1000)
  for (let i = 1; i < count; i++) await api(`/session/${source.id}/fork`, { requestID: `reader-${source.id}-${i}` })
  const page = await api(`/session/graph?focus=${source.id}&limit=1`)
  const file = path.join(root, "repair.json")
  await writeFile(
    file,
    JSON.stringify(
      { base, directory, source: source.id, count, cursor: page.nextCursor, version: page.snapshotVersion },
      null,
      2,
    ),
  )
  console.log(`FIXTURE_READY file=${file} nodes=${count}`)
} else if (mode === "live") {
  const config = await Bun.file(path.join(root, "config/opencode/opencode.json")).json()
  const [providerID, ...name] = config.model.split("/")
  const model = { providerID, modelID: name.join("/") }
  const source = await api("/session", {
    title: "Repair native/ACP restoration check",
    model: { providerID, id: model.modelID },
  })
  const prompt = async (id: string, text: string) => {
    const result = await api(`/session/${id}/message`, { model, parts: [{ type: "text", text }] })
    assert.equal(result.info.error, undefined)
    return result.parts
      .filter((p: { type: string }) => p.type === "text")
      .map((p: { text: string }) => p.text)
      .join("\n") as string
  }
  await prompt(source.id, "Do not use tools. Remember REPAIR_TOKEN=juniper-64. Reply ACK only.")
  const branch = await api(`/session/${source.id}/fork`, { requestID: `r2-native-${source.id}` })
  const answer = await prompt(
    branch.id,
    "Do not use tools. What is REPAIR_TOKEN from the prior conversation? Reply only its value.",
  )
  assert.ok(answer.includes("juniper-64"))
  const request = {
    requestID: `r2-empty-${source.id}`,
    strategy: "context-seed",
    target: { backend: "acp", advisor: "codex" },
    anchor: { kind: "end", basis: "local-snapshot" },
  }
  const preview = await api(`/session/${source.id}/fork-preview`, request)
  const failure = await call(`/session/${source.id}/fork`, {
    ...request,
    seedConsent: { previewHash: preview.previewHash, acceptOmissions: true },
  })
  assert.equal(failure.status, 409)
  assert.equal(failure.body.code, "ACP_EMPTY_SESSION_UNRESTORABLE")
  const operation = await api(`/session/fork/${failure.body.forkID}`)
  for (const [endpoint, body] of [
    ["message", { parts: [{ type: "text", text: "must not be accepted" }] }],
    ["prompt_async", { parts: [{ type: "text", text: "must not be accepted" }] }],
    ["shell", { agent: "build", command: "exit 42" }],
    ["command", { command: "init", arguments: "" }],
    ["flush", {}],
  ] as const) {
    const result = await call(`/session/${operation.targetSessionID}/${endpoint}`, body)
    assert.equal(result.status, 409)
    assert.equal(result.body.code, "FORK_NOT_READY")
    assert.equal(result.body.forkID, operation.id)
  }
  assert.equal((await api(`/session/${operation.targetSessionID}/message`)).length, 0)
  const report = {
    source: source.id,
    branch: branch.id,
    answer,
    failure: { id: operation.id, code: operation.error.code, message: operation.error.message },
    directory,
    base,
  }
  await writeFile(path.join(root, "live-repair.json"), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
} else throw new Error("Choose fixture, refresh, writer, restore or live")
