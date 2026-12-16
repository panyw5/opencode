import { createEffect, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { BrowserPanel } from "@/pages/session/browser-panel"
import { browserDockBounds } from "@/browser/dock"
import type { BrowserBounds } from "@/browser/types"

export function BrowserDock(props: { opened: boolean }) {
  // The JSX prop getter can create a computation, so read it under the component owner.
  const opened = createMemo(() => props.opened)
  const [state, setState] = createStore({ bounds: undefined as BrowserBounds | undefined })
  let anchor: Element | null = null
  let frame: number | undefined
  const resize = new ResizeObserver(() => sync())
  const sync = () => {
    if (!opened()) return
    const next = document.querySelector("[data-browser-dock-anchor]")
    if (next !== anchor) {
      resize.disconnect()
      anchor = next
      if (anchor) resize.observe(anchor)
      console.debug(`[browser-dock] anchor=${anchor ? "attached" : "handoff"} retained=${!!state.bounds}`)
    }
    const bounds = browserDockBounds(state.bounds, anchor)
    if (bounds) setState("bounds", bounds)
  }
  const schedule = () => {
    if (frame !== undefined) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      sync()
    })
  }
  createEffect(() => {
    console.debug(`[browser-dock] opened=${opened()}`)
    if (!opened()) setState("bounds", undefined)
    schedule()
  })
  onMount(() => {
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style"],
    })
    window.addEventListener("resize", schedule)
    window.addEventListener("scroll", schedule, true)
    schedule()
    onCleanup(() => {
      observer.disconnect()
      window.removeEventListener("resize", schedule)
      window.removeEventListener("scroll", schedule, true)
    })
  })
  onCleanup(() => {
    resize.disconnect()
    if (frame !== undefined) cancelAnimationFrame(frame)
    console.debug("[browser-dock] disposed")
  })

  return (
    <Portal>
      <div
        data-component="browser-dock"
        class="fixed z-20"
        classList={{ hidden: !opened() || !state.bounds }}
        style={{
          left: `${state.bounds?.x ?? 0}px`,
          top: `${state.bounds?.y ?? 0}px`,
          width: `${state.bounds?.width ?? 0}px`,
          height: `${state.bounds?.height ?? 0}px`,
        }}
      >
        <BrowserPanel opened={opened() && !!state.bounds} />
      </div>
    </Portal>
  )
}
