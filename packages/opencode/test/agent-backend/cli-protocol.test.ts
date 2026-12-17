import { describe, expect, test } from "bun:test"
import { cliAdvisors, cliCommand, createCliParser } from "../../src/agent-backend/cli-protocol"

const cwd = "/repo with spaces"
const id = "019b1f4e-2c3a-7d41-9e8f-0a1b2c3d4e5f"
const other = "019b1f4e-0000-7d41-9e8f-0a1b2c3d4e5f"
const prompt = "--literal\nsecond line"

function push(parser: ReturnType<typeof createCliParser>, ...events: unknown[]) {
  for (const event of events) parser.push(JSON.stringify(event))
}

describe("CLI argv", () => {
  test("Codex uses read-only exec and resumes an explicit UUID", () => {
    const base = ["codex", "exec", "--sandbox", "read-only", "--skip-git-repo-check", "-C", cwd]
    base.push("-c", 'approval_policy="never"')
    expect(cliCommand({ advisor: "codex", cwd, prompt })).toEqual([...base, "--json", "--", prompt])
    expect(cliCommand({ advisor: "codex", cwd, prompt, sessionID: id, model: "gpt-5" })).toEqual([
      ...base,
      "resume",
      "--json",
      "-m",
      "gpt-5",
      "--",
      id,
      prompt,
    ])
    expect(() => cliCommand({ advisor: "codex", cwd, prompt, sessionID: "thread title" })).toThrow("session ID")
    expect(() => cliCommand({ advisor: "codex", cwd, prompt: "-" })).toThrow("stdin")
  })

  test("Claude disables tools and customizations while retaining persistence", () => {
    const base = ["claude", "-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages"]
    base.push("--permission-mode", "dontAsk", "--safe-mode", "--strict-mcp-config", "--tools", "")
    expect(cliCommand({ advisor: "claude", cwd, prompt })).toEqual([...base, "--", prompt])
    expect(cliCommand({ advisor: "claude", cwd, prompt, sessionID: id, model: "sonnet" })).toEqual([
      ...base,
      "--resume",
      id,
      "--model",
      "sonnet",
      "--",
      prompt,
    ])
  })

  test("Pi uses persisted JSON print mode with tools and plugins disabled", () => {
    const base = ["pi", "--mode", "json", "-p", "--no-tools", "--no-extensions", "--no-mcp", "--no-skills"]
    base.push("--no-prompt-templates", "--no-themes", "--no-approve")
    expect(cliCommand({ advisor: "pi", cwd, prompt })).toEqual([...base, "--", prompt])
    expect(cliCommand({ advisor: "pi", cwd, prompt, sessionID: id, model: "openai/gpt-5" })).toEqual([
      ...base,
      "--session",
      id,
      "--model",
      "openai/gpt-5",
      "--",
      prompt,
    ])
    for (const sessionID of ["../other.jsonl", id.slice(0, 8)])
      expect(() => cliCommand({ advisor: "pi", cwd, prompt, sessionID })).toThrow("session ID")
    expect(() => cliCommand({ advisor: "pi", cwd, prompt: "@notes.md" })).toThrow("attachments")
  })

  test("DSH uses read-only headless mode and rejects unsupported model overrides", () => {
    const base = [
      "dsh",
      "--profile",
      "headless",
      "--permission-mode",
      "read-only",
      "--approval-policy",
      "never",
      "--json",
    ]
    expect(cliCommand({ advisor: "dsh", cwd, prompt })).toEqual([...base, "--", prompt])
    expect(cliCommand({ advisor: "dsh", cwd, prompt, sessionID: `session-${id}` })).toEqual([
      ...base,
      "--session-id",
      `session-${id}`,
      "--",
      prompt,
    ])
    expect(() => cliCommand({ advisor: "dsh", cwd, prompt, model: "deepseek" })).toThrow("model override")
  })

  test("rejects flag-shaped models and malformed argv values", () => {
    expect(cliAdvisors).toEqual(["codex", "claude", "pi", "dsh", "grok", "droid", "kiro"])
    for (const advisor of cliAdvisors) {
      expect(() => cliCommand({ advisor, cwd, prompt, model: "--help" })).toThrow("model")
      expect(() => cliCommand({ advisor, cwd: "repo", prompt })).toThrow("absolute")
      expect(() => cliCommand({ advisor, cwd, prompt: "x\0y" })).toThrow("prompt")
    }
  })
})

describe("Codex JSONL", () => {
  const thread = { type: "thread.started", thread_id: id }
  const item = (type: string, text: string) => ({ type, item: { type: "agent_message", id: "item_0", text } })

  test("replaces cumulative item text and waits for turn.completed", () => {
    const parser = createCliParser("codex")
    push(parser, thread, item("item.started", "Hel"))
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Hel", completed: false })
    push(
      parser,
      item("item.updated", "Hello"),
      item("item.completed", "Hello"),
      { type: "item.completed", item: { type: "reasoning", id: "item_1", text: "Hidden" } },
      { type: "error", message: "Reconnecting" },
    )
    expect(parser.snapshot()).toMatchObject({ text: "Hello", error: "Reconnecting", completed: false })
    push(parser, { type: "turn.completed" })
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Hello", completed: true })
  })

  test("preserves a turn failure and rejects success without a thread", () => {
    const parser = createCliParser("codex")
    push(parser, thread, { type: "turn.failed", error: { message: "Request failed" } }, { type: "turn.completed" })
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "", completed: false, error: "Request failed" })
    const missing = createCliParser("codex")
    push(missing, { type: "thread.started", id }, { type: "turn.completed" })
    expect(missing.snapshot()).toEqual({ text: "", completed: false, error: "Invalid CLI session identity" })
  })
})

describe("Claude JSONL", () => {
  const stream = (event: object) => ({ type: "stream_event", session_id: id, event })
  const delta = (text: string) => stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })

  test("accumulates deltas without duplicating assistant and result text", () => {
    const parser = createCliParser("claude", { sessionID: id })
    push(parser, stream({ type: "message_start", message: { id: "m1" } }), delta("Hello"))
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Hello", completed: false })
    push(
      parser,
      delta(" world"),
      {
        type: "assistant",
        session_id: id,
        message: { id: "m1", content: [{ type: "text", text: "Hello world" }] },
      },
      { type: "result", session_id: id, subtype: "success", is_error: false, result: "Hello world" },
    )
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Hello world", completed: true })
  })

  test("preserves errors and rejects a substituted resume ID", () => {
    const failed = createCliParser("claude")
    push(failed, { type: "result", session_id: id, subtype: "success", is_error: true, errors: ["Denied"] })
    expect(failed.snapshot()).toEqual({ sessionID: id, text: "", completed: false, error: "Denied" })
    const changed = createCliParser("claude", { sessionID: other })
    push(changed, { type: "result", session_id: id, subtype: "success" })
    expect(changed.snapshot()).toEqual({ text: "", completed: false, error: "Unexpected CLI session identity" })
  })
})

describe("Pi JSONL", () => {
  const session = { type: "session", id, version: 3 }
  const start = { type: "message_start", message: { role: "assistant" } }
  const delta = (text: string) => ({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
  })
  const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" })

  test("takes identity from the session header and success from agent_end", () => {
    const parser = createCliParser("pi")
    push(parser, session, start, delta("Pi"))
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Pi", completed: false })
    push(parser, delta(" answer"), { type: "message_end", message: reply("Pi answer") })
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Pi answer", completed: false })
    push(parser, { type: "agent_end", messages: [reply("Pi answer")], willRetry: false })
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Pi answer", completed: true })
  })

  test("drops a failed attempt's partial text and keeps terminal failure details", () => {
    const parser = createCliParser("pi")
    const failed = { ...reply("partial"), stopReason: "error", errorMessage: "Provider unavailable" }
    push(
      parser,
      session,
      start,
      delta("partial"),
      { type: "message_end", message: failed },
      { type: "agent_end", messages: [failed], willRetry: true },
    )
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "", completed: false })
    push(parser, { type: "agent_end", messages: [failed], willRetry: false })
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "", completed: false, error: "Provider unavailable" })
  })

  test("rejects an aborted run even after a successful assistant message", () => {
    const parser = createCliParser("pi")
    push(parser, session, { type: "agent_end", messages: [reply("Answer")] }, { type: "agent_settled", aborted: true })
    expect(parser.snapshot()).toEqual({ sessionID: id, text: "Answer", completed: false, error: "Pi run aborted" })
  })
})

describe("DSH JSONL", () => {
  const sessionId = `session-${id}`
  const session = { type: "session", sessionId }
  const final = { type: "final", sessionId, reason: { kind: "completed" }, text: "Answer" }

  test("takes the final snapshot from the matching final event", () => {
    const parser = createCliParser("dsh")
    push(
      parser,
      session,
      { type: "status", phase: "step_start" },
      { type: "text", text: "Progress" },
      { type: "status", phase: "step_start" },
      { type: "text", text: "Ans", truncated: true },
      { type: "status", phase: "turn_end", reason: { kind: "completed" } },
    )
    expect(parser.snapshot()).toEqual({ sessionID: sessionId, text: "Progress\n\nAns", completed: false })
    push(parser, final)
    expect(parser.snapshot()).toEqual({ sessionID: sessionId, text: "Progress\n\nAnswer", completed: true })
  })

  test("rejects a changed or missing identity and preserves failed final details", () => {
    for (const reported of [undefined, `session-${other}`]) {
      const parser = createCliParser("dsh")
      push(parser, session, { ...final, sessionId: reported })
      expect(parser.snapshot()).toMatchObject({ sessionID: sessionId, completed: false, error: expect.any(String) })
    }
    const missingHeader = createCliParser("dsh")
    push(missingHeader, final)
    expect(missingHeader.snapshot().completed).toBe(false)

    const failed = createCliParser("dsh")
    push(failed, session, {
      ...final,
      reason: { kind: "error", error: { code: "DENIED", message: "Permission denied" } },
    })
    expect(failed.snapshot()).toEqual({
      sessionID: sessionId,
      text: "",
      completed: false,
      error: "DENIED: Permission denied",
    })
  })
})

test("all adapters ignore non-JSON, non-object JSON and unrelated events", () => {
  for (const advisor of cliAdvisors) {
    const parser = createCliParser(advisor)
    for (const line of ["", "plain text", "{broken", "null", "[]", "12", '{"type":"unknown","id":"ignored"}'])
      parser.push(line)
    expect(parser.snapshot()).toEqual({ text: "", completed: false })
  }
})
