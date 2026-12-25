import { onCleanup } from "solid-js"
import { createStore } from "solid-js/store"

export type CompletionModelRef = { providerID: string; modelID: string }

export type CompletionRequest = {
  text: string
  sessionID?: string
  model?: CompletionModelRef
  sessionModel?: CompletionModelRef
  avoid?: string[]
}

type ModelAutocompleteInput = {
  enabled: () => boolean
  /** Explicit model from settings, or undefined for automatic choice. */
  model: () => CompletionModelRef | undefined
  sessionModel: () => CompletionModelRef | undefined
  sessionID: () => string | undefined
  /** Changes whenever the session context changes (e.g. latest message id). */
  contextKey: () => string
  draft: () => string
  /** Composer state allows a suggestion (normal mode, no popover, caret at end, ...). */
  eligible: () => boolean
  request: (input: CompletionRequest, signal: AbortSignal) => Promise<{ text: string } | undefined>
  insert: (text: string) => void
}

const DEBOUNCE_EMPTY_MS = 400
const DEBOUNCE_TYPING_MS = 700
const MIN_DRAFT_CHARS = 2
const MAX_DRAFT_CHARS = 4000
const CACHE_LIMIT = 30

const log = (message: string, extra?: Record<string, unknown>) =>
  console.debug(`[autocomplete] ${message}${extra ? ` ${JSON.stringify(extra)}` : ""}`)

/**
 * The ghost text can be reused after typing when the user typed exactly the
 * next characters of the suggestion. Returns the remaining ghost, or undefined.
 */
export function remainingGhost(prev: { draft: string; text: string }, draft: string) {
  if (!prev.text) return undefined
  const full = prev.draft + prev.text
  if (draft.length <= prev.draft.length) return undefined
  if (!draft.startsWith(prev.draft) || !full.startsWith(draft)) return undefined
  const rest = full.slice(draft.length)
  return rest || undefined
}

/** Whether a draft is worth a model call. Empty drafts predict the next message. */
export function draftEligible(draft: string) {
  if (draft.length > MAX_DRAFT_CHARS) return false
  if (draft === "") return true
  return draft.trim().length >= MIN_DRAFT_CHARS
}

export function createModelAutocomplete(input: ModelAutocompleteInput) {
  const [state, setState] = createStore({
    text: "",
    draft: "",
    loading: false,
    /** Suggestions rejected via refresh for the current draft. */
    avoid: [] as string[],
  })
  const cache = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  let seq = 0

  const modelKey = () => {
    const model = input.model()
    if (model) return `${model.providerID}/${model.modelID}`
    const session = input.sessionModel()
    return session ? `auto:${session.providerID}/${session.modelID}` : "auto"
  }
  const cacheKey = (draft: string) => `${input.sessionID() ?? "draft"}|${input.contextKey()}|${modelKey()}|${draft}`

  const cancelPending = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (controller) {
      controller.abort()
      controller = undefined
    }
    if (state.loading) setState("loading", false)
  }

  const dismiss = (reason: string) => {
    cancelPending()
    if (!state.text && !state.avoid.length) return
    log("dismiss", { reason, length: state.text.length })
    setState({ text: "", draft: "", avoid: [] })
  }

  const run = async (force: boolean) => {
    timer = undefined
    if (!input.enabled() || !input.eligible()) {
      log("skip run", { enabled: input.enabled(), eligible: input.eligible() })
      return
    }
    const draft = input.draft()
    if (!draftEligible(draft)) return
    const key = cacheKey(draft)
    if (!force) {
      const hit = cache.get(key)
      if (hit !== undefined) {
        log("cache hit", { draftLength: draft.length, length: hit.length })
        if (hit) setState({ text: hit, draft, avoid: [] })
        return
      }
    }
    controller?.abort()
    const ctrl = new AbortController()
    controller = ctrl
    const id = ++seq
    const avoid = force ? [...state.avoid, ...(state.text ? [state.text] : [])].slice(-10) : []
    const model = input.model()
    const sessionModel = input.sessionModel()
    const sessionID = input.sessionID()
    log("request", { id, draftLength: draft.length, sessionID, model: modelKey(), avoid: avoid.length })
    setState("loading", true)
    const started = performance.now()
    try {
      const result = await input.request(
        {
          text: draft,
          ...(sessionID ? { sessionID } : {}),
          ...(model ? { model } : {}),
          ...(!model && sessionModel ? { sessionModel } : {}),
          ...(avoid.length ? { avoid } : {}),
        },
        ctrl.signal,
      )
      if (ctrl.signal.aborted || id !== seq) {
        log("stale response dropped", { id })
        return
      }
      const text = result?.text ?? ""
      const elapsed = Math.round(performance.now() - started)
      if (input.draft() !== draft || !input.eligible()) {
        log("response dropped: draft changed", { id, elapsed })
        return
      }
      cache.set(key, text)
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
      log("response", { id, elapsed, length: text.length })
      if (!text) {
        setState({ text: "", draft: "", avoid: force ? avoid : [] })
        return
      }
      setState({ text, draft, avoid: force ? avoid : [] })
    } catch (error) {
      if (ctrl.signal.aborted) return
      log("request failed", { id, error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (id === seq) {
        controller = undefined
        setState("loading", false)
      }
    }
  }

  /** Call after every composer change. */
  const schedule = (reason = "input") => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!input.enabled()) {
      dismiss("disabled")
      return
    }
    const draft = input.draft()
    const rest = remainingGhost(state, draft)
    if (rest !== undefined && input.eligible()) {
      setState({ text: rest, draft })
      return
    }
    if (state.text && state.draft === draft && input.eligible()) return
    dismiss(reason)
    if (!input.eligible() || !draftEligible(draft)) return
    timer = setTimeout(() => void run(false), draft === "" ? DEBOUNCE_EMPTY_MS : DEBOUNCE_TYPING_MS)
  }

  const refresh = () => {
    log("refresh", { length: state.text.length })
    if (timer !== undefined) clearTimeout(timer)
    void run(true)
  }

  const accept = () => {
    const text = state.text
    if (!text) return false
    log("accept", { length: text.length })
    cancelPending()
    setState({ text: "", draft: "", avoid: [] })
    input.insert(text)
    return true
  }

  /** Returns true when the key was consumed by the ghost text. */
  const handleKeyDown = (event: KeyboardEvent) => {
    if (!state.text) return false
    if (event.isComposing || event.keyCode === 229) return false
    if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault()
      return accept()
    }
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      dismiss("escape")
      return true
    }
    const modifierOnly = ["Meta", "Control", "Shift", "Alt"].includes(event.key)
    if (/^(Arrow|Home$|End$|Page)/.test(event.key) || ((event.metaKey || event.ctrlKey) && !modifierOnly)) {
      dismiss(`key:${event.key}`)
    }
    return false
  }

  onCleanup(cancelPending)

  return {
    state,
    schedule,
    refresh,
    accept,
    dismiss,
    handleKeyDown,
  }
}
