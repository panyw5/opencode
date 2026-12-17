import { describe, expect, test } from "bun:test"
import { Marked } from "marked"
import { parseAnchoredMarkdown, renderMathExpressions } from "../context/marked"
import { markdownMathVisibilityTargets, observeNearbyMath, prepareMarkdownDom } from "./markdown"

const display = '<span class="katex-display" data-opencode-math-tex="x"><span class="katex">x</span></span>'

describe("standalone Markdown math visibility", () => {
  test("hidden tabs retain their last visible formulas until scrolling resumes", () => {
    const original = globalThis.IntersectionObserver
    let notify!: IntersectionObserverCallback
    const observed = new Set<Element>()
    globalThis.IntersectionObserver = class {
      constructor(callback: IntersectionObserverCallback) {
        notify = callback
      }
      observe(node: Element) {
        observed.add(node)
      }
      disconnect() {
        observed.clear()
      }
    } as unknown as typeof IntersectionObserver
    try {
      const root = document.createElement("div")
      root.innerHTML = display.repeat(12)
      prepareMarkdownDom(root)
      let active = true
      const targets = markdownMathVisibilityTargets(root, 80000)
      const release = observeNearbyMath(root, targets, () => active)
      const first = targets[0].parentElement!
      const second = targets[1].parentElement!
      const update = (visible: Element) =>
        notify(
          [...observed].map((target) => ({ target, isIntersecting: target === visible }) as IntersectionObserverEntry),
          {} as IntersectionObserver,
        )
      update(first)
      active = false
      update(second)
      expect(first.hasAttribute("data-math-nearby")).toBe(true)
      expect(second.hasAttribute("data-math-nearby")).toBe(false)
      active = true
      update(second)
      expect(first.hasAttribute("data-math-nearby")).toBe(false)
      expect(second.hasAttribute("data-math-nearby")).toBe(true)
      release()
      expect(observed.size).toBe(0)
      expect(root.querySelector("[data-math-nearby]")).toBeNull()
    } finally {
      globalThis.IntersectionObserver = original
    }
  })

  test("finds viewports after the anchored parser renders KaTeX", async () => {
    const parser = new Marked()
    const source = Array.from(
      { length: 16 },
      (_, index) => `$$\n\\sum_{k=0}^{${index}} \\frac{a_k^2}{\\sqrt{1+x_k^2}}\n$$`,
    ).join("\n\n")
    const html = await parseAnchoredMarkdown(
      source,
      (text) => parser.parse(text),
      (content) => renderMathExpressions(content, "html"),
    )
    const root = document.createElement("div")
    root.innerHTML = html
    prepareMarkdownDom(root)

    expect(markdownMathVisibilityTargets(root, html.length)).toHaveLength(16)
  })

  test("selects only existing standalone formula viewports in a large render", () => {
    const root = document.createElement("div")
    root.innerHTML = `${display.repeat(12)}<p><span class="katex">inline</span></p><blockquote>${display}</blockquote>`
    prepareMarkdownDom(root)

    const before = root.innerHTML
    const targets = markdownMathVisibilityTargets(root, 80 * 1024)
    expect(targets).toHaveLength(12)
    expect(targets.every((target) => target.parentElement?.parentElement === root)).toBe(true)
    expect(root.innerHTML).toBe(before)
  })

  test("leaves short renders and large messages with few block formulas alone", () => {
    const root = document.createElement("div")
    root.innerHTML = display.repeat(12)
    prepareMarkdownDom(root)
    expect(markdownMathVisibilityTargets(root, root.innerHTML.length)).toEqual([])

    root.firstElementChild?.remove()
    expect(markdownMathVisibilityTargets(root, 80 * 1024)).toEqual([])
  })
})
