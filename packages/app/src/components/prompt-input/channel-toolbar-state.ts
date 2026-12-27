import type { ChannelOptions } from "@opencode-ai/sdk/v2/client"

export type ChannelOptionItem = { id: string; name: string }

export type ChannelModelSnapshot = {
  options: ChannelOptionItem[]
  modes: ChannelOptionItem[]
  current?: string
  currentMode?: string
}

export type ChannelTargetPlan =
  | {
      kind: "carry-promoted"
      current?: string
      currentMode?: string
      ready: true
      fetch: "reconcile-session"
    }
  | {
      kind: "warm-session"
      snapshot: ChannelOptions
      ready: true
      fetch: "reconcile-session"
    }
  | {
      kind: "warm-draft"
      snapshot: ChannelOptions
      ready: true
      fetch: "none"
    }
  | {
      kind: "cold-session"
      ready: false
      fetch: "load-session"
    }
  | {
      kind: "cold-draft"
      ready: false
      fetch: "load-draft"
    }

export function channelTargetKey(input: {
  url: string
  directory: string
  advisor?: string
  sessionID?: string
}) {
  if (!input.advisor) return ""
  return `${input.url}\n${input.directory}\n${input.advisor}\n${input.sessionID ?? "draft"}`
}

/**
 * Decide how the ACP toolbar model/mode controller transitions to a new target.
 * - Draft → promoted session (first-message flow): carries draft state synchronously
 *   with zero hide/placeholder frames and reconciles with the server in background.
 * - Existing session with its own cached snapshot: hydrates immediately and reconciles.
 * - Existing session without cache (including switching from draft to an unrelated
 *   existing session, or switching S1 → S2): clears stale state and waits for its own
 *   response so sessions never cross-contaminate.
 */
export function resolveChannelTargetPlan(input: {
  previousSessionID?: string
  sessionID?: string
  promoted?: boolean
  previousLoaded: boolean
  previousCurrent?: string
  previousCurrentMode?: string
  draftModel?: string
  draftMode?: string
  cachedSession?: ChannelOptions
  cachedDraft?: ChannelOptions
}): ChannelTargetPlan {
  if (input.sessionID) {
    if (!input.previousSessionID && input.promoted && input.previousLoaded) {
      return {
        kind: "carry-promoted",
        current: input.draftModel ?? input.previousCurrent,
        currentMode: input.draftMode ?? input.previousCurrentMode,
        ready: true,
        fetch: "reconcile-session",
      }
    }
    if (input.cachedSession) {
      return {
        kind: "warm-session",
        snapshot: input.cachedSession,
        ready: true,
        fetch: "reconcile-session",
      }
    }
    return {
      kind: "cold-session",
      ready: false,
      fetch: "load-session",
    }
  }

  if (input.cachedDraft) {
    return {
      kind: "warm-draft",
      snapshot: input.cachedDraft,
      ready: true,
      fetch: "none",
    }
  }
  return {
    kind: "cold-draft",
    ready: false,
    fetch: "load-draft",
  }
}

function sameOptionList(a: readonly ChannelOptionItem[], b: readonly ChannelOptionItem[]) {
  return a.length === b.length && a.every((item, index) => item.id === b[index]?.id && item.name === b[index]?.name)
}

/**
 * Compute minimal diff when reconciling a live session's options in the background.
 * Avoiding replacement of identical `modes`/`options` arrays prevents Select from
 * re-emitting its current value and accidentally PATCHing a busy session.
 */
export function reconcileChannelOptions(
  current: ChannelModelSnapshot,
  incoming: Pick<ChannelOptions, "models" | "modes" | "model" | "mode">,
  fallback?: { model?: string; mode?: string },
): Partial<ChannelModelSnapshot> {
  const nextModel = incoming.model ?? fallback?.model
  const nextMode = incoming.mode ?? fallback?.mode
  return {
    ...(incoming.models?.length && !sameOptionList(current.options, incoming.models)
      ? { options: incoming.models }
      : {}),
    ...(incoming.modes?.length && !sameOptionList(current.modes, incoming.modes) ? { modes: incoming.modes } : {}),
    ...(nextModel !== current.current ? { current: nextModel } : {}),
    ...(nextMode !== current.currentMode ? { currentMode: nextMode } : {}),
  }
}

export function isTargetResponseCurrent(input: {
  requestID: number
  activeRequestID: number
  targetKey: string
  activeTargetKey: string
  aborted: boolean
}) {
  return !input.aborted && input.requestID === input.activeRequestID && input.targetKey === input.activeTargetKey
}

export function isChannelToolbarReady(input: {
  targetKey: string
  readyTargetKey: string
}) {
  return !input.targetKey || input.readyTargetKey === input.targetKey
}

export function updateReadyChannelTarget(currentReadyTarget: string, target: string, ready: boolean) {
  if (ready) return target
  return currentReadyTarget === target ? "" : currentReadyTarget
}
