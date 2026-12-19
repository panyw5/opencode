import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const source = readFileSync(new URL("./session-tabs-bar.tsx", import.meta.url), "utf8")

// The busy indicator in a session tab must stay a static dot. A CSS `animate-pulse`
// here keeps the tab bar repainting on the main thread for as long as any session is
// running, which defeats the GPU-only animation work done for the rest of the UI.
const slot = source.indexOf('data-slot="session-tab-busy-dot"')

// Take the opening tag that carries the slot attribute so assertions stay local to it.
const openTag = (() => {
  const start = source.lastIndexOf("<span", slot)
  const end = source.indexOf("/>", slot)
  if (slot < 0 || start < 0 || end < 0) throw new Error("session-tab-busy-dot span not found")
  return source.slice(start, end)
})()

describe("session tab busy indicator", () => {
  test("is addressable by its data-slot anchor", () => {
    expect(slot).toBeGreaterThan(-1)
    expect(openTag).toContain('data-slot="session-tab-busy-dot"')
  })

  test("stays static while a session is busy", () => {
    expect(openTag).not.toContain("animate-pulse")
    expect(openTag).not.toContain("animate-")
    expect(openTag).not.toContain("transition-")
  })

  test("keeps the busy dot distinct from the unseen badge", () => {
    const unseen = source.indexOf('when={!busy() && unseen() > 0}')
    expect(unseen).toBeGreaterThan(-1)
    expect(unseen).toBeGreaterThan(slot)
  })
})
