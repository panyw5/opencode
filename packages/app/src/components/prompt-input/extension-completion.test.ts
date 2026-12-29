import { describe, expect, test } from "bun:test"
import { menuPlacement, updateStops, type SnippetSession } from "./extension-completion"

describe("extension completion snippet stops", () => {
  test("shift later stops when the active stop grows", () => {
    const session: SnippetSession = {
      index: 0,
      stops: [
        { start: 6, end: 6 },
        { start: 8, end: 8 },
      ],
      exit: 9,
      value: "\\frac{}{}",
    }
    expect(updateStops(session, "\\frac{a+b}{}")).toBe(true)
    expect(session.stops).toEqual([
      { start: 6, end: 9 },
      { start: 11, end: 11 },
    ])
    expect(session.exit).toBe(12)
    expect(updateStops(session, "y+\\frac{a+b}{}")).toBe(false)
  })
})

describe("extension completion menu placement", () => {
  const viewport = { left: 0, top: 0, right: 800, bottom: 600 }
  test("prefers below and flips above when there is more room", () => {
    expect(menuPlacement({ left: 230, top: 180, bottom: 200 }, viewport, 360, 180)).toEqual({
      left: 230,
      top: 204,
      maxHeight: 180,
    })
    expect(menuPlacement({ left: 740, top: 510, bottom: 530 }, viewport, 360, 180)).toEqual({
      left: 436,
      top: 326,
      maxHeight: 180,
    })
    expect(menuPlacement({ left: 230, top: 310, bottom: 330 }, viewport, 360, 320)).toEqual({
      left: 230,
      top: 4,
      maxHeight: 302,
    })
  })
})
