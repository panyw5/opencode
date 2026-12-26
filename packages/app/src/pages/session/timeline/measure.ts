import type { Part } from "@opencode-ai/sdk/v2"
import { checksum } from "@opencode-ai/core/util/encode"

const fingerprints = new WeakMap<Part, Map<string, { source: string; hash: string }>>()
function partFingerprint(part: Part, field: string, source: string) {
  let fields = fingerprints.get(part)
  const hit = fields?.get(field)
  if (hit?.source === source) return hit.hash
  const hash = checksum(source) ?? "empty"
  if (!fields) fingerprints.set(part, (fields = new Map()))
  fields.set(field, { source, hash })
  return hash
}

type VirtualItemGeometry = {
  key: string | number | bigint
  index: number
  start: number
  size: number
}

/** Ignores virtualizer object churn when a mounted row's geometry is unchanged. */
export function sameVirtualItemGeometry(previous: VirtualItemGeometry, next: VirtualItemGeometry) {
  return (
    previous.key === next.key &&
    previous.index === next.index &&
    previous.start === next.start &&
    previous.size === next.size
  )
}

/** One getVirtualItems() snapshot so For keys and row lookups cannot diverge. */
export function snapshotVirtualItems<T extends { key: string | number | bigint }>(items: ReadonlyArray<T | undefined>) {
  const list = items.filter((item): item is T => item !== undefined)
  const keys: string[] = []
  const byKey = new Map<string, T>()
  for (const item of list) {
    const key = String(item.key)
    keys.push(key)
    byKey.set(key, item)
  }
  return { items: list, keys, byKey }
}

export type ResizeObserverEntryLike = {
  borderBoxSize?: ReadonlyArray<{ blockSize?: number }> | { blockSize?: number }
  contentRect?: { height?: number }
}

/**
 * Extract an observed element's border-box height from a ResizeObserver entry
 * without any layout read. Priority per the measurement plan: borderBoxSize
 * block size, then contentRect.height (rows have no own padding/border, so the
 * boxes coincide). Returns undefined when the entry carries no usable size —
 * callers must then fall back to an explicit read.
 */
export function heightFromResizeObserverEntry(entry: ResizeObserverEntryLike | undefined): number | undefined {
  if (!entry) return undefined
  const box = entry.borderBoxSize
  const blockSize = Array.isArray(box) ? box[0]?.blockSize : (box as { blockSize?: number } | undefined)?.blockSize
  if (typeof blockSize === "number" && blockSize > 0) return blockSize
  const contentHeight = entry.contentRect?.height
  if (typeof contentHeight === "number" && contentHeight > 0) return contentHeight
  return undefined
}

export type ViewportAnchor = {
  /** Row key whose element pins the viewport; empty when no row is mounted. */
  key: string
  /** Distance from the anchor element's top to the viewport top. */
  offset: number
  /** scrollTop at capture time (user + programmatic deltas combined). */
  scrollTop: number
  /** Cumulative programmatic scroll delta at capture time. */
  programmaticDelta: number
  /** Virtual row size at capture time; omitted for DOM anchors and legacy literals. */
  capturedSize?: number
}

export type VirtualAnchorItem = {
  key: string | number | bigint
  start: number
  size: number
}

export type TabReadingPosition = { top: number; anchor?: Pick<ViewportAnchor, "key" | "offset"> }

export function restoreTabPosition(
  { top, anchor }: TabReadingPosition,
  itemByKey: (key: string) => VirtualAnchorItem | undefined,
  maxTop: number,
): { top: number; anchor?: ViewportAnchor } {
  const item = anchor && itemByKey(anchor.key)
  const offset = item && anchor ? item.start - anchor.offset : top
  const scrollTop = Math.max(0, Math.min(offset, maxTop))
  if (!anchor || !item) return { top: scrollTop }
  // Seed the first measurement pass with the saved row. Its estimated start
  // can change once the virtualizer learns the actual viewport width.
  return { top: scrollTop, anchor: { ...anchor, scrollTop, programmaticDelta: 0 } }
}

export function resolveObserverMeasurement(input: {
  sampleSize: number
  readCurrentSize: () => number
  sampleWidth: number
  currentWidth: number
  sampleVersion: string | undefined
  currentVersion: string | undefined
  /** Last committed virtual size; a large delta re-reads the live layout. */
  previousSize?: number
}) {
  const stale = input.sampleWidth !== input.currentWidth || input.sampleVersion !== input.currentVersion
  // An observer entry can be captured mid-transition — e.g. a row whose
  // deferred content mounts between the border-box sample and the commit
  // frame — so a large jump from the last committed size re-reads the live
  // layout instead of committing a transient value.
  const suspicious = !stale && input.previousSize !== undefined && Math.abs(input.sampleSize - input.previousSize) >= 64
  const size = stale || suspicious ? input.readCurrentSize() : input.sampleSize
  return Number.isFinite(size) && size > 0 ? { stale, size } : undefined
}

/**
 * Capture an anchor from virtualizer geometry without reading layout. This is
 * used after real scrolling so a later measurement batch cannot restore an
 * anchor from a row that the user has already scrolled past.
 */
export function captureVirtualViewportAnchor(
  root: Pick<HTMLElement, "scrollTop" | "clientHeight">,
  items: ReadonlyArray<VirtualAnchorItem | undefined>,
  programmaticDelta = 0,
  lineRatio = 0,
): ViewportAnchor | undefined {
  const top = root.scrollTop
  const line = top + root.clientHeight * lineRatio
  // Single-lane rows have ordered ends. Search the live measurement cache
  // directly, including the first row below a gap in the reading line.
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const item = items[mid]
    if (!item) break // A partially built cache may still have holes.
    if (item.start + item.size <= line) low = mid + 1
    else high = mid
  }
  for (let i = low; i < items.length; i++) {
    const item = items[i]
    if (!item || item.start + item.size <= line) continue
    return {
      key: String(item.key),
      offset: item.start - top,
      scrollTop: top,
      programmaticDelta,
      capturedSize: item.size,
    }
  }
}

/**
 * Capture the first visible row after a row whose measured height may grow.
 * Anchoring inside the growing row cannot protect following content because
 * its top stays fixed while its bottom moves; a visible successor can.
 */
export function captureVisibleSuccessorAnchor(
  root: Pick<HTMLElement, "scrollTop" | "clientHeight">,
  items: ReadonlyArray<VirtualAnchorItem | undefined>,
  afterKey: string,
  programmaticDelta = 0,
  afterIndex?: number,
): ViewportAnchor | undefined {
  const top = root.scrollTop
  const bottom = top + root.clientHeight
  const index = afterIndex ?? items.findIndex((item) => item && String(item.key) === afterKey)
  const current = items[index]
  if (!current || String(current.key) !== afterKey) return
  for (let i = index + 1; i < items.length; i++) {
    const item = items[i]
    if (!item) continue
    if (item.start >= bottom) return
    if (item.start + item.size <= top) continue
    return {
      key: String(item.key),
      offset: item.start - top,
      scrollTop: top,
      programmaticDelta,
      capturedSize: item.size,
    }
  }
}

/** Fraction of the viewport height treated as the user's reading line. */
export const READING_LINE_RATIO = 0.5

function captureAnchorNearLine(
  root: HTMLElement,
  elements: ReadonlyArray<HTMLElement>,
  programmaticDelta: number,
  lineRatio: number,
): ViewportAnchor | undefined {
  const view = root.getBoundingClientRect()
  const line = view.top + view.height * lineRatio
  let fallback: HTMLElement | undefined
  for (const element of elements) {
    const rect = element.getBoundingClientRect()
    if (rect.bottom <= line) continue
    if (rect.top <= line)
      return {
        key: element.dataset.timelineKey ?? "",
        offset: rect.top - view.top,
        scrollTop: root.scrollTop,
        programmaticDelta,
      }
    fallback ??= element
    break
  }
  if (fallback) {
    const rect = fallback.getBoundingClientRect()
    return {
      key: fallback.dataset.timelineKey ?? "",
      offset: rect.top - view.top,
      scrollTop: root.scrollTop,
      programmaticDelta,
    }
  }
  return undefined
}

/**
 * Capture which mounted row the user is looking at, so a later batch of height
 * commits can restore the viewport exactly (C1). The anchor is the row
 * spanning the viewport top (its top may sit above the fold), or the first
 * row below it when the top falls between rows.
 */
export function captureViewportAnchor(
  root: HTMLElement,
  elements: ReadonlyArray<HTMLElement>,
  programmaticDelta = 0,
): ViewportAnchor | undefined {
  return captureAnchorNearLine(root, elements, programmaticDelta, 0)
}

/**
 * Capture the row at the reading line (mid-viewport). Height changes between
 * the viewport-top row and the reading line — markdown parse landing, deferred
 * tool hydration, content-visibility un-skip — displace the content the user
 * is actually reading; TanStack only compensates rows fully above the viewport
 * and the top anchor only covers the row spanning it. This second anchor fills
 * that gap; restore order keeps the top anchor primary.
 */
export function captureReadingAnchor(
  root: HTMLElement,
  elements: ReadonlyArray<HTMLElement>,
  programmaticDelta = 0,
): ViewportAnchor | undefined {
  return captureAnchorNearLine(root, elements, programmaticDelta, READING_LINE_RATIO)
}

/**
 * Re-pin the anchor row after a measurement batch, keeping the user's own
 * scrolling intact.
 *
 * `userScrollDelta` is how far the user scrolled since capture (the caller
 * subtracts tracked programmatic deltas from the raw scrollTop change). The
 * anchor row is expected to sit at `anchor.offset - userScrollDelta`, clamped
 * to the row's current height: when a spanning row shrinks (LaTeX settling
 * from its text-stage height, say), the viewport top would otherwise slide
 * past the row's new bottom and the content below would jump up by the
 * shrink amount. Clamping pins the viewport top to the row's new bottom
 * instead — the closest continuous position. This fixes spanning-row resizes
 * (which TanStack intentionally leaves unadjusted for streaming) without ever
 * fighting the user's wheel, including while the user is actively scrolling.
 */
export function restoreViewportAnchor(input: {
  root: HTMLElement
  anchor: ViewportAnchor
  elementByKey: (key: string) => HTMLElement | undefined
  /** Signed scrollTop change caused by the user since capture. */
  userScrollDelta: number
  tolerance?: number
}): number {
  const { root, anchor, elementByKey } = input
  const tolerance = input.tolerance ?? 1
  if (!anchor.key) return 0
  const element = elementByKey(anchor.key)
  if (!element?.isConnected) return 0
  const rect = element.getBoundingClientRect()
  const expected = Math.max(anchor.offset - input.userScrollDelta, -rect.height)
  const delta = rect.top - root.getBoundingClientRect().top - expected
  if (Math.abs(delta) <= tolerance) return 0
  root.scrollTop += delta
  return delta
}

/** Restore an anchor from committed virtualizer geometry without layout reads. */
export function restoreVirtualViewportAnchor(input: {
  root: Pick<HTMLElement, "scrollTop">
  anchor: ViewportAnchor
  itemByKey: (key: string) => VirtualAnchorItem | undefined
  userScrollDelta: number
  tolerance?: number
}): number {
  const delta = virtualViewportAnchorCorrection(input)
  if (Math.abs(delta) <= (input.tolerance ?? 1)) return 0
  input.root.scrollTop += delta
  return delta
}

/** Calculate virtual anchor correction without mutating the viewport. */
export function virtualViewportAnchorCorrection(input: {
  root: Readonly<Pick<HTMLElement, "scrollTop">>
  anchor: ViewportAnchor
  itemByKey: (key: string) => VirtualAnchorItem | undefined
  userScrollDelta: number
  tolerance?: number
}): number {
  const item = input.itemByKey(input.anchor.key)
  if (!item) return 0
  const tolerance = input.tolerance ?? 1
  const expectedUnclamped = input.anchor.offset - input.userScrollDelta

  // Once the user has passed the captured row, the anchor is stale and must
  // not be clamped back into view. This remains true if the row also shrank;
  // only a user position still inside the captured row can use the new bottom
  // clamp to preserve continuity through a real shrink.
  if (input.anchor.capturedSize !== undefined && expectedUnclamped < -input.anchor.capturedSize) {
    return 0
  }

  const expected = Math.max(expectedUnclamped, -item.size)
  const actual = item.start - input.root.scrollTop
  const delta = actual - expected
  return Math.abs(delta) <= tolerance ? 0 : delta
}

export function timelineMeasurementsMatchWidth(cachedWidth: number | undefined, currentWidth: number) {
  if (!cachedWidth || !currentWidth) return true
  return Math.abs(cachedWidth - currentWidth) <= 16
}

/** Keeps only a genuinely streaming row readable until its measurement commits. */
export function virtualRowOverflow(contentHeight: number, virtualHeight: number, streaming: boolean) {
  return streaming && contentHeight > virtualHeight + 0.5 ? "visible" : "clip"
}

/**
 * Compensates scroll only for rows entirely above the viewport, so the visible
 * slice stays put. A spanning or in-view row can grow downward (streaming)
 * without pushing the viewport up. Bottom-anchored follow still always adjusts.
 */
export function shouldAdjustVirtualScroll(input: {
  itemEnd: number
  scrollOffset: number
  bottomAnchored: boolean
  initializing: boolean
  animatedBottom?: boolean
}) {
  if (input.bottomAnchored && input.animatedBottom && !input.initializing) return false
  return input.itemEnd <= input.scrollOffset || (input.bottomAnchored && !input.initializing)
}

/** Streaming rows must not use size containment or the virtualizer freezes their height. */
export function timelineRowContentVisibility(input: {
  index: number
  activeIndex: number | undefined
  lastIndex: number
  visibleStartIndex?: number
  visibleEndIndex?: number
  margin?: number
}) {
  if (input.index === input.activeIndex || input.index === input.lastIndex) return "visible"
  if (
    input.visibleStartIndex === undefined ||
    input.visibleEndIndex === undefined ||
    input.visibleStartIndex < 0 ||
    input.visibleEndIndex < input.visibleStartIndex
  )
    return "auto"
  const margin = Math.max(0, input.margin ?? 0)
  return input.index >= input.visibleStartIndex - margin && input.index <= input.visibleEndIndex + margin
    ? "visible"
    : "auto"
}

/** Retained for page callers that still use distance-gated bottom easing. */
export function shouldEaseLiveBottom(distance: number, input: { min: number; max: number }) {
  const abs = Math.abs(distance)
  return abs > input.min && abs <= input.max
}

/** Whether a rendered part is still producing content and must not shrink. */
export function timelinePartIsLive(part: Part | undefined) {
  if (!part) return false
  if (part.type === "text" || part.type === "reasoning") return part.time?.end === undefined
  if (part.type === "tool") return part.state.status === "pending" || part.state.status === "running"
  return false
}

/**
 * A live row can grow immediately, but a transient short measure must not shrink it.
 * A markdown row whose content has not rendered yet reports its empty-box
 * height; adopting that shrink collapses the virtual size and its
 * contain-intrinsic-size with it, and because content-visibility only re-lays
 * the row out when it becomes relevant, the browser never fires another
 * resize — the row stays stuck at the transient height until it scrolls back
 * into view and then jumps. Shrinks are refused until the row has rendered
 * real content (`data-markdown-rendered-stage` present).
 *
 * The first real observation of a live row is different: its previous size is
 * only an estimate, not a rendered height. That observation must be allowed to
 * replace an overestimate; otherwise estimateSize keeps driving the virtual
 * row while the real streaming DOM is permanently ignored.
 */
export function shouldCommitVirtualRowHeight(input: {
  next: number
  previous: number
  live: boolean
  measured?: boolean
  markdownPending?: boolean
  /** The live tool deliberately unmounted its expanded details. */
  intentionalCollapse?: boolean
}) {
  if (input.intentionalCollapse) return true
  if (input.markdownPending && input.next + 0.5 < input.previous) return false
  if (input.live && input.measured === false) return true
  if (!input.live) return true
  return input.next + 0.5 >= input.previous
}

/** Non-live overscan rows can keep their cached size until fast scrolling settles. */
export function shouldDeferFastRowMeasurement(input: { fast: boolean; live: boolean; next: number; previous: number }) {
  return input.fast && !input.live && Math.abs(input.next - input.previous) > 0.5
}

/** Text and reasoning rows share the deferred Markdown renderer. */
export function markdownMeasurementPending(
  part: Part | undefined,
  input: {
    rendered: boolean
    /** Whether an expandable reasoning body is currently mounted. */
    detailsMounted?: boolean
  },
) {
  if ((part?.type !== "text" && part?.type !== "reasoning") || !part.text || !part.time?.end) return false
  // A collapsed completed reasoning part intentionally unmounts its Markdown.
  // Missing rendered-stage metadata therefore means "collapsed", not
  // "deferred Markdown still pending". When expanded, the details body mounts
  // before Markdown parsing completes and still needs the transient-shrink
  // guard.
  if (part.type === "reasoning" && input.detailsMounted === false) return false
  return !input.rendered
}

/** Keeps virtual row identity independent from the data that determines its height. */
export function partMeasurementKey(part: Part | undefined, complete = false) {
  if (!part) return "missing"
  if (part.type === "text" || part.type === "reasoning")
    return `${part.type}:${part.text.length}:${part.time?.end ?? "live"}:${complete || part.time?.end !== undefined ? partFingerprint(part, "text", part.text) : "streaming"}`
  if (part.type === "tool") {
    const state = part.state
    const output = state.status === "completed" ? state.output : state.status === "error" ? state.error : ""
    const title = state.status === "running" || state.status === "completed" ? (state.title ?? "") : ""
    const metadata =
      state.status === "running" || state.status === "completed" || state.status === "error"
        ? state.metadata
        : undefined
    const presentation =
      part.tool === "present_file" && metadata && typeof metadata === "object"
        ? (metadata as { presentation?: unknown }).presentation
        : undefined
    const presentations =
      part.tool === "present_file" && metadata && typeof metadata === "object"
        ? (metadata as { presentations?: unknown }).presentations
        : undefined
    if (Array.isArray(presentations) && presentations.length > 0) {
      const group = metadata as Record<string, unknown>
      // Group geometry depends on item count, order and the group caption; item fields mirror the single card key.
      const items = presentations
        .map((item) => {
          const value = (item && typeof item === "object" ? item : {}) as Record<string, unknown>
          return `${String(value.artifactID ?? "")}:${String(value.mime ?? "")}:${String(value.width ?? "")}:${String(value.height ?? "")}:${String(value.filename ?? "")}:${String(value.caption ?? "")}`
        })
        .join("|")
      return `tool:${part.tool}:${state.status}:group:${String(group.layout ?? "row")}:${String(group.caption ?? "")}:${presentations.length}:${items}`
    }
    if (presentation && typeof presentation === "object") {
      const value = presentation as Record<string, unknown>
      // Include every field that can alter the media card's geometry or label.
      return `tool:${part.tool}:${state.status}:${String(value.artifactID ?? "")}:${String(value.mime ?? "")}:${String(value.width ?? "")}:${String(value.height ?? "")}:${String(value.filename ?? "")}:${String(value.caption ?? "")}`
    }
    const diagram =
      part.tool === "present_diagram" && metadata && typeof metadata === "object"
        ? (metadata as { diagram?: unknown }).diagram
        : undefined
    if (diagram && typeof diagram === "object") {
      const value = diagram as Record<string, unknown>
      return `tool:${part.tool}:${state.status}:${String(value.id ?? "")}:${String(value.syntax ?? "")}:${String(value.title ?? "")}:${String(value.caption ?? "")}`
    }
    const meta = JSON.stringify(metadata ?? {})
    const content =
      state.status === "completed" || state.status === "error"
        ? `${partFingerprint(part, "output", output)}:${partFingerprint(part, "metadata", meta)}:${partFingerprint(part, "input", JSON.stringify(state.input ?? {}))}`
        : `${output.length}:${meta.length}`
    return `tool:${part.tool}:${state.status}:${title}:${content}`
  }
  return `${part.type}:${JSON.stringify(part).length}`
}

export function timelineContentVersion(messages: readonly { id: string }[], parts: Record<string, Part[] | undefined>) {
  return messages
    .map((message) => `${message.id}:${(parts[message.id] ?? []).map((part) => partMeasurementKey(part)).join(",")}`)
    .join("|")
}

/**
 * Input shape for {@link rowContentVersion}. The fields mirror the relevant
 * subsets of {@link TimelineRow.TimelineRow} without importing the class,
 * keeping measure.ts free of a circular dependency on rows.ts.
 */
export type RowContentVersionInput = {
  _tag: string
  userMessageID?: string
  group?: {
    type: "part" | "context"
    ref?: { messageID: string; partID: string }
    refs?: ReadonlyArray<{ messageID: string; partID: string }>
  }
  groups?: ReadonlyArray<{
    type: "part" | "context"
    ref?: { messageID: string; partID: string }
    refs?: ReadonlyArray<{ messageID: string; partID: string }>
  }>
  label?: string
  status?: string
  phase?: string
  reasoningHeading?: string
  diffs?: ReadonlyArray<{ file: string }>
  text?: string
}

/**
 * Compute a content version for a single timeline row, independent of every
 * other row. Only fields that affect the row's rendered height are included,
 * so a new message elsewhere does not invalidate this row's cached height (C2).
 *
 * The `parts` accessor is used to resolve the underlying `Part` objects for
 * `AssistantPart` rows; for other row types the version is computed from the
 * row's own structural fields.
 */
export function rowContentVersion(
  row: RowContentVersionInput,
  parts: (messageID: string, partID: string) => Part | undefined,
): string {
  switch (row._tag) {
    case "TurnGap":
      return "gap"

    case "CommentStrip":
      return `comments:${row.userMessageID ?? ""}`

    case "UserMessage":
      // Any status keeps one line height: only presence changes the measured row.
      return `user:${row.userMessageID ?? ""}:${row.status ? "sending" : "idle"}`

    case "TurnDivider":
      return `divider:${row.userMessageID ?? ""}:${row.label ?? ""}`

    case "AssistantPart": {
      const group = row.group
      if (!group) return "assistant:missing"
      if (group.type === "part" && group.ref) {
        const part = parts(group.ref.messageID, group.ref.partID)
        return `part:${partMeasurementKey(part)}`
      }
      if (group.type === "context" && group.refs) {
        return `ctx:${group.refs.map((ref) => partMeasurementKey(parts(ref.messageID, ref.partID))).join(",")}`
      }
      return "assistant:missing"
    }

    case "ToolGroup":
      return `tools:${(row.groups ?? [])
        .flatMap((group) => (group.type === "part" && group.ref ? [group.ref] : (group.refs ?? [])))
        .map((ref) => partMeasurementKey(parts(ref.messageID, ref.partID)))
        .join(",")}`

    case "Thinking":
      return `thinking:${row.phase ?? ""}:${checksum(row.reasoningHeading ?? "") ?? "empty"}`

    case "Retry":
      return "retry"

    case "DiffSummary":
      return `diff:${row.diffs?.map((diff) => diff.file).join("|") ?? ""}`

    case "Error":
      return `error:${checksum(row.text ?? "") ?? "empty"}`

    default:
      return `unknown:${row._tag}`
  }
}
