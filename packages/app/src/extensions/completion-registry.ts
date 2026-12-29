import { createSignal } from "solid-js"

// Text surfaces that host extension completions. `prompt` is the session
// composer (contenteditable); `prompt-editor` is the expanded prompt editor
// dialog (textarea).
export type CompletionSurface = "prompt" | "prompt-editor"

export type CompletionQuery = {
  // Plain text of the surface. Pills count as their serialized content.
  text: string
  // Collapsed caret offset into `text`.
  caret: number
  surface: CompletionSurface
  // Current UI locale, e.g. "en" or "zh".
  locale: string
}

export type CompletionItem = {
  key: string
  // Primary text, rendered in a monospace font.
  label: string
  detail?: string
}

export type CompletionEdit = {
  // Range of the current text to replace.
  start: number
  end: number
  text: string
  // Tab stops as offsets relative to the start of the inserted text. The host
  // selects the first one, Tab / Shift+Tab move between them, and Tab after
  // the last one moves the caret to the end of the inserted text.
  stops?: Array<{ start: number; end: number }>
}

export type CompletionResult = {
  items: CompletionItem[]
  // Called only while text and caret still equal the query that produced
  // this result. Returning nothing cancels the insertion.
  accept(item: CompletionItem): CompletionEdit | null | undefined
}

export type CompletionMatch = (
  query: CompletionQuery,
) => CompletionResult | null | undefined | Promise<CompletionResult | null | undefined>

export type CompletionContribution = {
  id: string
  match: CompletionMatch
}

export type CompletionEntry = {
  extensionID: string
  id: string
  title: string
  match: CompletionMatch
}

const entryKey = (extensionID: string, id: string) => `${extensionID}/${id}`

// Module-level so registrations survive composer remounts. A plain signal
// over an immutable Map keeps entries unproxied.
const [entries, setEntries] = createSignal<ReadonlyMap<string, CompletionEntry>>(new Map())

// Placeholder entries from the manifest are replaced by the real provider on
// activation and restored on deactivation (restore-previous semantics, like
// extension commands).
export function registerCompletion(entry: CompletionEntry) {
  const key = entryKey(entry.extensionID, entry.id)
  const previous = entries().get(key)
  setEntries((current) => new Map(current).set(key, entry))
  console.debug(`[ext-completion] register key=${key} replacing=${!!previous}`)
  return () => {
    if (entries().get(key) !== entry) return
    setEntries((current) => {
      const next = new Map(current)
      if (previous) next.set(key, previous)
      else next.delete(key)
      return next
    })
    console.debug(`[ext-completion] unregister key=${key} restored=${!!previous}`)
  }
}

export function getCompletion(extensionID: string, id: string) {
  return entries().get(entryKey(extensionID, id))
}

export function hasCompletions() {
  return entries().size > 0
}

// Providers are asked in registration order; the first non-empty result wins.
// A throwing provider is skipped so one broken extension cannot block others.
export async function queryCompletions(query: CompletionQuery) {
  for (const entry of entries().values()) {
    const result = await Promise.resolve()
      .then(() => entry.match(query))
      .catch((error: unknown) => {
        console.warn(
          `[ext-completion] provider failed key=${entryKey(entry.extensionID, entry.id)} error=${String(error)}`,
        )
        return undefined
      })
    if (result && result.items.length > 0) return { entry, result }
  }
  return undefined
}
