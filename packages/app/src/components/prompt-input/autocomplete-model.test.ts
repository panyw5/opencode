import { describe, expect, test } from "bun:test"
import {
  activeCompletionWarning,
  DEFAULT_ERROR_THRESHOLD,
  draftEligible,
  recordCompletionError,
  remainingGhost,
  type CompletionErrorState,
} from "./autocomplete-model"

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

describe("completion error state", () => {
  const empty: CompletionErrorState = { failures: 0, error: undefined, errorModelKey: "" }

  test("stays silent on a single transient failure and surfaces on consecutive failures", () => {
    const first = recordCompletionError(
      empty,
      { code: "timeout", message: "openai/bad-model timed out" },
      "openai/bad-model",
    )
    expect(first.failures).toBe(1)
    expect(activeCompletionWarning(first, "openai/bad-model", DEFAULT_ERROR_THRESHOLD)).toBeUndefined()

    const second = recordCompletionError(
      first,
      { code: "unavailable", message: "openai/bad-model is unavailable" },
      "openai/bad-model",
    )
    expect(second.failures).toBe(2)
    expect(activeCompletionWarning(second, "openai/bad-model", DEFAULT_ERROR_THRESHOLD)).toEqual({
      code: "unavailable",
      message: "openai/bad-model is unavailable",
    })
  })

  test("hides warning and resets count when the active model changes", () => {
    const first = recordCompletionError(empty, { code: "failed", message: "503" }, "openai/bad-model")
    const second = recordCompletionError(first, { code: "failed", message: "503" }, "openai/bad-model")
    expect(activeCompletionWarning(second, "openai/bad-model")).toEqual({ code: "failed", message: "503" })
    expect(activeCompletionWarning(second, "openai/good-model")).toBeUndefined()

    const switched = recordCompletionError(second, { code: "timeout", message: "timeout" }, "openai/good-model")
    expect(switched.failures).toBe(1)
    expect(activeCompletionWarning(switched, "openai/good-model")).toBeUndefined()
  })
})
