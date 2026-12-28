import { afterEach, describe, expect, test } from "bun:test"
import { attachHoverScrollGuard } from "./use-hover-scroll-guard"

function setupDom() {
  const listeners = new Map<string, Set<EventListener>>()
  const winListeners = new Map<string, Set<EventListener>>()
  let rawTop = 0
  let rawLeft = 0

  const prevElement = globalThis.Element
  const prevWindow = globalThis.window

  class FakeElement {
    get scrollTop() {
      return rawTop
    }
    set scrollTop(value: number) {
      rawTop = value
    }
    get scrollLeft() {
      return rawLeft
    }
    set scrollLeft(value: number) {
      rawLeft = value
    }
    addEventListener(type: string, fn: EventListener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    }
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn)
    }
    dispatch(type: string, event: Record<string, unknown>) {
      for (const fn of listeners.get(type) ?? []) fn(event as unknown as Event)
    }
  }

  const fakeWindow = {
    addEventListener(type: string, fn: EventListener) {
      let set = winListeners.get(type)
      if (!set) {
        set = new Set()
        winListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: EventListener) {
      winListeners.get(type)?.delete(fn)
    },
    dispatch(type: string, event: Record<string, unknown>) {
      for (const fn of winListeners.get(type) ?? []) fn(event as unknown as Event)
    },
  }

  ;(globalThis as { Element?: unknown }).Element = FakeElement
  ;(globalThis as { window?: unknown }).window = fakeWindow

  const el = new FakeElement() as unknown as HTMLElement & {
    dispatch: (type: string, event: Record<string, unknown>) => void
  }

  const teardown = () => {
    ;(globalThis as { Element?: unknown }).Element = prevElement
    ;(globalThis as { window?: unknown }).window = prevWindow
  }

  return { el, fakeWindow, teardown }
}

let teardownDom: (() => void) | undefined

afterEach(() => {
  teardownDom?.()
  teardownDom = undefined
})

describe("attachHoverScrollGuard", () => {
  test("allows initial scroll writes, blocks during pointer hover, restores on keydown and cleanup", () => {
    const env = setupDom()
    teardownDom = env.teardown

    const cleanup = attachHoverScrollGuard(env.el)

    // Initial auto-focus scroll is allowed
    env.el.scrollTop = 120
    env.el.scrollLeft = 10
    expect(env.el.scrollTop).toBe(120)
    expect(env.el.scrollLeft).toBe(10)

    // Pointer move suppresses programmatic scroll writes
    env.el.dispatch("pointermove", { pointerType: "mouse", clientX: 50, clientY: 200 })
    env.el.scrollTop = 180
    env.el.scrollLeft = 24
    expect(env.el.scrollTop).toBe(120)
    expect(env.el.scrollLeft).toBe(10)

    // Keyboard navigation re-enables scroll writes
    env.fakeWindow.dispatch("keydown", { key: "ArrowDown" })
    env.el.scrollTop = 180
    expect(env.el.scrollTop).toBe(180)

    // Duplicate pointermove at identical coordinates does not re-suppress
    env.el.dispatch("pointermove", { pointerType: "mouse", clientX: 50, clientY: 200 })
    env.el.scrollTop = 210
    expect(env.el.scrollTop).toBe(210)

    // New pointer coordinates suppress again
    env.el.dispatch("pointermove", { pointerType: "mouse", clientX: 52, clientY: 204 })
    env.el.scrollTop = 260
    expect(env.el.scrollTop).toBe(210)

    // Touch pointermove does not suppress after keydown
    env.fakeWindow.dispatch("keydown", { key: "ArrowUp" })
    env.el.dispatch("pointermove", { pointerType: "touch", clientX: 60, clientY: 220 })
    env.el.scrollTop = 150
    expect(env.el.scrollTop).toBe(150)

    // Cleanup restores native descriptor and removes listeners
    cleanup()
    env.el.dispatch("pointermove", { pointerType: "mouse", clientX: 90, clientY: 300 })
    env.el.scrollTop = 300
    expect(env.el.scrollTop).toBe(300)
  })
})
