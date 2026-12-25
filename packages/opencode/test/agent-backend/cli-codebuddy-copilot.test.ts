import { describe, expect, test } from "bun:test"
import { cliCommand, createCliParser, validID } from "../../src/agent-backend/cli-protocol"
import { createCliToolEvents } from "../../src/agent-backend/cli-tool-events"
import { cliAdvisors, cliModes } from "@opencode-ai/util/cli-capabilities"
import { acpCommands } from "@opencode-ai/util/acp-command"

// Event shapes captured from codebuddy 2.190.0 and GitHub Copilot CLI 1.0.129.
const CB = "01a2ad9c-40f5-76bc-9303-af41c8688e1e"
const CP = "e1a3dee5-4778-472e-86e0-9a1f62369f55"
const modes = ["restricted", "workspace-write", "vendor-default", "full-access"]

function feed(parser: ReturnType<typeof createCliParser>, events: unknown[]) {
  for (const event of events) parser.push(JSON.stringify(event))
  return parser.snapshot()
}

describe("codebuddy CLI protocol", () => {
  test("registers CLI modes and the ACP command", () => {
    expect(cliAdvisors).toContain("codebuddy")
    expect(cliModes("codebuddy")).toEqual(modes)
    expect(acpCommands("codebuddy")).toEqual([["codebuddy", "--acp"]])
    expect(validID("codebuddy", CB)).toBe(true)
    expect(validID("codebuddy", "not-a-session")).toBe(false)
  })

  test("builds argv for every permission mode", () => {
    const base = ["codebuddy", "-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages"]
    expect(cliCommand({ advisor: "codebuddy", cwd: "/repo", prompt: "hi", mode: "restricted", stdin: true })).toEqual([
      ...base,
      "--permission-mode",
      "dontAsk",
      "--strict-mcp-config",
      "--tools",
      "",
    ])
    expect(
      cliCommand({ advisor: "codebuddy", cwd: "/repo", prompt: "hi", mode: "workspace-write", model: "default-model", stdin: true }),
    ).toEqual([
      ...base,
      "--permission-mode",
      "acceptEdits",
      "--strict-mcp-config",
      "--tools",
      "Read,Glob,Grep,Edit,Write",
      "--model",
      "default-model",
    ])
    expect(
      cliCommand({ advisor: "codebuddy", cwd: "/repo", prompt: "hi", mode: "vendor-default", sessionID: CB, stdin: false }),
    ).toEqual([...base, "--resume", CB, "--", "hi"])
    expect(cliCommand({ advisor: "codebuddy", cwd: "/repo", prompt: "hi", mode: "full-access", stdin: true })).toEqual([
      ...base,
      "--permission-mode",
      "bypassPermissions",
    ])
  })

  test("parses streamed text and the success result", () => {
    const parser = createCliParser("codebuddy")
    const snapshot = feed(parser, [
      { type: "system", subtype: "init", session_id: CB },
      { type: "stream_event", session_id: CB, event: { type: "message_start", message: { id: "m1", content: [{ type: "text", text: "pong" }] } } },
      { type: "stream_event", session_id: CB, event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { type: "stream_event", session_id: CB, event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
      { type: "stream_event", session_id: CB, event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "pong" } } },
      { type: "stream_event", session_id: CB, event: { type: "message_stop" } },
      { type: "assistant", session_id: CB, message: { id: "m1", content: [{ type: "text", text: "pong" }] } },
      { type: "result", subtype: "success", is_error: false, result: "pong", session_id: CB },
    ])
    expect(snapshot).toEqual({ sessionID: CB, text: "pong", completed: true })
  })

  test("reports a failed result", () => {
    const parser = createCliParser("codebuddy")
    const snapshot = feed(parser, [
      { type: "system", subtype: "init", session_id: CB },
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        session_id: CB,
        errors: ["400 model [gpt-5.2] service info not found"],
      },
    ])
    expect(snapshot.completed).toBe(false)
    expect(snapshot.error).toContain("service info not found")
  })

  test("observes tool calls with the Claude-compatible blocks", () => {
    const tools = createCliToolEvents("codebuddy")
    tools.push({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/a.txt" } }] } })
    tools.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "hello" }], is_error: false }] } })
    expect(tools.snapshot()).toEqual([
      { id: "cli-tool:t1", kind: "tool_use", title: "Read · /repo/a.txt", text: "hello", status: "completed" },
    ])
  })
})

describe("copilot CLI protocol", () => {
  test("registers CLI modes and the ACP command", () => {
    expect(cliAdvisors).toContain("copilot")
    expect(cliModes("copilot")).toEqual(modes)
    expect(acpCommands("copilot")).toEqual([["copilot", "--acp"]])
    expect(validID("copilot", CP)).toBe(true)
  })

  test("builds argv for every permission mode", () => {
    const base = ["copilot", "--output-format", "json", "--no-ask-user", "--no-auto-update", "--no-color", "--disallow-temp-dir"]
    expect(cliCommand({ advisor: "copilot", cwd: "/repo", prompt: "hi", mode: "restricted", stdin: true })).toEqual([
      ...base,
      "--available-tools=",
      "--disable-builtin-mcps",
    ])
    expect(
      cliCommand({ advisor: "copilot", cwd: "/repo", prompt: "hi", mode: "workspace-write", model: "auto", stdin: true }),
    ).toEqual([...base, "--allow-tool=write", "--deny-tool=shell", "--deny-tool=memory", "--model", "auto"])
    expect(
      cliCommand({ advisor: "copilot", cwd: "/repo", prompt: "-x", mode: "vendor-default", sessionID: CP, stdin: false }),
    ).toEqual([...base, `--resume=${CP}`, "--prompt=-x"])
    expect(cliCommand({ advisor: "copilot", cwd: "/repo", prompt: "hi", mode: "full-access", stdin: true })).toEqual([
      ...base,
      "--allow-all",
    ])
  })

  test("parses deltas, final messages and the result", () => {
    const parser = createCliParser("copilot")
    const snapshot = feed(parser, [
      { type: "session.start", data: { sessionId: CP, selectedModel: "auto" } },
      { type: "session.mcp_server_status_changed", data: { serverName: "x", status: "failed" }, ephemeral: true },
      { type: "assistant.message_start", data: { messageId: "a", phase: "commentary" } },
      { type: "assistant.message", data: { messageId: "a", content: "Reading a.txt.", toolRequests: [] } },
      { type: "assistant.message", data: { messageId: "b", content: "", toolRequests: [{ toolCallId: "c1", name: "view" }] } },
      { type: "assistant.message_start", data: { messageId: "c", phase: "final_answer" } },
      { type: "assistant.message_delta", data: { messageId: "c", deltaContent: "po" } },
      { type: "assistant.message_delta", data: { messageId: "c", deltaContent: "ng" } },
      { type: "assistant.message", data: { messageId: "c", content: "pong", toolRequests: [] } },
      { type: "result", sessionId: CP, exitCode: 0 },
    ])
    expect(snapshot).toEqual({ sessionID: CP, text: "Reading a.txt.\n\npong", completed: true })
  })

  test("fails on a session error and a non-zero exit", () => {
    const parser = createCliParser("copilot")
    const snapshot = feed(parser, [
      { type: "session.start", data: { sessionId: CP } },
      { type: "session.error", data: { errorType: "query", message: 'Execution failed: Model "claude-sonnet-4.5" is not available.' } },
      { type: "result", sessionId: CP, exitCode: 1 },
    ])
    expect(snapshot.completed).toBe(false)
    expect(snapshot.error).toContain("is not available")

    const exit = createCliParser("copilot")
    expect(feed(exit, [{ type: "session.start", data: { sessionId: CP } }, { type: "result", sessionId: CP, exitCode: 2 }]).error).toBe(
      "GitHub Copilot exited with code 2",
    )
  })

  test("rejects a result for a different session", () => {
    const parser = createCliParser("copilot", { sessionID: CP })
    const snapshot = feed(parser, [{ type: "result", sessionId: "ac18f3e2-cc5a-4dd8-b498-f36e96fe350a", exitCode: 0 }])
    expect(snapshot.error).toBe("Unexpected CLI session identity")
  })

  test("observes tool execution events", () => {
    const tools = createCliToolEvents("copilot")
    tools.push({ type: "tool.execution_start", data: { toolCallId: "c1", toolName: "view", arguments: { path: "/repo/a.txt" } } })
    tools.push({ type: "tool.execution_start", data: { toolCallId: "c2", toolName: "bash", arguments: { command: "touch b.txt" } } })
    tools.push({ type: "tool.execution_complete", data: { toolCallId: "c1", success: true, result: { content: "hello\n" } } })
    tools.push({
      type: "tool.execution_complete",
      data: { toolCallId: "c2", success: false, error: { message: "Permission denied: `shell`", code: "denied" } },
    })
    expect(tools.snapshot()).toEqual([
      { id: "cli-tool:c1", kind: "tool_use", title: "view · /repo/a.txt", text: "hello\n", status: "completed" },
      { id: "cli-tool:c2", kind: "command", title: "bash · touch b.txt", text: "Permission denied: `shell`", status: "error" },
    ])
  })
})
