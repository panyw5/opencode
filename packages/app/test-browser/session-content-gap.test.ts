import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createSessionContentGap } from "../src/pages/session/session-content-gap"

const rect = (left: number, width: number) =>
  ({ left, right: left + width, width, top: 0, bottom: 0, height: 0, x: left, y: 0, toJSON() {} }) as DOMRect

type ObserverCallback = () => void

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  targets = new Set<Element>()
  disconnected = false
  constructor(readonly cb: ObserverCallback) {
    FakeResizeObserver.instances.push(this)
  }
  observe(el: Element) {
    this.targets.add(el)
  }
  unobserve(el: Element) {
    this.targets.delete(el)
  }
  disconnect() {
    this.disconnected = true
    this.targets.clear()
  }
  trigger() {
    this.cb()
  }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = []
  disconnected = false
  constructor(readonly cb: (records: Pick<MutationRecord, "target">[]) => void) {
    FakeMutationObserver.instances.push(this)
  }
  observe() {}
  disconnect() {
    this.disconnected = true
  }
  trigger(target?: Node) {
    this.cb(target ? [{ target }] : [])
  }
}

const origResizeObserver = globalThis.ResizeObserver
const origMutationObserver = globalThis.MutationObserver
const origRAF = globalThis.requestAnimationFrame
const origCancelRAF = globalThis.cancelAnimationFrame

let frames = new Map<number, () => void>()
let nextFrameId = 1

const flushFrames = () => {
  const pending = [...frames.entries()]
  frames.clear()
  for (const [, cb] of pending) cb()
}

beforeEach(() => {
  FakeResizeObserver.instances = []
  FakeMutationObserver.instances = []
  frames = new Map()
  nextFrameId = 1
  ;(globalThis as unknown as Record<string, unknown>).ResizeObserver = FakeResizeObserver
  ;(globalThis as unknown as Record<string, unknown>).MutationObserver = FakeMutationObserver
  ;(globalThis as unknown as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
    const id = nextFrameId++
    frames.set(id, cb)
    return id
  }
  ;(globalThis as unknown as Record<string, unknown>).cancelAnimationFrame = (id: number) => {
    frames.delete(id)
  }
})

afterEach(() => {
  ;(globalThis as unknown as Record<string, unknown>).ResizeObserver = origResizeObserver
  ;(globalThis as unknown as Record<string, unknown>).MutationObserver = origMutationObserver
  ;(globalThis as unknown as Record<string, unknown>).requestAnimationFrame = origRAF
  ;(globalThis as unknown as Record<string, unknown>).cancelAnimationFrame = origCancelRAF
})

function makeHost(hostWidth: () => number, rowWidth: () => number) {
  const row = {
    isConnected: true,
    closest: () => null,
    getBoundingClientRect: () => rect(100, rowWidth()),
  } as unknown as HTMLElement
  const host = {
    isConnected: true,
    getBoundingClientRect: () => rect(0, hostWidth()),
    querySelectorAll: () => [row],
  } as unknown as HTMLElement
  return { host, row }
}

describe("createSessionContentGap", () => {
  test("switches columns without measuring the hidden conversation or resetting margins", () => {
    const host = document.createElement("div")
    host.getBoundingClientRect = () => rect(0, 800)
    document.body.append(host)
    const slots = [600, 560].map((width, index) => {
      const slot = document.createElement("div")
      slot.dataset.slot = "timeline-keepalive-slot"
      slot.dataset.slotActive = String(index === 0)
      const row = document.createElement("div")
      row.dataset.sessionContentColumn = ""
      row.getBoundingClientRect = () => {
        expect(slot.dataset.slotActive).toBe("true")
        return rect(100, width)
      }
      slot.append(row)
      host.append(slot)
      return slot
    })
    const { gap, dispose } = createRoot((dispose) => ({ gap: createSessionContentGap(() => host), dispose }))
    try {
      flushFrames()
      slots[0].dataset.slotActive = "false"
      slots[1].dataset.slotActive = "true"
      FakeMutationObserver.instances[0].trigger(slots[1])
      expect(gap().right).toBe(100)
      flushFrames()
      expect(gap().right).toBe(140)
    } finally {
      dispose()
      host.remove()
    }
  })

  test("measures left/right gap and reacts when host signal arrives late", () => {
    const { host } = makeHost(
      () => 800,
      () => 600,
    )
    let gap!: ReturnType<typeof createSessionContentGap>
    let setHost!: (el: HTMLElement | undefined) => void
    const dispose = createRoot((d) => {
      const [h, setH] = createSignal<HTMLElement | undefined>(undefined)
      setHost = setH
      gap = createSessionContentGap(h)
      return d
    })
    expect(gap()).toEqual({ left: 0, right: 0, measured: false })
    setHost(host)
    flushFrames()
    expect(gap()).toEqual({ left: 100, right: 100, measured: true })
    dispose()
  })

  test("preserves last measurement while KeepAlive hides the host (width 0)", () => {
    let width = 800
    let rowW = 600
    const { host } = makeHost(
      () => width,
      () => rowW,
    )
    let gap!: ReturnType<typeof createSessionContentGap>
    const dispose = createRoot((d) => {
      const [h] = createSignal<HTMLElement | undefined>(host)
      gap = createSessionContentGap(h)
      return d
    })
    flushFrames()
    expect(gap()).toEqual({ left: 100, right: 100, measured: true })

    // Simulate KeepAlive display:none -> width becomes 0
    width = 0
    rowW = 0
    FakeResizeObserver.instances[1]?.trigger()
    flushFrames()
    expect(gap()).toEqual({ left: 100, right: 100, measured: true })
    dispose()
  })

  test("ignores observer callbacks delivered after disposal", () => {
    let reads = 0
    const { host } = makeHost(
      () => {
        reads += 1
        return 800
      },
      () => 600,
    )
    let gap!: ReturnType<typeof createSessionContentGap>
    const dispose = createRoot((d) => {
      const [h] = createSignal<HTMLElement | undefined>(host)
      gap = createSessionContentGap(h)
      return d
    })
    dispose()
    const before = reads
    FakeResizeObserver.instances[1]?.trigger()
    FakeMutationObserver.instances[0]?.trigger()
    flushFrames()
    expect(reads).toBe(before)
    expect(gap().measured).toBe(false)
  })
})
