import { describe, expect, test } from "bun:test"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import {
  consultPermissionNotice,
  consultWriteOnceOnly,
  formatAcpPermissionHint,
  parseAcpPermission,
} from "./session-permission-dock-helpers"

describe("session permission dock Consult helpers", () => {
  const request: PermissionRequest = {
    id: "per_1",
    sessionID: "ses_1",
    permission: "external_consult_write",
    patterns: ["grok:/workspace"],
    always: [],
    metadata: { enforcement: "prompt", permission_mode: "workspace-write" },
  }

  test("warns about prompt-only enforcement on both invocation and write approval", () => {
    expect(consultPermissionNotice(request)).toBe("session.permission.consult.promptScope")
    expect(
      consultPermissionNotice({
        ...request,
        permission: "grok_consult",
        metadata: { enforcement: "prompt", permission_mode: "read-only" },
      }),
    ).toBe("session.permission.consult.promptReadOnly")
  })

  test("omits the warning when permission mode is absent or enforcement is not prompt-only", () => {
    expect(consultPermissionNotice({ ...request, metadata: { enforcement: "prompt" } })).toBeUndefined()
    for (const enforcement of ["sandbox", "tools", "preset"]) {
      expect(consultPermissionNotice({ ...request, metadata: { ...request.metadata, enforcement } })).toBeUndefined()
    }
  })

  test("disables permanent approval only for writes without persistable patterns", () => {
    expect(consultWriteOnceOnly(request)).toBe(true)
    expect(consultWriteOnceOnly({ ...request, always: request.patterns })).toBe(false)
    expect(consultWriteOnceOnly({ ...request, permission: "grok_consult" })).toBe(false)
  })
})

function acpRequest(toolCall: Record<string, unknown>, advisor = "kiro"): PermissionRequest {
  return {
    id: "per_1",
    sessionID: "ses_1",
    permission: "external_agent_tool",
    patterns: [],
    always: [],
    metadata: {
      advisor,
      backend: "acp",
      toolCall,
    },
  }
}

describe("session permission dock ACP helpers", () => {
  test("returns undefined for non-ACP requests", () => {
    const req: PermissionRequest = {
      id: "per_1",
      sessionID: "ses_1",
      permission: "bash",
      patterns: ["git status"],
      always: [],
      metadata: {},
    }
    expect(parseAcpPermission(req)).toBeUndefined()
  })

  test("extracts description and command, deduplicating title that mirrors command and collapsing extra params", () => {
    const command =
      `cd ~/.local/share/opencode; sqlite3 -readonly opencode.db "select * from part where session_id='ses_1'"`
    const parsed = parseAcpPermission(
      acpRequest({
        toolCallId: "call_1",
        kind: "execute",
        title: command,
        rawInput: {
          command,
          description: "Read message parts and session row",
          run_in_background: false,
        },
      }),
    )

    expect(parsed).toEqual({
      advisor: "kiro",
      kind: "execute",
      description: "Read message parts and session row",
      command,
      locations: [],
      rawInput: JSON.stringify(
        {
          command,
          description: "Read message parts and session row",
          run_in_background: false,
        },
        null,
        2,
      ),
      collapseInput: true,
      content: undefined,
    })
    expect(formatAcpPermissionHint(parsed!)).toBe("kiro · ACP · Read message parts and session row")
  })

  test("uses title as description and omits rawInput when all fields are already shown", () => {
    const parsed = parseAcpPermission(
      acpRequest(
        {
          toolCallId: "run",
          kind: "execute",
          title: "Run a command",
          rawInput: { command: "pwd" },
        },
        "claude",
      ),
    )

    expect(parsed).toEqual({
      advisor: "claude",
      kind: "execute",
      description: "Run a command",
      command: "pwd",
      locations: [],
      rawInput: undefined,
      collapseInput: false,
      content: undefined,
    })
    expect(formatAcpPermissionHint(parsed!)).toBe("claude · ACP · Run a command")
  })

  test("treats title as command when execute tool has no rawInput", () => {
    const parsed = parseAcpPermission(
      acpRequest({
        toolCallId: "run",
        kind: "execute",
        title: "rm -rf /tmp/foo",
      }),
    )

    expect(parsed?.description).toBeUndefined()
    expect(parsed?.command).toBe("rm -rf /tmp/foo")
    expect(formatAcpPermissionHint(parsed!)).toBe("kiro · ACP · execute")
  })

  test("extracts target path into locations when locations array is empty", () => {
    const parsed = parseAcpPermission(
      acpRequest({
        toolCallId: "read_1",
        kind: "read",
        title: "Read file",
        rawInput: { file_path: "/etc/hosts" },
      }),
    )

    expect(parsed?.description).toBe("Read file")
    expect(parsed?.locations).toEqual(["/etc/hosts"])
    expect(parsed?.rawInput).toBeUndefined()
  })

  test("keeps extra input collapsed for edit tools with locations and diff params", () => {
    const parsed = parseAcpPermission(
      acpRequest({
        toolCallId: "edit_1",
        kind: "edit",
        title: "Edit README.md",
        locations: [{ path: "README.md", line: 12 }],
        rawInput: { path: "README.md", old_str: "a", new_str: "b" },
      }),
    )

    expect(parsed?.description).toBe("Edit README.md")
    expect(parsed?.locations).toEqual(["README.md:12"])
    expect(parsed?.collapseInput).toBe(true)
    expect(parsed?.rawInput).toContain("old_str")
  })

  test("shows rawInput expanded when no command or location can be extracted", () => {
    const parsed = parseAcpPermission(
      acpRequest({
        toolCallId: "custom_1",
        kind: "other",
        rawInput: { foo: "bar", baz: 123 },
      }),
    )

    expect(parsed?.command).toBeUndefined()
    expect(parsed?.locations).toEqual([])
    expect(parsed?.collapseInput).toBe(false)
    expect(parsed?.rawInput).toContain('"foo": "bar"')
  })
})
