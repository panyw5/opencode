import { describe, expect, test } from "bun:test"
import { browserDockBounds } from "./dock"

describe("window-scoped browser dock", () => {
  const bounds = { x: 600, y: 100, width: 500, height: 700 }
  const anchor = (next = bounds) =>
    ({
      getBoundingClientRect: () => ({ left: next.x, top: next.y, width: next.width, height: next.height }),
    }) as Element

  test("retains the live surface while a session replaces its dock slot", () => {
    expect(browserDockBounds(undefined, null)).toBeUndefined()
    const first = browserDockBounds(undefined, anchor())
    expect(first).toEqual(bounds)
    expect(browserDockBounds(first, null)).toBe(first)
    expect(browserDockBounds(first, anchor({ ...bounds, width: 0 }))).toBe(first)
    expect(browserDockBounds(first, anchor())).toEqual(bounds)
  })

  test("follows the new session geometry and panel resize", () => {
    const next = { x: 500, y: 100, width: 600, height: 600 }
    expect(browserDockBounds(bounds, anchor(next))).toEqual(next)
  })
})
