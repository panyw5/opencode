import { createEffect, on, onCleanup, onMount } from "solid-js"
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  LanguageDescription,
  syntaxHighlighting,
} from "@codemirror/language"
import { languages } from "@codemirror/language-data"
import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search"
import { Annotation, Compartment, EditorState, type Extension } from "@codemirror/state"
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view"
import { tags } from "@lezer/highlight"
import { getFilename } from "@opencode-ai/core/util/path"
import { fileLineSeparator } from "./file-edit-model"

export type FileEditorHandle = {
  /** 1-based line at the top of the viewport. */
  topLine(): number
  scrollToLine(line: number): void
  /** Selects lines `start`..`end` (1-based, inclusive) and centers them. */
  selectLines(start: number, end: number): void
  /** Replaces the whole text as one undoable user edit (reported through `onChange`). */
  replaceAll(text: string): void
  /** Current text, joined with the file's line separator. */
  text(): string
  openSearch(): void
  focus(): void
}

/** Marks host-driven document replacements so they are not reported as user edits. */
const external = Annotation.define<boolean>()

const theme = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--text-base)",
    backgroundColor: "transparent",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-family-mono)",
    fontFeatureSettings: "var(--font-family-mono--font-feature-settings)",
    overflow: "auto",
  },
  ".cm-content": { padding: "12px 0 96px", caretColor: "var(--text-strong)" },
  ".cm-line": { padding: "0 16px 0 8px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text-strong)", borderLeftWidth: "1.5px" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--text-interactive-base) 24%, transparent) !important",
  },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--surface-base) 70%, transparent)" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--text-weaker, var(--text-weak))",
    border: "none",
    paddingLeft: "6px",
  },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text-base)" },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "32px", padding: "0 6px 0 4px" },
  ".cm-foldGutter .cm-gutterElement": { color: "var(--icon-weak-base, var(--text-weak))" },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "color-mix(in srgb, var(--text-interactive-base) 18%, transparent)",
    outline: "none",
  },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--icon-warning-base) 22%, transparent)" },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--icon-warning-base) 30%, transparent)",
    outline: "1px solid color-mix(in srgb, var(--icon-warning-base) 60%, transparent)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--icon-warning-base) 55%, transparent)",
  },
  ".cm-panels": {
    backgroundColor: "var(--background-stronger, var(--background-base))",
    color: "var(--text-base)",
    borderColor: "var(--border-weak-base)",
  },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border-weak-base)" },
  ".cm-panel.cm-search": { padding: "6px 10px", fontFamily: "var(--font-family-sans)", fontSize: "12px" },
  ".cm-panel.cm-search input, .cm-panel.cm-search button": { fontSize: "12px" },
  ".cm-textfield": {
    border: "1px solid var(--border-weak-base)",
    borderRadius: "6px",
    backgroundColor: "var(--background-base)",
    color: "var(--text-base)",
    padding: "2px 6px",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--surface-base)",
    border: "1px solid var(--border-weak-base)",
    borderRadius: "6px",
    color: "var(--text-base)",
  },
  ".cm-tooltip": {
    border: "1px solid var(--border-weak-base)",
    backgroundColor: "var(--background-base)",
    color: "var(--text-base)",
  },
})

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.operatorKeyword], color: "var(--syntax-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.character], color: "var(--syntax-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--syntax-primitive)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--syntax-comment)" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "var(--syntax-type)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--syntax-object)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--syntax-property)" },
  { tag: [tags.variableName, tags.labelName], color: "var(--syntax-variable)" },
  { tag: [tags.constant(tags.variableName), tags.standard(tags.variableName)], color: "var(--syntax-constant)" },
  { tag: [tags.operator, tags.derefOperator], color: "var(--syntax-operator)" },
  { tag: [tags.punctuation, tags.bracket, tags.separator], color: "var(--syntax-punctuation)" },
  { tag: [tags.regexp, tags.escape], color: "var(--syntax-regexp)" },
  { tag: tags.tagName, color: "var(--syntax-keyword)" },
  { tag: tags.invalid, color: "var(--syntax-critical)" },
  // Markdown
  { tag: tags.heading1, color: "var(--text-strong)", fontWeight: "700", fontSize: "1.2em" },
  { tag: tags.heading2, color: "var(--text-strong)", fontWeight: "700", fontSize: "1.1em" },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6], color: "var(--text-strong)", fontWeight: "650" },
  { tag: tags.strong, color: "var(--text-strong)", fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: [tags.link, tags.url], color: "var(--text-interactive-base)" },
  { tag: tags.monospace, color: "var(--markdown-code, var(--syntax-string))" },
  { tag: tags.quote, color: "var(--text-weak)" },
  // List marks, heading marks, emphasis marks and fences.
  { tag: [tags.processingInstruction, tags.contentSeparator, tags.meta], color: "var(--syntax-keyword)" },
])

function isMarkdown(name: string) {
  return /\.(md|markdown|mdx)$/i.test(name)
}

async function loadLanguage(path: string): Promise<Extension | undefined> {
  const name = getFilename(path)
  if (isMarkdown(name)) return markdown({ base: markdownLanguage, codeLanguages: languages })
  const description = LanguageDescription.matchFilename(languages, name)
  if (!description) return undefined
  return description.load()
}

/**
 * CodeMirror 6 editor for a file tab. The host owns the text: `value` seeds the document and a bump
 * of `revision` replaces it (an external reload); every edit reports through `onChange`.
 */
export function FileEditor(props: {
  path: string
  value: string
  revision: number
  wrap: boolean
  fontSize: number
  lineHeight: number
  initialLine?: number
  onChange: (text: string) => void
  onSave: () => void
  onReady?: (handle: FileEditorHandle | null) => void
}) {
  let host: HTMLDivElement | undefined
  let view: EditorView | undefined
  const language = new Compartment()
  const wrapping = new Compartment()
  const separator = new Compartment()
  const metrics = new Compartment()
  const metricsFor = (fontSize: number, lineHeight: number) =>
    EditorView.theme({ "&": { fontSize: `${fontSize}px` }, ".cm-scroller": { lineHeight: String(lineHeight) } })
  const separatorFor = (text: string) => {
    const value = fileLineSeparator(text)
    return value ? EditorState.lineSeparator.of(value) : []
  }

  const scrollToLine = (line: number) => {
    if (!view) return
    const target = Math.max(1, Math.min(line, view.state.doc.lines))
    const pos = view.state.doc.line(target).from
    view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "start" }) })
    console.debug(`[file-editor] scroll-to-line line=${target} path=${props.path}`)
  }

  const topLine = () => {
    if (!view) return 1
    const rect = view.scrollDOM.getBoundingClientRect()
    const block = view.lineBlockAtHeight(rect.top - view.documentTop + 1)
    return view.state.doc.lineAt(block.from).number
  }

  onMount(() => {
    if (!host) return
    const started = performance.now()
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: props.value,
        extensions: [
          separator.of(separatorFor(props.value)),
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          foldGutter(),
          drawSelection(),
          dropCursor(),
          EditorState.allowMultipleSelections.of(true),
          indentOnInput(),
          syntaxHighlighting(highlight, { fallback: true }),
          bracketMatching(),
          rectangularSelection(),
          crosshairCursor(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search({ top: true }),
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                props.onSave()
                return true
              },
            },
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...foldKeymap,
            indentWithTab,
          ]),
          theme,
          metrics.of(metricsFor(props.fontSize, props.lineHeight)),
          language.of([]),
          wrapping.of(props.wrap ? EditorView.lineWrapping : []),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return
            // Host-driven replacements are tagged so they do not echo back as user edits.
            if (update.transactions.every((tr) => tr.annotation(external))) return
            // sliceDoc joins lines with the configured separator, so a CRLF file stays CRLF.
            props.onChange(update.state.sliceDoc())
          }),
        ],
      }),
    })
    console.debug(
      `[file-editor] mounted path=${props.path} lines=${view.state.doc.lines} crlf=${!!fileLineSeparator(props.value)} ms=${(performance.now() - started).toFixed(1)}`,
    )
    const path = props.path
    void loadLanguage(path).then(
      (extension) => {
        if (!view || path !== props.path) return
        console.debug(`[file-editor] language path=${path} found=${!!extension}`)
        if (extension) view.dispatch({ effects: language.reconfigure(extension) })
      },
      (error: unknown) => console.warn(`[file-editor] language load failed path=${path}`, error),
    )
    if (props.initialLine && props.initialLine > 1) {
      const line = props.initialLine
      requestAnimationFrame(() => scrollToLine(line))
    }
    props.onReady?.({
      topLine,
      scrollToLine,
      selectLines: (start, end) => {
        if (!view) return
        const doc = view.state.doc
        const from = doc.line(Math.max(1, Math.min(start, end, doc.lines))).from
        const to = doc.line(Math.max(1, Math.min(Math.max(start, end), doc.lines))).to
        view.dispatch({
          selection: { anchor: from, head: to },
          effects: EditorView.scrollIntoView(from, { y: "center" }),
        })
        console.debug(`[file-editor] select-lines start=${start} end=${end} path=${props.path}`)
      },
      replaceAll: (text) => {
        if (!view) return
        const top = topLine()
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          selection: { anchor: Math.min(view.state.selection.main.head, text.length) },
          userEvent: "input.format",
        })
        scrollToLine(top)
        console.debug(`[file-editor] replace-all chars=${text.length} top=${top} path=${props.path}`)
      },
      text: () => view?.state.sliceDoc() ?? "",
      openSearch: () => {
        if (view) openSearchPanel(view)
      },
      focus: () => view?.focus(),
    })
    requestAnimationFrame(() => view?.focus())
  })

  createEffect(
    on(
      () => props.revision,
      () => {
        if (!view) return
        const next = props.value
        if (view.state.sliceDoc() === next) return
        const top = topLine()
        const head = Math.min(view.state.selection.main.head, next.length)
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: next },
          selection: { anchor: head },
          effects: separator.reconfigure(separatorFor(next)),
          annotations: external.of(true),
        })
        scrollToLine(top)
        console.debug(`[file-editor] replaced path=${props.path} chars=${next.length} top=${top}`)
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [props.fontSize, props.lineHeight] as const,
      ([fontSize, lineHeight]) => {
        view?.dispatch({ effects: metrics.reconfigure(metricsFor(fontSize, lineHeight)) })
        console.debug(`[file-editor] metrics font-size=${fontSize} line-height=${lineHeight} path=${props.path}`)
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => props.wrap,
      (wrap) => {
        view?.dispatch({ effects: wrapping.reconfigure(wrap ? EditorView.lineWrapping : []) })
        console.debug(`[file-editor] wrap=${wrap} path=${props.path}`)
      },
      { defer: true },
    ),
  )

  onCleanup(() => {
    props.onReady?.(null)
    view?.destroy()
    view = undefined
    console.debug(`[file-editor] destroyed path=${props.path}`)
  })

  return <div ref={host} data-component="file-editor" class="h-full min-h-0" />
}
