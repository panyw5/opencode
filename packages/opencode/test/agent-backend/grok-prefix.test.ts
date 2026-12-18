import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { tailDigest } from "../../src/agent-backend/cli-tail"
import { grokPrefix, grokTurns } from "../../src/agent-backend/grok-prefix"
import { tmpdir } from "../fixture/fixture"

const source = "a22c5921-4b3e-46f8-ac44-dec49a39a010"
const content = (text: string) => [{ type: "text", text }]
const first = [
  { type: "user", content: content("User message:\n  第一条\n"), prompt_index: 0 },
  { type: "assistant", content: "第一条回复\n", model_id: "source-model" },
]
const second = [
  { type: "user", content: "User message:\nTAIL_ONLY", prompt_index: 0 },
  { type: "assistant", content: content("TAIL_REPLY") },
]

async function fixture(root: string, messages: unknown[] = [...first, ...second]) {
  const cwd = path.join(root, "project with space_%")
  const home = path.join(root, ".grok")
  const bucket = path.join(home, "sessions", encodeURIComponent(cwd))
  const record = path.join(bucket, source)
  await mkdir(cwd)
  await mkdir(record, { recursive: true })
  const history = path.join(record, "chat_history.jsonl")
  const rows = [
    { type: "system", content: "SOURCE_SYSTEM" },
    { type: "user", content: content("<user_info>\nWORKSPACE_CONTEXT\n</user_info>") },
    { type: "user", content: content("SOURCE_REMINDER"), synthetic_reason: "system_reminder" },
    ...messages,
  ]
  const summary = JSON.stringify({
    info: { id: source, cwd },
    chat_format_version: 1,
    session_summary: "TAIL_SUMMARY",
    parent_session_id: "SOURCE_PARENT",
    sandbox_profile: "SOURCE_EXECUTION_CONTROL",
  })
  const raw = rows.map((row) => JSON.stringify(row)).join("\n") + "\n"
  await writeFile(history, raw)
  await writeFile(path.join(record, "summary.json"), summary)
  await writeFile(path.join(record, "events.jsonl"), "SOURCE_EVENTS")
  return { home, cwd, bucket, record, history, raw, summary }
}

test("Grok preserves a matched call and rejects a mismatched result", async () => {
  await using tmp = await tmpdir()
  const call = { type: "assistant", content: "", tool_calls: [{ name: "read", id: "t", arguments: "{}" }] }
  const result = { type: "tool_result", tool_call_id: "t", content: "tool output" }
  const f = await fixture(tmp.path, [first[0], call, result, first[1], ...second])
  const digest = await tailDigest("grok", f.home, f.cwd, source)
  const child = await grokPrefix(f.home, f.cwd, source, 1, digest, new AbortController().signal)
  expect((await grokTurns(f.home, f.cwd, child))[0].tools).toEqual(["t"])
  expect(await readFile(path.join(f.bucket, child, "chat_history.jsonl"), "utf8")).toContain("tool output")
  await writeFile(f.history, f.raw.replace('"tool_call_id":"t"', '"tool_call_id":"other"'))
  await expect(grokTurns(f.home, f.cwd, source)).rejects.toThrow()
})

test("creates distinct native records from verified complete turns and preserves exact text", async () => {
  await using tmp = await tmpdir()
  const { home, cwd, bucket, record, history, raw, summary } = await fixture(tmp.path)
  const digest = await tailDigest("grok", home, cwd, source)
  const turns = await grokTurns(home, cwd, source)
  expect(turns).toEqual([
    { user: "User message:\n  第一条\n", assistant: "第一条回复\n" },
    { user: "User message:\nTAIL_ONLY", assistant: "TAIL_REPLY" },
  ])

  const [child, all] = await Promise.all([
    grokPrefix(home, cwd, source, 1, digest, new AbortController().signal),
    grokPrefix(home, cwd, source, 2, digest, new AbortController().signal),
  ])
  expect(child).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  expect(new Set([source, child, all]).size).toBe(3)
  expect(await grokTurns(home, cwd, child)).toEqual(turns.slice(0, 1))
  expect(await grokTurns(home, cwd, all)).toEqual(turns)

  const destination = path.join(bucket, child)
  expect((await readdir(destination)).sort()).toEqual(["chat_history.jsonl", "summary.json"])
  const output = await readFile(path.join(destination, "chat_history.jsonl"), "utf8")
  expect(
    output
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([{ type: "system", content: "You are Grok." }, first[0], { type: "assistant", content: "第一条回复\n" }])
  const metadata = JSON.parse(await readFile(path.join(destination, "summary.json"), "utf8"))
  expect(metadata).toEqual({
    info: { id: child, cwd },
    chat_format_version: 1,
    session_summary: "",
    created_at: expect.any(String),
    updated_at: expect.any(String),
    num_messages: 3,
    num_chat_messages: 3,
    current_model_id: "",
  })
  expect(await readFile(history, "utf8")).toBe(raw)
  expect(await readFile(path.join(record, "summary.json"), "utf8")).toBe(summary)
  expect(await readFile(path.join(record, "events.jsonl"), "utf8")).toBe("SOURCE_EVENTS")
})

test("rejects invalid counts, a changed tail, and cancellation without publishing a child", async () => {
  await using tmp = await tmpdir()
  const { home, cwd, bucket, history, raw } = await fixture(tmp.path)
  const digest = await tailDigest("grok", home, cwd, source)
  const signal = new AbortController().signal
  for (const count of [0, -1, 1.5, NaN, Infinity]) {
    await expect(grokPrefix(home, cwd, source, count, digest, signal)).rejects.toThrow("turn count")
  }
  await expect(grokPrefix(home, cwd, source, 3, digest, signal)).rejects.toThrow("beyond")
  await expect(grokPrefix(home, cwd, source, 1, "", signal)).rejects.toThrow("source digest")
  await expect(grokPrefix(home, cwd, source, 1, digest, AbortSignal.abort())).rejects.toThrow()
  await writeFile(history, raw.replace("TAIL_REPLY", "TAIL_CHANGED"))
  await expect(grokPrefix(home, cwd, source, 1, digest, signal)).rejects.toThrow("changed")
  expect(await readdir(bucket)).toEqual([source])
})

test("rejects overlapping Grok prompts before recording a tail fingerprint", async () => {
  await using tmp = await tmpdir()
  const { home, cwd, bucket } = await fixture(tmp.path, [...first, second[0], ...second])
  await expect(tailDigest("grok", home, cwd, source)).rejects.toThrow("Invalid or incomplete Grok session history")
  await expect(grokTurns(home, cwd, source)).rejects.toThrow()
  expect(await readdir(bucket)).toEqual([source])
})

test("rejects ambiguous and complex histories even when the tail fingerprint exists", async () => {
  for (const tail of [
    [second[0], { ...second[1], execution_control: "hidden" }],
    [second[0], { ...second[1], content: [...content("part one"), ...content("part two")] }],
    [{ type: "user", content: "injected", synthetic_reason: "unknown" }, ...second],
  ]) {
    await using tmp = await tmpdir()
    const { home, cwd, bucket } = await fixture(tmp.path, [...first, ...tail])
    const digest = await tailDigest("grok", home, cwd, source)
    await expect(grokTurns(home, cwd, source)).rejects.toThrow("plain-text turns")
    await expect(grokPrefix(home, cwd, source, 1, digest, new AbortController().signal)).rejects.toThrow(
      "plain-text turns",
    )
    expect(await readdir(bucket)).toEqual([source])
  }
})

test("rejects a duplicate native identity or a symlinked Grok store", async () => {
  await using tmp = await tmpdir()
  const { home, cwd, bucket } = await fixture(tmp.path)
  const digest = await tailDigest("grok", home, cwd, source)
  const alias = path.join(tmp.path, "alias")
  await symlink(home, alias, "dir")
  const signal = new AbortController().signal
  await expect(grokPrefix(alias, cwd, source, 1, digest, signal)).rejects.toThrow("storage directory")
  await mkdir(path.join(home, "sessions", "another-bucket", source), { recursive: true })
  await expect(grokPrefix(home, cwd, source, 1, digest, signal)).rejects.toThrow("Ambiguous")
  expect(await readdir(bucket)).toEqual([source])
})
