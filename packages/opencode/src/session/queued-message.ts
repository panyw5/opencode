import type { MessageV2 } from "./message-v2"
import type { SessionStatus } from "./status"

/**
 * A queued prompt is a user message the running turn has not consumed yet.
 * Deleting it while the session is busy is safe; the busy guard exists to
 * protect turns that already started.
 */
export function isQueuedPrompt(input: {
  status: SessionStatus.Info
  message: Pick<MessageV2.Info, "role" | "time"> & { id?: string } | undefined
  messages?: readonly Pick<MessageV2.WithParts, "info">[]
}) {
  if (input.status.type === "idle") return false
  if (input.message?.role !== "user") return false
  if ("completed" in input.message.time) return false
  if (input.messages && input.message.id) {
    const id = input.message.id
    const hasAssistantChild = input.messages.some(
      (item) => item.info.role === "assistant" && item.info.parentID === id,
    )
    if (hasAssistantChild) return false
  }
  return true
}

export * as SessionQueuedMessage from "./queued-message"
