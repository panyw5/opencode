import { describe, expect, test } from "bun:test"
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { ensureKiroAgent, kiro, kiroAgent, verifyKiro } from "../../src/agent-backend/cli-kiro"
import { cliCommand, createCliParser } from "../../src/agent-backend/cli-protocol"
import { createCliToolEvents } from "../../src/agent-backend/cli-tool-events"
import { tmpdir } from "../fixture/fixture"

const id = "sess_0f258bcd-a032-411a-aa2d-289118189e89"
const other = "sess_0703c009-9df4-40bf-9d13-4174d69d195c"
const cwd = "/tmp/project with spaces"
const update = (value: Record<string, unknown>, sessionId = id) => ({ type: "sessionUpdate", data: { sessionId, update: value } })
const chunk = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, _meta: { kiro: { turnId: "t1" } } })
const start = update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_start", turnId: "t1" } } })
const finished = (data: Record<string, unknown> = {}) => ({
  type: "runFinished",
  data: { sessionId: id, status: "success", stopReason: "end_turn", finalText: "final", ...data },
})
const run = (...events: unknown[]) => {
  const parser = createCliParser("kiro")
  for (const event of events) parser.push(JSON.stringify(event))
  return parser.snapshot()
}

describe("Kiro stream-json command", () => {
  test("each mode names its agent and never puts the prompt in argv", () => {
    expect(cliCommand({ advisor: "kiro", cwd, prompt: "secret", stdin: true })).toEqual([
      "kiro-cli", "chat", "--v3", "--no-interactive", "--output-format", "stream-json",
      "--workspace-trust=untrusted", "--trust-tools=", "--agent", kiroAgent,
    ])
    expect(cliCommand({ advisor: "kiro", cwd, prompt: "x", mode: "vendor-default", sessionID: id })).toEqual([
      "kiro-cli", "chat", "--v3", "--no-interactive", "--output-format", "stream-json",
      "--trust-tools=", "--agent", "vibe", "--resume-id", id,
    ])
    expect(cliCommand({ advisor: "kiro", cwd, prompt: "x", mode: "full-access", model: "auto" }).slice(6)).toEqual([
      "--trust-all-tools", "--agent", "vibe", "--model", "auto",
    ])
  })
  test("rejects unsupported modes and malformed identities", () => {
    expect(() => cliCommand({ advisor: "kiro", cwd, prompt: "x", mode: "workspace-write" })).toThrow("permission mode")
    for (const bad of ["0f258bcd-a032-411a-aa2d-289118189e89", `${id} `, "sess_0F258BCD-A032-411A-AA2D-289118189E89", "sess_x"])
      expect(() => cliCommand({ advisor: "kiro", cwd, prompt: "x", sessionID: bad })).toThrow("session ID")
    expect(() => cliCommand({ advisor: "kiro", cwd, prompt: "x", forkFrom: id })).toThrow("fork source")
  })
})

describe("Kiro stream-json parser", () => {
  test("binds only after a turn starts and completes on end_turn", () => {
    const parser = createCliParser("kiro")
    parser.push(JSON.stringify({ type: "runStarted", data: { engine: "v3" } }))
    parser.push(JSON.stringify(update({ sessionUpdate: "session_info_update" })))
    expect(parser.snapshot()).toEqual({ text: "", completed: false })
    parser.push(JSON.stringify(start))
    parser.push(JSON.stringify(chunk("Hel")))
    parser.push(JSON.stringify(chunk("lo")))
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Hello", completed: false })
    parser.push(JSON.stringify({ type: "metadata", data: { sessionId: id } }))
    parser.push(JSON.stringify(finished()))
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Hello", completed: true })
  })
  test("uses finalText when no chunks streamed", () => {
    expect(run(start, finished())).toEqual({ sessionID: id, text: "final", completed: true })
  })
  test("an identity reported before a login or agent failure is not bound", () => {
    expect(run(update({ sessionUpdate: "session_info_update" }), { type: "runError", data: { sessionId: id, stage: "init", message: "agent not found" } }))
      .toEqual({ text: "", completed: false, error: "agent not found" })
    expect(run({ type: "runError", data: { sessionId: null, stage: "cloud", message: "not found locally" } }).error).toBe("not found locally")
  })
  test("fails on other stop reasons, conflicting identities and empty answers", () => {
    expect(run(start, chunk("x"), finished({ stopReason: "cancelled" })).completed).toBe(false)
    expect(run(start, chunk("x"), finished({ status: "error" })).completed).toBe(false)
    expect(run(start, update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } }, other)).error).toContain("Conflicting")
    expect(run(start, finished({ finalText: "" })).error).toContain("without an assistant message")
    expect(run(update({ sessionUpdate: "session_info_update" }, "bad")).error).toContain("Invalid")
  })
  test("expected identity rejects a different resumed session", () => {
    const parser = createCliParser("kiro", { sessionID: other })
    parser.push(JSON.stringify(start))
    expect(parser.snapshot().error).toBe("Unexpected CLI session identity")
  })
})

test("tool updates come from the wrapped ACP session update", () => {
  const events = createCliToolEvents("kiro")
  events.push(update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private" } }))
  events.push(update({ sessionUpdate: "tool_call", toolCallId: "1", title: "Write File", status: "in_progress", rawInput: { path: "a.txt" } }))
  expect(events.snapshot()[0]).toMatchObject({ status: "running", title: "Write File · a.txt" })
  events.push(update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "failed", content: [{ type: "content", content: { type: "text", text: "rejected" } }] }))
  expect(events.snapshot()).toEqual([expect.objectContaining({ status: "error", text: "rejected" })])
  events.push({ type: "tool_call", toolCallId: "2" })
  expect(events.snapshot()).toHaveLength(1)
  expect(JSON.stringify(events.snapshot())).not.toContain("private")
})

describe("Kiro local state", () => {
  test("writes the restricted agent once and accepts Kiro's V3 upgrade", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "agents", `${kiroAgent}.json`)
    await ensureKiroAgent(tmp.path)
    const written = JSON.parse(await readFile(file, "utf8"))
    expect(written).toMatchObject({ name: kiroAgent, tools: [], includeMcpJson: false, mcpServers: {} })
    const upgraded = { ...written, permissions: { rules: [{ capability: "fs_read", match: ["./**"], effect: "allow" }] }, kiroUpgrade: { revision: 5 } }
    await writeFile(file, JSON.stringify(upgraded))
    await ensureKiroAgent(tmp.path)
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(upgraded)
    for (const unsafe of [{ tools: ["*"] }, { includeMcpJson: true }, { mcpServers: { x: {} } }, { hooks: { stop: [] } },
      { permissions: { rules: [{ capability: "fs_write", effect: "allow" }] } }]) {
      await writeFile(file, JSON.stringify({ ...upgraded, ...unsafe }))
      await ensureKiroAgent(tmp.path)
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(written)
    }
    expect((await readdir(path.dirname(file))).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
  test("refuses a symlinked agent definition", async () => {
    await using tmp = await tmpdir()
    await mkdir(path.join(tmp.path, "agents"))
    await writeFile(path.join(tmp.path, "target.json"), "{}")
    await symlink(path.join(tmp.path, "target.json"), path.join(tmp.path, "agents", `${kiroAgent}.json`))
    await expect(ensureKiroAgent(tmp.path)).rejects.toThrow("regular file")
  })
  test("resume requires the local record in the same directory", async () => {
    await using tmp = await tmpdir()
    const home = path.join(tmp.path, "home")
    const directory = path.join(tmp.path, "project")
    const record = path.join(home, "sessions", "963ed76019bd07c6", id)
    await mkdir(directory)
    await expect(verifyKiro(home, directory, id)).rejects.toThrow()
    await mkdir(record, { recursive: true })
    await writeFile(path.join(record, "session.json"), JSON.stringify({ id, workspacePaths: [directory] }))
    await expect(verifyKiro(home, directory, id)).rejects.toThrow("missing")
    await writeFile(path.join(record, "messages.jsonl"), "{}\n")
    await verifyKiro(home, directory, id)
    await expect(verifyKiro(home, tmp.path, id)).rejects.toThrow("another directory")
    await expect(verifyKiro(home, directory, other)).rejects.toThrow("missing")
    await writeFile(path.join(record, "session.json"), JSON.stringify({ id: other, workspacePaths: [directory] }))
    await expect(verifyKiro(home, directory, id)).rejects.toThrow()
    expect(kiro.validID(id)).toBe(true)
  })
})
