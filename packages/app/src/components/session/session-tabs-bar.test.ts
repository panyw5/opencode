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

describe("compact session switcher close button", () => {
  test("renders close buttons for both session and draft compact rows", () => {
    const matches = source.match(/data-action="compact-session-close"/g) ?? []
    expect(matches.length).toBe(2)
    expect(source).toContain("close(tab)")
    expect(source).toContain("closeDraft(draft)")
  })

  test("places close buttons outside DropdownMenu.Item so closing does not trigger tab selection", () => {
    const firstRow = source.indexOf('data-slot="compact-session-row"')
    const firstItemEnd = source.indexOf("</DropdownMenu.Item>", firstRow)
    const firstClose = source.indexOf('data-action="compact-session-close"', firstRow)
    expect(firstRow).toBeGreaterThan(-1)
    expect(firstItemEnd).toBeGreaterThan(firstRow)
    expect(firstClose).toBeGreaterThan(firstItemEnd)
  })
})

describe("session tab permission capsule isolation from hover info card", () => {
  test("renders SessionTabPermissionCapsule outside Popover so portal events cannot bubble into the info card trigger", () => {
    const groupStart = source.indexOf("function SessionTabGroup(")
    const sessionTabStart = source.indexOf("function SessionTab(", groupStart)
    const groupBlock = source.slice(groupStart, sessionTabStart)
    const popoverClose = groupBlock.indexOf("</Popover>")
    const capsuleMount = groupBlock.indexOf("<SessionTabPermissionCapsule")
    expect(popoverClose).toBeGreaterThan(-1)
    expect(capsuleMount).toBeGreaterThan(popoverClose)

    const sessionTabEnd = source.indexOf("function DialogEditSessionTitle(", sessionTabStart)
    const sessionTabBlock = source.slice(sessionTabStart, sessionTabEnd)
    expect(sessionTabBlock).not.toContain("<SessionTabPermissionCapsule")
  })

  test("only opens the tab info card from direct tab hover and ignores trigger click/focus opens", () => {
    const groupStart = source.indexOf("function SessionTabGroup(")
    const triggerStart = source.indexOf("const trigger = () =>", groupStart)
    const triggerEnd = source.indexOf("onCleanup(", triggerStart)
    const triggerBlock = source.slice(triggerStart, triggerEnd)
    expect(triggerBlock).toContain("onMouseEnter={hoverOpen}")
    expect(triggerBlock).toContain("onMouseLeave={close}")
    expect(triggerBlock).not.toContain("onFocusIn=")
    expect(triggerBlock).not.toContain("onFocusOut=")
    expect(source).toContain("info card trigger toggle ignored")
  })
})
