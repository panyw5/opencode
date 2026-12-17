import { expect, mock, test } from "bun:test"
import { captureQuestionFlipSource, playPendingQuestionFlip } from "./session-question-flip"

test("question handoff measures and scrolls only the active timeline", () => {
  const root = document.createElement("div")
  document.body.append(root)

  function timeline(sessionID: string, active: boolean) {
    const slot = document.createElement("div")
    slot.dataset.slot = "timeline-keepalive-slot"
    slot.dataset.slotActive = String(active)
    slot.innerHTML = `<div data-component="message-timeline" data-session-id="${sessionID}">
      <div data-component="scroll-view"><div data-slot="scroll-view-viewport">
        <div data-component="tool-part-wrapper" data-tool="question" data-tool-status="completed"></div>
      </div></div></div>`
    root.append(slot)
    const viewport = slot.querySelector<HTMLElement>('[data-slot="scroll-view-viewport"]')!
    const target = viewport.firstElementChild as HTMLElement
    target.getBoundingClientRect = mock(() => new DOMRect(0, 0, 100, 100))
    const readHeight = mock(() => 1000)
    Object.defineProperties(viewport, { scrollHeight: { get: readHeight }, clientHeight: { value: 100 } })
    return { slot, viewport, target, readHeight }
  }

  try {
    const hidden = timeline("other", false)
    const active = timeline("current", true)
    active.viewport.scrollTop = 850
    captureQuestionFlipSource({ requestID: "request", sessionID: "current", source: active.target })
    expect(active.readHeight).toHaveBeenCalled()
    expect(hidden.readHeight).not.toHaveBeenCalled()

    active.slot.dataset.slotActive = "false"
    hidden.slot.dataset.slotActive = "true"
    expect(playPendingQuestionFlip({ root, viewport: hidden.viewport })).toBe(false)
    expect(hidden.target.getBoundingClientRect).not.toHaveBeenCalled()
    expect(active.target.getBoundingClientRect).toHaveBeenCalledTimes(1)

    active.slot.dataset.slotActive = "true"
    hidden.slot.dataset.slotActive = "false"
    expect(playPendingQuestionFlip({ root, viewport: active.viewport })).toBe(true)
    expect(active.viewport.scrollTop).toBe(900)
    expect(hidden.readHeight).not.toHaveBeenCalled()
    expect(hidden.target.getBoundingClientRect).not.toHaveBeenCalled()
  } finally {
    root.remove()
  }
})
