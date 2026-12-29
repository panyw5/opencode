import { workspaceKey } from "./helpers"

export const PROJECT_ACCENT_COLORS = ["pink", "mint", "orange", "purple", "cyan", "lime"] as const
export type ProjectAccentColor = (typeof PROJECT_ACCENT_COLORS)[number] | "default"

export const projectColorKey = (color?: string): ProjectAccentColor => {
  if (color && (PROJECT_ACCENT_COLORS as readonly string[]).includes(color)) {
    return color as ProjectAccentColor
  }
  return "default"
}

export const projectSelected = (current: string | undefined, worktree: string, _sandboxes?: string[]) => {
  const key = workspaceKey(current ?? "")
  if (!key) return false
  return workspaceKey(worktree) === key
}

export type SessionRouteTarget = {
  ready: boolean
  onSessionRoute: boolean
  onConfigRoute: boolean
  /** True on /:dir or /:dir/session while ProjectIndexRoute redirects to a session/draft. */
  pendingProjectIndex: boolean
  projectRoot?: string
  directory?: string
  sessionID?: string
  draftID?: string
  /** Draft ID promoted directly into this sessionID (same conversation, not a user switch). */
  promotedFromDraftID?: string
}

export type SessionSwitchEvent = {
  seq: number
  projectRoot: string
  directory: string
  sessionID?: string
  draftID?: string
  sessionKey: string
  draft: boolean
}

export type SessionSwitchTrackerState = {
  initialized: boolean
  lastSessionKey?: string
  seq: number
}

export const createSessionSwitchTrackerState = (): SessionSwitchTrackerState => ({
  initialized: false,
  lastSessionKey: undefined,
  seq: 0,
})

export function stepSessionSwitchTracker(
  state: SessionSwitchTrackerState,
  target: SessionRouteTarget,
): { state: SessionSwitchTrackerState; event?: SessionSwitchEvent } {
  const isSession = !target.onConfigRoute && target.onSessionRoute && !!target.sessionID
  const isDraft = !target.onConfigRoute && target.onSessionRoute && !target.sessionID && !!target.draftID
  const sessionKey = isSession ? `session:${target.sessionID}` : isDraft ? `draft:${target.draftID}` : undefined

  if (!state.initialized) {
    if (!target.ready) return { state }
    if (target.pendingProjectIndex) return { state }
    if (sessionKey && !target.projectRoot) return { state }
    return {
      state: {
        initialized: true,
        lastSessionKey: sessionKey,
        seq: state.seq,
      },
    }
  }

  if (!sessionKey) {
    if (target.onConfigRoute || target.pendingProjectIndex) return { state }
    if (state.lastSessionKey === undefined) return { state }
    return {
      state: {
        ...state,
        lastSessionKey: undefined,
      },
    }
  }

  if (!target.projectRoot) return { state }
  if (sessionKey === state.lastSessionKey) return { state }

  if (isSession && target.promotedFromDraftID && state.lastSessionKey === `draft:${target.promotedFromDraftID}`) {
    return {
      state: {
        ...state,
        lastSessionKey: sessionKey,
      },
    }
  }

  const seq = state.seq + 1
  return {
    state: {
      initialized: true,
      lastSessionKey: sessionKey,
      seq,
    },
    event: {
      seq,
      projectRoot: target.projectRoot,
      directory: target.directory || target.projectRoot,
      sessionID: isSession ? target.sessionID : undefined,
      draftID: isDraft ? target.draftID : undefined,
      sessionKey,
      draft: isDraft,
    },
  }
}

export type RectLike = {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

export type ProjectCuePosition = {
  visible: boolean
  left: number
  top: number
  maxWidth: number
}

export function computeProjectCuePosition(input: {
  anchor: RectLike
  scrollContainer?: RectLike
  capsuleWidth: number
  capsuleHeight: number
  viewportWidth: number
  viewportHeight: number
  gap?: number
  margin?: number
}): ProjectCuePosition {
  const gap = input.gap ?? 12
  const margin = input.margin ?? 10
  const { anchor, scrollContainer, capsuleHeight, viewportWidth, viewportHeight } = input

  if (anchor.width <= 0 || anchor.height <= 0) {
    return { visible: false, left: margin, top: margin, maxWidth: 0 }
  }
  if (anchor.right <= 0 || anchor.left >= viewportWidth || anchor.bottom <= 0 || anchor.top >= viewportHeight) {
    return { visible: false, left: margin, top: margin, maxWidth: 0 }
  }
  if (scrollContainer && (anchor.bottom < scrollContainer.top + 4 || anchor.top > scrollContainer.bottom - 4)) {
    return { visible: false, left: margin, top: margin, maxWidth: 0 }
  }

  const preferredLeft = anchor.right + gap
  const availableRight = Math.max(120, viewportWidth - preferredLeft - margin)
  const maxWidth = Math.min(288, availableRight)
  const effectiveWidth = Math.min(Math.max(input.capsuleWidth, 0), maxWidth)
  const left = Math.min(Math.max(margin, preferredLeft), Math.max(margin, viewportWidth - effectiveWidth - margin))

  const halfHeight = Math.max(capsuleHeight, 30) / 2
  const centerY = anchor.top + anchor.height / 2
  const top = Math.min(Math.max(margin + halfHeight, centerY), Math.max(margin + halfHeight, viewportHeight - margin - halfHeight))

  return { visible: true, left, top, maxWidth }
}
