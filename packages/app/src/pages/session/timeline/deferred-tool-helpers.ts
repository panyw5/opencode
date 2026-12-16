import type { Part } from "@opencode-ai/sdk/v2"

export type ToolHydrationKind = "user" | "group" | "viewport"

/**
 * Which tool parts have been hydrated past the skeleton placeholder.
 * - "user": opened by interaction (pointer/keyboard/reactive) — kept forever
 *   so a scroll-away can never revert a card the user touched.
 * - "group": the user expanded the enclosing tool group — kept while the group
 *   stays open, so its detail rows mount as real cards without a skeleton frame.
 * - "viewport": hydrated because the card approached the viewport — released
 *   on unmount so remounts start from the cheap placeholder again.
 */
const hydrationKind = new Map<string, ToolHydrationKind>()
const hydrationRank: Record<ToolHydrationKind, number> = { viewport: 0, group: 1, user: 2 }

export function toolHydrationKey(sessionID: string, partID: string) {
  return `${sessionID}\n${partID}`
}

export function isToolPartHydrated(key: string) {
  return hydrationKind.has(key)
}

export function markToolPartHydrated(key: string, kind: ToolHydrationKind) {
  const current = hydrationKind.get(key)
  if (current && hydrationRank[current] >= hydrationRank[kind]) return
  hydrationKind.set(key, kind)
}

/** Drop a mark only when it is still exactly `kind`; stronger marks stay. */
export function releaseToolPartHydration(key: string, kind: ToolHydrationKind = "viewport") {
  if (hydrationKind.get(key) === kind) hydrationKind.delete(key)
}

export function clearToolPartHydration(sessionID?: string) {
  if (!sessionID) {
    hydrationKind.clear()
    return
  }
  const prefix = `${sessionID}\n`
  for (const key of [...hydrationKind.keys()]) {
    if (key.startsWith(prefix)) hydrationKind.delete(key)
  }
}

/** Collapsed completed tools can use a same-height shell; live/default-open tools need the real component. */
export function shouldDeferToolPart(part: Part, defaultOpen?: boolean) {
  if (part.type !== "tool") return false
  // A presented artifact has a stable media card geometry. Never replace it
  // with the generic 50px tool placeholder while it approaches the viewport.
  if (part.tool === "present_file" || part.tool === "present_diagram" || part.tool === "present_task") return false
  // Consultation cards have attachments and recovery notices, not a fixed
  // collapsed-tool height. Remount the real card instead of a 50px skeleton.
  if (part.tool === "gpt_pro_consult") return false
  if (defaultOpen) return false
  const status = part.state.status
  if (status === "pending" || status === "running") return false
  return true
}

// --- Viewport-driven hydration -------------------------------------------------
// Shared IntersectionObservers hydrate placeholders as they approach the
// viewport; per-instance observers would multiply connection overhead in
// tool-dense timelines.
// - `nearObserver` (300px margin) queues cards slightly before they scroll in.
// - `visibleObserver` (no margin) tracks cards that are on screen right now, so
//   they go first and are never starved by scroll activity.

let nearObserver: IntersectionObserver | undefined
let visibleObserver: IntersectionObserver | undefined
const viewportCallbacks = new Map<Element, () => void>()
const viewportHydrationQueue = new Set<Element>()
const visibleElements = new Set<Element>()
let viewportHydrationFrame: number | undefined
let viewportHydrationBlockedUntil = 0
/** Synchronous render budget per frame when the timeline is not scrolling. */
const HYDRATION_FRAME_BUDGET_MS = 6

/** Restore only visible cached cards before paint; offscreen tools stay deferred. */
export function hydrateCachedViewportTools(root: HTMLElement) {
  const box = root.getBoundingClientRect()
  const visible: Array<{ element: Element; hydrate: () => void }> = []
  for (const element of root.querySelectorAll<HTMLElement>('[data-slot="deferred-tool-part"]')) {
    const hydrate = viewportCallbacks.get(element)
    if (!hydrate) continue
    const rect = element.getBoundingClientRect()
    if (rect.bottom <= box.top || rect.top >= box.bottom) continue
    visible.push({ element, hydrate })
  }
  // Hydrating a card changes layout. Finish all viewport reads first.
  for (const item of visible) {
    viewportHydrationQueue.delete(item.element)
    item.hydrate()
  }
  return visible.length
}

/** Keep expensive offscreen-margin hydration out of active wheel/touch frames. */
export function markToolHydrationScrollActivity(now = performance.now()) {
  viewportHydrationBlockedUntil = Math.max(viewportHydrationBlockedUntil, now + 160)
}

function nextQueuedElement(visibleOnly: boolean) {
  for (const element of viewportHydrationQueue) {
    if (visibleElements.has(element)) return element
  }
  if (visibleOnly) return
  return viewportHydrationQueue.values().next().value as Element | undefined
}

function hydrateQueued(element: Element) {
  viewportHydrationQueue.delete(element)
  viewportCallbacks.get(element)?.()
}

function scheduleViewportHydration() {
  if (viewportHydrationFrame !== undefined || viewportHydrationQueue.size === 0) return
  viewportHydrationFrame = requestAnimationFrame(() => {
    viewportHydrationFrame = undefined
    const started = performance.now()
    if (started < viewportHydrationBlockedUntil) {
      // Scrolling (including trackpad momentum tails, which keep extending the
      // block): hydrate at most one on-screen card per frame instead of leaving
      // visible skeletons until the gesture fully stops.
      const element = nextQueuedElement(true)
      if (element) hydrateQueued(element)
      scheduleViewportHydration()
      return
    }
    // Idle: drain on-screen cards first, then margin cards, within a frame budget.
    while (performance.now() - started < HYDRATION_FRAME_BUDGET_MS) {
      const element = nextQueuedElement(false)
      if (!element) break
      hydrateQueued(element)
    }
    scheduleViewportHydration()
  })
}

function viewportHydrationObservers() {
  if (!visibleObserver) {
    // Created first so its entries are delivered before the near observer's,
    // which lets the near callback already see current visibility.
    visibleObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visibleElements.add(entry.target)
        else visibleElements.delete(entry.target)
      }
    })
  }
  if (!nearObserver) {
    nearObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          if (!viewportCallbacks.has(entry.target)) continue
          viewportHydrationQueue.add(entry.target)
        }
        scheduleViewportHydration()
      },
      // Start hydrating slightly before the card scrolls into view so the
      // swap (same box height) is finished by the time it is visible.
      { rootMargin: "300px" },
    )
  }
  return [visibleObserver, nearObserver] as const
}

export function observeToolPartViewport(element: Element, onVisible: () => void) {
  const observers = viewportHydrationObservers()
  viewportCallbacks.set(element, onVisible)
  for (const observer of observers) observer.observe(element)
  return () => {
    viewportHydrationQueue.delete(element)
    visibleElements.delete(element)
    viewportCallbacks.delete(element)
    for (const observer of observers) observer.unobserve(element)
  }
}
