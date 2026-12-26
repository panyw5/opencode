import { describe, expect, test } from "bun:test"
import {
  arriveLiveTextPacer,
  createLiveTextPacer,
  frameLiveTextPacer,
  resetLiveTextPacer,
  safeLiveTextEnd,
} from "./live-text-pacer"

/** Replays bursts of `size` chars every `gap` ms and returns the revealed length per 16ms frame. */
function simulate(input: { bursts: number; size: number; gap: number }) {
  const pacer = createLiveTextPacer()
  const shown: number[] = []
  let length = 0
  for (let t = 0; t <= input.bursts * input.gap; t += 16) {
    if (t % input.gap < 16 && length < input.bursts * input.size) {
      length += input.size
      arriveLiveTextPacer(pacer, t, length)
    }
    shown.push(frameLiveTextPacer(pacer, t, length))
  }
  return { shown, length, pacer }
}

describe("live text pacer", () => {
  test("learns a 400ms burst cadence and spreads each burst across it", () => {
    const { shown, pacer } = simulate({ bursts: 20, size: 100, gap: 400 })
    expect(pacer.interval).toBeGreaterThan(350)
    // After warm-up, no single frame reveals more than a small slice of a burst.
    const steps = shown.slice(200).map((value, index) => value - shown[199 + index])
    expect(Math.max(...steps)).toBeLessThanOrEqual(8)
    // Text keeps moving: very few frames reveal nothing.
    const idle = steps.filter((step) => step === 0).length
    expect(idle / steps.length).toBeLessThan(0.2)
  })

  test("never reveals past the received text and catches up when bursts stop", () => {
    const pacer = createLiveTextPacer()
    arriveLiveTextPacer(pacer, 0, 50)
    let shown = 0
    for (let t = 0; t < 3000; t += 16) {
      shown = frameLiveTextPacer(pacer, t, 50)
      expect(shown).toBeLessThanOrEqual(50)
    }
    expect(shown).toBe(50)
  })

  test("long pauses do not stretch the learned interval", () => {
    const pacer = createLiveTextPacer()
    arriveLiveTextPacer(pacer, 0, 10)
    arriveLiveTextPacer(pacer, 5000, 20)
    expect(pacer.interval).toBe(250)
  })

  test("reset jumps to the given length", () => {
    const pacer = createLiveTextPacer()
    arriveLiveTextPacer(pacer, 0, 100)
    resetLiveTextPacer(pacer, 40)
    expect(pacer.shown).toBe(40)
    expect(pacer.budget).toBe(0)
  })

  test("does not split a surrogate pair", () => {
    const text = "a😀b"
    expect(safeLiveTextEnd(text, 2)).toBe(3)
    expect(safeLiveTextEnd(text, 1)).toBe(1)
  })
})
