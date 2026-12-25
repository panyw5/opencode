import type { Part, PermissionRequest, ToolPart } from "@opencode-ai/sdk/v2"

export const externalConsultAdvisors = [
  "codex",
  "claude",
  "grok",
  "dsh",
  "pi",
  "cline",
  "droid",
  "qoder",
  "antigravity",
  "devin",
  "kiro",
  "vibe",
  "codebuddy",
  "copilot",
] as const

const externalConsultTools = new Set<string>(externalConsultAdvisors.map((advisor) => `${advisor}_consult`))

export function isExternalConsultTool(tool: string) {
  return externalConsultTools.has(tool)
}

export function externalConsultPermission(
  part: ToolPart,
  requests: readonly PermissionRequest[] | undefined,
  messageParts: readonly Part[] | undefined,
) {
  const sameSession = requests?.filter((request) => request.sessionID === part.sessionID) ?? []
  const exact = sameSession.find(
    ({ tool }) => tool?.callID && tool.callID === part.callID && (!tool.messageID || tool.messageID === part.messageID),
  )
  if (exact) return exact

  // A message can contain parallel tool calls. Use a message-only request only when it identifies one tool.
  const tools = messageParts?.filter((item) => item.type === "tool")
  if (tools?.length !== 1 || tools[0].id !== part.id) return undefined
  return sameSession.find(({ tool }) => tool && !tool.callID && tool.messageID === part.messageID)
}

export function externalConsultDirectory(request: PermissionRequest) {
  const directory =
    request.permission === "external_directory" ? request.metadata.parentDir : request.metadata.working_directory
  return typeof directory === "string" && directory ? directory : undefined
}
