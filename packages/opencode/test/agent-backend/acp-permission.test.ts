import { expect, test } from "bun:test"
import { Schema } from "effect"
import { AcpPermission } from "../../src/agent-backend/acp-permission"
import { Permission } from "../../src/permission"
import { PermissionID } from "../../src/permission/schema"
import { SessionID } from "../../src/session/schema"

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

test("permission list can encode ACP tool calls with missing optional details", () => {
  const details = { toolCallId: "run", title: "Run a command", kind: "execute", rawInput: { command: "pwd" } } as const
  const toolCall = new AcpPermission.ToolCalls().details(details)
  const encode = Schema.encodeSync(Schema.toCodecJson(Schema.Array(Permission.Request)))
  const requests = encode([
    {
      id: PermissionID.ascending(),
      sessionID: SessionID.make("ses_example"),
      permission: "external_agent_tool",
      patterns: ["run"],
      always: [],
      metadata: { backend: "acp", toolCall },
    },
  ])

  expect(requests[0]?.metadata.toolCall).toStrictEqual(details)
})
