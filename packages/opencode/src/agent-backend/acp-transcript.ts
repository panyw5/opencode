import type { AvailableCommand, SessionNotification } from "@agentclientprotocol/sdk"
import type { AgentEvent } from "./backend"

/** Session updates that only carry adapter metadata; they have no transcript content. */
const metadataUpdate = new Set([
  "config_option_update",
  "current_mode_update",
  "session_info_update",
  "usage_update",
])

/** Maps ACP ToolKind into OpenCode's normalized external transcript event kinds. */
function acpToolKind(kind: string | null | undefined): string | undefined {
  if (kind === "execute") return "command"
  if (kind === "edit" || kind === "delete" || kind === "move") return "file_change"
  if (kind === "fetch") return "web_search"
  return undefined
}

/** Adapts ACP updates to the same append/patch stream consumed by external child sessions. */
export class AcpTranscript {
  readonly transcript: AgentEvent[] = []
  /** Slash commands the agent advertises via available_commands_update. */
  commands: AvailableCommand[] = []
  onTranscript?: (item: AgentEvent) => void
  text = ""
  nativeMessageID?: string
  private turn = 0
  private sequence = 0
  private chunk?: AgentEvent
  private userChunk?: AgentEvent
  private items = new Map<string, AgentEvent>()

  /**
   * `limit` bounds the retained transcript (default 80) — fine for live turns
   * and preview, but session/load replays must pass 0 so the whole history
   * survives for projection into session messages.
   */
  constructor(private readonly options: { captureUser?: boolean; limit?: number } = {}) {}

  beginTurn(message: string) {
    this.nativeMessageID = undefined
    this.turn++
    this.text = ""
    this.chunk = undefined
    if (this.turn > 1) this.put({ id: `${this.turn}:user`, kind: "user", text: message })
  }

  private put(item: AgentEvent) {
    // Persist the full patch before limiting the in-memory/UI preview.
    this.onTranscript?.({ ...item })
    const previous = this.items.get(item.id)
    const limit = this.options.limit ?? 80
    const merged = {
      ...previous,
      ...item,
      ...(item.text != null ? { text: limit ? item.text.slice(0, 8000) : item.text } : {}),
    }
    this.items.set(item.id, merged)
    if (previous) this.transcript[this.transcript.indexOf(previous)] = merged
    else this.transcript.push(merged)
    if (limit > 0 && this.transcript.length > limit) {
      const removed = this.transcript.shift()!
      this.items.delete(removed.id)
    }
  }

  /**
   * Changes the kind of an existing item, e.g. a thought chunk the agent's own
   * transcript records as user-facing narration. A relabeled open chunk is
   * closed so later thought deltas start a new reasoning item.
   */
  relabel(id: string, kind: string) {
    const item = this.items.get(id)
    if (!item || item.kind === kind) return false
    const next = { ...item, kind }
    this.items.set(id, next)
    this.transcript[this.transcript.indexOf(item)] = next
    if (this.chunk?.id === id) this.chunk = undefined
    this.onTranscript?.({ ...next })
    return true
  }

  apply({ update }: SessionNotification) {
    const type = update.sessionUpdate
    if (type === "user_message_chunk" || type === "tool_call" || type === "tool_call_update") this.nativeMessageID = undefined
    if (type === "agent_message_chunk") this.nativeMessageID = update.messageId ?? undefined
    if (type === "available_commands_update") {
      // Advertised slash commands are capability metadata, not transcript content.
      this.commands = update.availableCommands
      return
    }
    if (type === "user_message_chunk") {
      // History replays (session/load) stream the user's side as chunks. Opt in
      // so live turns keep ignoring them — OpenCode owns live user messages.
      if (!this.options.captureUser) return
      const text = update.content.type === "text" ? update.content.text : `[${update.content.type}]`
      if (!this.userChunk) this.userChunk = { id: `replay:user:${++this.sequence}`, kind: "user", text: "" }
      this.userChunk.text += text
      this.put(this.userChunk)
      return
    }
    this.userChunk = undefined
    if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const kind = type === "agent_message_chunk" ? "message" : "reasoning"
      const content = update.content
      const text = content.type === "text" ? content.text : `[${content.type}]`
      if (kind === "message") this.text += text
      if (!this.chunk || this.chunk.kind !== kind)
        this.chunk = { id: `${this.turn}:chunk:${++this.sequence}`, kind, text: "" }
      this.chunk.text += text
      this.put(this.chunk)
      return
    }
    // Tool boundaries split text chunks so later text is not moved before a tool.
    this.chunk = undefined
    if (type === "tool_call" || type === "tool_call_update") {
      const status = update.status
      const content = update.content
        ?.map((item) => {
          if (item.type === "content" && item.content.type === "text") return item.content.text
          return JSON.stringify(item)
        })
        .join("\n")
      const id = `${this.turn}:tool:${update.toolCallId}`
      const kind = acpToolKind(update.kind) ?? this.items.get(id)?.kind ?? "tool"
      this.put({
        id,
        kind,
        ...(update.title != null ? { title: update.title } : {}),
        ...(content != null ? { text: content } : {}),
        ...(status ? { status: status === "in_progress" ? "running" : status === "failed" ? "error" : status } : {}),
      })
    } else if (type === "plan") {
      this.put({
        id: `${this.turn}:plan`,
        kind: "plan",
        title: "Plan",
        text: update.entries.map((item) => `[${item.status}] ${item.content}`).join("\n"),
      })
    } else if (metadataUpdate.has(type)) {
      // Titles, usage, modes and command catalogs are not conversation content.
    } else {
      this.put({ id: `${this.turn}:${type}`, kind: "status", title: type, text: JSON.stringify(update) })
    }
  }
}
