import { describe, expect, test } from "bun:test"
import { draftEligible, remainingGhost } from "./autocomplete-model"

describe("remainingGhost", () => {
  test("shrinks the ghost when the user types its next characters", () => {
    expect(remainingGhost({ draft: "fix the", text: " parser bug" }, "fix the pa")).toBe("rser bug")
  })

  test("works for next-message predictions", () => {
    expect(remainingGhost({ draft: "", text: "重启 dev:desktop" }, "重启")).toBe(" dev:desktop")
  })

  test("drops the ghost when typing diverges", () => {
    expect(remainingGhost({ draft: "fix the", text: " parser bug" }, "fix the x")).toBeUndefined()
  })

  test("drops the ghost when the suggestion is fully typed or the draft shrinks", () => {
    expect(remainingGhost({ draft: "a", text: "bc" }, "abc")).toBeUndefined()
    expect(remainingGhost({ draft: "abc", text: "d" }, "ab")).toBeUndefined()
  })

  test("ignores an empty ghost", () => {
    expect(remainingGhost({ draft: "a", text: "" }, "ab")).toBeUndefined()
  })
})

describe("draftEligible", () => {
  test("empty draft predicts the next message", () => {
    expect(draftEligible("")).toBe(true)
  })

  test("needs at least two non-space characters", () => {
    expect(draftEligible("a")).toBe(false)
    expect(draftEligible("   ")).toBe(false)
    expect(draftEligible("ab")).toBe(true)
  })

  test("skips very long drafts", () => {
    expect(draftEligible("x".repeat(5000))).toBe(false)
  })
})
