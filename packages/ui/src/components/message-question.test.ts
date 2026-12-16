import { expect, test } from "bun:test"
import type { ToolPart, ToolStateError } from "@opencode-ai/sdk/v2"
import { isTimedOutQuestion, questionHistory } from "./message-question"

const questions = [{ question: "Which?", options: [{ label: "One", description: "First" }] }]
const host = {
  type: "tool",
  tool: "question",
  id: "question",
  callID: "host",
  messageID: "msg",
  sessionID: "ses",
  state: {
    status: "error",
    input: { questions },
    error: "Tool call ended before returning a result",
    time: { start: 1000, end: 181000 },
  },
} satisfies ToolPart & { state: ToolStateError }
const echo = {
  ...host,
  id: "echo",
  callID: "external:1:tool:call_1",
  tool: "external_command",
  state: {
    status: "error",
    input: {},
    metadata: { title: "MCP Tool question" },
    error: 'MCP tool call to server "opencode-tools" timed out after 3m0s: context deadline exceeded',
    time: { start: 1070, end: 181070 },
  },
} satisfies ToolPart

test("ACP transport timeout retains host question details and folds the separate echo in either order", () => {
  for (const parts of [
    [echo, host],
    [host, echo],
  ]) {
    const history = questionHistory(parts)
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ id: host.id, state: { input: { questions }, error: echo.state.error } })
    expect(isTimedOutQuestion(host)).toBe(false)
  }
})

test("stop, unrelated failures and ambiguous calls remain separate", () => {
  for (const parts of [
    [host, { ...echo, state: { ...echo.state, error: "The OpenCode turn ended before this tool returned a result." } }],
    [host, { ...echo, messageID: "another" }],
    [host, { ...echo, state: { ...echo.state, metadata: { title: "MCP Tool other" } } }],
    [host, { ...host, id: "second" }, echo],
  ])
    expect(questionHistory(parts)).toBe(parts)
})
