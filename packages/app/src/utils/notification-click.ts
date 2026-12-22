import { decode64 } from "./base64"
import { setFindHighlights, supportsHighlightAPI } from "@opencode-ai/ui/pierre/file-find"

export const QUICK_ASSISTANT_NOTIFICATION_EVENT = "opencode:quick-assistant-notification"
export const SESSION_SEARCH_JUMP_EVENT = "opencode:session-search-jump"
export type AssistantNotificationTarget = { directory: string; session: string; message?: string; query?: string }
export type SessionSearchJump = {
  sessionID: string
  messageID?: string
  partID?: string
  query: string
  createdAt: number
}

const SEARCH_JUMP_TTL_MS = 15_000
let pendingSearchJump: SessionSearchJump | undefined

export const setPendingSearchJump = (target: SessionSearchJump) => {
  pendingSearchJump = target
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<SessionSearchJump>(SESSION_SEARCH_JUMP_EVENT, { detail: target }))
  }
}

export const peekPendingSearchJump = (sessionID: string | undefined): SessionSearchJump | undefined => {
  if (!pendingSearchJump || !sessionID) return undefined
  if (Date.now() - pendingSearchJump.createdAt > SEARCH_JUMP_TTL_MS) {
    pendingSearchJump = undefined
    return undefined
  }
  return pendingSearchJump.sessionID === sessionID ? pendingSearchJump : undefined
}

export const consumePendingSearchJump = (sessionID: string | undefined): SessionSearchJump | undefined => {
  const hit = peekPendingSearchJump(sessionID)
  if (hit) pendingSearchJump = undefined
  return hit
}

/** Pick the literal needle to highlight inside DOM text for a single- or multi-term query. */
export const primarySearchNeedle = (rawQuery: string): string => {
  const trimmed = rawQuery.trim()
  if (!trimmed) return ""
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/**
 * Find `query` (or its longest token for multi-word queries) inside `container`,
 * scroll that exact text range into the center of its scroll viewport, and highlight it.
 */
export const scrollAndHighlightQueryInElement = (container: HTMLElement, rawQuery: string): boolean => {
  const needle = primarySearchNeedle(rawQuery)
  if (!needle) return false
  const candidates = [needle, ...needle.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length)]

  for (const term of candidates) {
    const lower = term.toLowerCase()
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    const ranges: Range[] = []
    let node: Node | null
    while ((node = walker.nextNode())) {
      const value = node.nodeValue
      if (!value) continue
      const haystack = value.toLowerCase()
      let from = 0
      while (from <= haystack.length - lower.length) {
        const idx = haystack.indexOf(lower, from)
        if (idx === -1) break
        const range = document.createRange()
        range.setStart(node, idx)
        range.setEnd(node, idx + term.length)
        ranges.push(range)
        from = idx + Math.max(1, term.length)
      }
    }
    if (ranges.length === 0) continue

    const first = ranges[0]!
    const scrollParent = container.closest<HTMLElement>('[data-component="quick-assistant-viewport"], [data-scrollable]')
    const rect = first.getBoundingClientRect()
    if (scrollParent && rect.height > 0) {
      const parentRect = scrollParent.getBoundingClientRect()
      const delta = rect.top - parentRect.top - parentRect.height / 2 + rect.height / 2
      scrollParent.scrollTo({ top: Math.max(0, scrollParent.scrollTop + delta), behavior: "smooth" })
    } else if (first.startContainer.parentElement) {
      first.startContainer.parentElement.scrollIntoView({ behavior: "smooth", block: "center" })
    }
    if (supportsHighlightAPI()) {
      setFindHighlights(ranges, 0)
    }
    return true
  }
  return false
}

/** Brief, non-destructive pulse highlight when jumping to a searched message. */
export const flashMessageElement = (element: HTMLElement | null | undefined) => {
  if (!element || typeof element.animate !== "function") return
  element.animate(
    [
      { boxShadow: "0 0 0 2px var(--border-info-base, rgba(59, 130, 246, 0.7))", borderRadius: "12px" },
      { boxShadow: "0 0 0 2px var(--border-info-base, rgba(59, 130, 246, 0.7))", borderRadius: "12px", offset: 0.65 },
      { boxShadow: "0 0 0 0 transparent", borderRadius: "12px" },
    ],
    { duration: 1600, easing: "ease-out" },
  )
}

let nav: ((href: string) => void) | undefined

export const setNavigate = (fn: (href: string) => void) => {
  nav = fn
}

export const handleNotificationClick = (href?: string) => {
  window.focus()
  if (!href) return
  const match = /^\/([^/]+)\/session\/([^/?#]+)$/.exec(href)
  const directory = decode64(match?.[1])
  if (directory && match) {
    const event = new CustomEvent<AssistantNotificationTarget>(QUICK_ASSISTANT_NOTIFICATION_EVENT, {
      detail: { directory, session: match[2] },
      cancelable: true,
    })
    window.dispatchEvent(event)
    console.debug(
      `[notification-click] session=${match[2]} target=${event.defaultPrevented ? "quick-assistant" : "page"}`,
    )
    if (event.defaultPrevented) return
  }
  if (nav) return nav(href)
  console.warn("notification-click: navigate function not set, falling back to window.location.assign")
  window.location.assign(href)
}
