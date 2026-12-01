import { expect, test } from "bun:test"
import { mkdir, rename, symlink, truncate, writeFile } from "node:fs/promises"
import path from "node:path"
import { listKiroSessions, readKiroSession } from "../../src/agent-backend/kiro-sessions"
import { tmpdir } from "../fixture/fixture"

const bucket = "0123456789abcdef"
const otherBucket = "fedcba9876543210"
const older = "2026-01-02T03:04:05.000Z"
const newer = "2026-01-03T03:04:05.000Z"
const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`

async function fixture(root: string) {
  const cwd = path.join(root, "project")
  const home = path.join(root, "home")
  const store = path.join(home, ".kiro", "sessions")
  await mkdir(cwd)
  await mkdir(store, { recursive: true })

  async function session(sessionID: string, fields: Record<string, unknown> = {}, hash = bucket) {
    const dir = path.join(store, hash, sessionID)
    await mkdir(dir, { recursive: true })
    await writeFile(
      path.join(dir, "session.json"),
      JSON.stringify({
        schemaVersion: "1.0.0",
        id: sessionID,
        title: "Example session",
        rootPaths: [cwd],
        workspacePaths: [cwd],
        createdAt: older,
        lastModifiedAt: older,
        modelId: "example-model",
        ...fields,
      }),
    )
    return dir
  }
  return { cwd, home, store, session }
}

function record(id: string, type: string, fields: Record<string, unknown> = {}, timestamp = older) {
  return JSON.stringify({ id, timestamp, payload: { type, ...fields } })
}

test("lists exact canonical workspace matches across buckets, newest first", async () => {
  await using tmp = await tmpdir()
  const { cwd, home, session } = await fixture(tmp.path)
  const alias = path.join(tmp.path, "alias")
  const child = path.join(cwd, "child")
  await symlink(cwd, alias, "dir")
  await mkdir(child)
  const prefixed = `sess_${id(2)}`
  await session(id(1), { rootPaths: [alias] })
  await session(prefixed)
  await session(prefixed, { rootPaths: [child, cwd], lastModifiedAt: newer, title: "Newest" }, otherBucket)
  await session(id(3), { rootPaths: [child] })
  await session(id(4), { rootPaths: [] })
  await session(id(5), { rootPaths: undefined })
  await session(id(6), { rootPaths: [tmp.path] })

  expect(await listKiroSessions({ cwd: alias, home })).toEqual([
    { id: prefixed, title: "Newest", cwd: alias, updated: newer },
    ...[1, 4, 5].map((i) => ({ id: id(i), title: "Example session", cwd: alias, updated: older })),
  ])
  expect(await readKiroSession({ cwd, home, sessionID: id(3) })).toBeUndefined()
  expect(await readKiroSession({ cwd, home, sessionID: prefixed })).toEqual({
    id: prefixed,
    title: "Newest",
    created: Date.parse(older),
    updated: Date.parse(newer),
    model: "example-model",
    items: [],
  })
})

test("rejects invalid IDs, buckets and metadata", async () => {
  await using tmp = await tmpdir()
  const { cwd, home, session } = await fixture(tmp.path)
  await session(id(1), { id: id(2) })
  await session(id(2), { schemaVersion: "2.0.0" })
  await session(id(3), {}, "not-a-workspace-hash")
  await session(id(4), { lastModifiedAt: "invalid" })
  await session(id(5), { rootPaths: ["project"] })
  const corrupt = await session(id(6))
  await writeFile(path.join(corrupt, "session.json"), "{")
  await session(id(7), { title: "a".repeat(256 * 1024) })
  await session("invalid-session")

  expect(await listKiroSessions({ cwd, home })).toEqual([])
  for (const sessionID of ["../" + id(1), "invalid-session", id(1), id(3), id(6), id(7)]) {
    expect(await readKiroSession({ cwd, home, sessionID })).toBeUndefined()
  }
})

test("rejects symlinks at each level of the store", async () => {
  await using tmp = await tmpdir()
  const { cwd, home, session, store } = await fixture(tmp.path)
  const dir = await session(id(1))
  const messages = path.join(tmp.path, "external-messages.jsonl")
  await writeFile(messages, record("external", "user", { content: "Must not read" }))
  await symlink(messages, path.join(dir, "messages.jsonl"), "file")
  expect((await readKiroSession({ cwd, home, sessionID: id(1) }))?.items).toEqual([])

  const externalMetadata = path.join(tmp.path, "external-metadata.json")
  const metadata = path.join(dir, "session.json")
  await rename(metadata, externalMetadata)
  await symlink(externalMetadata, metadata, "file")
  expect(await listKiroSessions({ cwd, home })).toEqual([])
  expect(await readKiroSession({ cwd, home, sessionID: id(1) })).toBeUndefined()

  async function rejectsMove(from: string, to: string) {
    await rename(from, to)
    await symlink(to, from, "dir")
    expect(await listKiroSessions({ cwd, home })).toEqual([])
    expect(await readKiroSession({ cwd, home, sessionID: id(1) })).toBeUndefined()
    // Restore a valid store for the next level.
    await rename(from, `${to}-link`)
    await rename(to, from)
  }

  await rename(metadata, path.join(tmp.path, "metadata-link"))
  await rename(externalMetadata, metadata)
  await rejectsMove(dir, path.join(tmp.path, "external-session"))
  await rejectsMove(path.join(store, bucket), path.join(tmp.path, "external-bucket"))
  await rejectsMove(store, path.join(tmp.path, "external-store"))
  await rejectsMove(path.dirname(store), path.join(tmp.path, "external-kiro"))
})

test("replays valid records in file order through large, malformed and interrupted records", async () => {
  await using tmp = await tmpdir()
  const { cwd, home, session } = await fixture(tmp.path)
  const dir = await session(id(1))
  await writeFile(
    path.join(dir, "messages.jsonl"),
    [
      record("start", "turn_start"),
      record("user", "user", { content: "Prompt" }, newer),
      record("tool", "tool_call", { toolCallId: "call", toolName: "example", args: {} }),
      record("large", "tool_result", { toolCallId: "call", content: "x".repeat(512 * 1024), success: true }),
      '{"partial":',
      record("invalid", "assistant", { content: ["unknown"] }),
      record("result", "tool_result", { toolCallId: "call", content: "Failed", success: false }),
      record("assistant", "assistant", { content: "回答" }),
      record("assistant", "assistant", { content: "Duplicate" }),
      record("second", "user", { content: "Follow-up" }, "invalid"),
      '{"interrupted":',
    ].join("\r\n"),
  )
  const timestamp = Date.parse(older)
  expect((await readKiroSession({ cwd, home, sessionID: id(1) }))?.items).toEqual([
    { id: "user", kind: "user", text: "Prompt", timestamp: Date.parse(newer) },
    { id: "tool", kind: "tool", title: "example", timestamp },
    { id: "result", kind: "tool", title: "example", text: "Failed", status: "error", timestamp },
    { id: "assistant", kind: "message", text: "回答", timestamp },
    { id: "second", kind: "user", text: "Follow-up" },
  ])
})

test("supports tool-only histories and bounds total bytes read", async () => {
  await using tmp = await tmpdir()
  const { cwd, home, session } = await fixture(tmp.path)
  const dir = await session(id(1))
  const messages = path.join(dir, "messages.jsonl")
  await writeFile(messages, record("result", "tool_result", { toolCallId: "missing", content: "OK", success: true }))
  const input = { cwd, home, sessionID: id(1) }
  const items = [
    { id: "result", kind: "tool", title: "Tool result", text: "OK", status: "completed", timestamp: Date.parse(older) },
  ]
  // A valid final record need not end in a newline.
  expect((await readKiroSession(input))?.items).toEqual(items)
  await writeFile(messages, `${record("result", "tool_result", { toolCallId: "missing", content: "OK" })}\n`)
  await truncate(messages, 64 * 1024 * 1024)
  expect((await readKiroSession(input))?.items).toEqual(items)
})

test("returns empty results for a missing store and propagates cancellation", async () => {
  await using tmp = await tmpdir()
  const input = { cwd: tmp.path, home: tmp.path }
  expect(await listKiroSessions(input)).toEqual([])
  expect(await readKiroSession({ ...input, sessionID: id(1) })).toBeUndefined()
  const reason = new Error("Cancelled")
  const options = { ...input, signal: AbortSignal.abort(reason) }
  await expect(listKiroSessions(options)).rejects.toBe(reason)
  await expect(readKiroSession({ ...options, sessionID: id(1) })).rejects.toBe(reason)
})
