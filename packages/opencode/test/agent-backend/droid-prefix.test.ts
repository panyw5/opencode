import { expect, test } from "bun:test"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { tailDigest } from "../../src/agent-backend/cli-tail"
import { droidPrefix, droidTurns } from "../../src/agent-backend/droid-prefix"
import { tmpdir } from "../fixture/fixture"

const source = "a22c5921-4b3e-46f8-ac44-dec49a39a010"
const content = (text: string) => [{ type: "text", text }]
const jsonl = (entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n"
const outcome = (turnId: string) => ({ type: "agent_turn_outcome", turnId, reason: "completed", resultKind: "text" })

function conversation() {
  return [
    {
      type: "message",
      id: "notice",
      message: { role: "user", content: content("private notice"), systemNotice: true, visibility: "user_only" },
    },
    {
      type: "message",
      id: "context-first-user",
      parentId: "notice",
      message: { role: "user", content: content("private workspace context"), visibility: "llm_only" },
    },
    {
      type: "message",
      id: "first-user",
      parentId: "context-first-user",
      message: { role: "user", content: content("  问题\n"), interactionMode: "auto" },
    },
    {
      type: "message",
      id: "first-assistant",
      parentId: "first-user",
      message: { role: "assistant", content: content(" 答复\n"), openaiMessageId: "private-response-id" },
    },
    outcome("first-user"),
    {
      type: "message",
      id: "tail-user",
      parentId: "first-assistant",
      message: { role: "user", content: content("TAIL QUESTION") },
    },
    {
      type: "message",
      id: "tail-assistant",
      parentId: "tail-user",
      message: { role: "assistant", content: content("TAIL ANSWER") },
    },
    outcome("tail-user"),
  ]
}

async function fixture(root: string) {
  const directory = path.join(root, "project with space")
  const home = path.join(root, ".factory")
  const bucket = path.join(home, "sessions", directory.replaceAll(path.sep, "-"))
  const file = path.join(bucket, `${source}.jsonl`)
  await Promise.all([mkdir(directory), mkdir(bucket, { recursive: true })])
  const header = {
    type: "session_start",
    version: 2,
    id: source,
    cwd: directory,
    title: "TAIL IN SOURCE TITLE",
    parent: "source parent",
    owner: "source owner",
  }
  return {
    home,
    directory,
    bucket,
    file,
    write: (entries: unknown[]) => writeFile(file, jsonl([header, ...entries])),
    digest: () => tailDigest("droid", home, directory, source),
    prefix: (count: number, digest: string, signal = new AbortController().signal) =>
      droidPrefix(home, directory, source, count, digest, signal),
  }
}

test("Droid rewrites parents while preserving tool pairing", async () => {
  await using tmp = await tmpdir()
  const f = await fixture(tmp.path)
  const rows = conversation()
  const result = { type: "tool_result", tool_use_id: "t", content: "output", is_error: false }
  const entries = [...rows.slice(0, 3),
    { type: "message", id: "c", parentId: "first-user", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] } },
    { type: "message", id: "r", parentId: "c", message: { role: "user", content: [result] } },
    { ...rows[3], parentId: "r" }, ...rows.slice(4)]
  await f.write(entries)
  const child = await f.prefix(1, await f.digest())
  expect((await droidTurns(f.home, f.directory, child))[0].tools).toEqual(["t"])
  result.tool_use_id = "other"
  await f.write(entries)
  await expect(droidTurns(f.home, f.directory, source)).rejects.toThrow()
})

test("materializes independent native prefixes without copying source state", async () => {
  await using tmp = await tmpdir()
  const sample = await fixture(tmp.path)
  await sample.write(conversation())
  const settings = `${source}.settings.json`
  await writeFile(path.join(sample.bucket, settings), '{"permissions":"private settings"}')
  const digest = await sample.digest()
  const expected = [
    { user: "  问题\n", assistant: " 答复\n" },
    { user: "TAIL QUESTION", assistant: "TAIL ANSWER" },
  ]
  expect(await droidTurns(sample.home, sample.directory, source)).toEqual(expected)
  const [child, another] = await Promise.all([sample.prefix(1, digest), sample.prefix(1, digest)])
  expect(new Set([source, child, another]).size).toBe(3)
  expect(child).toMatch(/^[0-9a-f-]{36}$/)
  expect(await droidTurns(sample.home, sample.directory, child)).toEqual(expected.slice(0, 1))
  expect(await droidTurns(sample.home, sample.directory, another)).toEqual(expected.slice(0, 1))
  expect(await sample.digest()).toBe(digest)
  expect(await readFile(path.join(sample.bucket, settings), "utf8")).toBe('{"permissions":"private settings"}')
  expect((await readdir(sample.bucket)).sort()).toEqual(
    [`${source}.jsonl`, settings, `${child}.jsonl`, `${another}.jsonl`].sort(),
  )

  const raw = await readFile(path.join(sample.bucket, `${child}.jsonl`), "utf8")
  expect(raw).not.toMatch(
    /TAIL|private notice|private workspace context|private-response-id|source owner|source parent|interactionMode|first-user|first-assistant/,
  )
  const [header, user, assistant, completed] = raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(header).toEqual({
    type: "session_start",
    version: 2,
    id: child,
    cwd: sample.directory,
    title: "Forked session",
    owner: "unknown",
  })
  expect(user.parentId).toBeUndefined()
  expect(assistant.parentId).toBe(user.id)
  expect(completed).toEqual(outcome(user.id))

  const full = await sample.prefix(2, digest)
  expect(await droidTurns(sample.home, sample.directory, full)).toEqual(expected)
})

test("checks the entire source digest and rejects invalid counts or cancellation before publishing", async () => {
  await using tmp = await tmpdir()
  const sample = await fixture(tmp.path)
  const rows = conversation()
  await sample.write(rows)
  const digest = await sample.digest()
  for (const count of [0, -1, 1.5, Infinity]) await expect(sample.prefix(count, digest)).rejects.toThrow("turn count")
  await expect(sample.prefix(3, digest)).rejects.toThrow("available complete turns")
  await expect(sample.prefix(1, digest, AbortSignal.abort())).rejects.toThrow("aborted")
  await sample.write(
    rows.map((row) =>
      "id" in row && row.id === "tail-assistant"
        ? { ...row, message: { role: "assistant", content: content("Changed tail") } }
        : row,
    ),
  )
  await expect(sample.prefix(1, digest)).rejects.toThrow("source history changed")
  expect(await readdir(sample.bucket)).toEqual([`${source}.jsonl`])
})

test("rejects complex rows inside the selected history and drops rows after the cut", async () => {
  await using tmp = await tmpdir()
  const sample = await fixture(tmp.path)
  const rows = conversation()
  const extras = [
    { type: "context_summary", summary: "private compacted text" },
    { type: "permission", allow: ["Execute"] },
    { type: "message", id: "tool", message: { role: "assistant", content: [{ type: "tool_use" }] } },
    { type: "message", id: "image", message: { role: "user", content: [{ type: "image" }] } },
    {
      type: "message",
      id: "alternate",
      parentId: "other",
      message: { role: "user", content: content("alternate prompt") },
    },
  ]
  for (const extra of extras) {
    await sample.write([extra, ...rows])
    await expect(sample.prefix(1, await sample.digest())).rejects.toThrow("Unsupported Droid history")
    await expect(droidTurns(sample.home, sample.directory, source)).rejects.toThrow("Unsupported Droid history")
  }

  await sample.write([...rows.slice(0, 5), ...extras.slice(0, 2), ...rows.slice(5)])
  const child = await sample.prefix(1, await sample.digest())
  expect(await droidTurns(sample.home, sample.directory, child)).toEqual([{ user: "  问题\n", assistant: " 答复\n" }])
  await expect(droidTurns(sample.home, sample.directory, source)).rejects.toThrow("Unsupported Droid history")
})
