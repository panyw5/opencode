import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createServer, type ViteDevServer } from "vite"
import solid from "vite-plugin-solid"

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

async function flush(condition?: () => boolean, limit = 100) {
  for (let i = 0; i < limit; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    if (condition?.()) return
  }
}

describe("Markdown component streaming, recovery, math, and 522KB regression", () => {
  let server: ViteDevServer
  let solidJs: typeof import("solid-js")
  let solidWeb: typeof import("solid-js/web")
  let markdownMod: typeof import("./markdown")
  let markedMod: typeof import("../context/marked")
  let i18nMod: typeof import("../context/i18n")

  beforeAll(async () => {
    server = await createServer({
      configFile: false,
      plugins: [solid({ solid: { generate: "dom" } })],
      resolve: {
        conditions: ["browser", "development"],
        alias: { "@": fileURLToPath(new URL("../../../app/src", import.meta.url)) },
      },
      ssr: {
        resolve: {
          conditions: ["browser", "development"],
          externalConditions: ["browser", "development"],
        },
        noExternal: ["solid-js", "solid-js/web"],
      },
      server: { middlewareMode: true },
      appType: "custom",
      logLevel: "silent",
    })
    solidJs = (await server.ssrLoadModule("solid-js")) as typeof import("solid-js")
    solidWeb = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
    markdownMod = (await server.ssrLoadModule(
      fileURLToPath(new URL("./markdown.tsx", import.meta.url)),
    )) as typeof import("./markdown")
    markedMod = (await server.ssrLoadModule(
      fileURLToPath(new URL("../context/marked.tsx", import.meta.url)),
    )) as typeof import("../context/marked")
    i18nMod = (await server.ssrLoadModule(
      fileURLToPath(new URL("../context/i18n.tsx", import.meta.url)),
    )) as typeof import("../context/i18n")
  })

  afterAll(async () => {
    await server?.close()
  })

  function mountMarkdown(options: {
    initialText: string
    streaming?: boolean
    instant?: boolean
    active?: boolean
    cacheKey?: string
    math?: "full" | "defer"
  }) {
    const host = document.createElement("div")
    document.body.appendChild(host)
    const [text, setText] = solidJs.createSignal(options.initialText)
    const [streaming, setStreaming] = solidJs.createSignal(options.streaming ?? true)
    const [instant, setInstant] = solidJs.createSignal(options.instant ?? true)
    const [active, setActive] = solidJs.createSignal(options.active ?? true)

    // Run requestIdleCallback promptly in tests so enhancements are deterministic.
    const prevIdle = (window as Window & { requestIdleCallback?: unknown }).requestIdleCallback
    const prevCancelIdle = (window as Window & { cancelIdleCallback?: unknown }).cancelIdleCallback
    ;(window as unknown as Record<string, unknown>).requestIdleCallback = (cb: () => void) => setTimeout(cb, 0)
    ;(window as unknown as Record<string, unknown>).cancelIdleCallback = (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id)

    const dispose = solidWeb.render(
      () =>
        solidJs.createComponent(i18nMod.I18nProvider, {
          value: { locale: () => "en", t: (key: string) => key },
          get children() {
            return solidJs.createComponent(markedMod.MarkedProvider, {
              get children() {
                return solidJs.createComponent(markdownMod.MarkdownActive.Provider, {
                  value: active,
                  get children() {
                    return solidJs.createComponent(markdownMod.Markdown, {
                      get text() {
                        return text()
                      },
                      get streaming() {
                        return streaming()
                      },
                      get instant() {
                        return instant()
                      },
                      cacheKey: options.cacheKey ?? "part-test",
                      math: options.math ?? "full",
                    })
                  },
                })
              },
            })
          },
        }),
      host,
    )

    const container = () => host.querySelector<HTMLDivElement>('[data-component="markdown"]')!
    const cleanup = () => {
      dispose()
      host.remove()
      ;(window as unknown as Record<string, unknown>).requestIdleCallback = prevIdle
      ;(window as unknown as Record<string, unknown>).cancelIdleCallback = prevCancelIdle
    }
    return { host, container, text, setText, streaming, setStreaming, instant, setInstant, active, setActive, cleanup }
  }

  function spyDivInnerHtmlWrites() {
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!
    const sizes: number[] = []
    Object.defineProperty(Element.prototype, "innerHTML", {
      configurable: true,
      get: desc.get,
      set(value: string) {
        // Ignore tiny icon SVG renders inside icon divs; track markdown staging/container writes.
        if (this.tagName === "DIV" && !this.hasAttribute("data-icon-name")) {
          sizes.push(String(value).length)
        }
        return desc.set!.call(this, value)
      },
    })
    return {
      sizes,
      restore: () => Object.defineProperty(Element.prototype, "innerHTML", desc),
    }
  }

  test("instant=true fallback establishes committedChunks and preserves 80 stable prefix DOM nodes", async () => {
    const prefix = Array.from({ length: 80 }, (_, i) => `Paragraph ${i} stable content.`).join("\n\n")
    const mounted = mountMarkdown({
      initialText: `${prefix}\n\nTail start`,
      streaming: true,
      instant: true,
      cacheKey: "instant-80",
    })
    try {
      await flush(() => mounted.container().querySelectorAll("p").length === 81)
      const beforeElements = Array.from(mounted.container().children)
      expect(beforeElements).toHaveLength(81)
      // Must not mirror full HTML into container.dataset.html.
      expect(mounted.container().dataset.html).toBeUndefined()

      const spy = spyDivInnerHtmlWrites()
      try {
        mounted.setText(`${prefix}\n\nTail start A`)
        await flush(() => mounted.container().lastElementChild?.textContent === "Tail start A")
        mounted.setText(`${prefix}\n\nTail start AB`)
        await flush(() => mounted.container().lastElementChild?.textContent === "Tail start AB")
      } finally {
        spy.restore()
      }

      const afterElements = Array.from(mounted.container().children)
      expect(afterElements).toHaveLength(81)
      for (let i = 0; i < 80; i++) {
        expect(afterElements[i]).toBe(beforeElements[i])
      }
      // Only tiny innerHTML writes (just the tail paragraph) per update!
      expect(spy.sizes).toHaveLength(2)
      expect(Math.max(...spy.sizes)).toBeLessThan(32)
    } finally {
      mounted.cleanup()
    }
  })

  test("common=0 short/long first paragraph growth and late link-definition arrival rebuild committedChunks without permanent degradation", async () => {
    const mounted = mountMarkdown({
      initialText: "H",
      streaming: true,
      instant: true,
      cacheKey: "common-zero",
    })
    try {
      await flush(() => mounted.container().querySelector("p")?.textContent === "H")

      // Single paragraph grows from short -> long (common === 0 repeatedly).
      const longIntro = `Hello [docs][1] ${"long prose ".repeat(200)}end`
      mounted.setText(longIntro)
      await flush(() => mounted.container().querySelector("p")?.textContent === longIntro)

      // Add second paragraph -> first paragraph DOM node stays identical!
      const p0Before = mounted.container().querySelector("p")!
      mounted.setText(`${longIntro}\n\nMiddle paragraph`)
      await flush(() => mounted.container().querySelectorAll("p").length === 2)
      expect(mounted.container().querySelectorAll("p")[0]).toBe(p0Before)

      // Late link definition arrives -> chunk 0 changes (common === 0) and resolves link.
      mounted.setText(`${longIntro}\n\nMiddle paragraph\n\n[1]: https://example.com`)
      await flush(() => mounted.container().querySelector('a[href="https://example.com"]') !== null)
      const resolvedP0 = mounted.container().querySelectorAll("p")[0]!
      const resolvedP1 = mounted.container().querySelectorAll("p")[1]!

      // Subsequent paragraph after late def reuses committedChunks (common > 0).
      mounted.setText(`${longIntro}\n\nMiddle paragraph\n\n[1]: https://example.com\n\nAfter def`)
      await flush(() => mounted.container().querySelectorAll("p").length === 3)
      expect(mounted.container().querySelectorAll("p")[0]).toBe(resolvedP0)
      expect(mounted.container().querySelectorAll("p")[1]).toBe(resolvedP1)
      expect(mounted.container().querySelectorAll("p")[2]?.textContent).toBe("After def")
    } finally {
      mounted.cleanup()
    }
  })

  test("handles fences, cross-block display math, sanitization, enhancements, and stream end cleanly", async () => {
    const doc1 = [
      "<script>alert(1)</script>",
      "",
      'Safe intro [ext](https://example.com) and [app.ts](packages/app/src/app.ts:10)',
      "",
      "```ts",
      "const a = 1",
      "",
      "const b = 2",
    ].join("\n")

    const mounted = mountMarkdown({
      initialText: doc1,
      streaming: true,
      instant: true,
      cacheKey: "rich-stream",
    })
    try {
      await flush(() => mounted.container().querySelector("pre") !== null)
      expect(mounted.container().querySelector("script")).toBeNull()
      expect(mounted.container().querySelector('a[href="https://example.com"]')?.getAttribute("rel")).toContain(
        "noopener",
      )
      expect(mounted.container().querySelector("a[data-file-link]")).not.toBeNull()

      // Close fence and add multi-line display math with blank line and < comparison.
      const doc2 = `${doc1}\n\`\`\`\n\n$$\n\\begin{aligned}\na &< b \\\\\n\nc &= d\n\\end{aligned}\n$$`
      mounted.setText(doc2)
      await flush(() => mounted.container().querySelector('[data-component="markdown-math"]') !== null)
      const codeWrapper = mounted.container().querySelector('[data-component="markdown-code"]')!
      const mathWrapper = mounted.container().querySelector('[data-component="markdown-math"]')!

      // Append trailing paragraph: code and math wrappers stay identical DOM nodes.
      const doc3 = `${doc2}\n\nFinal note`
      mounted.setText(doc3)
      await flush(() => mounted.container().lastElementChild?.textContent === "Final note")
      expect(mounted.container().querySelector('[data-component="markdown-code"]')).toBe(codeWrapper)
      expect(mounted.container().querySelector('[data-component="markdown-math"]')).toBe(mathWrapper)

      // Mark code block as streaming-collapsed and verify ending stream still clears data-code-streaming & attaches copy buttons.
      ;(codeWrapper as HTMLElement).dataset.codeStreaming = "true"
      mounted.setStreaming(false)
      await flush(
        () =>
          mounted.container().querySelectorAll('[data-slot="markdown-copy-button"]').length >= 2 &&
          !(mounted.container().querySelector('[data-component="markdown-code"]') as HTMLElement)?.dataset.codeStreaming,
        120,
      )
      expect(mounted.container().querySelector("script")).toBeNull()
      expect(
        mounted.container().querySelector('[data-component="markdown-code"] [data-slot="markdown-copy-button"]'),
      ).not.toBeNull()
      expect(
        mounted.container().querySelector('[data-component="markdown-math"] [data-slot="markdown-copy-button"]'),
      ).not.toBeNull()
      expect(
        (mounted.container().querySelector('[data-component="markdown-code"]') as HTMLElement).dataset.codeStreaming,
      ).toBeUndefined()
    } finally {
      mounted.cleanup()
    }
  })

  test("pauses DOM updates while hidden (active=false) and recovers cleanly on foreground return", async () => {
    const mounted = mountMarkdown({
      initialText: "First paragraph\n\nSecond paragraph",
      streaming: true,
      instant: true,
      cacheKey: "bg-fg",
    })
    try {
      await flush(() => mounted.container().querySelectorAll("p").length === 2)
      const p0 = mounted.container().querySelectorAll("p")[0]!

      // Hide tab -> updates must NOT mutate DOM while hidden.
      mounted.setActive(false)
      await wait(15)
      mounted.setText("First paragraph\n\nSecond paragraph\n\nHidden update")
      await wait(30)
      expect(mounted.container().querySelectorAll("p")).toHaveLength(2)
      expect(mounted.container().textContent).not.toContain("Hidden update")

      // Return to foreground while still streaming -> catches up and preserves p0.
      mounted.setActive(true)
      await flush(() => mounted.container().querySelectorAll("p").length === 3)
      expect(mounted.container().querySelectorAll("p")[0]).toBe(p0)
      expect(mounted.container().textContent).toContain("Hidden update")

      // Hide again, finish streaming in background, then return -> full render catches up.
      mounted.setActive(false)
      await wait(15)
      mounted.setText("First paragraph\n\nSecond paragraph\n\nHidden update\n\nCompleted in bg")
      mounted.setStreaming(false)
      await wait(30)
      expect(mounted.container().textContent).not.toContain("Completed in bg")

      mounted.setActive(true)
      await flush(() => mounted.container().textContent?.includes("Completed in bg") ?? false)
      expect(mounted.container().textContent).toContain("Completed in bg")
    } finally {
      mounted.cleanup()
    }
  })

  test("522KB streaming simulation with instant=true keeps tail DOM writes tiny and prefix intact", async () => {
    const block =
      "## Section\n\nParagraph with **bold** text and `code` plus inline math $x < y$. " +
      "Steady technical explanation paragraph to reach realistic message size quickly.\n\n" +
      "```ts\nconst value = 42\n```\n\n"
    const repeats = Math.ceil((522 * 1024) / block.length)
    const base = block.repeat(repeats)
    expect(base.length).toBeGreaterThanOrEqual(522 * 1024)

    const mounted = mountMarkdown({
      initialText: `${base}Tail 0`,
      streaming: true,
      instant: true,
      cacheKey: "sim-522kb",
    })
    try {
      await flush(() => mounted.container().lastElementChild?.textContent === "Tail 0", 160)
      // Let the initial one-time enhancement pass complete before timing incremental tail updates.
      await flush(() => mounted.container().querySelector('[data-slot="markdown-copy-button"]') !== null, 160)
      const firstElement = mounted.container().firstElementChild!
      const totalElements = mounted.container().children.length
      expect(totalElements).toBeGreaterThan(200)

      const spy = spyDivInnerHtmlWrites()
      const started = performance.now()
      try {
        for (let step = 1; step <= 5; step++) {
          mounted.setText(`${base}Tail ${step}`)
          await flush(() => mounted.container().lastElementChild?.textContent === `Tail ${step}`, 80)
        }
      } finally {
        spy.restore()
      }
      const elapsed = performance.now() - started

      expect(mounted.container().firstElementChild).toBe(firstElement)
      expect(mounted.container().children.length).toBe(totalElements)
      expect(spy.sizes).toHaveLength(5)
      // Every innerHTML write on a 522KB stream must only parse the tiny tail chunk!
      expect(Math.max(...spy.sizes)).toBeLessThan(32)
      expect(elapsed).toBeLessThan(300)
    } finally {
      mounted.cleanup()
    }
  })

  test("deferred offscreen math upgrades copy buttons once IntersectionObserver marks it nearby", async () => {
    const origIO = globalThis.IntersectionObserver
    const origRO = globalThis.ResizeObserver
    const origSupports = globalThis.CSS.supports
    let notify!: IntersectionObserverCallback
    const resizeTargets = new Set<Element>()
    let resizeScheduled = false
    globalThis.IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) {
        notify = cb
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver
    globalThis.ResizeObserver = class {
      cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
      }
      observe(el: Element) {
        resizeTargets.add(el)
        if (!resizeScheduled) {
          resizeScheduled = true
          queueMicrotask(() => {
            resizeScheduled = false
            this.cb(
              [...resizeTargets].map(
                (target) => ({ target, contentRect: { width: 400, height: 80 } }) as unknown as ResizeObserverEntry,
              ),
              this as unknown as ResizeObserver,
            )
          })
        }
      }
      unobserve(el: Element) {
        resizeTargets.delete(el)
      }
      disconnect() {
        resizeTargets.clear()
      }
    } as unknown as typeof ResizeObserver
    globalThis.CSS.supports = () => true

    const formulas = Array.from(
      { length: 14 },
      (_, i) => `$$\n\\sum_{k=0}^{${i}} \\frac{a_k^2}{\\sqrt{1 + x_k^2 + y_k^2}}\n$$`,
    ).join("\n\n")
    const padded = `${formulas}\n\n${"Spacer prose paragraph with extra detail. ".repeat(200)}`
    const mounted = mountMarkdown({
      initialText: padded,
      streaming: false,
      instant: false,
      cacheKey: "math-nearby-upgrade",
    })
    try {
      await flush(() => mounted.container().dataset.markdownMathVisibility === "auto", 120)
      const wrappers = Array.from(mounted.container().querySelectorAll<HTMLElement>('[data-component="markdown-math"]'))
      expect(wrappers.length).toBe(14)

      let offscreenReads = 0
      const target = wrappers[0]!
      Object.defineProperty(target, "offsetHeight", {
        configurable: true,
        get() {
          offscreenReads++
          return 220
        },
      })

      // Wait for idle enhancement setup to attach initial top-only buttons WITHOUT reading offsetHeight.
      await flush(() => target.querySelectorAll('[data-slot="markdown-copy-button"]').length === 1, 100)
      expect(offscreenReads).toBe(0)
      expect(
        Array.from(target.querySelectorAll('[data-slot="markdown-copy-button"]')).map((el) =>
          el.getAttribute("data-position"),
        ),
      ).toEqual(["top"])

      // Simulate scrolling formula into nearby window -> triggers batched rAF measurement -> adds bottom copy button!
      notify(
        [{ target, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      )
      await flush(() => target.querySelectorAll('[data-slot="markdown-copy-button"]').length === 2, 100)
      expect(offscreenReads).toBe(1)
      expect(
        Array.from(target.querySelectorAll('[data-slot="markdown-copy-button"]')).map((el) =>
          el.getAttribute("data-position"),
        ),
      ).toEqual(["top", "bottom"])
    } finally {
      mounted.cleanup()
      globalThis.IntersectionObserver = origIO
      globalThis.ResizeObserver = origRO
      globalThis.CSS.supports = origSupports
    }
  })

  test("unmounting a large Markdown inside Show/memo (e.g. session revert) does not re-enter cleanNode or break subsequent renders", async () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    const [messages, setMessages] = solidJs.createSignal<Array<{ id: string; text: string }>>([
      {
        id: "msg-1",
        text: `Long initial prompt paragraph. ${"Detailed story context sentence. ".repeat(160)}`,
      },
    ])
    const [revertID, setRevertID] = solidJs.createSignal<string | undefined>(undefined)
    const visible = solidJs.createMemo(() => {
      const cut = revertID()
      return cut ? messages().filter((item) => item.id < cut) : messages()
    })
    const stageEvents: Array<{ key: string; stage: string | undefined }> = []

    const dispose = solidWeb.render(
      () =>
        solidJs.createComponent(i18nMod.I18nProvider, {
          value: { locale: () => "en", t: (key: string) => key },
          get children() {
            return solidJs.createComponent(markedMod.MarkedProvider, {
              get children() {
                return solidJs.createComponent(markdownMod.MarkdownActive.Provider, {
                  value: () => true,
                  get children() {
                    return solidJs.createComponent(solidJs.For, {
                      get each() {
                        return visible().map((item) => item.id)
                      },
                      children: (id: string) => {
                        const message = solidJs.createMemo(() => visible().find((item) => item.id === id))
                        return solidJs.createComponent(
                          solidJs.Show as unknown as (props: {
                            when: { id: string; text: string } | undefined
                            children: (value: () => { id: string; text: string }) => import("solid-js").JSX.Element
                          }) => import("solid-js").JSX.Element,
                          {
                            get when() {
                              return message()
                            },
                            children: (value) => {
                            const input = solidJs.createMemo(() => ({
                              text: value().text,
                              cacheKey: `user:${value().id}`,
                            }))
                            return solidJs.createComponent(markdownMod.Markdown, {
                              get text() {
                                return input().text
                              },
                              get cacheKey() {
                                return input().cacheKey
                              },
                              instant: true,
                              onStage: (key, stage) => {
                                stageEvents.push({ key, stage })
                              },
                            })
                          },
                        })
                      },
                    })
                  },
                })
              },
            })
          },
        }),
      host,
    )

    try {
      await flush(() => (host.querySelector('[data-component="markdown"]')?.innerHTML.length ?? 0) > 4096, 120)
      expect(host.querySelectorAll('[data-component="markdown"]').length).toBe(1)

      // Simulate revert removing the only visible message (visible goes 1 -> 0).
      // Verify Markdown's onCleanup never reads reactive props (which can re-enter SolidJS cleanNode).
      expect(() => setRevertID("msg-1")).not.toThrow()
      await flush(() => host.querySelectorAll('[data-component="markdown"]').length === 0, 50)
      expect(host.querySelectorAll('[data-component="markdown"]').length).toBe(0)
      expect(stageEvents.some((e) => e.key === "user:msg-1" && e.stage === undefined)).toBe(true)

      // Simulate sending a follow-up message after revert: timeline must still render subsequent messages.
      setRevertID(undefined)
      setMessages([{ id: "msg-2", text: "Follow-up message after revert" }])
      await flush(
        () => host.querySelector('[data-component="markdown"]')?.textContent?.includes("Follow-up message after revert") ?? false,
        120,
      )
      expect(host.querySelectorAll('[data-component="markdown"]').length).toBe(1)
      expect(host.querySelector('[data-component="markdown"]')?.textContent).toContain("Follow-up message after revert")
    } finally {
      dispose()
      host.remove()
    }
  })

  test("Markdown onCleanup does not read reactive props during unmount (prevents cleanNode re-entry)", async () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    const [mounted, setMounted] = solidJs.createSignal(true)
    let unmounting = false
    const propReadsDuringUnmount: string[] = []
    const longText = `Heavy markdown content for DOM stash. ${"Detailed paragraph sentence. ".repeat(180)}`

    const dispose = solidWeb.render(
      () =>
        solidJs.createComponent(i18nMod.I18nProvider, {
          value: { locale: () => "en", t: (key: string) => key },
          get children() {
            return solidJs.createComponent(markedMod.MarkedProvider, {
              get children() {
                return solidJs.createComponent(markdownMod.MarkdownActive.Provider, {
                  value: () => true,
                  get children() {
                    return solidJs.createComponent(
                      solidJs.Show as unknown as (props: {
                        when: boolean
                        children: import("solid-js").JSX.Element
                      }) => import("solid-js").JSX.Element,
                      {
                        get when() {
                          return mounted()
                        },
                      get children() {
                        return solidJs.createComponent(markdownMod.Markdown, {
                          get text() {
                            if (unmounting) propReadsDuringUnmount.push("text")
                            return longText
                          },
                          get cacheKey() {
                            if (unmounting) propReadsDuringUnmount.push("cacheKey")
                            return "unmount-no-reactive-read"
                          },
                          get streaming() {
                            if (unmounting) propReadsDuringUnmount.push("streaming")
                            return false
                          },
                          get plain() {
                            if (unmounting) propReadsDuringUnmount.push("plain")
                            return false
                          },
                          get annotateLines() {
                            if (unmounting) propReadsDuringUnmount.push("annotateLines")
                            return false
                          },
                          get anchorBlocks() {
                            if (unmounting) propReadsDuringUnmount.push("anchorBlocks")
                            return false
                          },
                          get fileLinks() {
                            if (unmounting) propReadsDuringUnmount.push("fileLinks")
                            return true
                          },
                          get onStage() {
                            if (unmounting) propReadsDuringUnmount.push("onStage")
                            return () => {}
                          },
                          instant: true,
                        })
                      },
                    })
                  },
                })
              },
            })
          },
        }),
      host,
    )

    try {
      await flush(() => (host.querySelector('[data-component="markdown"]')?.innerHTML.length ?? 0) > 4096, 120)
      unmounting = true
      setMounted(false)
      expect(propReadsDuringUnmount).toEqual([])
    } finally {
      dispose()
      host.remove()
    }
  })
})
