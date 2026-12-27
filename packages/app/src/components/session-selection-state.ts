export type SelectionPoint = Pick<PointerEvent, "clientX" | "clientY">

export function selectionClickPoint(start: SelectionPoint, end: SelectionPoint, multiple: boolean) {
  // Chromium can snap a double-click in blank space to the last word, even
  // when the pointer moves. A word drag may legitimately end outside it.
  if (multiple) return start
  if (Math.hypot(end.clientX - start.clientX, end.clientY - start.clientY) <= 2) return end
}

const contentSelector = '[data-component="markdown"]'
const excludedSelector =
  'button, input, textarea, [contenteditable="true"], [data-component="tool-part-wrapper"], [data-component="bash-output"], [data-component="tool-output"], [data-component="tool-input"], [data-component="tool-error"], [data-component="tool-error-card"], [data-component="basic-tool-v2"], .tool-collapsible'

export function readSessionSelection(
  selection: Pick<Selection, "rangeCount" | "isCollapsed" | "getRangeAt"> | null,
  root: HTMLElement | undefined,
) {
  if (!root || !selection || !selection.rangeCount || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return
  const allowed = (node: Node) => {
    const element = node instanceof Element ? node : node.parentElement
    if (!element) return false
    const excluded = element.closest(excludedSelector)
    if (excluded) {
      console.debug(
        `[session-selection] ignored selection inside excluded element component=${excluded.getAttribute("data-component") ?? excluded.tagName.toLowerCase()}`,
      )
      return false
    }
    return !!element.closest(contentSelector)
  }
  if (!allowed(range.startContainer) || !allowed(range.endContainer)) return
  const length = range.toString().trim().length
  if (!length) return
  return { range: range.cloneRange(), length }
}

export function createSelectionFrameScheduler(
  update: () => void,
  options: { request: (callback: FrameRequestCallback) => number; cancel: (frame: number) => void },
) {
  let frame: number | undefined
  return {
    schedule() {
      if (frame !== undefined) return
      frame = options.request(() => {
        frame = undefined
        update()
      })
    },
    cancel() {
      if (frame === undefined) return
      options.cancel(frame)
      frame = undefined
    },
  }
}
