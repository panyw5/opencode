import { afterAll, beforeAll, describe, expect, test } from "bun:test"

// Controlled IntersectionObserver + rAF so the scheduler can be driven frame by frame.
type Callback = (entries: Array<{ target: Element; isIntersecting: boolean }>) => void
const observers: Array<{ callback: Callback; margin: string }> = []
const frames: Array<() => void> = []
const original = {
  io: globalThis.IntersectionObserver,
  raf: globalThis.requestAnimationFrame,
}

beforeAll(() => {
  globalThis.IntersectionObserver = class {
    constructor(callback: Callback, options?: { rootMargin?: string }) {
      observers.push({ callback, margin: options?.rootMargin ?? "" })
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver
  globalThis.requestAnimationFrame = ((callback: () => void) => {
    frames.push(callback)
    return frames.length
  }) as typeof requestAnimationFrame
})

afterAll(() => {
  globalThis.IntersectionObserver = original.io
  globalThis.requestAnimationFrame = original.raf
})

// A query suffix gives this file its own module instance, isolated from the
// IntersectionObserver singletons created by other tests in the same run.
const loadHelpers = () =>
  import(`./deferred-tool-helpers?${"scheduler-test"}`) as Promise<typeof import("./deferred-tool-helpers")>

const runFrame = () => frames.splice(0, frames.length).forEach((frame) => frame())

const deliver = (visible: Element[], near: Element[]) => {
  const visibleObserver = observers.find((item) => item.margin === "")!
  const nearObserver = observers.find((item) => item.margin === "300px")!
  visibleObserver.callback(near.map((target) => ({ target, isIntersecting: visible.includes(target) })))
  nearObserver.callback(near.map((target) => ({ target, isIntersecting: true })))
}

describe("viewport hydration scheduler", () => {
  test("drains all queued cards in one idle frame, on-screen cards first", async () => {
    const helpers = await loadHelpers()
    const order: string[] = []
    const cards = ["margin-a", "visible-b", "visible-c", "margin-d"].map((name) => {
      const element = document.createElement("div")
      const stop = helpers.observeToolPartViewport(element, () => order.push(name))
      return { name, element, stop }
    })
    const byName = (name: string) => cards.find((card) => card.name === name)!.element
    deliver(
      [byName("visible-b"), byName("visible-c")],
      cards.map((card) => card.element),
    )
    runFrame()
    expect(order.slice(0, 2).sort()).toEqual(["visible-b", "visible-c"])
    expect(order.length).toBe(4)
    for (const card of cards) card.stop()
  })

  test("scroll activity (momentum tail) still hydrates on-screen cards, one per frame, and defers margin cards", async () => {
    const helpers = await loadHelpers()
    const order: string[] = []
    const cards = ["margin", "visible-1", "visible-2"].map((name) => {
      const element = document.createElement("div")
      const stop = helpers.observeToolPartViewport(element, () => order.push(name))
      return { name, element, stop }
    })
    deliver(
      cards.filter((card) => card.name.startsWith("visible")).map((card) => card.element),
      cards.map((card) => card.element),
    )
    helpers.markToolHydrationScrollActivity(performance.now() + 10_000)
    runFrame()
    expect(order).toEqual(["visible-1"])
    runFrame()
    expect(order).toEqual(["visible-1", "visible-2"])
    runFrame()
    // Margin-only work waits for the gesture to end.
    expect(order).toEqual(["visible-1", "visible-2"])
    for (const card of cards) card.stop()
    frames.length = 0
  })
})
