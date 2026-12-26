import { timelineRowContentVisibility } from "./measure"

export type RowVisibilityReason = "prewarm" | "base" | "offscreen"

/**
 * Single owner of a mounted row's `content-visibility`. Rules only ever add
 * `visible`: an idle-prewarmed row and rows the base rule keeps rendered
 * (active, last, visible range ± margin) are never skipped.
 */
export function decideRowVisibility(input: {
  index: number
  activeIndex: number | undefined
  lastIndex: number
  visibleStartIndex: number
  visibleEndIndex: number
  margin: number
  prewarmed: boolean
}): { value: "visible" | "auto"; reason: RowVisibilityReason } {
  if (input.prewarmed) return { value: "visible", reason: "prewarm" }
  if (timelineRowContentVisibility(input) === "visible") return { value: "visible", reason: "base" }
  return { value: "auto", reason: "offscreen" }
}
