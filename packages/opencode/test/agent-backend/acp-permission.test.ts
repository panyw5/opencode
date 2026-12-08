import { expect, test } from "bun:test"
import { AcpPermission } from "../../src/agent-backend/acp-permission"

test("permission details prefer the request and never carry over to the next turn", () => {
  const calls = new AcpPermission.ToolCalls()
  calls.update({
    sessionId: "fixture",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "run",
      title: "Run a command",
      kind: "execute",
      locations: [{ path: "/fixture" }],
      rawInput: { command: "pwd" },
    },
  })
  expect(calls.details({ toolCallId: "run", locations: [], rawInput: { command: "git --version" } })).toMatchObject({
    title: "Run a command",
    kind: "execute",
    locations: [],
    rawInput: { command: "git --version" },
  })
  expect(calls.details({ toolCallId: "other" }).rawInput).toBeUndefined()
  calls.clear()
  expect(calls.details({ toolCallId: "run" }).rawInput).toBeUndefined()
})
