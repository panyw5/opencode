import type { AssistantMessage, Message, SessionStatus } from "@opencode-ai/sdk/v2"

const emptyMessages: readonly Message[] = []
const emptyQueue: readonly string[] = []
const idleActivity = { running: false, queuedUserMessageIDs: emptyQueue }

type SessionActivity = {
  running: boolean
  activeUserMessageID?: string
  activeAssistantMessageID?: string
  queuedUserMessageIDs: readonly string[]
}

function incomplete(message: Message | undefined): message is AssistantMessage {
  return message?.role === "assistant" && typeof message.time.completed !== "number"
}

/** The last incomplete assistant for status reconciliation in global sync. */
export function active(messages: readonly Message[] | undefined): AssistantMessage | undefined {
  const last = messages?.at(-1)
  return incomplete(last) ? last : undefined
}

function legacyPending(messages: readonly Message[] | undefined) {
  // Look at the newest assistant only. An older unfinished step may be stale.
  const latest = messages?.findLast((message) => message.role === "assistant")
  return incomplete(latest) && !latest.error ? latest : undefined
}

export function working(status: SessionStatus | undefined, messages: readonly Message[] | undefined): boolean {
  if (status?.type === "idle") return false
  if (status?.execution) return true
  if (!status) return legacyPending(messages) !== undefined

  const last = messages?.at(-1)
  if (last?.role !== "assistant") return true
  return (incomplete(last) && !last.error) || last.finish === "tool-calls"
}

export function sessionActivity(
  status: SessionStatus | undefined,
  messages: readonly Message[] | undefined,
): SessionActivity {
  if (status?.type === "idle") return idleActivity
  const execution = status?.execution
  if (execution) {
    return {
      running: true,
      activeUserMessageID: execution.activeUserMessageID,
      activeAssistantMessageID: execution.activeAssistantMessageID,
      queuedUserMessageIDs: execution.queuedUserMessageIDs,
    }
  }

  if (!working(status, messages)) return idleActivity
  const history = messages ?? emptyMessages
  const pending = legacyPending(history)
  const parentIndex = pending
    ? history.findIndex((message) => message.role === "user" && message.id === pending.parentID)
    : -1
  return {
    running: true,
    activeUserMessageID:
      history[parentIndex]?.id ?? (status ? history.findLast((message) => message.role === "user")?.id : undefined),
    activeAssistantMessageID: pending?.id,
    queuedUserMessageIDs:
      parentIndex < 0
        ? emptyQueue
        : history.slice(parentIndex + 1).filter((message) => message.role === "user").map((message) => message.id),
  }
}
