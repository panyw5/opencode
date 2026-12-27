import { describe, expect, test } from "bun:test"
import { anchoredScrollOffset, wheelImageZoom } from "./image-preview-zoom"

describe("image preview zoom", () => {
  test("scales macOS trackpad pinch 1:1 with deltaY", () => {
    // 10 frames of deltaY = -5 sums to -50 -> exp(0.5) ≈ 1.6487
    let zoom = 1
    for (let i = 0; i < 10; i++) {
      zoom = wheelImageZoom(zoom, { deltaY: -5, deltaMode: 0, ctrlKey: true })
    }
    expect(zoom).toBeCloseTo(Math.exp(0.5), 5)

    // Reversing with +5 for 10 frames returns to 1
    for (let i = 0; i < 10; i++) {
      zoom = wheelImageZoom(zoom, { deltaY: 5, deltaMode: 0, ctrlKey: true })
    }
    expect(zoom).toBeCloseTo(1, 5)
  })

  test("scales two-finger scroll and mouse wheel slowly and reversibly", () => {
    const notch = wheelImageZoom(1, { deltaY: -100, deltaMode: 0, ctrlKey: false })
    expect(notch).toBeCloseTo(Math.exp(0.1), 5)
    expect(notch).toBeGreaterThan(1.05)
    expect(notch).toBeLessThan(1.15)

    // Small trackpad events accumulate smoothly without getting stuck or jumping
    let zoom = 1
    for (let i = 0; i < 20; i++) {
      zoom = wheelImageZoom(zoom, { deltaY: -2, deltaMode: 0, ctrlKey: false })
    }
    expect(zoom).toBeCloseTo(Math.exp(0.04), 5)

    // Reversing returns to 1
    const back = wheelImageZoom(notch, { deltaY: 100, deltaMode: 0, ctrlKey: false })
    expect(back).toBeCloseTo(1, 5)
  })

  test("normalizes line and page wheel modes and clamps zoom limits", () => {
    const line = wheelImageZoom(1, { deltaY: -3, deltaMode: 1, ctrlKey: false })
    expect(line).toBeCloseTo(Math.exp(48 * 0.001), 5)

    expect(wheelImageZoom(4, { deltaY: -50, ctrlKey: true })).toBe(4)
    expect(wheelImageZoom(0.25, { deltaY: 50, ctrlKey: true })).toBe(0.25)
    expect(wheelImageZoom(1, { deltaY: 0, ctrlKey: false })).toBe(1)
  })

  test("keeps the canvas point under the cursor fixed across overflow and margin:auto transitions", () => {
    // Already overflowing: zoom 1.5 -> 2.0, scrollLeft=100, canvas left=-42 width=1500 -> width=2000
    const overflow = anchoredScrollOffset(
      { left: 100, top: 40 },
      { left: -42, top: 10, width: 1500, height: 900 },
      { left: -42, top: 10, width: 2000, height: 1200 },
      { clientX: 250, clientY: 190 },
    )
    expect(overflow.left).toBeCloseTo(100 + (-42 + ((250 + 42) / 1500) * 2000 - 250), 5)
    expect(overflow.top).toBeCloseTo(40 + (10 + ((190 - 10) / 900) * 1200 - 190), 5)

    // Crossing zoom=1 (margin:auto centered at left=158 width=800 -> overflowing at left=58 width=1200)
    const crossing = anchoredScrollOffset(
      { left: 0, top: 0 },
      { left: 158, top: 108, width: 800, height: 600 },
      { left: 58, top: 8, width: 1200, height: 900 },
      { clientX: 758, clientY: 558 },
    )
    expect(crossing.left).toBeCloseTo(200, 5)
    expect(crossing.top).toBeCloseTo(125, 5)
  })
})
