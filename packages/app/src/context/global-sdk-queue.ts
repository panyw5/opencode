import type { GlobalEvent } from "@opencode-ai/sdk/v2/client"

export type QueuedEvent = { directory: string; payload: GlobalEvent["payload"] }

type Payload = GlobalEvent["payload"]
type DeltaPayload = Extract<Payload, { type: "message.part.delta" }>

export type EventQueueStats = {
  /** Adjacent contiguous deltas folded into the preceding delta. */
  merged: number
  /** Earlier snapshots or deltas superseded by a later full part snapshot. */
  superseded: number
  /** lsp.updated events replaced in place. */
  replaced: number
}

const urgent = (payload: Payload) => payload.type === "question.asked" || payload.type === "permission.asked"

/** Move permission and question prompts ahead of the rest, keeping relative order in both groups. */
export function prioritizeEvents(events: QueuedEvent[]) {
  if (events.length < 2 || !events.some((event) => urgent(event.payload))) return events
  return [...events.filter((event) => urgent(event.payload)), ...events.filter((event) => !urgent(event.payload))]
}

const partKey = (directory: string, messageID: string, partID: string) => `${directory}\n${messageID}\n${partID}`

const numericOffset = (value: DeltaPayload["properties"]["offset"]) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined

/**
 * Two deltas can fold into one only when replaying the folded delta through the
 * reducer gives the same text as replaying both. Require explicit offsets so
 * that partial or legacy events preserve their original boundaries.
 */
function contiguous(previous: DeltaPayload["properties"], next: DeltaPayload["properties"]) {
  if (
    previous.sessionID !== next.sessionID ||
    previous.messageID !== next.messageID ||
    previous.partID !== next.partID ||
    previous.field !== next.field
  ) {
    return false
  }
  const start = numericOffset(previous.offset)
  const following = numericOffset(next.offset)
  if (start === undefined || following === undefined) return false
  return start + previous.delta.length === following
}

/**
 * SSE event queue for one connection. Ordering contract: dispatching `take()`
 * must leave every reducer in the same state as dispatching the raw stream one
 * event at a time.
 *
 * - message.part.delta folds into the immediately preceding queued event only
 *   when it is the same part and field and the offsets are contiguous. The
 *   folded event keeps the first delta's offset, so snapshot overlap trimming
 *   in the reducer still works.
 * - message.part.updated is a full part snapshot. A later snapshot of the same
 *   part drops the earlier snapshot and the earlier deltas of that part, and is
 *   queued at its own arrival position, so everything that arrived between them
 *   (part removal, other deltas after it, status changes) keeps its order.
 * - lsp.updated only triggers a reload and is replaced in place.
 */
export function createEventQueue() {
  let entries: (QueuedEvent | undefined)[] = []
  let live = 0
  const lsp = new Map<string, number>()
  const parts = new Map<string, number[]>()
  let stats: EventQueueStats = { merged: 0, superseded: 0, replaced: 0 }

  const track = (key: string, index: number) => {
    const list = parts.get(key)
    if (list) list.push(index)
    else parts.set(key, [index])
  }

  const push = (directory: string, payload: Payload) => {
    if (payload.type === "message.part.delta") {
      const props = payload.properties
      const last = entries.at(-1)
      if (
        last &&
        last.directory === directory &&
        last.payload.type === "message.part.delta" &&
        contiguous(last.payload.properties, props)
      ) {
        entries[entries.length - 1] = {
          directory,
          payload: {
            ...last.payload,
            properties: { ...last.payload.properties, delta: last.payload.properties.delta + props.delta },
          },
        }
        stats.merged++
        return
      }
      track(partKey(directory, props.messageID, props.partID), entries.length)
    }
    if (payload.type === "message.part.updated") {
      const part = payload.properties.part
      const key = partKey(directory, part.messageID, part.id)
      const previous = parts.get(key)
      if (previous) {
        for (const index of previous) {
          if (!entries[index]) continue
          entries[index] = undefined
          live--
          stats.superseded++
        }
        parts.delete(key)
      }
      track(key, entries.length)
    }
    if (payload.type === "lsp.updated") {
      const index = lsp.get(directory)
      if (index !== undefined) {
        entries[index] = { directory, payload }
        stats.replaced++
        return
      }
      lsp.set(directory, entries.length)
    }
    entries.push({ directory, payload })
    live++
  }

  /** Remove and return queued events in dispatch order. */
  const take = () => {
    const events: QueuedEvent[] = []
    for (const entry of entries) if (entry) events.push(entry)
    const taken = stats
    entries = []
    live = 0
    lsp.clear()
    parts.clear()
    stats = { merged: 0, superseded: 0, replaced: 0 }
    return { events: prioritizeEvents(events), stats: taken }
  }

  return {
    push,
    take,
    get size() {
      return live
    },
  }
}
