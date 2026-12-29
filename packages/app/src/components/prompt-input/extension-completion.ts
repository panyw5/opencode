import { createStore } from "solid-js/store"
import {
  queryCompletions,
  type CompletionItem,
  type CompletionResult,
  type CompletionSurface,
} from "@/extensions/completion-registry"

export type TextSelection = { text: string; start: number; end: number }

export type CompletionAnchor = { left: number; top: number; bottom: number }

export type ExtensionCompletionAdapter = {
  surface: CompletionSurface
  locale(): string
  read(): TextSelection | undefined
  // Replaces [start, end) with text and syncs the surface model.
  apply(edit: { start: number; end: number; text: string }): void
  select(start: number, end: number): void
  // Viewport rect of the caret, used to anchor the menu.
  anchor(): CompletionAnchor | undefined
  // Another host menu owns the keyboard (for example the @ picker).
  blocked?(): boolean
}

export type SnippetSession = {
  stops: Array<{ start: number; end: number }>
  exit: number
  index: number
  value: string
}

const log = (message: string) => console.debug(`[ext-completion] ${message}`)

/**
 * Shifts the active stop and every later stop by an edit made inside the
 * active stop. Edits outside it end the session (returns false), because the
 * remaining stops would point at unrelated text.
 */
export function updateStops(session: SnippetSession, value: string) {
  if (session.value === value) return true
  const active = session.stops[session.index]
  if (!active) return false
  const before = session.value.slice(0, active.start)
  const after = session.value.slice(active.end)
  if (value.length < before.length + after.length || !value.startsWith(before) || !value.endsWith(after)) return false
  const delta = value.length - session.value.length
  active.end += delta
  for (const stop of session.stops.slice(session.index + 1)) {
    stop.start += delta
    stop.end += delta
  }
  session.exit += delta
  session.value = value
  return true
}

export function menuPlacement(
  anchor: CompletionAnchor,
  viewport: { left: number; top: number; right: number; bottom: number },
  width: number,
  height: number,
) {
  const margin = 4
  const gap = 4
  const below = Math.max(0, viewport.bottom - margin - anchor.bottom - gap)
  const above = Math.max(0, anchor.top - gap - viewport.top - margin)
  const down = below >= height || below >= above
  const maxHeight = Math.min(height, down ? below : above)
  return {
    left: Math.max(viewport.left + margin, Math.min(anchor.left, viewport.right - width - margin)),
    top: down ? anchor.bottom + gap : anchor.top - gap - maxHeight,
    maxHeight,
  }
}

export function createExtensionCompletion(adapter: ExtensionCompletionAdapter) {
  const [state, setState] = createStore({
    open: false,
    items: [] as CompletionItem[],
    active: 0,
    anchor: undefined as CompletionAnchor | undefined,
  })
  let result: CompletionResult | undefined
  let snapshot: TextSelection | undefined
  let snippet: SnippetSession | undefined
  let applying = false
  let sequence = 0

  const same = (a: TextSelection | undefined, b: TextSelection | undefined) =>
    !!a && !!b && a.text === b.text && a.start === b.start && a.end === b.end

  const close = () => {
    sequence++
    result = undefined
    snapshot = undefined
    if (state.open) log(`close surface=${adapter.surface}`)
    setState({ open: false, items: [], active: 0 })
  }

  const update = () => {
    if (applying) return
    const current = adapter.read()
    if (snippet && (!current || !updateStops(snippet, current.text))) {
      log(`snippet ended by outside edit surface=${adapter.surface}`)
      snippet = undefined
    }
    if (!current || current.start !== current.end || adapter.blocked?.()) {
      close()
      return
    }
    const id = ++sequence
    void queryCompletions({
      text: current.text,
      caret: current.start,
      surface: adapter.surface,
      locale: adapter.locale(),
    }).then((found) => {
      if (id !== sequence) return
      if (!found || !same(current, adapter.read()) || adapter.blocked?.()) {
        if (state.open) close()
        return
      }
      result = found.result
      snapshot = current
      const anchor = adapter.anchor()
      log(
        `open surface=${adapter.surface} provider=${found.entry.extensionID}/${found.entry.id} items=${found.result.items.length} first=${found.result.items[0]?.label}`,
      )
      setState({ open: true, items: found.result.items, active: 0, anchor })
    })
  }

  const accept = (index: number) => {
    const item = state.items[index]
    const current = adapter.read()
    const owner = result
    const base = snapshot
    close()
    if (!item || !owner || !base || !same(base, current)) {
      log(`accept skipped stale=${!same(base, current)} index=${index}`)
      return
    }
    const edit = owner.accept(item)
    if (!edit) {
      log(`accept declined key=${item.key}`)
      return
    }
    const expected = base.text.slice(0, edit.start) + edit.text + base.text.slice(edit.end)
    applying = true
    try {
      adapter.apply({ start: edit.start, end: edit.end, text: edit.text })
      const exit = edit.start + edit.text.length
      const stops = (edit.stops ?? []).map((stop) => ({ start: edit.start + stop.start, end: edit.start + stop.end }))
      const after = adapter.read()
      const first = stops[0]
      if (first && after?.text === expected) {
        snippet = { stops, exit, index: 0, value: after.text }
        adapter.select(first.start, first.end)
      } else {
        snippet = undefined
        adapter.select(exit, exit)
      }
      log(
        `accept key=${item.key} start=${edit.start} end=${edit.end} inserted=${JSON.stringify(edit.text)} stops=${stops.length} synced=${after?.text === expected}`,
      )
    } finally {
      applying = false
    }
  }

  const moveStop = (backward: boolean) => {
    if (!snippet) return false
    const current = adapter.read()
    if (!current || !updateStops(snippet, current.text)) {
      snippet = undefined
      return false
    }
    const active = snippet.stops[snippet.index]
    if (!active || current.start < active.start || current.end > active.end) {
      log(`snippet ended caret outside stop index=${snippet.index}`)
      snippet = undefined
      return false
    }
    const index = Math.max(0, snippet.index + (backward ? -1 : 1))
    close()
    if (index === snippet.stops.length) {
      adapter.select(snippet.exit, snippet.exit)
      log(`snippet exit at=${snippet.exit}`)
      snippet = undefined
      return true
    }
    const stop = snippet.stops[index]!
    snippet.index = index
    adapter.select(stop.start, stop.end)
    log(`snippet stop index=${index} start=${stop.start} end=${stop.end}`)
    return true
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return false
    // Surface keydown handlers run through Solid's document-level delegation;
    // stopping immediate propagation also keeps later document listeners
    // (dialog Escape dismissal, global keybinds) from acting on a key the
    // completion consumed.
    const consume = () => {
      event.preventDefault()
      event.stopImmediatePropagation()
      return true
    }
    const ctrlOnly = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    if (state.open) {
      const count = state.items.length
      if (ctrlOnly && (event.key === "n" || event.key === "p")) {
        setState("active", (state.active + (event.key === "n" ? 1 : count - 1)) % count)
        return consume()
      }
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          setState("active", (state.active + (event.key === "ArrowDown" ? 1 : count - 1)) % count)
          return consume()
        }
        if (event.key === "Enter" || event.key === "Tab") {
          accept(state.active)
          return consume()
        }
        if (event.key === "Escape") {
          close()
          return consume()
        }
      }
      if (["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)) close()
    }
    if (!snippet || event.ctrlKey || event.metaKey || event.altKey) return false
    if (event.key === "Tab" && moveStop(event.shiftKey)) return consume()
    if (event.key === "Escape") {
      log("snippet ended by escape")
      snippet = undefined
      return consume()
    }
    return false
  }

  return {
    state,
    update,
    close,
    accept,
    onKeyDown,
    setActive: (index: number) => setState("active", index),
    // Re-measures the caret after the surface scrolled or resized.
    reposition() {
      if (state.open) setState("anchor", adapter.anchor())
    },
    reset() {
      snippet = undefined
      close()
    },
  }
}

export type ExtensionCompletion = ReturnType<typeof createExtensionCompletion>

const MIRRORED_STYLES = [
  "boxSizing",
  "width",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderStyle",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariantLigatures",
  "fontFeatureSettings",
  "letterSpacing",
  "lineHeight",
  "tabSize",
  "textIndent",
  "textTransform",
  "wordSpacing",
  "whiteSpace",
  "wordBreak",
  "overflowWrap",
] as const

/** Viewport rect of a textarea caret, measured with an off-screen mirror. */
export function textareaCaretAnchor(box: HTMLTextAreaElement, offset: number): CompletionAnchor {
  const style = window.getComputedStyle(box)
  const rect = box.getBoundingClientRect()
  const mirror = document.createElement("div")
  for (const key of MIRRORED_STYLES) mirror.style[key] = style[key]
  Object.assign(mirror.style, {
    position: "fixed",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    visibility: "hidden",
    pointerEvents: "none",
    overflow: "hidden",
    height: "auto",
  })
  mirror.textContent = box.value.slice(0, offset)
  const mark = document.createElement("span")
  mark.textContent = "\u200b"
  mirror.append(mark)
  document.body.append(mirror)
  const caret = mark.getBoundingClientRect()
  mirror.remove()
  const line = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.4 || 20
  const top = caret.top - box.scrollTop
  return {
    left: Math.max(rect.left, Math.min(caret.left - box.scrollLeft, rect.right)),
    top: Math.max(rect.top, top),
    bottom: Math.min(rect.bottom, top + line),
  }
}

/** Viewport rect of the collapsed DOM selection inside a contenteditable. */
export function selectionCaretAnchor(editor: HTMLElement): CompletionAnchor | undefined {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return undefined
  const range = selection.getRangeAt(0).cloneRange()
  if (!editor.contains(range.startContainer)) return undefined
  range.collapse(true)
  const direct = range.getClientRects()[0] ?? range.getBoundingClientRect()
  if (direct && direct.height > 0) return { left: direct.left, top: direct.top, bottom: direct.bottom }
  // Collapsed ranges at line starts can report an empty rect; fall back to
  // the editor's first line so the menu still has a sensible anchor.
  const style = window.getComputedStyle(editor)
  const rect = editor.getBoundingClientRect()
  const line = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.4 || 20
  const top = rect.top + (Number.parseFloat(style.paddingTop) || 0)
  return { left: rect.left + (Number.parseFloat(style.paddingLeft) || 0), top, bottom: top + line }
}
