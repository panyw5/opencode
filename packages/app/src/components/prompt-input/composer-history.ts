import type { Prompt } from "@/context/prompt"
import {
  navigatePromptHistory,
  type PromptHistoryComment,
  type PromptHistoryEntry,
  type PromptHistoryStoredEntry,
} from "./history"
import type { PromptHistoryKind } from "./history-storage"
import { createInputUndoEntry, createInputUndoState, recordInputUndo, stepInputUndo } from "./input-undo"

export function composerHistoryKey(server: string, worktree: string | undefined, route: { id?: string; draftID?: string }) {
  return JSON.stringify([server, worktree, route.id ? "session" : "draft", route.id ?? route.draftID])
}

function page() {
  return { entries: [] as PromptHistoryStoredEntry[], nextOffset: 0, hasMore: true, loading: false }
}

function navigation() {
  return { historyIndex: -1, savedPrompt: null as PromptHistoryEntry | null }
}

function visit() {
  let undo: ReturnType<typeof createInputUndoState> | undefined
  let last = 0
  return {
    token: Symbol(),
    pages: { normal: page(), shell: page() },
    navigation: navigation(),
    resetNavigation() {
      this.navigation = navigation()
    },
    invalidatePage(mode: PromptHistoryKind) {
      this.pages[mode] = page()
    },
    resetUndo() {
      undo = undefined
      last = 0
    },
    record(prev: Prompt, prevCursor: number, next: Prompt, cursor: number, time: number) {
      const before = createInputUndoEntry(prev, prevCursor)
      // Seed from the model at the first edit, after route changes/hydration.
      undo = recordInputUndo({
        state: undo ?? createInputUndoState(before),
        prev: before,
        next: createInputUndoEntry(next, cursor),
        time,
        last,
      })
      last = time
    },
    step(direction: "undo" | "redo") {
      const next = undo && stepInputUndo(undo, direction)
      if (!next) return undefined
      undo = next.state
      last = 0
      return next.entry
    },
  }
}

export function createComposerHistory(scope: () => string, onChange?: () => void) {
  let key: string | undefined
  let current: ReturnType<typeof visit>
  return () => {
    const next = scope()
    if (key !== next) {
      if (key !== undefined) onChange?.()
      key = next
      current = visit()
    }
    return current
  }
}

export async function navigateComposerHistory(input: {
  direction: "up" | "down"
  mode: PromptHistoryKind
  visit: () => ReturnType<typeof visit> | undefined
  load: (mode: PromptHistoryKind, offset: number) => Promise<Omit<ReturnType<typeof page>, "loading">>
  prompt: () => Prompt
  comments: () => PromptHistoryComment[]
  apply: (entry: PromptHistoryEntry, cursor: "start" | "end") => void
  stale?: () => void
  failed?: () => void
}) {
  const current = input.visit()
  if (!current) return false
  const page = current.pages[input.mode]
  const nav = current.navigation
  if (input.direction === "up" && page.hasMore && nav.historyIndex === page.entries.length - 1) {
    if (page.loading) return false
    page.loading = true
    try {
      const result = await input.load(input.mode, page.nextOffset)
      if (input.visit() !== current || current.pages[input.mode] !== page) {
        input.stale?.()
        return false
      }
      page.entries = [...page.entries, ...result.entries]
      page.nextOffset = result.nextOffset
      page.hasMore = result.hasMore
    } catch {
      input.failed?.()
    } finally {
      page.loading = false
    }
    if (input.visit() !== current || current.navigation !== nav) return false
  }
  const result = navigatePromptHistory({
    direction: input.direction,
    entries: page.entries,
    historyIndex: nav.historyIndex,
    currentPrompt: input.prompt(),
    currentComments: input.comments(),
    savedPrompt: nav.savedPrompt,
  })
  if (!result.handled) return false
  current.navigation = { historyIndex: result.historyIndex, savedPrompt: result.savedPrompt }
  input.apply(result.entry, result.cursor)
  return true
}

export function nativeHistoryDirection(event: InputEvent) {
  if (event.inputType === "historyUndo") return "undo"
  if (event.inputType === "historyRedo") return "redo"
  return undefined
}

export function interceptNativeHistory(event: InputEvent, step: (direction: "undo" | "redo") => void) {
  const direction = nativeHistoryDirection(event)
  if (!direction || !event.cancelable) return
  event.preventDefault()
  step(direction)
}
