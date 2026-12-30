import { describe, expect, test } from "bun:test"
import { decideRowVisibility } from "./row-visibility"

const base = {
  activeIndex: undefined as number | undefined,
  lastIndex: 20,
  visibleStartIndex: 8,
  visibleEndIndex: 10,
  margin: 2,
  prewarmed: false,
  pinned: false,
}
const decide = (index: number, input: Partial<typeof base> = {}) => decideRowVisibility({ ...base, ...input, index })

describe("decideRowVisibility", () => {
  test("keeps the visible range plus margin rendered and skips the rest", () => {
    for (let index = 6; index <= 12; index++) expect(decide(index)).toEqual({ value: "visible", reason: "base" })
    expect(decide(5)).toEqual({ value: "auto", reason: "offscreen" })
    expect(decide(13)).toEqual({ value: "auto", reason: "offscreen" })
  })

  test("active and last rows stay rendered offscreen", () => {
    expect(decide(0, { activeIndex: 0 }).reason).toBe("base")
    expect(decide(20).reason).toBe("base")
  })

  test("prewarm only adds visibility", () => {
    expect(decide(3, { prewarmed: true })).toEqual({ value: "visible", reason: "prewarm" })
    expect(decide(9, { prewarmed: true }).value).toBe("visible")
  })

  test("pinned rows stay rendered offscreen", () => {
    expect(decide(3, { pinned: true })).toEqual({ value: "visible", reason: "pinned" })
    expect(decide(9, { pinned: true }).value).toBe("visible")
  })
})
