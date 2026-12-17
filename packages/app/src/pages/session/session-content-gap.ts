import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js"

export type SessionContentGap = { left: number; right: number; measured: boolean }

// Tracks the horizontal gap between the session panel edges and the centered
// content column. Elements that *are* the column (every constrained timeline
// row frame, plus the composer column which is present on every session
// route) carry data-session-content-column; layout-only rows such as the
// full-bleed TurnGap spacer are unmarked, so they can never be mistaken for
// the column when the virtualizer makes them the first DOM element.
//
// The user-message rail, the floating status pill, and the bottom-right
// floating actions use this to size themselves against the space that is
// actually free instead of assuming a fixed margin.
export function createSessionContentGap(
  host: Accessor<HTMLElement | undefined>,
  selector = "[data-session-content-column]",
) {
  const [gap, setGap] = createSignal<SessionContentGap>({ left: 0, right: 0, measured: false })
  let row: HTMLElement | undefined
  let frame: number | undefined
  let disposed = false

  const scheduleMeasure = () => {
    if (disposed) return
    if (typeof requestAnimationFrame !== "function") {
      measure()
      return
    }
    if (frame !== undefined) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      measure()
    })
  }

  const cancelScheduled = () => {
    if (frame === undefined) return
    cancelAnimationFrame(frame)
    frame = undefined
  }

  const releaseRow = () => {
    if (row) rowObserver.unobserve(row)
    row = undefined
  }

  const rowObserver = new ResizeObserver(() => scheduleMeasure())
  const hostObserver = new ResizeObserver(() => scheduleMeasure())
  const virtualContentSelector = "[data-timeline-virtual-content]"
  const mutations = new MutationObserver((records) => {
    // Streaming edits inside a column leave its position alone. ResizeObserver
    // still reports geometry changes, and replacing the column schedules a scan.
    if (frame !== undefined) return
    if (
      row?.isConnected &&
      records.every(({ target }) => {
        if (!(target instanceof Element)) return false
        if (target.closest(selector)) return true
        // When tracking a stable non-virtual column (e.g. composer), virtualized
        // row mounts/unmounts during scroll cannot move or remove the tracked column.
        return !row?.closest(virtualContentSelector) && !!target.closest(virtualContentSelector)
      })
    ) {
      return
    }
    scheduleMeasure()
  })

  function measure() {
    if (disposed) return
    const el = host()
    if (!el || !el.isConnected) return
    // Reading a descendant of a content-visibility:hidden timeline forces
    // layout of the whole background conversation, including large formulas.
    const hidden = '[data-slot="timeline-keepalive-slot"][data-slot-active="false"]'
    if (row?.closest(hidden)) releaseRow()
    const box = el.getBoundingClientRect()
    if (box.width === 0) return
    let rect = row?.isConnected ? row.getBoundingClientRect() : undefined
    // Virtualized scrolling constantly swaps which row is first in the DOM, so
    // prefer a stable non-virtualized column (such as the composer column) first,
    // and only fall back to virtualized timeline rows if none exists.
    if (!rect?.width) {
      releaseRow()
      const candidates = Array.from(el.querySelectorAll<HTMLElement>(selector))
      const ordered = [
        ...candidates.filter((c) => !c.closest(virtualContentSelector)),
        ...candidates.filter((c) => !!c.closest(virtualContentSelector)),
      ]
      for (const candidate of ordered) {
        if (candidate.closest(hidden)) continue
        rect = candidate.getBoundingClientRect()
        if (!rect.width) continue
        row = candidate
        rowObserver.observe(row)
        break
      }
    }
    if (!row || !rect) {
      setGap((prev) => (prev.measured ? { left: 0, right: 0, measured: false } : prev))
      return
    }
    const left = Math.max(0, rect.left - box.left)
    const right = Math.max(0, box.right - rect.right)
    setGap((prev) => {
      if (prev.measured && prev.left === left && prev.right === right) return prev
      console.debug(`[session-content-gap] left=${String(Math.round(left))} right=${String(Math.round(right))}`)
      return { left, right, measured: true }
    })
  }

  createEffect(() => {
    const el = host()
    if (!el) return
    hostObserver.observe(el)
    mutations.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-timeline-active"],
    })
    scheduleMeasure()
    onCleanup(() => {
      cancelScheduled()
      hostObserver.unobserve(el)
      mutations.disconnect()
      releaseRow()
    })
  })

  onCleanup(() => {
    disposed = true
    cancelScheduled()
    hostObserver.disconnect()
    rowObserver.disconnect()
    mutations.disconnect()
    row = undefined
  })

  return gap
}
