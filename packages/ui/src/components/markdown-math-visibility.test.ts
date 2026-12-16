import { describe, expect, test } from "bun:test"
import { Marked } from "marked"
import { parseAnchoredMarkdown, renderMathExpressions } from "../context/marked"
import { markdownMathVisibilityTargets, prepareMarkdownDom } from "./markdown"

const display = '<span class="katex-display" data-opencode-math-tex="x"><span class="katex">x</span></span>'

describe("standalone Markdown math visibility", () => {
  test("finds viewports after the anchored parser renders KaTeX", async () => {
    const parser = new Marked()
    const source = Array.from({ length: 16 }, (_, index) =>
      `$$\n\\sum_{k=0}^{${index}} \\frac{a_k^2}{\\sqrt{1+x_k^2}}\n$$`,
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
