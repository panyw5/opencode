import { describe, expect, test } from "bun:test"
import type { PermissionRequest, Session } from "@opencode-ai/sdk/v2/client"
import { base64Encode } from "@opencode-ai/core/util/encode"
import {
  approvalMode,
  autoRespondsPermission,
  hidePermissionPrompt,
  isDirectoryAutoAccepting,
  isExternalPermission,
  resolveApprovalMode,
} from "./permission-auto-respond"

const session = (input: { id: string; parentID?: string }) =>
  ({
    id: input.id,
    parentID: input.parentID,
  }) as Session

const permission = (sessionID: string) =>
  ({
    sessionID,
  }) as Pick<PermissionRequest, "sessionID">

describe("autoRespondsPermission", () => {
  test("a scheduled manual approval takes priority over session auto-approval", () => {
    expect(
      autoRespondsPermission({ root: "auto-all" }, [], {
        sessionID: "root",
        permission: "bash",
        metadata: { scheduledPermissionMode: "user" },
      }),
    ).toBe(false)
  })
  test("automatic requests never mount a capsule before dispatch or during cleanup, failures remain visible", () => {
    for (const state of ["manual", "auto-pending", "resolved"] as const) {
      expect(hidePermissionPrompt(state, () => true)).toBe(true)
    }
    expect(hidePermissionPrompt("manual", () => false)).toBe(false)
    for (const state of ["auto-failed", "manual-failed", "responding"] as const) {
      expect(hidePermissionPrompt(state, () => true)).toBe(false)
    }
  })
  test("interactive browser actions stay manual in every mode and grant", () => {
    const delegation = { id: "dlg_1", advisor: "claude" }
    const grants = { dlg_1: { sessionID: "root", advisor: "claude" } }
    for (const request of [
      { permission: "browser_click", metadata: { action: "click" } },
      { permission: "browser_type", metadata: { action: "type" }, delegation },
    ]) {
      for (const mode of ["user", "auto-internal", "auto-all", true] as const)
        expect(autoRespondsPermission({ root: mode }, [], { sessionID: "root", ...request }, undefined, grants)).toBe(
          false,
        )
    }
  })

  test("external writes require separate approval even with inherited auto-accept", () => {
    const sessions = [session({ id: "child", parentID: "parent" })]
    const request = { sessionID: "child", permission: "external_consult_write" }
    expect(autoRespondsPermission({ parent: true }, sessions, request)).toBe(false)
    expect(autoRespondsPermission({ child: true }, sessions, request)).toBe(false)
    expect(
      autoRespondsPermission({ parent: true }, sessions, { ...request, permission: "external_consult_operation" }),
    ).toBe(false)
    expect(autoRespondsPermission({ [`${base64Encode("/repo")}/*`]: true }, sessions, request, "/repo")).toBe(false)
  })

  test("uses a parent session's directory-scoped auto-accept", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/root`]: true,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("child"), directory)).toBe(true)
  })

  test("uses a parent session's legacy auto-accept key", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]

    expect(autoRespondsPermission({ root: true }, sessions, permission("child"), "/tmp/project")).toBe(true)
  })

  test("defaults to requiring approval when no lineage override exists", () => {
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" }), session({ id: "other" })]
    const autoAccept = {
      other: true,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("child"), "/tmp/project")).toBe(false)
  })

  test("inherits a parent session's false override", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/root`]: false,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("child"), directory)).toBe(false)
  })

  test("prefers a child override over parent override", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" }), session({ id: "child", parentID: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/root`]: false,
      [`${base64Encode(directory)}/child`]: true,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("child"), directory)).toBe(true)
  })

  test("falls back to directory-level auto-accept", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/*`]: true,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("root"), directory)).toBe(true)
  })

  test("session-level override takes precedence over directory-level", () => {
    const directory = "/tmp/project"
    const sessions = [session({ id: "root" })]
    const autoAccept = {
      [`${base64Encode(directory)}/*`]: true,
      [`${base64Encode(directory)}/root`]: false,
    }

    expect(autoRespondsPermission(autoAccept, sessions, permission("root"), directory)).toBe(false)
  })
})

describe("isDirectoryAutoAccepting", () => {
  test("returns true when directory key is set", () => {
    const directory = "/tmp/project"
    const autoAccept = { [`${base64Encode(directory)}/*`]: true }
    expect(isDirectoryAutoAccepting(autoAccept, directory)).toBe(true)
  })

  test("returns false when directory key is not set", () => {
    expect(isDirectoryAutoAccepting({}, "/tmp/project")).toBe(false)
  })

  test("returns false when directory key is explicitly false", () => {
    const directory = "/tmp/project"
    const autoAccept = { [`${base64Encode(directory)}/*`]: false }
    expect(isDirectoryAutoAccepting(autoAccept, directory)).toBe(false)
  })
})

describe("approval modes", () => {
  const directory = "/tmp/project"
  const key = (id: string) => `${base64Encode(directory)}/${id}`
  const sessions = [session({ id: "root" }), session({ id: "task", parentID: "root" })]
  const claude = { id: "dlg_claude", advisor: "claude" }
  const codex = { id: "dlg_codex", advisor: "codex" }
  // Same shapes for every advisor and transport: no brand or backend is special-cased.
  const external = [
    { sessionID: "root", permission: "claude_consult", delegation: claude },
    { sessionID: "root", permission: "external_consult_write", delegation: claude },
    { sessionID: "root", permission: "external_agent_tool", metadata: { backend: "acp" }, delegation: claude },
    { sessionID: "root", permission: "external_agent_tool", metadata: { backend: "cli" }, delegation: codex },
    { sessionID: "root", permission: "external_agent_tool", metadata: { backend: "cli" } },
    { sessionID: "root", permission: "external_consult_operation", delegation: codex },
    { sessionID: "root", permission: "bash", delegation: codex },
  ]
  const internal = [
    { sessionID: "root", permission: "bash" },
    { sessionID: "task", permission: "edit" },
    // A directly opened ACP session raises untagged tool requests in its own session.
    { sessionID: "root", permission: "external_agent_tool", metadata: { backend: "acp" } },
  ]

  test("legacy booleans map to user and auto-internal", () => {
    expect(approvalMode(true)).toBe("auto-internal")
    expect(approvalMode(false)).toBe("user")
    expect(approvalMode("auto-all")).toBe("auto-all")
    expect(approvalMode("bogus")).toBeUndefined()
    expect(resolveApprovalMode({ [key("root")]: true }, sessions, "task", directory)).toBe("auto-internal")
    expect(resolveApprovalMode({ [key("root")]: false }, sessions, "task", directory)).toBe("user")
  })

  test("session overrides the directory default, which overrides user", () => {
    expect(resolveApprovalMode({}, sessions, "root", directory)).toBe("user")
    expect(resolveApprovalMode({ [`${base64Encode(directory)}/*`]: "auto-all" }, sessions, "task", directory)).toBe(
      "auto-all",
    )
    expect(
      resolveApprovalMode(
        { [`${base64Encode(directory)}/*`]: "auto-all", [key("root")]: "user" },
        sessions,
        "task",
        directory,
      ),
    ).toBe("user")
  })

  test("user mode approves nothing", () => {
    for (const request of [...internal, ...external])
      expect(autoRespondsPermission({ [key("root")]: "user" }, sessions, request, directory)).toBe(false)
  })

  test("auto-internal approves the main session, ACP channels and subtasks but not delegations", () => {
    for (const request of internal)
      expect(autoRespondsPermission({ [key("root")]: "auto-internal" }, sessions, request, directory)).toBe(true)
    for (const request of external) {
      expect(isExternalPermission(request)).toBe(true)
      expect(autoRespondsPermission({ [key("root")]: "auto-internal" }, sessions, request, directory)).toBe(false)
    }
  })

  test("external permissions stay external even without a delegation tag", () => {
    for (const permission of ["external_consult_write", "external_consult_operation", "kiro_consult"])
      expect(isExternalPermission({ sessionID: "root", permission })).toBe(true)
  })

  test("auto-all approves delegation writes, tools and execute confirmations", () => {
    for (const request of [...internal, ...external])
      expect(autoRespondsPermission({ [key("root")]: "auto-all" }, sessions, request, directory)).toBe(true)
  })

  test("a delegation grant covers only that delegation, session and advisor", () => {
    const grants = { [claude.id]: { sessionID: "root", advisor: "claude" } }
    const approve = (
      request: (typeof external)[number] | { sessionID: string; permission: string; delegation?: typeof claude },
    ) => autoRespondsPermission({}, sessions, request, directory, grants)
    // Start, write and later requests of the granted run.
    for (const request of external.filter((item) => item.delegation === claude)) expect(approve(request)).toBe(true)
    // A parallel delegation in the same session is untouched.
    for (const request of external.filter((item) => item.delegation === codex)) expect(approve(request)).toBe(false)
    // A forged copy in another session, or under another advisor, does not match.
    expect(approve({ sessionID: "task", permission: "bash", delegation: claude })).toBe(false)
    expect(approve({ sessionID: "root", permission: "bash", delegation: { id: claude.id, advisor: "codex" } })).toBe(
      false,
    )
    // Internal work is not widened by a delegation grant.
    expect(approve({ sessionID: "root", permission: "bash" })).toBe(false)
  })
})
