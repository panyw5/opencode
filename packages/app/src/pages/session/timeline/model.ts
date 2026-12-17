import type { AssistantMessage, Message, Part, UserMessage } from "@opencode-ai/sdk/v2"
import { createMemo, mapArray, type Accessor } from "solid-js"
import { compareMessages, resolveMessage, sortMessages } from "@/utils/message-order"
import { questionHistory } from "@opencode-ai/ui/message-question"
import { mergeAdjacentTextParts, orderTextReasoningSegments } from "@opencode-ai/ui/message-part-order"

const toolRank = (part: Extract<Part, { type: "tool" }>) => {
  if (part.state.status === "completed") return 4
  if (part.state.status === "error") return 3
  if (part.state.status === "running") return 2
  return 1
}

/** Collapse historical duplicate tool parts for one message's timeline display. */
export function displayParts(parts: Part[]): Part[] {
  const best = new Map<string, Extract<Part, { type: "tool" }>>()
  let duplicate = false
  for (const part of parts) {
    if (part.type !== "tool") continue
    const current = best.get(part.callID)
    if (!current) {
      best.set(part.callID, part)
      continue
    }
    duplicate = true
    if (toolRank(part) > toolRank(current)) best.set(part.callID, part)
  }
  if (!duplicate) return parts

  const emitted = new Set<string>()
  const result: Part[] = []
  for (const part of parts) {
    if (part.type !== "tool") {
      result.push(part)
      continue
    }
    if (emitted.has(part.callID)) continue
    emitted.add(part.callID)
    result.push(best.get(part.callID) ?? part)
  }
  return result
}

// Streamed answers arrive as many text parts, and each renders as its own Markdown
// block. Joining adjacent text keeps inline math that spans two parts intact. Rows,
// copy and part lookup all read this index, so they agree on one id per block.
const joinAnswerText = (parts: Part[]) =>
  mergeAdjacentTextParts(orderTextReasoningSegments(parts, (part) => part))

/** One reactive display projection per message; lookups never re-run deduplication. */
export function createDisplayPartIndex(messages: Accessor<Message[]>, source: (id: string) => Part[]) {
  const indexes = createMemo(
    mapArray(messages, (message) => {
      const index = createMemo(() => {
        const display = displayParts(source(message.id))
        const parts = questionHistory(message.role === "assistant" ? joinAnswerText(display) : display)
        return { parts, byID: new Map(parts.map((part) => [part.id, part])) }
      })
      return [message.id, index] as const
    }),
  )
  const byMessage = createMemo(() => new Map(indexes()))
  const empty: Part[] = []
  return {
    parts: (id: string) => byMessage().get(id)?.().parts ?? empty,
    part: (messageID: string, partID: string) => byMessage().get(messageID)?.().byID.get(partID),
  }
}

export function assistantCopySummary(messages: AssistantMessage[], parts: (messageID: string) => Part[]) {
  let partID: string | undefined
  const text: string[] = []

  for (const message of messages) {
    for (const part of parts(message.id)) {
      if (part.type !== "text" || !part.text?.trim()) continue
      partID = part.id
      text.push(part.text)
    }
  }

  return { partID, text: text.join("\n\n") }
}

export function selectUserMessages(messages: Message[]) {
  return sortMessages(messages.filter((message): message is UserMessage => message.role === "user"))
}

export function selectTimelineMessages(messages: Message[], users: UserMessage[]) {
  const visible = new Set(users.map((message) => message.id))
  return messages.filter((message) => visible.has(message.role === "user" ? message.id : message.parentID))
}

export function selectVisibleUserMessages(messages: UserMessage[], revertMessageID?: string) {
  if (!revertMessageID) return messages
  const boundary = resolveMessage(messages, revertMessageID)
  if (!boundary) return messages.filter((message) => message.id < revertMessageID)
  return messages.filter((message) => compareMessages(message, boundary) < 0)
}

export async function loadOlderTimeline(input: {
  sessionID: Accessor<string | undefined>
  loaded: Accessor<number>
  visible: Accessor<number>
  more: Accessor<boolean>
  loading: Accessor<boolean>
  loadMore: (sessionID: string) => Promise<void>
  before?: () => void
  after?: (done: boolean) => void
}) {
  const id = input.sessionID()
  if (!id || !input.more() || input.loading()) return

  // A history page may contain only assistant messages or user turns hidden by a revert boundary.
  const beforeVisible = input.visible()
  let loaded = input.loaded()
  input.before?.()
  while (true) {
    await input.loadMore(id).catch((error) => {
      if (input.sessionID() === id) input.after?.(true)
      throw error
    })
    if (input.sessionID() !== id) return

    const nextLoaded = input.loaded()
    const growth = input.visible() - beforeVisible
    const raw = nextLoaded - loaded
    loaded = nextLoaded
    const done = growth > 0 || raw <= 0 || !input.more()
    input.after?.(done)
    if (done) return
  }
}
