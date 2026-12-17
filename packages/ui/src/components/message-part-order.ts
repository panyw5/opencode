import type { AssistantMessage, Part as PartType, ReasoningPart, TextPart } from "@opencode-ai/sdk/v2"

type PartRef = {
  messageID: string
  partID: string
}

export type PartGroup =
  | {
      key: string
      type: "part"
      ref: PartRef
    }
  | {
      key: string
      type: "context"
      refs: PartRef[]
    }

export function orderTextReasoningSegments<T>(
  items: readonly T[],
  partOf: (item: T) => PartType,
  boundaryOf?: (item: T) => string,
) {
  const result: T[] = []
  let segment: T[] = []
  let boundary: string | undefined

  const flush = () => {
    if (segment.length === 0) return
    result.push(
      ...segment.filter((item) => partOf(item).type === "reasoning"),
      ...segment.filter((item) => partOf(item).type !== "reasoning"),
    )
    segment = []
    boundary = undefined
  }

  for (const item of items) {
    const part = partOf(item)
    const nextBoundary = boundaryOf?.(item)
    if (part.type === "reasoning" || part.type === "text") {
      if (segment.length > 0 && nextBoundary !== boundary) flush()
      boundary = nextBoundary
      segment.push(item)
      continue
    }

    flush()
    result.push(item)
  }

  flush()
  return result
}

function plainText(part: PartType): part is TextPart {
  return part.type === "text" && !part.synthetic && !part.ignored
}

/**
 * Joins text parts that are adjacent after `orderTextReasoningSegments`.
 *
 * Streaming splits one answer into many text parts, and each part renders as its
 * own Markdown block, so an inline `$...$` that spans two parts stays unrendered.
 * The merged part keeps the first part's id, which keeps its render key stable as
 * later chunks arrive. `alias` maps each absorbed part id to that id, so lookups
 * by a part id (such as the copy target) still resolve.
 */
/** True when `text` leaves a `$$` display formula open. */
function openDisplayMath(text: string) {
  return text.split("$$").length % 2 === 0
}

export function mergeAdjacentTextParts(parts: readonly PartType[], alias = new Map<string, string>()) {
  const merged: PartType[] = []
  for (const part of parts) {
    const previous = merged.at(-1)
    // A stray `$$` would otherwise swallow every later part into one display formula.
    // Joining is allowed only when the joined text closes the formula opened so far.
    if (
      !plainText(part) ||
      !previous ||
      !plainText(previous) ||
      previous.messageID !== part.messageID ||
      (openDisplayMath(previous.text) && openDisplayMath(previous.text + part.text))
    ) {
      merged.push(part)
      continue
    }
    merged[merged.length - 1] = {
      ...previous,
      text: previous.text + part.text,
      time: previous.time && { start: previous.time.start, end: part.time?.end },
    }
    alias.set(part.id, previous.id)
  }
  return merged
}

export function reasoningPartStreaming(part: ReasoningPart, message: AssistantMessage) {
  return typeof part.time?.end !== "number" && typeof message.time.completed !== "number"
}

export function groupParts(
  parts: { messageID: string; part: PartType }[],
  isContextGroupTool: (part: PartType) => boolean,
) {
  const ordered = orderTextReasoningSegments(
    parts,
    (item) => item.part,
    (item) => item.messageID,
  )
  const result: PartGroup[] = []
  let start = -1

  const flush = (end: number) => {
    if (start < 0) return
    const first = ordered[start]
    const last = ordered[end]
    if (!first || !last) {
      start = -1
      return
    }
    result.push({
      key: `context:${first.part.id}`,
      type: "context",
      refs: ordered.slice(start, end + 1).map((item) => ({
        messageID: item.messageID,
        partID: item.part.id,
      })),
    })
    start = -1
  }

  ordered.forEach((item, index) => {
    if (isContextGroupTool(item.part)) {
      if (start < 0) start = index
      return
    }

    flush(index - 1)
    result.push({
      key: `part:${item.messageID}:${item.part.id}`,
      type: "part",
      ref: {
        messageID: item.messageID,
        partID: item.part.id,
      },
    })
  })

  flush(ordered.length - 1)
  return result
}
