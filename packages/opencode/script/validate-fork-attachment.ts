import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"

const root = process.env.FORK_TEST_ROOT
const base = process.env.FORK_TEST_URL
assert.ok(root?.startsWith("/private/tmp/"))
assert.ok(base && new URL(base).hostname === "127.0.0.1")
const directory = `${root}/project`
const config = await Bun.file(`${root}/config/opencode/opencode.json`).json()
const [providerID, ...name] = config.model.split("/")
const model = { providerID, modelID: name.join("/") }
async function api(route: string, body?: unknown, dir = directory, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(base + route, {
    method,
    headers: { "x-opencode-directory": dir, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(150_000),
  })
  assert.equal(response.status, 200, `${method} ${route}: ${response.status}`)
  return response.json()
}
const text = (reply: any) =>
  reply.parts
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("\n") as string
const evidence: Record<string, unknown> = {}
try {
  assert.equal((await api("/path")).home, `${root}/home`)
  const source = await api("/session", {
    title: "Actual attachment and exact-anchor test",
    model: { providerID, id: model.modelID },
  })
  const reply = await api(`/session/${source.id}/message`, {
    model,
    parts: [
      { type: "text", text: "Do not use tools. Read the attached text and reply only the ATTACHMENT_TOKEN value." },
      {
        type: "file",
        filename: "context.txt",
        mime: "text/plain",
        url: "data:text/plain;base64," + Buffer.from("ATTACHMENT_TOKEN=plum-58").toString("base64"),
      },
    ],
  })
  assert.equal(reply.info.error, undefined)
  assert.ok(text(reply).includes("plum-58"))
  const history = await api(`/session/${source.id}/message`)
  const user = history.find((message: any) => message.info.role === "user")
  const before = await api(`/session/${source.id}/fork`, {
    requestID: `before-${source.id}`,
    anchor: { kind: "message", store: "legacy", messageID: user.info.id, side: "before" },
  })
  assert.equal((await api(`/session/${before.id}/message`)).length, 0)
  const after = await api(`/session/${source.id}/fork`, {
    requestID: `after-${source.id}`,
    anchor: { kind: "message", store: "legacy", messageID: reply.info.id, side: "after" },
  })
  const copied = await api(`/session/${after.id}/message`)
  assert.equal(copied.length, history.length)
  const sourceFiles = history
    .flatMap((message: any) => message.parts)
    .filter((p: any) => p.type === "file")
    .map((p: any) => p.url)
  const targetFiles = copied
    .flatMap((message: any) => message.parts)
    .filter((p: any) => p.type === "file")
    .map((p: any) => p.url)
  assert.deepEqual(targetFiles, sourceFiles)
  assert.equal(
    new Set([...history, ...copied].map((message: any) => message.info.id)).size,
    history.length + copied.length,
  )
  await api(`/session/${source.id}`, { time: { archived: Date.now() } }, directory, "PATCH")
  await api(`/session/${source.id}`, undefined, directory, "DELETE")
  const target = `${root}/attachment-transfer`
  const moved = `${root}/attachment-moved`
  for (const dir of [target, moved]) {
    await mkdir(dir, { recursive: true })
    await api("/project/open", {}, dir)
  }
  const transferred = await api(`/session/${after.id}/transfer`, { mode: "copy", targetDirectory: target })
  assert.notEqual(transferred.id, after.id)
  const relocated = await api(`/session/${transferred.id}/transfer`, { mode: "move", targetDirectory: moved }, target)
  assert.equal(relocated.id, transferred.id)
  const answer = await api(
    `/session/${relocated.id}/message`,
    {
      model,
      parts: [{ type: "text", text: "Do not use tools. What was ATTACHMENT_TOKEN earlier? Reply only the value." }],
    },
    moved,
  )
  assert.equal(answer.info.error, undefined)
  assert.ok(text(answer).includes("plum-58"))
  const graph = await api(`/session/graph?focus=${relocated.id}`, undefined, moved)
  assert.equal(graph.nodes.find((n: any) => n.id === after.id).access, "restricted")
  Object.assign(evidence, {
    source: source.id,
    before: before.id,
    after: after.id,
    transferred: relocated.id,
    answer: text(answer),
    sourceAttachmentParts: sourceFiles.length,
    beforeEmpty: true,
    afterExact: true,
    sourceDeleted: true,
    movePreservedID: true,
    restrictedSource: true,
  })
  console.log(`ATTACHMENT_PASS ${JSON.stringify(evidence)}`)
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error)
  console.error(JSON.stringify(evidence))
  process.exitCode = 1
} finally {
  await writeFile(`${root}/attachment.json`, JSON.stringify(evidence, null, 2))
}
