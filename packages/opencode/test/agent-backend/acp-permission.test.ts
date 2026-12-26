import { expect, test } from "bun:test"
import { Schema } from "effect"
import { AcpPermission } from "../../src/agent-backend/acp-permission"
import { Permission } from "../../src/permission"
import { PermissionID } from "../../src/permission/schema"
import { SessionID } from "../../src/session/schema"
import { tmpdir } from "../fixture/fixture"
import { symlink } from "node:fs/promises"
import path from "node:path"

test("consult checks every reported target, including new files and symlink ancestors", async () => {
  await using repo = await tmpdir()
  await using other = await tmpdir()
  const scope = { mode: "workspace-write", cwd: repo.path } as const
  const check = (...targets: string[]) =>
    AcpPermission.consultDecision(scope, {
      toolCallId: "change",
      kind: "edit",
      locations: targets.map((path) => ({ path })),
    })
  await symlink(other.path, path.join(repo.path, "outside"), "junction")
  expect(await check("src/new/file.ts")).toBe("normal")
  expect(await check("outside/new/file.ts")).toBe("deny")
  expect(await check("src/a", path.join(other.path, "other.ts"))).toBe("deny")
  expect(await check("file:///untrusted/path")).toBe("deny")
  expect(await check()).toBe("confirm")
  expect(await AcpPermission.consultDecision(scope, { toolCallId: "unknown" })).toBe("confirm")
  expect(await AcpPermission.consultDecision({ ...scope, mode: "read-only" }, { toolCallId: "unknown" })).toBe("deny")
  expect(
    await AcpPermission.consultDecision(
      { ...scope, mode: "ask" },
      { toolCallId: "read", kind: "read", locations: [{ path: "src/a.ts" }] },
    ),
  ).toBe("normal")
  expect(
    await AcpPermission.consultDecision(
      { ...scope, mode: "ask" },
      { toolCallId: "edit", kind: "edit", locations: [{ path: "src/a.ts" }] },
    ),
  ).toBe("confirm")
  expect(
    await AcpPermission.consultDecision({ ...scope, mode: "ask" }, { toolCallId: "exec", kind: "execute" }),
  ).toBe("confirm")
  expect(
    await AcpPermission.consultDecision(
      { ...scope, mode: "ask" },
      { toolCallId: "escape", kind: "edit", locations: [{ path: "outside/new/file.ts" }] },
    ),
  ).toBe("deny")
})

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
