import type { Message, Part, ToolPart } from "@opencode-ai/sdk/v2"
import type { BackgroundShellInfo } from "@/pages/session/background-shell-api"

export type BackgroundShellMenuEntry = BackgroundShellInfo & {
  source?: "local" | "external"
  partID?: string
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function metadataOf(part: ToolPart): Record<string, unknown> {
  if (part.state.status === "pending") return {}
  const metadata = part.state.metadata
  return metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {}
}

export function externalToolToBackgroundShellEntry(
  part: ToolPart,
  options: { cwd?: string } = {},
): BackgroundShellMenuEntry {
  const metadata = metadataOf(part)
  const stateTitle =
    part.state.status === "running" || part.state.status === "completed" ? readString(part.state.title) : undefined
  const title = stateTitle ?? readString(metadata.title) ?? part.tool.slice(9)
  const outputTail =
    part.state.status === "completed"
      ? part.state.output || (typeof metadata.output === "string" ? metadata.output : "")
      : part.state.status === "running"
        ? typeof metadata.output === "string"
          ? metadata.output
          : ""
        : part.state.status === "error"
          ? part.state.error
          : ""
  const startedAt = part.state.status === "pending" ? Date.now() : part.state.time.start
  const endedAt =
    part.state.status === "completed" || part.state.status === "error" ? part.state.time.end : undefined
  const status = part.state.status === "pending" ? "running" : part.state.status

  return {
    id: part.id,
    sessionID: part.sessionID,
    messageID: part.messageID,
    callID: part.callID,
    ptyID: "",
    command: title,
    cwd: options.cwd ?? "",
    description: title,
    background: true,
    status,
    startedAt,
    endedAt,
    outputTail,
    source: "external",
    partID: part.id,
  }
}

export function collectRunningExternalBackgroundShells(
  messages: readonly Message[],
  partsByMessage: Record<string, readonly Part[] | undefined>,
  options: { cwd?: string } = {},
): BackgroundShellMenuEntry[] {
  const active: BackgroundShellMenuEntry[] = []
  for (const message of messages) {
    if (message.role !== "assistant" || message.time.completed !== undefined) continue
    const parts = partsByMessage[message.id]
    if (!parts?.length) continue
    for (const part of parts) {
      if (part.type !== "tool" || !part.tool.startsWith("external_")) continue
      if (part.state.status !== "pending" && part.state.status !== "running") continue
      active.push(externalToolToBackgroundShellEntry(part, { cwd: message.path.cwd || options.cwd }))
    }
  }
  return active
}

export function findExternalBackgroundShellEntry(
  partsByMessage: Record<string, readonly Part[] | undefined>,
  messageID: string,
  partID: string,
  options: { cwd?: string } = {},
): BackgroundShellMenuEntry | undefined {
  const parts = partsByMessage[messageID]
  if (!parts?.length) return undefined
  const part = parts.find((item) => item.id === partID)
  if (!part || part.type !== "tool") return undefined
  return externalToolToBackgroundShellEntry(part, options)
}
