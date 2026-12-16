// Only inspect the final prose leaf. A StaticRange survives characterData
// replacement without moving its endpoints or splitting a selectable text node.
function tail(root: HTMLElement) {
  const block = root.lastElementChild
  if (!block || !block.matches("p, ol, ul, blockquote")) return
  let node: Node = block
  while (node.lastChild) node = node.lastChild
  if (node instanceof Text && !node.parentElement?.closest("code, pre, button, .katex")) return node
}

const stages = ["stream-start", "stream-middle", "stream-end"]

export function createMarkdownFade() {
  const pending = new Map<StaticRange, number>()
  let timer: number | undefined
  const motion = typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)") : undefined
  function show(range: StaticRange, index: number) {
    const name = stages[index]
    if (!name || !range.startContainer.isConnected) return
    let highlight = CSS.highlights.get(name)
    if (!highlight) {
      highlight = new Highlight()
      CSS.highlights.set(name, highlight)
    }
    highlight.add(range)
    pending.set(range, index)
    timer ??= window.setTimeout(advance, motion?.matches ? 32 : 48)
  }
  // All increments in this Markdown instance share one clock. Removing one
  // instance must leave concurrent streams' ranges in the registry intact.
  function advance() {
    timer = undefined
    for (const [range, index] of [...pending]) {
      CSS.highlights.get(stages[index]!)?.delete(range)
      pending.delete(range)
      show(range, index + 1)
    }
  }
  function clear() {
    if (timer !== undefined) window.clearTimeout(timer)
    timer = undefined
    for (const [range, index] of pending) CSS.highlights.get(stages[index]!)?.delete(range)
    pending.clear()
  }
  function capture(root: HTMLElement) {
    if (
      typeof CSS === "undefined" ||
      !CSS.highlights ||
      typeof Highlight === "undefined" ||
      typeof StaticRange === "undefined"
    )
      return
    const count = root.childElementCount
    const before = tail(root)?.data
    return () => {
      const node = tail(root)
      if (!node || root.childElementCount < count) return
      const prefix = root.childElementCount > count ? "" : before
      if (prefix === undefined || !node.data.startsWith(prefix) || node.length === prefix.length) return
      const range = new StaticRange({
        startContainer: node,
        startOffset: prefix.length,
        endContainer: node,
        endOffset: node.length,
      })
      show(range, motion?.matches ? 1 : 0)
    }
  }
  return { capture, clear }
}
