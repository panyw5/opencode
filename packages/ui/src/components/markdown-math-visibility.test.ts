import { describe, expect, test } from "bun:test"
import { Marked } from "marked"
import { parseAnchoredMarkdown, renderMathExpressions } from "../context/marked"
import {
  isMathAutoVisibilitySkipped,
  MARKDOWN_SECTION_MIN_BLOCKS,
  MARKDOWN_SECTION_MIN_HTML,
  markdownMathVisibilityTargets,
  mathCopyButtonPositions,
  observeMarkdownMathVisibility,
  observeNearbyMath,
  partitionMarkdownSections,
  prepareMarkdownDom,
} from "./markdown"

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

  test("measures tall visible formulas regardless of TeX line breaks and never forces layout on offscreen auto-visibility math", () => {
    const root = document.createElement("div")
    root.innerHTML =
      '<span class="katex-display" data-opencode-math-tex="\\frac{1}{1+\\frac{1}{1+\\frac{1}{x}}}"><span class="katex">tall</span></span>' +
      '<span class="katex-display" data-opencode-math-tex="a\\\\b\\\\c\\\\d\\\\e\\\\f"><span class="katex">short</span></span>'
    prepareMarkdownDom(root)
    const [tall, short] = Array.from(root.querySelectorAll<HTMLElement>('[data-component="markdown-math"]'))

    let tallReads = 0
    Object.defineProperty(tall, "offsetHeight", {
      configurable: true,
      get() {
        tallReads++
        return 210
      },
    })
    let shortReads = 0
    Object.defineProperty(short, "offsetHeight", {
      configurable: true,
      get() {
        shortReads++
        return 110
      },
    })

    // Visible (not under data-markdown-math-visibility="auto"): uses actual height, not \\ count.
    expect(isMathAutoVisibilitySkipped(tall)).toBe(false)
    expect(mathCopyButtonPositions(tall)).toEqual(["top", "bottom"])
    expect(tallReads).toBe(1)
    expect(mathCopyButtonPositions(short)).toEqual(["top"])
    expect(shortReads).toBe(1)

    // Offscreen under data-markdown-math-visibility="auto" without boolean data-math-nearby:
    // must NOT read offsetHeight at all.
    root.dataset.markdownMathVisibility = "auto"
    expect(isMathAutoVisibilitySkipped(tall)).toBe(true)
    expect(mathCopyButtonPositions(tall)).toEqual(["top"])
    expect(tallReads).toBe(1)

    // Marked nearby via toggleAttribute("data-math-nearby", true) -> boolean empty attribute "".
    tall.toggleAttribute("data-math-nearby", true)
    expect(isMathAutoVisibilitySkipped(tall)).toBe(false)
    expect(mathCopyButtonPositions(tall)).toEqual(["top", "bottom"])
    expect(tallReads).toBe(2)
  })

  test("notifies onNearby only when formulas newly enter the nearby window while active", () => {
    const original = globalThis.IntersectionObserver
    let notify!: IntersectionObserverCallback
    const observed: Element[] = []
    globalThis.IntersectionObserver = class {
      constructor(callback: IntersectionObserverCallback) {
        notify = callback
      }
      observe(node: Element) {
        observed.push(node)
      }
      disconnect() {}
    } as unknown as typeof IntersectionObserver
    try {
      const root = document.createElement("div")
      root.innerHTML = display.repeat(12)
      prepareMarkdownDom(root)
      let active = true
      const enteredBatches: HTMLElement[][] = []
      const targets = markdownMathVisibilityTargets(root, 80_000)
      const release = observeNearbyMath(
        root,
        targets,
        () => active,
        (entered) => enteredBatches.push(entered),
      )
      const first = targets[0].parentElement!
      const second = targets[1].parentElement!
      notify(
        [{ target: first, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      // Repeated intersection for already-nearby element should not re-notify.
      notify(
        [{ target: first, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      active = false
      notify(
        [{ target: second, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      active = true
      notify(
        [{ target: second, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      expect(enteredBatches).toEqual([[first], [second]])
      release()
    } finally {
      globalThis.IntersectionObserver = original
    }
  })

  test("stays in measure mode until ResizeObserver records every standalone formula before enabling auto visibility", () => {
    const origIO = globalThis.IntersectionObserver
    const origRO = globalThis.ResizeObserver
    const origRAF = globalThis.requestAnimationFrame
    const origCAF = globalThis.cancelAnimationFrame
    const origSupports = globalThis.CSS.supports
    let notifyResize!: ResizeObserverCallback
    const resizeObserved = new Set<Element>()
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrame = 1

    globalThis.IntersectionObserver = class {
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        notifyResize = cb
      }
      observe(el: Element) {
        resizeObserved.add(el)
      }
      unobserve(el: Element) {
        resizeObserved.delete(el)
      }
      disconnect() {
        resizeObserved.clear()
      }
    } as unknown as typeof ResizeObserver
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextFrame++
      frames.set(id, cb)
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      frames.delete(id)
    }) as typeof cancelAnimationFrame
    globalThis.CSS.supports = () => true

    try {
      const root = document.createElement("div")
      root.innerHTML = display.repeat(12)
      prepareMarkdownDom(root)

      const release = observeMarkdownMathVisibility(root, 80_000, () => true)
      expect(release).toBeDefined()
      expect(root.dataset.markdownMathVisibility).toBe("measure")
      expect(resizeObserved.size).toBe(12)

      const targets = [...resizeObserved]
      // Zero-size or partial measurements must keep "measure" active.
      notifyResize(
        [
          { target: targets[0], contentRect: { width: 0, height: 0 } } as unknown as ResizeObserverEntry,
          ...targets
            .slice(1, 11)
            .map((target) => ({ target, contentRect: { width: 320, height: 48 } }) as unknown as ResizeObserverEntry),
        ],
        {} as ResizeObserver,
      )
      expect(root.dataset.markdownMathVisibility).toBe("measure")
      expect(frames.size).toBe(0)

      // Once the remaining formulas report positive dimensions, flip to "auto" on the next animation frame.
      notifyResize(
        [targets[0], targets[11]].map(
          (target) => ({ target, contentRect: { width: 320, height: 48 } }) as unknown as ResizeObserverEntry,
        ),
        {} as ResizeObserver,
      )
      expect(root.dataset.markdownMathVisibility).toBe("measure")
      expect(frames.size).toBe(1)

      for (const cb of frames.values()) cb(16)
      expect(root.dataset.markdownMathVisibility).toBe("auto")

      release!()
      expect(root.dataset.markdownMathVisibility).toBeUndefined()
      expect(resizeObserved.size).toBe(0)
    } finally {
      globalThis.IntersectionObserver = origIO
      globalThis.ResizeObserver = origRO
      globalThis.requestAnimationFrame = origRAF
      globalThis.cancelAnimationFrame = origCAF
      globalThis.CSS.supports = origSupports
    }
  })

  test("partitions large completed markdown into content-visibility sections and skips offscreen math reads", () => {
    const root = document.createElement("div")
    root.innerHTML = Array.from(
      { length: MARKDOWN_SECTION_MIN_BLOCKS + 10 },
      (_, i) => (i % 10 === 0 ? `<h2>Section ${i}</h2>` : i % 3 === 0 ? display : `<p>Paragraph ${i}</p>`),
    ).join("")
    prepareMarkdownDom(root)

    // Small HTML stays flat
    expect(partitionMarkdownSections(root, MARKDOWN_SECTION_MIN_HTML - 1, { supportsContentVisibility: true })).toBe(
      false,
    )
    expect(root.querySelector('[data-slot="markdown-section"]')).toBeNull()

    // Large HTML gets partitioned into multiple sections with intrinsic block size estimates
    expect(partitionMarkdownSections(root, MARKDOWN_SECTION_MIN_HTML, { supportsContentVisibility: true })).toBe(true)
    const sections = Array.from(root.querySelectorAll<HTMLElement>(':scope > [data-slot="markdown-section"]'))
    expect(sections.length).toBeGreaterThanOrEqual(3)
    for (const sec of sections) {
      expect(sec.style.containIntrinsicBlockSize).toMatch(/^auto \d+px$/)
    }

    // All original blocks are preserved inside sections
    const totalBlocks = sections.reduce((sum, sec) => sum + sec.children.length, 0)
    expect(totalBlocks).toBe(MARKDOWN_SECTION_MIN_BLOCKS + 10)

    // Math blocks inside sections are treated as auto-visibility skipped so idle setup never forces layout
    const math = root.querySelector<HTMLElement>('[data-component="markdown-math"]')!
    expect(isMathAutoVisibilitySkipped(math)).toBe(true)
  })
})
