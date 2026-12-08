import type { BrowserBounds } from "./types"

export function browserDockBounds(
  previous: BrowserBounds | undefined,
  anchor: Element | null,
): BrowserBounds | undefined {
  // Directory providers replace their session subtree during navigation. Keep
  // the global browser at its last rect until the next session supplies a slot.
  if (!anchor) return previous
  const rect = anchor.getBoundingClientRect()
  if (rect.width < 2 || rect.height < 2) return previous
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
}
