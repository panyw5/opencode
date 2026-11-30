import type { Message, Part, ToolPart } from "@opencode-ai/sdk/v2"

export type ExternalToolSnapshot = {
  id: string
  messageID: string
  callID: string
  tool: string
  title: string
  output: string
  toolKind?: string
  startedAt?: number
  endedAt?: number
  status: "pending" | "running" | "completed" | "error"
}

export type RunningExternalTool = ExternalToolSnapshot & {
  status: "pending" | "running"
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function metadataOf(part: ToolPart): Record<string, unknown> {
  if (part.state.status === "pending") return {}
  const metadata = part.state.metadata
  return metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {}
}

export function snapshotExternalTool(part: ToolPart): ExternalToolSnapshot {
  const metadata = metadataOf(part)
  const stateTitle =
    part.state.status === "running" || part.state.status === "completed" ? readString(part.state.title) : undefined
  const title = stateTitle ?? readString(metadata.title) ?? part.tool.slice(9)
  const output =
    part.state.status === "completed"
      ? part.state.output || (typeof metadata.output === "string" ? metadata.output : "")
      : part.state.status === "running"
        ? typeof metadata.output === "string"
          ? metadata.output
          : ""
        : part.state.status === "error"
          ? part.state.error
          : ""
  const startedAt = part.state.status === "pending" ? undefined : part.state.time.start
  const endedAt =
    part.state.status === "completed" || part.state.status === "error" ? part.state.time.end : undefined

  return {
    id: part.id,
    messageID: part.messageID,
    callID: part.callID,
    tool: part.tool,
    title,
    output,
    toolKind: readString(metadata.toolKind),
    startedAt,
    endedAt,
    status: part.state.status,
  }
}

export function collectRunningExternalTools(
  messages: readonly Message[],
  partsByMessage: Record<string, readonly Part[] | undefined>,
): RunningExternalTool[] {
  const active: RunningExternalTool[] = []
  for (const message of messages) {
    if (message.role !== "assistant" || message.time.completed !== undefined) continue
    const parts = partsByMessage[message.id]
    if (!parts?.length) continue
    for (const part of parts) {
      if (part.type !== "tool" || !part.tool.startsWith("external_")) continue
      if (part.state.status !== "pending" && part.state.status !== "running") continue
      const snapshot = snapshotExternalTool(part)
      if (snapshot.status === "pending" || snapshot.status === "running") {
        active.push({ ...snapshot, status: snapshot.status })
      }
    }
  }
  return active
}

export function findExternalToolSnapshot(
  partsByMessage: Record<string, readonly Part[] | undefined>,
  messageID: string,
  partID: string,
): ExternalToolSnapshot | undefined {
  const parts = partsByMessage[messageID]
  if (!parts?.length) return undefined
  const part = parts.find((item) => item.id === partID)
  if (!part || part.type !== "tool") return undefined
  return snapshotExternalTool(part)
}

export function formatExternalToolElapsed(startedAt: number | undefined, now: number): string {
  if (typeof startedAt !== "number" || startedAt <= 0) return ""
  const seconds = Math.max(0, (now - startedAt) / 1000)
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const rem = Math.floor(seconds % 60)
  return `${minutes}m ${String(rem).padStart(2, "0")}s`
}
