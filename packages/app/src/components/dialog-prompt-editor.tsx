import { useFilteredList } from "@opencode-ai/ui/hooks"
import { createEffect, createMemo, createSignal, For, type JSXElement, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Button } from "@opencode-ai/ui/button"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { Icon } from "@opencode-ai/ui/icon"
import { Markdown } from "@opencode-ai/ui/markdown"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { monoFontFamily, useSettings } from "@/context/settings"
import { usePlatform } from "@/context/platform"
import { useFile } from "@/context/file"
import { AtMenuFileLabel } from "@/components/at-menu-file-label"
import { resolveAtMenuLeft } from "@/components/at-menu-position"
import { paint } from "@/components/prompt-input/expand"
import { type AtOption } from "@/components/prompt-input/slash-popover"
import { at, mention, pair } from "@/components/dialog-prompt-editor-input"
import { indent } from "@/components/markdown-editor-indent"
import { createExtensionCompletion, textareaCaretAnchor } from "@/components/prompt-input/extension-completion"
import { ExtensionCompletionMenu } from "@/components/prompt-input/extension-completion-menu"

type DialogPromptEditorProps = {
  text: string
  placeholder: string
  save: (value: string, extension?: string) => void | Promise<void>
  title?: string
  description?: string
  before?: JSXElement
  saveOnClose?: boolean
  saveLabel?: string
  savingLabel?: string
  searchFilesAndDirectories?: (query: string) => Promise<string[]>
  onTextChange?: (value: string) => void
  onDiscard?: () => void
  saveExtension?: {
    defaultValue: string
  }
}

function normalizeEditorExtension(value: string): string {
  return value
    .trim()
    .replace(/^\.+/, "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 16)
}

export function DialogPromptEditor(props: DialogPromptEditorProps) {
  const dialog = useDialog()
  const language = useLanguage()
  const settings = useSettings()
  const platform = usePlatform()
  const fileSearch = props.searchFilesAndDirectories ?? useFile().searchFilesAndDirectories
  const [state, setState] = createStore({
    text: props.text,
    h: 280,
    preview: false,
    extension: normalizeEditorExtension(props.saveExtension?.defaultValue ?? "md") || "md",
  })
  const [saving, setSaving] = createSignal(false)
  const [saveError, setSaveError] = createSignal<string | undefined>()
  const [maximized, setMaximized] = createSignal(false)
  const html = createMemo(() => paint(state.text))
  const font = createMemo(() => monoFontFamily(settings.appearance.font()))
  const mod = createMemo(() => (platform.os === "macos" ? "⌘" : language.t("common.key.ctrl")))
  const maximizeLabel = createMemo(() =>
    maximized() ? language.t("prompt.editor.restore") : language.t("prompt.editor.maximize"),
  )
  const [popover, setPopover] = createSignal<"at" | null>(null)
  const [menu, setMenu] = createStore({
    top: 12,
    left: 12,
    max: 320,
  })
  const ref = {
    box: undefined as HTMLTextAreaElement | undefined,
    back: undefined as HTMLDivElement | undefined,
    menu: undefined as HTMLDivElement | undefined,
  }
  const completion = createExtensionCompletion({
    surface: "prompt-editor",
    locale: () => language.locale(),
    read: () => {
      const box = ref.box
      if (!box || document.activeElement !== box) return undefined
      return { text: box.value, start: box.selectionStart ?? 0, end: box.selectionEnd ?? 0 }
    },
    apply: (edit) => {
      const box = ref.box
      if (!box) return
      box.focus()
      box.setSelectionRange(edit.start, edit.end)
      // Native insertion keeps the textarea undo stack and fires `input`,
      // which syncs the store through onInput.
      let applied = false
      try {
        applied = edit.text ? document.execCommand("insertText", false, edit.text) : document.execCommand("delete")
      } catch {}
      if (!applied || box.value !== state.text) {
        if (!applied) box.setRangeText(edit.text, edit.start, edit.end, "end")
        setState("text", box.value)
        props.onTextChange?.(box.value)
      }
      console.debug(`[ext-completion] prompt-editor applied native=${applied}`)
    },
    select: (start, end) => {
      ref.box?.setSelectionRange(start, end)
      sync()
    },
    anchor: () => (ref.box ? textareaCaretAnchor(ref.box, ref.box.selectionEnd ?? 0) : undefined),
    blocked: () => popover() === "at",
  })
  let closing = false
  let shouldSaveOnClose = props.saveOnClose ?? true

  const fit = () => {
    if (!ref.box) return
    const min = 280
    const max = maximized()
      ? Math.max(min, window.innerHeight - 170)
      : Math.max(min, Math.min(620, window.innerHeight - 230))
    ref.box.style.height = "0px"
    const next = Math.min(max, Math.max(min, ref.box.scrollHeight))
    ref.box.style.height = ""
    if (state.h !== next) setState("h", next)
  }

  const sync = () => {
    if (!ref.box || !ref.back) return
    ref.back.scrollTop = ref.box.scrollTop
    ref.back.scrollLeft = ref.box.scrollLeft
  }

  const save = async () => {
    if (saving()) return
    setSaving(true)
    setSaveError(undefined)
    try {
      await props.save(state.text, props.saveExtension ? state.extension : undefined)
      closing = true
      shouldSaveOnClose = false
      dialog.close()
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const discard = () => {
    props.onDiscard?.()
    closing = true
    shouldSaveOnClose = false
    dialog.close()
  }

  const togglePreview = () => {
    setState("preview", (value) => !value)
    requestAnimationFrame(() => {
      fit()
      sync()
      refreshAt()
    })
  }

  const place = () => {
    if (!ref.box) return
    const box = ref.box
    const style = window.getComputedStyle(box)
    const mirror = document.createElement("div")
    const before = state.text.slice(0, box.selectionStart ?? 0)
    const value = before.length > 0 ? before : " "

    mirror.style.position = "absolute"
    mirror.style.visibility = "hidden"
    mirror.style.pointerEvents = "none"
    mirror.style.whiteSpace = "pre-wrap"
    mirror.style.wordBreak = "break-word"
    mirror.style.overflowWrap = "break-word"
    mirror.style.font = style.font
    mirror.style.fontFamily = style.fontFamily
    mirror.style.fontSize = style.fontSize
    mirror.style.fontWeight = style.fontWeight
    mirror.style.lineHeight = style.lineHeight
    mirror.style.letterSpacing = style.letterSpacing
    mirror.style.padding = style.padding
    mirror.style.border = style.border
    mirror.style.boxSizing = style.boxSizing
    mirror.style.width = `${box.clientWidth}px`
    mirror.style.maxWidth = `${box.clientWidth}px`
    mirror.textContent = value

    const mark = document.createElement("span")
    mark.textContent = "\u200b"
    mirror.append(mark)
    box.parentElement?.append(mirror)

    const top = mark.offsetTop - box.scrollTop
    const left = mark.offsetLeft - box.scrollLeft
    mirror.remove()

    const line = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.4 || 20
    const padX = Number.parseFloat(style.paddingLeft) || 0
    const padY = Number.parseFloat(style.paddingTop) || 0
    const menuH = ref.menu?.offsetHeight ?? Math.min(320, Math.max(40, atFlat().length * 34 + 16))
    const below = box.clientHeight - (top + padY + line)
    const nextTop = below >= Math.min(menuH, 180) ? top + padY + line + 6 : Math.max(8, top + padY - menuH - 6)
    const menuW = Math.min(ref.menu?.offsetWidth ?? 280, Math.max(120, box.clientWidth - 16))
    const nextLeft = resolveAtMenuLeft({
      anchorLeft: left + padX,
      boxWidth: box.clientWidth,
      menuWidth: menuW,
    })
    const nextMax = Math.max(120, Math.min(320, box.clientHeight - nextTop - 8))

    setMenu({
      top: nextTop,
      left: nextLeft,
      max: nextMax,
    })
  }

  const handleAtSelect = (item: AtOption | undefined) => {
    if (!item || item.type !== "file" || !ref.box) return
    const pos = ref.box.selectionStart ?? state.text.length
    const match = at(state.text, pos)
    if (!match) return
    const next = mention(state.text, match.start, match.end, item.path)
    setState("text", next.text)
    props.onTextChange?.(next.text)
    setPopover(null)
    requestAnimationFrame(() => {
      if (!ref.box) return
      ref.box.focus()
      ref.box.setSelectionRange(next.start, next.end)
      sync()
    })
  }

  const atKey = (item: AtOption | undefined) => {
    if (!item) return ""
    if (item.type === "im") return "im"
    if (item.type === "consult") return `consult:${item.name}`
    if (item.type === "agent") return `agent:${item.name}`
    return `file:${item.path}`
  }

  const {
    flat: atFlat,
    active: atActive,
    activeSource: atActiveSource,
    setActive: setAtActive,
    onInput: atOnInput,
    onKeyDown: atOnKeyDown,
  } = useFilteredList<AtOption>({
    items: async (query) =>
      (await fileSearch(query)).map((path) => ({
        type: "file",
        path,
        display: path,
      })),
    key: atKey,
    filterKeys: ["display"],
    onSelect: handleAtSelect,
  })
  const shown = createMemo(() => atFlat().slice(0, 6))

  const refreshAt = () => {
    if (!ref.box) return
    const match = at(state.text, ref.box.selectionStart ?? 0)
    if (!match) {
      setPopover(null)
      return
    }
    atOnInput(match.query)
    setPopover("at")
    requestAnimationFrame(place)
  }

  const reveal = () => {
    const root = ref.menu
    if (!root) return
    const key = atActive()
    if (!key) return
    const node = root.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)
    node?.scrollIntoView({ block: "nearest" })
  }

  createEffect(() => {
    state.text
    requestAnimationFrame(() => {
      fit()
      sync()
    })
  })

  createEffect(() => {
    const onResize = () => fit()
    window.addEventListener("resize", onResize)
    onCleanup(() => window.removeEventListener("resize", onResize))
  })

  createEffect(() => {
    if (popover() !== "at") return
    atFlat()
    requestAnimationFrame(place)
  })

  createEffect(() => {
    if (popover() !== "at") return
    atActive()
    if (atActiveSource() === "pointer") return
    requestAnimationFrame(reveal)
  })

  onCleanup(() => {
    if (closing || !shouldSaveOnClose) return
    shouldSaveOnClose = false
    void props.save(state.text, props.saveExtension ? state.extension : undefined)
  })

  return (
    <Dialog
      title={
        <div class="flex min-w-0 items-baseline gap-3 pl-3">
          <span class="shrink-0">{props.title ?? language.t("prompt.editor.title")}</span>
          <span class="min-w-0 truncate text-12-regular text-text-weak">{props.description}</span>
        </div>
      }
      size="x-large"
      transition
      action={
        <div class="flex items-center gap-2">
          <Tooltip placement="bottom" value={maximizeLabel()}>
            <IconButton
              icon={maximized() ? "collapse" : "expand"}
              variant="ghost"
              size="large"
              aria-label={maximizeLabel()}
              onClick={() => setMaximized((value) => !value)}
            />
          </Tooltip>
          <Tooltip placement="bottom" value={language.t("common.close")}>
            <IconButton
              icon="close"
              variant="ghost"
              size="large"
              aria-label={language.t("common.close")}
              onClick={() => dialog.close()}
            />
          </Tooltip>
        </div>
      }
      containerStyle={{
        width: maximized()
          ? "90vw"
          : state.preview
            ? "min(calc(100vw - 32px), 1240px)"
            : "min(calc(100vw - 32px), 960px)",
        height: maximized() ? "95vh" : undefined,
        "max-height": maximized() ? "95vh" : undefined,
        transition: "width 180ms cubic-bezier(0.16, 1, 0.3, 1), height 180ms cubic-bezier(0.16, 1, 0.3, 1)",
      }}
    >
      {/* `pt-px`: the editor shell below paints `shadow-xs-border-base`, whose first layer is a 1px
          ring drawn outside its border box. This column is the first child of `[data-slot=dialog-body]`,
          which is `overflow: hidden` with no padding, so a flush top edge would clip that ring and the
          shell would read 2px on the sides/bottom but 1px on top. */}
      <div class="flex min-h-0 flex-1 flex-col gap-4 px-4 pt-px pb-4">
        {props.before && <div class="flex flex-col gap-2">{props.before}</div>}
        <div
          class="relative overflow-hidden rounded-xl border border-border-weak-base bg-surface-raised-base shadow-xs-border-base"
          classList={{
            "grid grid-rows-[minmax(0,1fr)_minmax(0,1fr)] md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:grid-rows-none":
              state.preview,
          }}
          style={{
            height: maximized() ? "calc(95dvh - 170px)" : `${state.h}px`,
            "max-height": maximized() ? "calc(95dvh - 170px)" : "min(620px, calc(100dvh - 230px))",
          }}
        >
          <div class="relative h-full min-h-0 min-w-0 overflow-hidden">
            <div
              ref={(el) => {
                ref.menu = el
              }}
              class="completion-menu absolute z-20 min-h-10 w-[min(560px,calc(100%-16px))] overflow-auto no-scrollbar"
              classList={{ hidden: popover() !== "at" }}
              style={{
                top: `${menu.top}px`,
                left: `${menu.left}px`,
                "max-height": `${menu.max}px`,
              }}
              onMouseDown={(event) => event.preventDefault()}
            >
              <div classList={{ hidden: atFlat().length > 0 }} class="px-2.5 py-1.5 text-12-regular text-text-weak">
                {language.t("prompt.popover.emptyResults")}
              </div>
              <For each={shown()}>
                {(item) => {
                  if (item.type !== "file") return null
                  const key = atKey(item)
                  return (
                    <button
                      data-key={key}
                      data-slot="completion-menu-item"
                      data-active={atActive() === key ? "" : undefined}
                      onClick={() => handleAtSelect(item)}
                      onMouseEnter={() => setAtActive(key)}
                    >
                      <AtMenuFileLabel path={item.path} />
                    </button>
                  )
                }}
              </For>
            </div>
            <ExtensionCompletionMenu
              completion={completion}
              container={() => ref.box?.parentElement ?? undefined}
              bounds={() => ref.box?.parentElement?.getBoundingClientRect()}
            />
            <div
              ref={(el) => {
                ref.back = el
              }}
              aria-hidden="true"
              class="pointer-events-none absolute inset-0 overflow-auto px-4 py-3 text-14-mono whitespace-pre-wrap break-words"
              style={{ "font-family": font() }}
            >
              <div class="min-h-full w-full" innerHTML={html()} />
            </div>
            <textarea
              ref={(el) => {
                ref.box = el
              }}
              autofocus
              aria-autocomplete="list"
              aria-expanded={completion.state.open || popover() === "at"}
              rows={14}
              spellcheck={false}
              value={state.text}
              placeholder=""
              onInput={(event) => {
                setState("text", event.currentTarget.value)
                props.onTextChange?.(event.currentTarget.value)
                refreshAt()
                completion.update()
              }}
              onScroll={() => {
                sync()
                completion.reposition()
                if (popover() === "at") requestAnimationFrame(place)
              }}
              onClick={refreshAt}
              onPointerDown={() => completion.close()}
              onKeyUp={refreshAt}
              onKeyDown={(event) => {
                if (!popover() && completion.onKeyDown(event)) return
                if (popover()) {
                  if (event.key === "Tab") {
                    const item = atFlat().find((entry) => atKey(entry) === atActive()) ?? atFlat()[0]
                    if (item) handleAtSelect(item)
                    event.preventDefault()
                    return
                  }

                  const nav = event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Enter"
                  const ctrl =
                    event.ctrlKey &&
                    !event.metaKey &&
                    !event.altKey &&
                    !event.shiftKey &&
                    (event.key === "n" || event.key === "p")
                  if (nav || ctrl) {
                    atOnKeyDown(event)
                    event.preventDefault()
                    return
                  }

                  if (event.key === "Escape") {
                    setPopover(null)
                    event.preventDefault()
                    return
                  }
                }

                if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "Enter") {
                  event.preventDefault()
                  void save()
                  return
                }

                if (
                  event.key === "Tab" &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.altKey &&
                  !event.isComposing &&
                  event.keyCode !== 229
                ) {
                  const start = event.currentTarget.selectionStart ?? 0
                  const end = event.currentTarget.selectionEnd ?? 0
                  const next = indent({
                    text: state.text,
                    start,
                    end,
                    shiftKey: event.shiftKey,
                  })
                  event.preventDefault()
                  if (!next) return
                  setState("text", next.text)
                  props.onTextChange?.(next.text)
                  setPopover(null)
                  requestAnimationFrame(() => {
                    if (!ref.box) return
                    ref.box.setSelectionRange(next.start, next.end)
                    sync()
                    refreshAt()
                  })
                  return
                }

                const next = pair({
                  text: state.text,
                  start: event.currentTarget.selectionStart ?? 0,
                  end: event.currentTarget.selectionEnd ?? 0,
                  key: event.key,
                })
                if (!next) return
                event.preventDefault()
                setState("text", next.text)
                props.onTextChange?.(next.text)
                setPopover(null)
                requestAnimationFrame(() => {
                  if (!ref.box) return
                  ref.box.setSelectionRange(next.start, next.end)
                  sync()
                  refreshAt()
                  completion.update()
                })
              }}
              onBlur={() => {
                completion.close()
                window.setTimeout(() => setPopover(null), 120)
              }}
              onFocus={() => {
                refreshAt()
              }}
              class="absolute inset-0 resize-none overflow-auto px-4 py-3 text-14-mono whitespace-pre-wrap bg-transparent focus:outline-none"
              style={{
                color: "transparent",
                "-webkit-text-fill-color": "transparent",
                "caret-color": "var(--text-strong)",
                "font-family": font(),
              }}
            />
            <div
              class="pointer-events-none absolute inset-x-0 top-0 px-4 py-3 text-14-mono text-text-weak whitespace-pre-wrap"
              classList={{ hidden: state.text.length > 0 }}
              style={{ "font-family": font() }}
            >
              {props.placeholder}
            </div>
          </div>
          <div
            class="min-h-0 min-w-0 overflow-auto border-t border-border-weak-base bg-background-base/35 px-5 py-4 md:border-l md:border-t-0"
            classList={{ hidden: !state.preview }}
          >
            <div class="mb-3 flex items-center gap-2 text-11-medium uppercase tracking-[0.08em] text-text-weak">
              <Icon name="eye" size="small" class="text-icon-weak" />
              <span>{language.t("prompt.editor.preview")}</span>
            </div>
            <Markdown text={state.text} math="full" highlight="defer" class="text-14-regular" />
          </div>
        </div>
        <div class="flex items-center justify-between gap-3 rounded-xl border border-border-weak-base px-3 py-2.5 shadow-xs-border-base">
          <div class="flex items-center gap-2 text-12-medium text-text-weak">
            <span class="rounded-md border border-border-weak-base bg-background-base px-2 py-0.5">{mod()}</span>
            <span class="text-text-subtle">+</span>
            <span class="rounded-md border border-border-weak-base bg-background-base px-2 py-0.5">
              {language.t("common.key.enter")}
            </span>
            <span>{language.t("common.save")}</span>
          </div>
          <div class="flex items-center gap-2">
            <Button
              size="large"
              variant={state.preview ? "secondary" : "ghost"}
              class="min-w-20"
              icon={state.preview ? "layout-right-full" : "layout-right-partial"}
              onClick={togglePreview}
            >
              {language.t(state.preview ? "prompt.editor.hidePreview" : "prompt.editor.showPreview")}
            </Button>
            <Button size="large" variant="ghost" class="min-w-20" onClick={discard}>
              {language.t("prompt.editor.discardChanges")}
            </Button>
            <Button
              size="large"
              variant="ghost"
              class="min-w-20"
              icon={props.saveExtension ? "save" : undefined}
              disabled={saving()}
              onClick={() => void save()}
            >
              {saving()
                ? (props.savingLabel ?? language.t("common.saving"))
                : (props.saveLabel ?? language.t(props.saveExtension ? "prompt.editor.saveAs" : "common.save"))}
            </Button>
            {props.saveExtension && (
              <div class="flex items-center gap-1 text-14-medium text-text-weak">
                <span>.</span>
                <input
                  value={state.extension}
                  aria-label={language.t("prompt.editor.extension")}
                  spellcheck={false}
                  class="h-8 w-14 rounded-md border border-border-weak-base bg-background-base px-2 text-14-medium text-text-strong outline-none focus:border-border-focus"
                  onInput={(event) => setState("extension", normalizeEditorExtension(event.currentTarget.value))}
                />
              </div>
            )}
          </div>
        </div>
        {saveError() && (
          <div class="rounded-xl border border-border-critical-base bg-surface-critical-base px-3 py-3 text-13-regular text-text-strong">
            {saveError()}
          </div>
        )}
      </div>
    </Dialog>
  )
}
