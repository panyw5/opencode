export const SESSION_SCROLL_BOTTOM_THRESHOLD = 16

export type SessionScrollState = {
  sessionKey?: string
  overflow: boolean
  bottom: boolean
}

export const INITIAL_SESSION_SCROLL_STATE: SessionScrollState = {
  sessionKey: undefined,
  overflow: false,
  bottom: true,
}

export function shouldShowJumpToLatest(input: {
  sessionID?: string
  sessionKey: string
  timelineKey?: string
  hasScroller: boolean
  emptySession: boolean
  loadingOverlay: boolean
  mobileChanges?: boolean
  scroll: SessionScrollState
  navigation: {
    sessionKey: string
    following: boolean
    hasTarget: boolean
  }
}) {
  if (!input.sessionID) return false
  if (!input.timelineKey || input.timelineKey !== input.sessionKey) return false
  if (!input.hasScroller) return false
  if (input.emptySession || input.loadingOverlay || input.mobileChanges) return false
  if (input.scroll.sessionKey !== input.sessionKey) return false
  if (!input.scroll.overflow) return false
  if (input.navigation.sessionKey !== input.sessionKey) return false
  if (!input.navigation.hasTarget || input.navigation.following) return false
  return true
}

export function physicalScrollGap(input: { scrollTop: number; scrollHeight: number; clientHeight: number }) {
  return Math.max(0, input.scrollHeight - input.clientHeight - input.scrollTop)
}

export function atPhysicalBottom(input: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  threshold?: number
}) {
  return input.clientHeight > 0 && physicalScrollGap(input) <= (input.threshold ?? SESSION_SCROLL_BOTTOM_THRESHOLD)
}

export function targetTop(input: { itemTop: number; rootTop: number; scrollTop: number; inset: number }) {
  return Math.max(0, input.itemTop - input.rootTop + input.scrollTop - input.inset)
}

export function reachableTargetTop(
  input: Parameters<typeof targetTop>[0] & { scrollHeight: number; clientHeight: number },
) {
  const max = Math.max(0, input.scrollHeight - input.clientHeight)
  return Math.min(targetTop(input), max)
}
