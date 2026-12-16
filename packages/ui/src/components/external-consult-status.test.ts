import { describe, expect, test } from "bun:test"
import type { PermissionRequest, ToolPart } from "@opencode-ai/sdk/v2"
import { externalConsultDirectory, externalConsultPermission } from "./external-consult-status"

const part: ToolPart = {
  type: "tool",
  tool: "kiro_consult",
  id: "prt_consult",
  sessionID: "ses_parent",
  messageID: "msg_assistant",
  callID: "call_consult",
  state: { status: "pending", input: {}, raw: "" },
}
const request: PermissionRequest = {
  id: "per_directory",
  sessionID: part.sessionID,
  permission: "external_directory",
  patterns: ["/mock/workspace/*"],
  always: [],
  metadata: { parentDir: "/mock/workspace" },
  tool: { messageID: part.messageID, callID: part.callID },
}

describe("external consultation startup", () => {
  test("matches the call even when the same message has parallel tool calls", () => {
    const other = { ...part, id: "prt_other", callID: "call_other" }
    const unrelated = { ...request, tool: { messageID: part.messageID, callID: other.callID } }
    expect(externalConsultPermission(part, [unrelated], [part, other])).toBeUndefined()
    expect(externalConsultPermission(part, [unrelated, request], [part, other])).toBe(request)
  })

  test("requires the same session and rejects a conflicting message ID", () => {
    const wrongSession = { ...request, sessionID: "ses_other" }
    const wrongMessage = { ...request, tool: { messageID: "msg_other", callID: part.callID } }
    expect(externalConsultPermission(part, [wrongSession, wrongMessage], [part])).toBeUndefined()
    const callOnly = { ...request, tool: { messageID: "", callID: part.callID } }
    expect(externalConsultPermission(part, [callOnly], undefined)).toBe(callOnly)
  })

  test("uses a message-only request when the message identifies a single tool", () => {
    const messageOnly = { ...request, tool: { messageID: part.messageID, callID: "" } }
    const other = { ...part, id: "prt_other", callID: "call_other" }
    expect(externalConsultPermission(part, [messageOnly], [part])).toBe(messageOnly)
    expect(externalConsultPermission(part, [messageOnly, request], [part])).toBe(request)
    expect(externalConsultPermission(part, [messageOnly], [part, other])).toBeUndefined()
    expect(externalConsultPermission(part, [messageOnly], undefined)).toBeUndefined()
    expect(externalConsultPermission(part, [{ ...request, tool: undefined }], [part])).toBeUndefined()
  })

  test("uses directory metadata from the matching request", () => {
    expect(externalConsultDirectory(request)).toBe("/mock/workspace")
    expect(externalConsultDirectory({ ...request, metadata: {} })).toBeUndefined()
    expect(
      externalConsultDirectory({
        ...request,
        permission: "external_consult_write",
        metadata: { working_directory: "/write" },
      }),
    ).toBe("/write")
  })
})
