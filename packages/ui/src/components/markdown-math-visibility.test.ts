import { describe, expect, test } from "bun:test"
import { Marked } from "marked"
import { parseAnchoredMarkdown, renderMathExpressions } from "../context/marked"
import {
  isMathAutoVisibilitySkipped,
  MARKDOWN_SECTION_MIN_BLOCKS,
  MARKDOWN_SECTION_MIN_HTML,
  MARKDOWN_SECTION_RESIZE_EVENT,
  markdownMathVisibilityTargets,
  mathCopyButtonPositions,
  observeMarkdownMathVisibility,
  observeMarkdownSections,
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
    math.closest('[data-slot="markdown-section"]')!.toggleAttribute("data-section-nearby", true)
    expect(isMathAutoVisibilitySkipped(math)).toBe(false)
  })

  test("observes markdown sections: seeds boundary nearby state, persists measured height, and dispatches resize delta above reading line", () => {
    const origIO = globalThis.IntersectionObserver
    const origRO = globalThis.ResizeObserver
    let notifyIO!: IntersectionObserverCallback
    let notifyRO!: ResizeObserverCallback
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        notifyIO = cb
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        notifyRO = cb
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      const viewport = document.createElement("div")
      viewport.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, right: 800, width: 800, height: 800, x: 0, y: 0, toJSON() {} })
      const root = document.createElement("div")
      viewport.appendChild(root)
      document.body.appendChild(viewport)

      root.innerHTML = Array.from(
        { length: MARKDOWN_SECTION_MIN_BLOCKS + 10 },
        (_, i) => (i % 10 === 0 ? `<h2>Section ${i}</h2>` : i % 3 === 0 ? display : `<p>Paragraph ${i}</p>`),
      ).join("")
      prepareMarkdownDom(root)
      expect(partitionMarkdownSections(root, MARKDOWN_SECTION_MIN_HTML, { supportsContentVisibility: true })).toBe(true)

      const sections = Array.from(root.querySelectorAll<HTMLElement>(':scope > [data-slot="markdown-section"]'))
      expect(sections.length).toBeGreaterThanOrEqual(3)

      const received: number[] = []
      viewport.addEventListener(MARKDOWN_SECTION_RESIZE_EVENT, (event) => {
        received.push((event as CustomEvent<{ delta: number }>).detail.delta)
        event.preventDefault()
      })

      const release = observeMarkdownSections(root, viewport, () => true)
      expect(release).toBeDefined()

      // First and last sections are eagerly seeded as nearby; middle section starts offscreen.
      expect(sections[0].hasAttribute("data-section-nearby")).toBe(true)
      expect(sections[sections.length - 1].hasAttribute("data-section-nearby")).toBe(true)
      const middle = sections[1]
      expect(middle.hasAttribute("data-section-nearby")).toBe(false)

      // Give middle a known intrinsic size of 500px, then simulate it entering nearby and growing to 660px above reading line (400px).
      middle.style.containIntrinsicBlockSize = "auto 500px"
      middle.getBoundingClientRect = () => ({ top: -400, bottom: 260, left: 0, right: 800, width: 800, height: 660, x: 0, y: -400, toJSON() {} })
      notifyIO([{ target: middle, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
      expect(middle.hasAttribute("data-section-nearby")).toBe(true)

      // Initial RO report matches estimate (est may differ from 500 if pre-seeded before style override; fire initial then resized).
      const initialEst = Number(/(\d+)px/.exec(middle.style.containIntrinsicBlockSize)?.[1] ?? 500)
      notifyRO(
        [{ target: middle, borderBoxSize: [{ blockSize: 660 }], contentRect: { height: 660 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      expect(middle.style.containIntrinsicBlockSize).toBe("auto 660px")
      expect(received.length).toBe(1)
      expect(received[0]).toBeGreaterThan(0)
      expect(initialEst).toBe(500)

      // Resizing a section strictly BELOW the reading line must not dispatch a scroll compensation delta.
      const lower = sections[sections.length - 1]
      lower.getBoundingClientRect = () => ({ top: 600, bottom: 1100, left: 0, right: 800, width: 800, height: 500, x: 0, y: 600, toJSON() {} })
      notifyRO(
        [{ target: lower, borderBoxSize: [{ blockSize: 400 }], contentRect: { height: 400 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      notifyRO(
        [{ target: lower, borderBoxSize: [{ blockSize: 550 }], contentRect: { height: 550 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      expect(received.length).toBe(1)

      release!()
      viewport.remove()
    } finally {
      globalThis.IntersectionObserver = origIO
      globalThis.ResizeObserver = origRO
    }
  })

  test("section cleanup clears data-section-nearby while preserving measured intrinsic height and notifies onLeaveNearbyMath", () => {
    const origIO = globalThis.IntersectionObserver
    const origRO = globalThis.ResizeObserver
    let notifyIO!: IntersectionObserverCallback
    let notifyRO!: ResizeObserverCallback
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        notifyIO = cb
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        notifyRO = cb
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      const viewport = document.createElement("div")
      viewport.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, right: 800, width: 800, height: 800, x: 0, y: 0, toJSON() {} })
      const root = document.createElement("div")
      viewport.appendChild(root)
      document.body.appendChild(viewport)

      root.innerHTML = Array.from(
        { length: MARKDOWN_SECTION_MIN_BLOCKS + 10 },
        (_, i) => (i % 10 === 0 ? `<h2>Section ${i}</h2>` : i % 3 === 0 ? display : `<p>Paragraph ${i}</p>`),
      ).join("")
      prepareMarkdownDom(root)
      expect(partitionMarkdownSections(root, MARKDOWN_SECTION_MIN_HTML, { supportsContentVisibility: true })).toBe(true)

      const sections = Array.from(root.querySelectorAll<HTMLElement>(':scope > [data-slot="markdown-section"]'))
      const middle = sections[1]!
      const entered: HTMLElement[][] = []
      const left: HTMLElement[][] = []
      const release = observeMarkdownSections(
        root,
        viewport,
        () => true,
        (els) => entered.push(els),
        { onLeaveNearbyMath: (els) => left.push(els) },
      )!

      notifyIO([{ target: middle, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
      expect(middle.hasAttribute("data-section-nearby")).toBe(true)
      expect(entered.length).toBe(1)
      expect(entered[0]!.length).toBeGreaterThan(0)

      notifyRO(
        [{ target: middle, borderBoxSize: [{ blockSize: 712 }], contentRect: { height: 712 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      expect(middle.style.containIntrinsicBlockSize).toBe("auto 712px")

      notifyIO([{ target: middle, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
      expect(middle.hasAttribute("data-section-nearby")).toBe(false)
      expect(left.length).toBe(1)
      expect(left[0]).toEqual(entered[0])

      // Cleanup clears boundary nearby flags while keeping measured intrinsic height for DOM stash reuse.
      release()
      expect(root.querySelector("[data-section-nearby]")).toBeNull()
      expect(middle.style.containIntrinsicBlockSize).toBe("auto 712px")

      // Stale callbacks after release must be ignored.
      notifyIO([{ target: middle, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
      notifyRO(
        [{ target: middle, borderBoxSize: [{ blockSize: 999 }], contentRect: { height: 999 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      )
      expect(middle.hasAttribute("data-section-nearby")).toBe(false)
      expect(middle.style.containIntrinsicBlockSize).toBe("auto 712px")
      expect(entered.length).toBe(1)

      viewport.remove()
    } finally {
      globalThis.IntersectionObserver = origIO
      globalThis.ResizeObserver = origRO
    }
  })

  test("observeMarkdownMathVisibility forwards measured heights, calls onAuto, notifies onLeave, and ignores stale callbacks after cleanup", () => {
    const origIO = globalThis.IntersectionObserver
    const origRO = globalThis.ResizeObserver
    const origRAF = globalThis.requestAnimationFrame
    const origCAF = globalThis.cancelAnimationFrame
    const origSupports = globalThis.CSS.supports
    let notifyIO!: IntersectionObserverCallback
    let notifyRO!: ResizeObserverCallback
    const resizeObserved = new Set<Element>()
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrame = 1

    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        notifyIO = cb
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        notifyRO = cb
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

      const measured = new Map<HTMLElement, number>()
      const left: HTMLElement[][] = []
      let autoCount = 0
      const release = observeMarkdownMathVisibility(root, 80_000, () => true, undefined, {
        onMeasure: (wrapper, height) => measured.set(wrapper, height),
        onLeave: (els) => left.push(els),
        onAuto: () => autoCount++,
      })!

      const targets = [...resizeObserved]
      notifyRO(
        targets.map(
          (target, index) =>
            ({
              target,
              borderBoxSize: [{ blockSize: index === 0 ? 240 : 72 }],
              contentRect: { width: 320, height: index === 0 ? 228 : 60 },
            }) as unknown as ResizeObserverEntry,
        ),
        {} as ResizeObserver,
      )
      expect(measured.size).toBe(12)
      expect(measured.get(targets[0]!.parentElement!)).toBe(240)
      expect(measured.get(targets[1]!.parentElement!)).toBe(72)
      expect(autoCount).toBe(0)

      for (const cb of frames.values()) cb(16)
      expect(root.dataset.markdownMathVisibility).toBe("auto")
      expect(autoCount).toBe(1)

      const box0 = targets[0]!.parentElement!
      notifyIO([{ target: box0, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
      notifyIO([{ target: box0, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
      expect(left).toEqual([[box0]])

      release()
      // Stale callbacks after release must not mutate dataset or call hooks.
      notifyIO([{ target: box0, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
      expect(box0.hasAttribute("data-math-nearby")).toBe(false)
      expect(root.dataset.markdownMathVisibility).toBeUndefined()
    } finally {
      globalThis.IntersectionObserver = origIO
      globalThis.ResizeObserver = origRO
      globalThis.requestAnimationFrame = origRAF
      globalThis.cancelAnimationFrame = origCAF
      globalThis.CSS.supports = origSupports
    }
  })

  test("observeMarkdownSections falls back to the nearest scrollable ancestor when no viewport prop or scroll-view slot is present", () => {
    const origIO = globalThis.IntersectionObserver
    const origRO = globalThis.ResizeObserver
    let observedRoot: Element | Document | null | undefined

    globalThis.IntersectionObserver = class {
      constructor(_cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        observedRoot = init?.root
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver

    globalThis.ResizeObserver = class {
      constructor(_cb: ResizeObserverCallback) {}
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      const scroller = document.createElement("div")
      scroller.style.overflowY = "auto"
      const wrapper = document.createElement("div")
      const root = document.createElement("div")
      wrapper.appendChild(root)
      scroller.appendChild(wrapper)
      document.body.appendChild(scroller)

      root.innerHTML = Array.from({ length: MARKDOWN_SECTION_MIN_BLOCKS + 5 }, (_, i) => `<p>Paragraph ${i}</p>`).join(
        "",
      )
      expect(partitionMarkdownSections(root, MARKDOWN_SECTION_MIN_HTML, { supportsContentVisibility: true })).toBe(true)

      const release = observeMarkdownSections(root, undefined, () => true)!
      expect(observedRoot).toBe(scroller)

      release()
      scroller.remove()
    } finally {
      globalThis.IntersectionObserver = origIO
      globalThis.ResizeObserver = origRO
    }
  })

  test("markdown.css scales list padding-left in em above the task-list checkbox negative margin", async () => {
    const css = await Bun.file(new URL("./markdown.css", import.meta.url)).text()
    const checkboxMarginMatch = /input\[type="checkbox"\][\s\S]*?margin:\s*0\s+[\d.]+em\s+0\s+-([\d.]+)em;/.exec(css)
    expect(checkboxMarginMatch).not.toBeNull()
    const checkboxLeftPull = Number(checkboxMarginMatch![1])

    const ulBlock = /ul,\s*ol\s*\{[\s\S]*?padding-left:\s*([\d.]+)em;/.exec(css)
    expect(ulBlock).not.toBeNull()
    expect(Number(ulBlock![1])).toBeGreaterThan(checkboxLeftPull)

    const nestedUlBlock = /li\s*>\s*ul,\s*li\s*>\s*ol\s*\{[\s\S]*?padding-left:\s*([\d.]+)em;/.exec(css)
    expect(nestedUlBlock).not.toBeNull()
    expect(Number(nestedUlBlock![1])).toBeGreaterThan(checkboxLeftPull)
  })
})
