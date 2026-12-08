import { randomUUID } from "node:crypto"
import { ForkError } from "./fork-schema"
import { MessageID, PartID, type SessionID } from "./schema"
import type { MessageV2 } from "./message-v2"

export function clone(messages: MessageV2.WithParts[], targetID: SessionID) {
  const ids = new Map(messages.map((m) => [m.info.id, MessageID.ascending()]))
  const copied = messages.map((m): MessageV2.WithParts => {
    const info = structuredClone(m.info)
    info.id = ids.get(m.info.id)!
    info.sessionID = targetID
    if (info.role === "assistant") {
      const parent = ids.get(info.parentID)
      if (!parent || !info.time.completed)
        throw new ForkError({
          code: "UNSAFE_HISTORY",
          message: "Assistant is incomplete or its parent is outside copied history",
        })
      info.parentID = parent
      info.cost = 0
      info.tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    }
    const parts = m.parts.flatMap((original) => {
      const p = structuredClone(original)
      if (p.type === "subtask")
        return [
          {
            type: "text" as const,
            text: "The following tool was executed by the user",
            synthetic: true,
            metadata: { historical: true },
            id: PartID.ascending(),
            sessionID: targetID,
            messageID: info.id,
          },
        ]
      if (p.type === "agent" || p.type === "snapshot") return []
      if (p.type === "compaction" && p.tail_start_id) {
        const tail = ids.get(p.tail_start_id)
        if (!tail)
          throw new ForkError({ code: "UNSAFE_HISTORY", message: "Compaction tail is outside the copied prefix" })
        p.tail_start_id = tail
      }
      if (p.type === "patch") p.historical = true
      if (p.type === "step-start" || p.type === "step-finish") delete p.snapshot
      if (p.type === "step-finish") {
        p.cost = 0
        p.tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
      }
      if (p.type === "tool") {
        if (p.state.status !== "completed" && p.state.status !== "error")
          throw new ForkError({ code: "UNSAFE_HISTORY", message: "Active tool in fork snapshot" })
        p.state.metadata = { historical: true }
        p.metadata = { historical: true }
        p.callID = `history_${randomUUID()}`
      }
      return [{ ...p, id: PartID.ascending(), sessionID: targetID, messageID: info.id }]
    })
    return { info, parts }
  })
  return { messages: copied, ids }
}
