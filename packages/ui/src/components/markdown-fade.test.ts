import { expect, test } from "bun:test"
import { createMarkdownFade } from "./markdown-fade"

test("only appended prose is highlighted and clearing one renderer preserves other streams", () => {
  const highlights = new Map<string, Set<StaticRange>>()
  const mock = {
    CSS: { highlights },
    Highlight: Set,
    StaticRange: class {
      constructor(init: StaticRangeInit) {
        Object.assign(this, init)
      }
    },
  }
  const descriptors = Object.getOwnPropertyDescriptors(globalThis)
  const root = document.body.appendChild(document.createElement("div"))
  const first = createMarkdownFade()
  const second = createMarkdownFade()
  const ranges = () => [...highlights.values()].flatMap((set) => [...set])
  try {
    for (const [key, value] of Object.entries(mock))
      Object.defineProperty(globalThis, key, { configurable: true, value })
    root.innerHTML = "<p>已有</p>"
    const node = root.firstChild!.firstChild as Text
    const reveal = first.capture(root)
    node.appendData("新增")
    reveal?.()
    expect(ranges().map((r) => [r.startOffset, r.endOffset])).toEqual([[2, 4]])
    expect(root.firstChild!.firstChild).toBe(node)
    expect(root.innerHTML).toBe("<p>已有新增</p>")
    const next = second.capture(root)
    root.appendChild(document.createElement("p")).textContent = "另一段"
    next?.()
    first.clear()
    expect(ranges().map((r) => [r.startOffset, r.endOffset])).toEqual([[0, 3]])
    second.clear()
    const rewrite = first.capture(root)
    root.lastChild!.textContent = "重新排版"
    rewrite?.()
    const code = first.capture(root)
    root.appendChild(document.createElement("pre")).textContent = "code"
    code?.()
    expect(ranges()).toHaveLength(0)
  } finally {
    first.clear()
    second.clear()
    root.remove()
    for (const key of Object.keys(mock)) {
      const desc = descriptors[key as keyof typeof descriptors]
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
