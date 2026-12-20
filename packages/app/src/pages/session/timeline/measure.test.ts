import { expect, test } from "bun:test"
import type { Part, ToolPart } from "@opencode-ai/sdk/v2"
import {
  captureReadingAnchor,
  captureVirtualViewportAnchor,
  captureVisibleSuccessorAnchor,
  captureViewportAnchor,
  heightFromResizeObserverEntry,
  partMeasurementKey,
  restoreTabPosition,
  restoreViewportAnchor,
  restoreVirtualViewportAnchor,
  rowContentVersion,
  resolveObserverMeasurement,
  sameVirtualItemGeometry,
  snapshotVirtualItems,
  shouldAdjustVirtualScroll,
  shouldCommitVirtualRowHeight,
  shouldDeferFastRowMeasurement,
  markdownMeasurementPending,
  shouldEaseLiveBottom,
  timelineContentVersion,
  timelineMeasurementsMatchWidth,
  timelinePartIsLive,
  timelineRowContentVisibility,
  virtualRowOverflow,
  virtualViewportAnchorCorrection,
} from "./measure"

test("a remounted tab keeps its row offset through the first width measurement", () => {
  const saved = { top: 7000, anchor: { key: "row", offset: -100 } }
  const { top, anchor } = restoreTabPosition(saved, (key) => ({ key, start: 9409, size: 180 }), 10000)
  const root = { scrollTop: top }
  expect(root.scrollTop).toBe(9509)
  expect(anchor).toBeDefined()
  root.scrollTop += virtualViewportAnchorCorrection({
    root,
    anchor: anchor!,
    itemByKey: (key) => ({ key, start: 6900, size: 180 }),
    userScrollDelta: 0,
  })
  expect(root.scrollTop).toBe(7000)
})

test("a missing tab anchor falls back to the saved scroll position, including zero", () => {
  expect(restoreTabPosition({ top: 320, anchor: { key: "gone", offset: -4 } }, () => undefined, 900)).toEqual({
    top: 320,
  })
  expect(restoreTabPosition({ top: 0 }, () => undefined, 900)).toEqual({ top: 0 })
  expect(restoreTabPosition({ top: 320 }, () => undefined, 200)).toEqual({ top: 200 })
})

test("observer samples refresh only when metadata is stale and reject invalid sizes", () => {
  let reads = 0
  expect(
    resolveObserverMeasurement({
      sampleSize: 80,
      readCurrentSize: () => {
        reads++
        return 120
      },
      sampleWidth: 400,
      currentWidth: 400,
      sampleVersion: "a",
      currentVersion: "a",
    }),
  ).toEqual({ stale: false, size: 80 })
  expect(reads).toBe(0)
  expect(
    resolveObserverMeasurement({
      sampleSize: 80,
      readCurrentSize: () => {
        reads++
        return 120
      },
      sampleWidth: 400,
      currentWidth: 420,
      sampleVersion: "a",
      currentVersion: "b",
    }),
  ).toEqual({ stale: true, size: 120 })
  expect(reads).toBe(1)
  expect(
    resolveObserverMeasurement({
      sampleSize: 90,
      readCurrentSize: () => 140,
      sampleWidth: 400,
      currentWidth: 400,
      sampleVersion: "before",
      currentVersion: "after",
    }),
  ).toEqual({ stale: true, size: 140 })
  expect(
    resolveObserverMeasurement({
      sampleSize: Number.NaN,
      readCurrentSize: () => {
        reads++
        return 0
      },
      sampleWidth: 400,
      currentWidth: 400,
      sampleVersion: "a",
      currentVersion: "a",
    }),
  ).toBeUndefined()
})

test("observer samples with a large delta re-read the live layout instead of committing a transient", () => {
  let reads = 0
  const readCurrentSize = () => {
    reads++
    return 1907
  }
  // Small deltas still trust the border-box sample — no layout read.
  expect(
    resolveObserverMeasurement({
      sampleSize: 2550,
      readCurrentSize,
      sampleWidth: 400,
      currentWidth: 400,
      sampleVersion: "a",
      currentVersion: "a",
      previousSize: 2572,
    }),
  ).toEqual({ stale: false, size: 2550 })
  expect(reads).toBe(0)
  // A large jump from the committed size re-reads the DOM: the element had
  // already recovered when the stale border-box sample (64 vs 2572) arrived.
  expect(
    resolveObserverMeasurement({
      sampleSize: 64,
      readCurrentSize,
      sampleWidth: 400,
      currentWidth: 400,
      sampleVersion: "a",
      currentVersion: "a",
      previousSize: 2572,
    }),
  ).toEqual({ stale: false, size: 1907 })
  expect(reads).toBe(1)
  // Large growth verifies the same way.
  expect(
    resolveObserverMeasurement({
      sampleSize: 2600,
      readCurrentSize,
      sampleWidth: 400,
      currentWidth: 400,
      sampleVersion: "a",
      currentVersion: "a",
      previousSize: 1907,
    }),
  ).toEqual({ stale: false, size: 1907 })
  expect(reads).toBe(2)
  // Without a previous size there is nothing to compare — trust the sample.
  expect(
    resolveObserverMeasurement({
      sampleSize: 64,
      readCurrentSize,
      sampleWidth: 400,
      currentWidth: 400,
      sampleVersion: "a",
      currentVersion: "a",
    }),
  ).toEqual({ stale: false, size: 64 })
  expect(reads).toBe(2)
})

test("treats replacement virtual items with unchanged geometry as equal", () => {
  const previous = { key: "row-1", index: 4, start: 240, size: 60 }

  expect(sameVirtualItemGeometry(previous, { ...previous })).toBe(true)
  expect(sameVirtualItemGeometry(previous, { ...previous, start: 241 })).toBe(false)
  expect(sameVirtualItemGeometry(previous, { ...previous, size: 61 })).toBe(false)
  expect(sameVirtualItemGeometry(previous, { ...previous, index: 5 })).toBe(false)
})

test("keeps virtual row keys and lookups on the same snapshot", () => {
  const first = { key: "row-a", index: 0, start: 0, size: 60 }
  const second = { key: 2, index: 1, start: 60, size: 80 }
  const snapshot = snapshotVirtualItems([undefined, first, second])

  expect(snapshot.keys).toEqual(["row-a", "2"])
  expect(snapshot.byKey.get("row-a")).toBe(first)
  expect(snapshot.byKey.get("2")).toBe(second)
  expect(snapshot.byKey.get("missing")).toBeUndefined()
})

test("does not clip a row while its DOM height is ahead of the virtualizer", () => {
  expect(virtualRowOverflow(60, 60, true)).toBe("clip")
  expect(virtualRowOverflow(60.5, 60, true)).toBe("clip")
  expect(virtualRowOverflow(60.6, 60, true)).toBe("visible")
  expect(virtualRowOverflow(379, 62, false)).toBe("clip")
})

test("reads height from a resize entry border box without layout work", () => {
  expect(heightFromResizeObserverEntry({ borderBoxSize: [{ blockSize: 62.4 }] })).toBe(62.4)
  expect(heightFromResizeObserverEntry({ borderBoxSize: { blockSize: 48 } as never })).toBe(48)
})

test("falls back to the content rect when the border box is missing", () => {
  expect(heightFromResizeObserverEntry({ contentRect: { height: 44 } })).toBe(44)
})

test("rejects unusable resize entries so callers fall back to an explicit read", () => {
  expect(heightFromResizeObserverEntry(undefined)).toBeUndefined()
  expect(heightFromResizeObserverEntry({})).toBeUndefined()
  expect(
    heightFromResizeObserverEntry({ borderBoxSize: [{ blockSize: 0 }], contentRect: { height: 0 } }),
  ).toBeUndefined()
})

function rectOf(top: number, bottom: number) {
  return () =>
    ({
      top,
      bottom,
      height: bottom - top,
      width: 100,
      left: 0,
      right: 100,
      x: 0,
      y: top,
      toJSON() {
        return {}
      },
    }) as DOMRect
}

test("captures the row spanning the viewport top as the anchor", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  const above = document.createElement("div")
  above.getBoundingClientRect = rectOf(-200, -100)
  const spanning = document.createElement("div")
  spanning.dataset.timelineKey = "row-spanning"
  spanning.getBoundingClientRect = rectOf(-40, 300)
  const below = document.createElement("div")
  below.getBoundingClientRect = rectOf(300, 500)

  const anchor = captureViewportAnchor(root, [above, spanning, below])
  expect(anchor).toEqual({ key: "row-spanning", offset: -40, scrollTop: 0, programmaticDelta: 0 })
})

test("falls back to the first row below the viewport top between rows", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  const gap = document.createElement("div")
  gap.dataset.timelineKey = "row-below"
  gap.getBoundingClientRect = rectOf(24, 200)

  const anchor = captureViewportAnchor(root, [gap], 42)
  expect(anchor).toEqual({ key: "row-below", offset: 24, scrollTop: 0, programmaticDelta: 42 })
})

test("returns no anchor when no mounted row is at or below the top", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  const above = document.createElement("div")
  above.dataset.timelineKey = "row-above"
  above.getBoundingClientRect = rectOf(-300, -100)

  expect(captureViewportAnchor(root, [above])).toBeUndefined()
})

test("captures the row containing the reading line as the reading anchor", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  const top = document.createElement("div")
  top.getBoundingClientRect = rectOf(-40, 200)
  const reading = document.createElement("div")
  reading.dataset.timelineKey = "row-reading"
  reading.getBoundingClientRect = rectOf(200, 700)
  const below = document.createElement("div")
  below.getBoundingClientRect = rectOf(700, 900)

  // Reading line sits at viewport top + height * 0.5 = 400, inside row-reading.
  const anchor = captureReadingAnchor(root, [top, reading, below], 7)
  expect(anchor).toEqual({ key: "row-reading", offset: 200, scrollTop: 0, programmaticDelta: 7 })
})

test("falls back to the first row below the reading line when it lands between rows", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  const above = document.createElement("div")
  above.getBoundingClientRect = rectOf(0, 380)
  const below = document.createElement("div")
  below.dataset.timelineKey = "row-below-line"
  below.getBoundingClientRect = rectOf(420, 900)

  // Reading line at 400 falls in the 380-420 gap.
  const anchor = captureReadingAnchor(root, [above, below])
  expect(anchor).toEqual({ key: "row-below-line", offset: 420, scrollTop: 0, programmaticDelta: 0 })
})

test("returns no reading anchor when every mounted row sits above the line", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  const above = document.createElement("div")
  above.dataset.timelineKey = "row-above"
  above.getBoundingClientRect = rectOf(0, 300)

  expect(captureReadingAnchor(root, [above])).toBeUndefined()
})

test("locates the reading line in a long timeline without walking preceding rows", () => {
  let reads = 0
  const items = Array.from({ length: 10_000 }, (_, i) => ({
    key: i,
    get start() {
      reads++
      return i * 20
    },
    size: 20,
  }))
  const root = { scrollTop: 190_000, clientHeight: 400 }
  expect(captureVirtualViewportAnchor(root, items, 0, 0.5)?.key).toBe("9510")
  expect(reads).toBeLessThan(25)
  expect(captureVirtualViewportAnchor({ ...root, scrollTop: 200_000 }, items)).toBeUndefined()
})

test("anchors across gaps and ignores a stale growth index after history is prepended", () => {
  const root = { scrollTop: 20, clientHeight: 100 }
  const items = [{ key: "a", start: 0, size: 20 }, undefined, { key: "b", start: 40, size: 30 }]
  expect(captureVirtualViewportAnchor(root, items)).toMatchObject({ key: "b", offset: 20 })
  expect(captureVisibleSuccessorAnchor(root, items, "a", 0, 0)?.key).toBe("b")
  expect(captureVisibleSuccessorAnchor(root, items, "a", 0, 2)).toBeUndefined()
})

test("captures a visible successor so growth cannot push it down", () => {
  const root = { scrollTop: 1000, clientHeight: 800 }
  const anchor = captureVisibleSuccessorAnchor(
    root,
    [
      { key: "growing", start: 700, size: 500 },
      { key: "gap", start: 1200, size: 24 },
      { key: "message", start: 1224, size: 112 },
    ],
    "growing",
    42,
  )
  expect(anchor).toEqual({ key: "gap", offset: 200, scrollTop: 1000, programmaticDelta: 42, capturedSize: 24 })
})

test("does not anchor a successor below the viewport", () => {
  expect(
    captureVisibleSuccessorAnchor(
      { scrollTop: 1000, clientHeight: 800 },
      [
        { key: "growing", start: 700, size: 1100 },
        { key: "message", start: 1800, size: 112 },
      ],
      "growing",
    ),
  ).toBeUndefined()
})

test("refreshes a scroll anchor from current virtual geometry without layout reads", () => {
  const root = document.createElement("div")
  Object.defineProperty(root, "scrollTop", { configurable: true, value: 900, writable: true })
  Object.defineProperty(root, "clientHeight", { configurable: true, value: 800 })

  expect(
    captureVirtualViewportAnchor(root, [
      { key: "row-above", start: 0, size: 800 },
      { key: "row-current", start: 800, size: 500 },
      { key: "row-below", start: 1300, size: 200 },
    ]),
  ).toEqual({ key: "row-current", offset: -100, scrollTop: 900, programmaticDelta: 0, capturedSize: 500 })
  expect(
    captureVirtualViewportAnchor(
      root,
      [
        { key: "row-above", start: 0, size: 800 },
        { key: "row-current", start: 800, size: 600 },
        { key: "row-below", start: 1400, size: 200 },
      ],
      12,
      0.5,
    ),
  ).toEqual({ key: "row-current", offset: -100, scrollTop: 900, programmaticDelta: 12, capturedSize: 600 })
})

test("restores a scroll anchor from committed virtual geometry without layout reads", () => {
  let scrollTop = 1000
  const root = {
    get scrollTop() {
      return scrollTop
    },
    set scrollTop(value: number) {
      scrollTop = value
    },
  }
  const delta = restoreVirtualViewportAnchor({
    root,
    anchor: { key: "row", offset: -100, scrollTop: 1000, programmaticDelta: 0 },
    itemByKey: () => ({ key: "row", start: 850, size: 500 }),
    userScrollDelta: 0,
  })
  expect(delta).toBe(-50)
  expect(scrollTop).toBe(950)
})

test("does not reverse user motion after an unchanged captured row is passed", () => {
  let scrollTop = 1500
  const root = {
    get scrollTop() {
      return scrollTop
    },
    set scrollTop(value: number) {
      throw new Error(`unexpected virtual anchor write: ${value}`)
    },
  }
  const delta = virtualViewportAnchorCorrection({
    root,
    anchor: { key: "row", offset: -100, scrollTop: 1000, programmaticDelta: 0, capturedSize: 500 },
    itemByKey: () => ({ key: "row", start: 900, size: 500 }),
    userScrollDelta: 500,
  })
  expect(delta).toBe(0)
  expect(scrollTop).toBe(1500)
})

test("keeps the new bottom clamp when a captured row really shrinks", () => {
  let scrollTop = 1300
  const root = {
    get scrollTop() {
      return scrollTop
    },
    set scrollTop(value: number) {
      scrollTop = value
    },
  }
  const delta = virtualViewportAnchorCorrection({
    root,
    anchor: { key: "row", offset: -100, scrollTop: 1000, programmaticDelta: 500, capturedSize: 500 },
    itemByKey: () => ({ key: "row", start: 900, size: 300 }),
    userScrollDelta: 300,
  })
  expect(delta).toBe(-100)
  expect(scrollTop).toBe(1300)
})

test("does not reverse user motion when a passed row also shrinks", () => {
  let scrollTop = 1500
  const root = {
    get scrollTop() {
      return scrollTop
    },
    set scrollTop(value: number) {
      throw new Error(`unexpected virtual anchor write: ${value}`)
    },
  }
  const delta = virtualViewportAnchorCorrection({
    root,
    anchor: { key: "row", offset: -100, scrollTop: 1000, programmaticDelta: 0, capturedSize: 500 },
    itemByKey: () => ({ key: "row", start: 900, size: 300 }),
    userScrollDelta: 500,
  })
  expect(delta).toBe(0)
  expect(scrollTop).toBe(1500)
})

test("keeps user displacement through a virtual prepend without mutating the root", () => {
  const root = { scrollTop: 540 }
  const delta = virtualViewportAnchorCorrection({
    root,
    anchor: { key: "row", offset: 0, scrollTop: 500, programmaticDelta: 0, capturedSize: 500 },
    itemByKey: () => ({ key: "row", start: 900, size: 500 }),
    userScrollDelta: 40,
  })
  expect(delta).toBe(400)
  expect(root.scrollTop).toBe(540)
})

test("combines top and reading corrections without double compensation", () => {
  const root = { scrollTop: 500 }
  const top = virtualViewportAnchorCorrection({
    root,
    anchor: { key: "top", offset: 0, scrollTop: 500, programmaticDelta: 0, capturedSize: 500 },
    itemByKey: (key) => (key === "top" ? { key, start: 600, size: 500 } : { key, start: 700, size: 500 }),
    userScrollDelta: 0,
  })
  const reading = virtualViewportAnchorCorrection({
    root: { scrollTop: root.scrollTop + top },
    anchor: { key: "reading", offset: 0, scrollTop: 500, programmaticDelta: 0, capturedSize: 500 },
    itemByKey: (key) => ({ key, start: 600, size: 500 }),
    userScrollDelta: 0,
  })
  expect(top).toBe(100)
  expect(reading).toBe(0)
  expect(top + reading).toBe(100)
})

test("returns no correction for unknown virtual anchors", () => {
  const root = { scrollTop: 100 }
  expect(
    virtualViewportAnchorCorrection({
      root,
      anchor: { key: "missing", offset: 0, scrollTop: 100, programmaticDelta: 0, capturedSize: 40 },
      itemByKey: () => undefined,
      userScrollDelta: 0,
    }),
  ).toBe(0)
})

test("keeps the reading row steady when an in-view row above it grows", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  let scrollTop = 1000
  Object.defineProperty(root, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value
    },
  })
  let middleBottom = 700
  const top = document.createElement("div")
  top.dataset.timelineKey = "row-top"
  top.getBoundingClientRect = rectOf(-100, 200)
  const reading = document.createElement("div")
  reading.dataset.timelineKey = "row-reading"
  Object.defineProperty(reading, "getBoundingClientRect", {
    configurable: true,
    get: () => rectOf(middleBottom - 500, middleBottom),
  })
  document.body.append(reading)

  const anchor = captureReadingAnchor(root, [top, reading])
  expect(anchor?.key).toBe("row-reading")

  // An in-view row above the reading line grows by 1415: the reading row's
  // top moves down by the same amount with no scrollTop change.
  middleBottom += 1415
  const delta = restoreViewportAnchor({
    root,
    anchor: anchor!,
    elementByKey: (key) => (key === "row-reading" ? reading : undefined),
    userScrollDelta: 0,
  })
  expect(delta).toBe(1415)
  expect(root.scrollTop).toBe(1000 + 1415)
  reading.remove()
})

test("restores the anchor offset and reports the applied delta", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  let top = -40
  const element = document.createElement("div")
  document.body.append(element)
  element.getBoundingClientRect = () => rectOf(top, top + 340)()

  const delta = restoreViewportAnchor({
    root,
    anchor: { key: "row-spanning", offset: -40, scrollTop: 0, programmaticDelta: 0 },
    elementByKey: (key) => (key === "row-spanning" ? element : undefined),
    userScrollDelta: 0,
  })
  // Row drifted 30px down; scrollTop is adjusted by the same amount.
  top = -10
  const applied = restoreViewportAnchor({
    root,
    anchor: { key: "row-spanning", offset: -40, scrollTop: 0, programmaticDelta: 0 },
    elementByKey: () => element,
    userScrollDelta: 0,
  })
  expect(delta).toBe(0)
  expect(applied).toBe(30)
  expect(root.scrollTop).toBe(30)
  element.remove()
})

test("keeps the user's scrolling while correcting a spanning-row resize", () => {
  // The reported bug: while the user scrolls up, a LaTeX-dense spanning row
  // settles from its text-stage height and shrinks — the raw scrollTop moved,
  // but the displacement belongs to the height change and must be corrected.
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  let top = -40
  const element = document.createElement("div")
  document.body.append(element)
  element.getBoundingClientRect = () => rectOf(top, top + 280)()
  Object.defineProperty(root, "scrollTop", { configurable: true, get: () => 2000, set() {} })

  // User scrolled up by 100 since capture (scrollTop 2100 -> 2000, no
  // programmatic writes). Anchor should sit at -40 - (-100) = +60; the row
  // actually sits at top (say -40 + 0) — the 100px gap is the resize.
  const applied = restoreViewportAnchor({
    root,
    anchor: { key: "k", offset: -40, scrollTop: 2100, programmaticDelta: 0 },
    elementByKey: () => element,
    userScrollDelta: -100,
  })
  expect(applied).toBe(-100)
  element.remove()
})

test("does not double-compensate when TanStack already adjusted", () => {
  // An above-viewport resize makes TanStack write a compensation scroll; the
  // anchor row stays put, so the user-delta math must resolve to a no-op.
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  const element = document.createElement("div")
  document.body.append(element)
  element.getBoundingClientRect = rectOf(-40, 300)

  const applied = restoreViewportAnchor({
    root,
    anchor: { key: "k", offset: -40, scrollTop: 0, programmaticDelta: 0 },
    elementByKey: () => element,
    // All of the scrollTop change was the compensation write.
    userScrollDelta: 0,
  })
  expect(applied).toBe(0)
  element.remove()
})

test("pins the viewport to a spanning row's new bottom when it shrinks", () => {
  // The reported jump: a LaTeX-dense spanning row settles from 634px to 272px
  // while the viewport top sits 442px into the row. Its own top does not
  // move, so the unclamped math sees no drift — but the viewport now shows
  // the row below, displaced upward by the shrink. The clamp pins the
  // viewport top to the row's new bottom instead.
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  let height = 272
  const element = document.createElement("div")
  document.body.append(element)
  element.getBoundingClientRect = () => rectOf(-0, height)() // top pinned at viewport top

  const applied = restoreViewportAnchor({
    root,
    anchor: { key: "k", offset: -442, scrollTop: 0, programmaticDelta: 0 },
    elementByKey: () => element,
    userScrollDelta: 0,
  })
  // Expected position clamps from -442 to -272 (the new height); the element
  // top is at 0, so scrollTop is adjusted so the top sits at -272.
  expect(applied).toBe(272)
  element.remove()
})

test("restore is a no-op inside tolerance and for missing anchors", () => {
  const root = document.createElement("div")
  root.getBoundingClientRect = rectOf(0, 800)
  const element = document.createElement("div")
  document.body.append(element)
  element.getBoundingClientRect = rectOf(-40.4, 300)

  expect(
    restoreViewportAnchor({
      root,
      anchor: { key: "k", offset: -40, scrollTop: 0, programmaticDelta: 0 },
      elementByKey: () => element,
      userScrollDelta: 0,
    }),
  ).toBe(0)
  expect(
    restoreViewportAnchor({
      root,
      anchor: { key: "gone", offset: 0, scrollTop: 0, programmaticDelta: 0 },
      elementByKey: () => undefined,
      userScrollDelta: 0,
    }),
  ).toBe(0)
  expect(root.scrollTop).toBe(0)
  element.remove()
})

test("keeps a bottom-anchored stream pinned as its last row grows", () => {
  expect(
    shouldAdjustVirtualScroll({ itemEnd: 600, scrollOffset: 500, bottomAnchored: true, initializing: false }),
  ).toBe(true)
  expect(shouldAdjustVirtualScroll({ itemEnd: 600, scrollOffset: 500, bottomAnchored: true, initializing: true })).toBe(
    false,
  )
  expect(
    shouldAdjustVirtualScroll({ itemEnd: 400, scrollOffset: 500, bottomAnchored: false, initializing: false }),
  ).toBe(true)
  expect(
    shouldAdjustVirtualScroll({ itemEnd: 600, scrollOffset: 500, bottomAnchored: false, initializing: false }),
  ).toBe(false)
})

test("adjusts a row fully above the viewport when it grows into it", () => {
  expect(
    shouldAdjustVirtualScroll({ itemEnd: 400, scrollOffset: 500, bottomAnchored: false, initializing: false }),
  ).toBe(true)
  expect(
    shouldAdjustVirtualScroll({ itemEnd: 500, scrollOffset: 500, bottomAnchored: false, initializing: false }),
  ).toBe(true)
})

test("does not push the viewport when a scrolled-away streaming row grows", () => {
  expect(
    shouldAdjustVirtualScroll({ itemEnd: 900, scrollOffset: 400, bottomAnchored: false, initializing: false }),
  ).toBe(false)
  expect(
    shouldAdjustVirtualScroll({ itemEnd: 400, scrollOffset: 400, bottomAnchored: false, initializing: false }),
  ).toBe(true)
})

test("does not contain the active or last streaming row", () => {
  expect(timelineRowContentVisibility({ index: 4, activeIndex: 4, lastIndex: 7 })).toBe("visible")
  expect(timelineRowContentVisibility({ index: 7, activeIndex: 4, lastIndex: 7 })).toBe("visible")
  expect(timelineRowContentVisibility({ index: 3, activeIndex: 4, lastIndex: 7 })).toBe("auto")
  expect(timelineRowContentVisibility({ index: 7, activeIndex: undefined, lastIndex: 7 })).toBe("visible")
})

test("does not skip a virtual row inside the visible range", () => {
  const range = { visibleStartIndex: 3, visibleEndIndex: 5 }
  expect(
    timelineRowContentVisibility({
      index: 3,
      activeIndex: undefined,
      lastIndex: 8,
      ...range,
    }),
  ).toBe("visible")
  expect(
    timelineRowContentVisibility({
      index: 2,
      activeIndex: undefined,
      lastIndex: 8,
      ...range,
    }),
  ).toBe("auto")
  expect(
    timelineRowContentVisibility({
      index: 1,
      activeIndex: undefined,
      lastIndex: 8,
      ...range,
      margin: 2,
    }),
  ).toBe("visible")
  expect(
    timelineRowContentVisibility({
      index: 0,
      activeIndex: undefined,
      lastIndex: 8,
      ...range,
      margin: 2,
    }),
  ).toBe("auto")
})

test("exports distance-gated bottom easing for existing page callers", () => {
  console.debug("[timeline-measure-test] checking shouldEaseLiveBottom compatibility export")
  expect(shouldEaseLiveBottom(16, { min: 64, max: 900 })).toBe(false)
  expect(shouldEaseLiveBottom(64, { min: 64, max: 900 })).toBe(false)
  expect(shouldEaseLiveBottom(80, { min: 64, max: 900 })).toBe(true)
  expect(shouldEaseLiveBottom(-80, { min: 64, max: 900 })).toBe(true)
  expect(shouldEaseLiveBottom(900, { min: 64, max: 900 })).toBe(true)
  expect(shouldEaseLiveBottom(901, { min: 64, max: 900 })).toBe(false)
})

test("animated bottom follow owns streaming and above-viewport height changes", () => {
  for (const itemEnd of [400, 500, 600]) {
    expect(
      shouldAdjustVirtualScroll({
        itemEnd,
        scrollOffset: 500,
        bottomAnchored: true,
        initializing: false,
        animatedBottom: true,
      }),
    ).toBe(false)
  }
  expect(
    shouldAdjustVirtualScroll({
      itemEnd: 400,
      scrollOffset: 500,
      bottomAnchored: false,
      initializing: false,
      animatedBottom: true,
    }),
  ).toBe(true)
  expect(
    shouldAdjustVirtualScroll({
      itemEnd: 400,
      scrollOffset: 500,
      bottomAnchored: true,
      initializing: true,
      animatedBottom: true,
    }),
  ).toBe(true)
})

test("does not shrink a live row from a transient short measure", () => {
  expect(shouldCommitVirtualRowHeight({ next: 32, previous: 69, live: true })).toBe(false)
  expect(shouldCommitVirtualRowHeight({ next: 80, previous: 69, live: true })).toBe(true)
  expect(shouldCommitVirtualRowHeight({ next: 32, previous: 69, live: false })).toBe(true)
  expect(
    shouldCommitVirtualRowHeight({ next: 62, previous: 312, live: true, measured: true, intentionalCollapse: true }),
  ).toBe(true)
})

test("lets the first real live measurement replace an overestimate", () => {
  expect(shouldCommitVirtualRowHeight({ next: 275, previous: 1306, live: true, measured: false })).toBe(true)
  expect(shouldCommitVirtualRowHeight({ next: 275, previous: 1306, live: true, measured: true })).toBe(false)
})

test("defers non-live row measurements only during fast scrolling", () => {
  expect(shouldDeferFastRowMeasurement({ fast: true, live: false, next: 400, previous: 200 })).toBe(true)
  expect(shouldDeferFastRowMeasurement({ fast: false, live: false, next: 400, previous: 200 })).toBe(false)
  expect(shouldDeferFastRowMeasurement({ fast: true, live: true, next: 400, previous: 200 })).toBe(false)
  expect(shouldDeferFastRowMeasurement({ fast: true, live: false, next: 200.2, previous: 200 })).toBe(false)
  // A completed row may remain visible as the last row so Markdown can paint;
  // its measured height must still be allowed to shrink to the real content.
  expect(shouldCommitVirtualRowHeight({ next: 1774, previous: 2502, live: false, markdownPending: false })).toBe(true)
})

test("distinguishes completed visible parts from genuinely live parts", () => {
  expect(timelinePartIsLive({ type: "text", time: { start: 1, end: 2 } } as never)).toBe(false)
  expect(timelinePartIsLive({ type: "text", time: { start: 1 } } as never)).toBe(true)
  expect(timelinePartIsLive({ type: "tool", state: { status: "running" } } as never)).toBe(true)
  expect(timelinePartIsLive({ type: "tool", state: { status: "completed" } } as never)).toBe(false)
})

test("does not shrink a row whose markdown has not rendered content yet", () => {
  // Empty-parse transient (36) must not replace the estimate/cache height.
  expect(shouldCommitVirtualRowHeight({ next: 36, previous: 800, live: false, markdownPending: true })).toBe(false)
  expect(shouldCommitVirtualRowHeight({ next: 36, previous: 1451, live: false, markdownPending: true })).toBe(false)
  // Growth while pending is adopted: content is landing.
  expect(shouldCommitVirtualRowHeight({ next: 1451, previous: 800, live: false, markdownPending: true })).toBe(true)
  // Once rendered, shrinks commit again (KaTeX settle handled by the anchor).
  expect(shouldCommitVirtualRowHeight({ next: 272, previous: 634, live: false, markdownPending: false })).toBe(true)
})

test("guards mounted deferred markdown but allows collapsed reasoning to shrink", () => {
  const part = (value: object) => value as Part
  expect(
    markdownMeasurementPending(part({ type: "text", text: "answer", time: { end: 1 } }), { rendered: false }),
  ).toBe(true)
  expect(
    markdownMeasurementPending(part({ type: "reasoning", text: "analysis", time: { end: 1 } }), {
      rendered: false,
      detailsMounted: true,
    }),
  ).toBe(true)
  expect(
    markdownMeasurementPending(part({ type: "reasoning", text: "analysis", time: { end: 1 } }), {
      rendered: false,
      detailsMounted: false,
    }),
  ).toBe(false)
  expect(
    markdownMeasurementPending(part({ type: "reasoning", text: "analysis", time: { end: 1 } }), {
      rendered: true,
      detailsMounted: true,
    }),
  ).toBe(false)
  expect(markdownMeasurementPending(part({ type: "reasoning", text: "analysis" }), { rendered: false })).toBe(false)
  expect(markdownMeasurementPending(part({ type: "tool" }), { rendered: false })).toBe(false)
})

test("invalidates cached measurements after a meaningful timeline width change", () => {
  expect(timelineMeasurementsMatchWidth(800, 808)).toBe(true)
  expect(timelineMeasurementsMatchWidth(800, 840)).toBe(false)
})

test("changes the measurement key when a shell tool receives output", () => {
  const running = {
    id: "prt_shell",
    sessionID: "ses_test",
    messageID: "msg_test",
    type: "tool",
    callID: "call_test",
    tool: "bash",
    state: {
      status: "running",
      input: { command: "which yt-dlp || which youtube-dl" },
      time: { start: 1 },
    },
  } as ToolPart
  const completed = {
    ...running,
    state: {
      status: "completed" as const,
      input: running.state.input,
      output: "/opt/homebrew/bin/yt-dlp\n",
      title: "检查 yt-dlp 或 youtube-dl 是否已安装",
      metadata: {},
      time: { start: 1, end: 2 },
    },
  } as ToolPart

  expect(partMeasurementKey(completed)).not.toBe(partMeasurementKey(running))
})

test("changes the timeline cache version when streaming text grows", () => {
  const message = { id: "msg_test" }
  const short = {
    id: "prt_text",
    sessionID: "ses_test",
    messageID: message.id,
    type: "text",
    text: "partial",
  } as Part
  const full = { ...short, text: "partial response that arrived while the session was not visible" } as Part

  expect(timelineContentVersion([message], { [message.id]: [short] })).not.toBe(
    timelineContentVersion([message], { [message.id]: [full] }),
  )
})

test("completed equal-length text replacements invalidate the measurement fingerprint", () => {
  const part = { type: "text", text: "a\nb", time: { start: 1, end: 2 } } as Extract<Part, { type: "text" }>
  const first = partMeasurementKey(part)
  part.text = "a b"
  expect(partMeasurementKey(part)).not.toBe(first)
  expect(partMeasurementKey(part)).toBe(partMeasurementKey(part))
  delete part.time!.end
  const prompt = partMeasurementKey(part, true)
  part.text = "a\nb"
  expect(partMeasurementKey(part, true)).not.toBe(prompt)
})

test("rowContentVersion returns a stable value for a TurnGap", () => {
  expect(rowContentVersion({ _tag: "TurnGap", userMessageID: "msg_1" }, () => undefined)).toBe("gap")
})

test("rowContentVersion includes the label for a TurnDivider", () => {
  expect(rowContentVersion({ _tag: "TurnDivider", userMessageID: "msg_1", label: "compaction" }, () => undefined)).toBe(
    "divider:msg_1:compaction",
  )
})

test("rowContentVersion for an AssistantPart part group reflects part measurement key", () => {
  const part = {
    id: "prt_1",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "text",
    text: "hello",
  } as Part
  const lookup = (messageID: string, partID: string) => (messageID === "msg_1" && partID === "prt_1" ? part : undefined)

  const v1 = rowContentVersion(
    {
      _tag: "AssistantPart",
      userMessageID: "msg_1",
      group: { type: "part", ref: { messageID: "msg_1", partID: "prt_1" } },
    },
    lookup,
  )
  // Same part → same version.
  expect(v1).toBe(
    rowContentVersion(
      {
        _tag: "AssistantPart",
        userMessageID: "msg_1",
        group: { type: "part", ref: { messageID: "msg_1", partID: "prt_1" } },
      },
      lookup,
    ),
  )

  // Grow the text → version changes.
  const longer = { ...part, text: "hello world" } as Part
  const v2 = rowContentVersion(
    {
      _tag: "AssistantPart",
      userMessageID: "msg_1",
      group: { type: "part", ref: { messageID: "msg_1", partID: "prt_1" } },
    },
    () => longer,
  )
  expect(v2).not.toBe(v1)
})

test("rowContentVersion for a context group combines all member parts", () => {
  const partA = {
    id: "prt_a",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "tool",
    tool: "read",
    state: { status: "completed" as const, input: {}, output: "ok", metadata: {}, time: { start: 1, end: 2 } },
  } as ToolPart
  const partB = {
    id: "prt_b",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "tool",
    tool: "grep",
    state: { status: "completed" as const, input: {}, output: "done", metadata: {}, time: { start: 1, end: 2 } },
  } as ToolPart
  const lookup = (messageID: string, partID: string) =>
    partID === "prt_a" ? partA : partID === "prt_b" ? partB : undefined

  const v1 = rowContentVersion(
    {
      _tag: "AssistantPart",
      userMessageID: "msg_1",
      group: {
        type: "context",
        refs: [
          { messageID: "msg_1", partID: "prt_a" },
          { messageID: "msg_1", partID: "prt_b" },
        ],
      },
    },
    lookup,
  )

  // Change one member → version changes.
  const partB2 = { ...partB, state: { ...partB.state, output: "changed" } } as ToolPart
  const v2 = rowContentVersion(
    {
      _tag: "AssistantPart",
      userMessageID: "msg_1",
      group: {
        type: "context",
        refs: [
          { messageID: "msg_1", partID: "prt_a" },
          { messageID: "msg_1", partID: "prt_b" },
        ],
      },
    },
    (messageID, partID) => (partID === "prt_a" ? partA : partID === "prt_b" ? partB2 : undefined),
  )
  expect(v2).not.toBe(v1)
})

test("rowContentVersion for a ToolGroup combines every tool part", () => {
  const partA = {
    id: "prt_a",
    type: "tool",
    tool: "read",
    state: { status: "completed" as const, input: {}, output: "ok", metadata: {}, time: { start: 1, end: 2 } },
  } as ToolPart
  const partB = {
    id: "prt_b",
    type: "tool",
    tool: "bash",
    state: { status: "completed" as const, input: {}, output: "done", metadata: {}, time: { start: 2, end: 3 } },
  } as ToolPart
  const row = {
    _tag: "ToolGroup",
    userMessageID: "msg_1",
    groups: [
      { type: "part" as const, ref: { messageID: "msg_1", partID: "prt_a" } },
      { type: "part" as const, ref: { messageID: "msg_1", partID: "prt_b" } },
    ],
  }
  const v1 = rowContentVersion(row, (_messageID, partID) => (partID === "prt_a" ? partA : partB))
  const changed = { ...partB, state: { ...partB.state, output: "changed" } } as ToolPart
  const v2 = rowContentVersion(row, (_messageID, partID) => (partID === "prt_a" ? partA : changed))
  expect(v2).not.toBe(v1)
})

test("rowContentVersion for DiffSummary depends on diff count", () => {
  const v1 = rowContentVersion({ _tag: "DiffSummary", userMessageID: "msg_1", diffs: [{ file: "a" }] }, () => undefined)
  const v2 = rowContentVersion(
    { _tag: "DiffSummary", userMessageID: "msg_1", diffs: [{ file: "a" }, { file: "b" }] },
    () => undefined,
  )
  expect(v1).not.toBe(v2)
})

test("rowContentVersion for Error depends on text length", () => {
  const v1 = rowContentVersion({ _tag: "Error", userMessageID: "msg_1", text: "short" }, () => undefined)
  const v2 = rowContentVersion({ _tag: "Error", userMessageID: "msg_1", text: "a longer error" }, () => undefined)
  expect(v1).not.toBe(v2)
})

test("rowContentVersion for Thinking depends on phase and heading length", () => {
  const v1 = rowContentVersion({ _tag: "Thinking", userMessageID: "msg_1", phase: "sending" }, () => undefined)
  const v2 = rowContentVersion({ _tag: "Thinking", userMessageID: "msg_1", phase: "thinking" }, () => undefined)
  expect(v1).not.toBe(v2)
})

test("diagram metadata changes invalidate its row measurement", () => {
  const part = {
    id: "prt_diagram",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "tool",
    tool: "present_diagram",
    callID: "call_diagram",
    state: {
      status: "completed" as const,
      input: { source: "flowchart LR\n A --> B" },
      output: "presented",
      title: "Flow",
      metadata: { diagram: { id: "dg_first", syntax: "mermaid", title: "Flow" } },
      time: { start: 1, end: 2 },
    },
  } as ToolPart
  const changed = {
    ...part,
    state: { ...part.state, metadata: { diagram: { id: "dg_second", syntax: "mermaid", title: "Flow" } } },
  } as ToolPart
  expect(partMeasurementKey(changed)).not.toBe(partMeasurementKey(part))
})

test("present_file group measurement key tracks item order, count and group caption", () => {
  const item = (id: string, caption?: string) => ({ artifactID: id, mime: "image/png", filename: `${id}.png`, caption })
  const part = (presentations: unknown[], caption?: string) =>
    ({
      id: "prt_group",
      sessionID: "ses_test",
      messageID: "msg_test",
      type: "tool",
      tool: "present_file",
      callID: "call_group",
      state: {
        status: "completed",
        input: {},
        output: "presented",
        title: "2 images",
        metadata: { presentation: presentations[0], presentations, layout: "row", caption },
        time: { start: 1, end: 2 },
      },
    }) as unknown as ToolPart
  const base = partMeasurementKey(part([item("a"), item("b")]))
  expect(base).toContain(":group:row:")
  expect(partMeasurementKey(part([item("b"), item("a")]))).not.toBe(base)
  expect(partMeasurementKey(part([item("a"), item("b"), item("c")]))).not.toBe(base)
  expect(partMeasurementKey(part([item("a"), item("b")], "caption"))).not.toBe(base)
  expect(partMeasurementKey(part([item("a", "x"), item("b")]))).not.toBe(base)
  expect(partMeasurementKey(part([item("a"), item("b")]))).toBe(base)
})
