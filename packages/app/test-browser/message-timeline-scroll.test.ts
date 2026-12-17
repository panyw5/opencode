import { describe, expect, test } from "bun:test"
import {
  TIMELINE_CACHED_BOTTOM_GUARD,
  createTimelineBottomDetector,
  shouldCheckPhysicalBottomImmediately,
} from "../src/pages/session/timeline/message-timeline"

describe("message-timeline bottom return detection", () => {
  test("triggers immediate check when cachedGap is within guard, uninitialized, or virtual height style mismatches", () => {
    expect(
      shouldCheckPhysicalBottomImmediately({
        cachedGap: TIMELINE_CACHED_BOTTOM_GUARD,
        geometry: { scrollTop: 3104, scrollHeight: 4000, clientHeight: 800 },
        contentHeightStyle: "4000px",
      }),
    ).toBe(true)

    expect(
      shouldCheckPhysicalBottomImmediately({
        cachedGap: 400,
        geometry: { scrollTop: 2800, scrollHeight: 4000, clientHeight: 800 },
        contentHeightStyle: "4000px",
      }),
    ).toBe(false)

    // Uninitialized viewport cache (listSize.height === 0) must check physical bottom immediately.
    expect(
      shouldCheckPhysicalBottomImmediately({
        cachedGap: 900,
        geometry: { scrollTop: 3100, scrollHeight: 4000, clientHeight: 0 },
        contentHeightStyle: "4000px",
      }),
    ).toBe(true)

    // Diverged virtualContent.style.height vs geometry.scrollHeight must check physical bottom immediately.
    expect(
      shouldCheckPhysicalBottomImmediately({
        cachedGap: 350,
        geometry: { scrollTop: 2850, scrollHeight: 4000, clientHeight: 800 },
        contentHeightStyle: "3650px",
      }),
    ).toBe(true)
  })

  test("skips synchronous physical reads during mid-timeline scroll and catches stale cachedGap via scrollend or rAF without duplicates", () => {
    const root = document.createElement("div")
    const frames = new Map<number, FrameRequestCallback>()
    let nextId = 1
    let physicalReads = 0
    let physicalAtBottom = false
    const returns: number[] = []

    const detector = createTimelineBottomDetector({
      canCheck: () => true,
      atBottom: () => {
        physicalReads++
        return physicalAtBottom
      },
      onReturnBottom: (_el, cachedGap) => returns.push(cachedGap),
      request: (cb) => {
        const id = nextId++
        frames.set(id, cb)
        return id
      },
      cancel: (id) => {
        frames.delete(id)
      },
    })

    // 1. Mid-timeline downward scroll far from bottom: zero synchronous physical reads.
    expect(
      detector.observe({
        root,
        direction: "down",
        userDisplacement: 40,
        geometry: { scrollTop: 1000, scrollHeight: 5000, clientHeight: 800 },
        contentHeightStyle: "5000px",
      }),
    ).toBe(false)
    expect(physicalReads).toBe(0)
    expect(frames.size).toBe(1)

    // 2. Stale cachedGap > 96 (e.g. viewport grew externally before ResizeObserver updated listSize),
    //    yet physically at bottom -> scrollend flush catches it once and cancels the pending rAF.
    physicalAtBottom = true
    expect(
      detector.observe({
        root,
        direction: "down",
        userDisplacement: 60,
        geometry: { scrollTop: 4000, scrollHeight: 5000, clientHeight: 800 },
        contentHeightStyle: "5000px",
      }),
    ).toBe(false)
    expect(physicalReads).toBe(0)
    expect(frames.size).toBe(1)

    expect(detector.flush(root)).toBe(true)
    expect(physicalReads).toBe(1)
    expect(returns).toEqual([200])
    expect(frames.size).toBe(0)
    // Repeated flush must not fire a duplicate return-bottom event.
    expect(detector.flush(root)).toBe(false)
    expect(returns).toEqual([200])

    // 3. Stale cachedGap without scrollend -> coalesced rAF verifies and fires return-bottom once.
    detector.observe({
      root,
      direction: "down",
      userDisplacement: 30,
      geometry: { scrollTop: 3950, scrollHeight: 5000, clientHeight: 800 },
      contentHeightStyle: "5000px",
    })
    expect(frames.size).toBe(1)
    const pending = [...frames.values()]
    frames.clear()
    for (const cb of pending) cb(16)
    expect(returns).toEqual([200, 250])
  })

  test("cancels pending deferred bottom check on upward scroll or when canCheck becomes false", () => {
    const root = document.createElement("div")
    const frames = new Map<number, FrameRequestCallback>()
    let nextId = 1
    let active = true
    let returns = 0

    const detector = createTimelineBottomDetector({
      canCheck: () => active,
      atBottom: () => true,
      onReturnBottom: () => {
        returns++
      },
      request: (cb) => {
        const id = nextId++
        frames.set(id, cb)
        return id
      },
      cancel: (id) => {
        frames.delete(id)
      },
    })

    // Downward scroll schedules deferred check, then immediate upward scroll cancels it.
    detector.observe({
      root,
      direction: "down",
      userDisplacement: 50,
      geometry: { scrollTop: 3900, scrollHeight: 5000, clientHeight: 800 },
      contentHeightStyle: "5000px",
    })
    expect(frames.size).toBe(1)
    detector.observe({
      root,
      direction: "up",
      userDisplacement: -20,
      geometry: { scrollTop: 3880, scrollHeight: 5000, clientHeight: 800 },
      contentHeightStyle: "5000px",
    })
    expect(frames.size).toBe(0)
    expect(detector.flush(root)).toBe(false)
    expect(returns).toBe(0)

    // Deactivation/navigation before rAF skips return-bottom.
    detector.observe({
      root,
      direction: "down",
      userDisplacement: 50,
      geometry: { scrollTop: 3900, scrollHeight: 5000, clientHeight: 800 },
      contentHeightStyle: "5000px",
    })
    active = false
    const pending = [...frames.values()]
    frames.clear()
    for (const cb of pending) cb(16)
    expect(returns).toBe(0)
  })
})
