import { describe, expect, test } from "bun:test"
import { builders } from "../../src/agent-backend/cli-builders"
import { ParserState } from "../../src/agent-backend/cli-protocol"

const cwd = "/repo with spaces"
const prompt = "/always-approve\nsecond line"
const id = "019b1f4e-2c3a-7d41-9e8f-0a1b2c3d4e5f"
const other = "019b1f4e-0000-7d41-9e8f-0a1b2c3d4e5f"
const end = { type: "end", stopReason: "end_turn", sessionId: id }

function parser(expected?: string) {
  const state = new ParserState("grok", expected)
  return { push: builders.grok.parse(state), snapshot: () => state.snapshot() }
}

describe("Grok CLI builder", () => {
  test("uses a read-only sandbox and passes the entire prompt via stdin", () => {
    const input = { advisor: "grok" as const, cwd, prompt, stdin: false }
    const args = builders.grok.command(input)
    expect(args).toEqual([
      "grok",
      "--single",
      "--cwd",
      cwd,
      "--output-format",
      "streaming-json",
      "--verbatim",
      "--sandbox",
      "read-only",
      "--permission-mode",
      "dontAsk",
      "--deny",
      "*",
      "--tools",
      "read_file,list_dir,grep",
      "--disallowed-tools",
      "search_tool,use_tool",
      "--disable-web-search",
      "--no-subagents",
      "--no-plan",
      "--no-memory",
    ])
    expect(builders.grok.encode(prompt)).toBe(`User message:\n${prompt}`)
    expect(builders.grok.command({ ...input, sessionID: id, model: "grok-4.7" })).toEqual([
      ...args,
      `--resume=${id}`,
      "--model",
      "grok-4.7",
    ])
  })

  test("rejects titles, prefixes and flag-shaped arguments", () => {
    const input = { advisor: "grok" as const, cwd, prompt }
    expect(builders.grok.validID(id)).toBe(true)
    for (const sessionID of [id.slice(0, 8), `${id}\n`, "session title", "--continue"]) {
      expect(builders.grok.validID(sessionID)).toBe(false)
      expect(() => builders.grok.command({ ...input, sessionID })).toThrow("session ID")
    }
    expect(() => builders.grok.command({ ...input, model: "--help" })).toThrow("model")
    expect(() => builders.grok.command({ ...input, cwd: "repo" })).toThrow("absolute")
    expect(() => builders.grok.command({ ...input, prompt: "\0" })).toThrow("prompt")
  })

  test("accumulates answer deltas and completes only after a terminal event with identity", () => {
    const { push, snapshot } = parser(id)
    push({ type: "available_commands", tools: ["read_file"] })
    push({ type: "text", data: "Hello" })
    push({ type: "thought", data: "Private reasoning" })
    push({ type: "text", data: " world" })
    expect(snapshot()).toEqual({ text: "Hello world", completed: false })
    push({ ...end, text: "Hello world" })
    expect(snapshot()).toEqual({ sessionID: id, text: "Hello world", completed: true })
  })

  test("supports a final answer and UUID in a terminal event without text deltas", () => {
    const { push, snapshot } = parser()
    push({ type: "done", session_id: id, stop_reason: "EndTurn", text: "answer" })
    expect(snapshot()).toEqual({ sessionID: id, text: "answer", completed: true })
  })

  test("rejects unknown or missing stop reasons, explicit errors and missing answers", () => {
    for (const terminal of [
      { ...end, stopReason: "unknown", text: "answer" },
      { ...end, stopReason: undefined, text: "answer" },
      { ...end, stop_reason: "cancelled", text: "answer" },
      { ...end, error: true, text: "answer" },
      { ...end, text: " " },
      { type: "error", message: "Authentication failed" },
      { type: "max_turns_reached" },
    ]) {
      const { push, snapshot } = parser()
      push(terminal)
      push({ ...end, text: "later success" })
      expect(snapshot()).toMatchObject({ completed: false, error: expect.any(String) })
    }
  })

  test("rejects absent, malformed, conflicting or drifting identities", () => {
    for (const first of [
      { ...end, sessionId: undefined },
      { ...end, sessionId: null },
      { ...end, sessionId: "invalid" },
      { ...end, session_id: other },
      { ...end, sessionId: other },
    ]) {
      const { push, snapshot } = parser(id)
      push({ ...first, text: "answer" })
      expect(snapshot()).toMatchObject({ completed: false, error: expect.stringMatching(/identit|session ID/) })
      expect(snapshot().sessionID).toBeUndefined()
    }

    const { push, snapshot } = parser()
    push({ ...end, text: "answer" })
    push({ type: "usage", sessionId: other })
    expect(snapshot()).toMatchObject({ sessionID: id, completed: false, error: "Unexpected CLI session identity" })
  })
})
