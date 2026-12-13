export type SessionRenderPhase =
  | "unresolved"
  | "fetching"
  | "cached-visible"
  | "content-visible"
  | "reconciling"
  | "settling"
  | "interactive"

export type SessionRenderOverlayStatus = "showing" | "hiding" | "hidden"
export type SessionViewStatus = "cold" | "cached" | "mounted"

export type SessionRenderState = {
  sessionID?: string
  sessionKey?: string
  generation: number
  phase: SessionRenderPhase
  overlay: SessionRenderOverlayStatus
  hasContent: boolean
}

export type SessionRenderEvent = (
  | {
      type: "session-change"
      sessionID?: string
      sessionKey?: string
      cached: boolean
      optimistic?: boolean
      view?: SessionViewStatus
    }
  | { type: "viewport-bound"; sessionID: string; optimistic?: boolean }
  | { type: "keepalive-resume"; sessionID: string; sessionKey: string }
  | { type: "messages-invalidated"; sessionID: string }
  | { type: "messages-ready"; sessionID: string }
  | { type: "content-ready"; sessionID: string }
  | { type: "warm-ready"; sessionID: string; sessionKey?: string }
  | { type: "settled"; sessionID: string }
  | { type: "deadline"; sessionID: string }
  | { type: "overlay-hidden"; sessionID: string }
) & { generation?: number }

export const initialSessionRenderState: SessionRenderState = {
  generation: 0,
  phase: "unresolved",
  overlay: "hidden",
  hasContent: false,
}

export function sessionContentVisible(state: SessionRenderState) {
  return state.hasContent && state.phase !== "unresolved" && state.phase !== "fetching"
}

export function reduceSessionRenderState(state: SessionRenderState, event: SessionRenderEvent): SessionRenderState {
  if (event.type === "session-change") {
    if (!event.sessionID) {
      return {
        sessionID: undefined,
        sessionKey: undefined,
        generation: state.generation + 1,
        phase: "unresolved",
        overlay: "hidden",
        hasContent: false,
      }
    }
    const hasContent = event.cached || event.optimistic === true
    if (event.view === "mounted" && event.cached) {
      return {
        sessionID: event.sessionID,
        sessionKey: event.sessionKey ?? event.sessionID,
        generation: state.generation + 1,
        phase: "interactive",
        overlay: "hidden",
        hasContent: true,
      }
    }
    return {
      sessionID: event.sessionID,
      sessionKey: event.sessionKey ?? event.sessionID,
      generation: state.generation + 1,
      phase: hasContent ? "cached-visible" : "fetching",
      // A visited tab can rebuild from cached rows without covering the page.
      overlay: event.optimistic || (event.view === "cached" && event.cached) ? "hidden" : "showing",
      hasContent,
    }
  }

  if (state.sessionID !== event.sessionID) return state
  const keyedWarm = event.type === "warm-ready" && event.sessionKey !== undefined
  if (keyedWarm && event.sessionKey !== state.sessionKey) return state
  if (!keyedWarm && event.generation !== undefined && state.generation !== event.generation) return state
  if (event.type === "keepalive-resume") {
    if (event.sessionKey !== state.sessionKey || !state.hasContent) return state
    if (state.phase === "interactive" && state.overlay === "hidden") return state
    return { ...state, generation: state.generation + 1, phase: "interactive", overlay: "hidden" }
  }

  if (event.type === "messages-invalidated")
    return { ...state, generation: state.generation + 1, phase: "fetching", overlay: "showing", hasContent: false }
  if (event.type === "viewport-bound")
    return {
      ...state,
      generation: state.generation + 1,
      phase: "settling",
      overlay:
        event.optimistic || (state.phase === "cached-visible" && state.overlay === "hidden") ? "hidden" : "showing",
    }
  if (event.type === "warm-ready") {
    if (state.phase === "interactive" && state.overlay === "hidden" && state.hasContent) return state
    return { ...state, phase: "interactive", overlay: "hidden", hasContent: true }
  }

  if (event.type === "messages-ready") {
    if (state.hasContent && state.overlay === "hidden") return state
    return {
      ...state,
      phase: state.phase === "cached-visible" ? "reconciling" : "content-visible",
      overlay: state.overlay,
      hasContent: true,
    }
  }
  if (event.type === "content-ready") {
    if (state.phase === "interactive" && state.overlay === "hidden") return state
    return {
      ...state,
      phase: state.phase === "cached-visible" ? "reconciling" : "settling",
      overlay: state.overlay,
      hasContent: true,
    }
  }
  if (event.type === "settled")
    return {
      ...state,
      phase: "interactive",
      overlay: state.overlay === "showing" ? "hiding" : state.overlay,
      hasContent: true,
    }
  if (event.type === "deadline") {
    if (!state.hasContent) return state
    const phase = state.phase === "fetching" ? "content-visible" : state.phase
    if (phase === state.phase && state.overlay === "hidden") return state
    return { ...state, phase, overlay: "hidden" }
  }
  if (event.type === "overlay-hidden") return { ...state, overlay: "hidden" }
  return state
}
