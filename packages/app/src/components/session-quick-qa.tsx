import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Markdown } from "@opencode-ai/ui/markdown"
import { showToast } from "@opencode-ai/ui/toast"
import { useLanguage } from "@/context/language"
import { useQuickQA } from "@/context/quick-qa"
import {
  extractSelectionContext,
  findSelectionRangeInContainer,
  quickQATitle,
  type QuickQAAnchor,
  type QuickQAItem,
} from "@/context/quick-qa-model"
import { selectionMarkdown } from "./session-selection-markdown"
import { readSessionSelection } from "./session-selection-state"
import "./session-quick-qa.css"

export const QUICK_QA_SELECTION_EVENT = "opencode:quick-qa-selection"

type RectBox = {
  left: number
  top: number
  width: number
  height: number
}

type AnnotationLayout = {
  item: QuickQAItem
  rects: RectBox[]
  badge: { left: number; top: number }
}

function clampPopoverPosition(left: number, top: number, width = 440, height = 420) {
  const maxW = Math.min(width, window.innerWidth - 24)
  const maxH = Math.min(height, window.innerHeight - 32)
  return {
    left: Math.max(12, Math.min(left, window.innerWidth - maxW - 12)),
    top: Math.max(12, Math.min(top, window.innerHeight - maxH - 12)),
  }
}

function resolveAnchorFromRange(
  range: Range,
  sessionID: string,
  directory: string,
): { anchor: QuickQAAnchor; rect: DOMRect } | undefined {
  const node = range.commonAncestorContainer
  const startEl =
    (node instanceof Element ? node : node.parentElement) ??
    (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)
  if (!startEl) return undefined

  const msgContainer = startEl.closest<HTMLElement>('[data-slot="session-turn-message-container"][data-message]')
  const rowContainer = startEl.closest<HTMLElement>("[data-message-id]")
  const turnID = msgContainer?.getAttribute("data-message") ?? rowContainer?.getAttribute("data-message-id")
  if (!turnID) return undefined

  const userSlot = startEl.closest<HTMLElement>('[data-slot="session-turn-message-content"]')
  const assistantSlot = startEl.closest<HTMLElement>('[data-slot="session-turn-assistant-content"]')
  const timelineRow = rowContainer?.getAttribute("data-timeline-row")
  const role: "user" | "assistant" = userSlot || timelineRow === "UserMessage" ? "user" : "assistant"
  const scopeContainer =
    userSlot ?? assistantSlot ?? msgContainer ?? rowContainer ?? (startEl instanceof HTMLElement ? startEl : undefined)
  if (!scopeContainer) return undefined

  const selectedMarkdown = selectionMarkdown(range) || range.toString().trim()
  const { selectedText, prefix, suffix, messageExcerpt } = extractSelectionContext(range, scopeContainer)
  if (!selectedMarkdown && !selectedText) return undefined

  const rect = range.getBoundingClientRect()
  return {
    anchor: {
      sessionID,
      directory,
      turnID,
      role,
      selectedMarkdown: selectedMarkdown || selectedText,
      selectedText: selectedText || selectedMarkdown,
      prefix,
      suffix,
      messageExcerpt,
    },
    rect,
  }
}

export function SessionQuickQA(props: {
  root: Accessor<HTMLElement | undefined>
  contentRoot: Accessor<HTMLElement | undefined>
  sessionID: string
  directory: string
  sessionModel?: Accessor<{ providerID: string; modelID: string } | undefined>
  sessionAgent?: Accessor<string | undefined>
  onPrompt: (text: string) => void
}) {
  const language = useLanguage()
  const quickQA = useQuickQA()

  const sessionItems = createMemo(() => quickQA.forSession(props.sessionID))

  const [menu, setMenu] = createSignal<{
    left: number
    top: number
    anchor: QuickQAAnchor
    rect: DOMRect
  }>()

  const [popover, setPopover] = createStore<{
    open: boolean
    itemID?: string
    draftAnchor?: QuickQAAnchor
    left: number
    top: number
    input: string
  }>({
    open: false,
    itemID: undefined,
    draftAnchor: undefined,
    left: 0,
    top: 0,
    input: "",
  })

  const activeItem = createMemo(() => quickQA.byId(popover.itemID))
  const activeAnchor = createMemo(() => activeItem()?.anchor ?? popover.draftAnchor)
  const activeBusy = createMemo(() => quickQA.isBusy(activeItem()))
  const activeError = createMemo(() => quickQA.error(popover.itemID))

  let inputEl: HTMLTextAreaElement | undefined
  let turnsEl: HTMLDivElement | undefined

  const closeMenu = () => setMenu(undefined)
  const closePopover = () => {
    setPopover({ open: false, itemID: undefined, draftAnchor: undefined, input: "" })
  }

  const openDraft = (anchor: QuickQAAnchor, origin: { left: number; top: number }) => {
    closeMenu()
    const pos = clampPopoverPosition(origin.left, origin.top)
    console.debug(
      `[quick-qa] open draft session=${anchor.sessionID} turn=${anchor.turnID} role=${anchor.role} len=${anchor.selectedMarkdown.length}`,
    )
    setPopover({
      open: true,
      itemID: undefined,
      draftAnchor: anchor,
      left: pos.left,
      top: pos.top,
      input: "",
    })
    queueMicrotask(() => inputEl?.focus())
  }

  const openItem = (item: QuickQAItem, origin?: { left: number; top: number }) => {
    closeMenu()
    const fallbackLeft = Math.round((window.innerWidth - 440) / 2)
    const fallbackTop = Math.round(window.innerHeight * 0.18)
    const pos = clampPopoverPosition(origin?.left ?? fallbackLeft, origin?.top ?? fallbackTop)
    console.debug(`[quick-qa] open item id=${item.id} turns=${item.turns.length}`)
    setPopover({
      open: true,
      itemID: item.id,
      draftAnchor: undefined,
      left: pos.left,
      top: pos.top,
      input: "",
    })
    queueMicrotask(() => {
      if (turnsEl) turnsEl.scrollTop = turnsEl.scrollHeight
      inputEl?.focus()
    })
  }

  // Handle jump-to-QA requests originating from ForkMap side cards.
  createEffect(() => {
    const pending = quickQA.consumeOpen(props.sessionID)
    if (!pending) return
    openItem(pending)
  })

  // Auto-scroll turns list as assistant streams.
  createEffect(() => {
    const item = activeItem()
    if (!popover.open || !item) return
    const lastTurn = item.turns.at(-1)
    void lastTurn?.text.length
    queueMicrotask(() => {
      if (turnsEl) turnsEl.scrollTop = turnsEl.scrollHeight
    })
  })

  const submitQuestion = async () => {
    const anchor = activeAnchor()
    const question = popover.input.trim()
    if (!anchor || !question || activeBusy()) return
    setPopover("input", "")
    const result = await quickQA.ask({
      anchor,
      question,
      itemID: popover.itemID,
      sessionModel: props.sessionModel?.(),
      sessionAgent: props.sessionAgent?.(),
    })
    if (result && !popover.itemID) {
      setPopover({ itemID: result.id, draftAnchor: undefined })
    }
    queueMicrotask(() => {
      if (turnsEl) turnsEl.scrollTop = turnsEl.scrollHeight
    })
  }

  const copySelection = async (markdown: string) => {
    closeMenu()
    try {
      await navigator.clipboard.writeText(markdown)
      showToast({ title: language.t("session.selection.copied") })
    } catch (error) {
      showToast({ title: language.t("common.requestFailed"), description: String(error) })
    }
  }

  // --- Annotation overlay measurement ---
  const [annotations, setAnnotations] = createSignal<AnnotationLayout[]>([])
  let layoutFrame: number | undefined

  const measureAnnotations = () => {
    layoutFrame = undefined
    const content = props.contentRoot()
    const items = sessionItems()
    if (!content || !items.length) {
      setAnnotations([])
      return
    }
    const contentRect = content.getBoundingClientRect()
    if (!contentRect.width && !contentRect.height) return

    const next: AnnotationLayout[] = []
    for (const item of items) {
      const escaped = CSS.escape(item.anchor.turnID)
      const candidates: HTMLElement[] = []
      const turnRows = Array.from(content.querySelectorAll<HTMLElement>(`[data-message-id="${escaped}"]`))
      for (const row of turnRows) {
        const kind = row.getAttribute("data-timeline-row")
        if (item.anchor.role === "user" && kind && kind !== "UserMessage") continue
        if (item.anchor.role === "assistant" && kind === "UserMessage") continue
        candidates.push(row)
      }
      if (!candidates.length) {
        const legacy = content.querySelector<HTMLElement>(
          `[data-slot="session-turn-message-container"][data-message="${escaped}"]`,
        )
        if (legacy) {
          const slot =
            item.anchor.role === "user"
              ? legacy.querySelector<HTMLElement>('[data-slot="session-turn-message-content"]')
              : legacy.querySelector<HTMLElement>('[data-slot="session-turn-assistant-content"]')
          candidates.push(slot ?? legacy)
        }
      }
      if (!candidates.length) continue

      let range: Range | undefined
      for (const scope of candidates) {
        const matched = findSelectionRangeInContainer(scope, item.anchor)
        if (matched) {
          range = matched
          break
        }
      }
      const rects: RectBox[] = []
      if (range) {
        for (const r of Array.from(range.getClientRects())) {
          if (r.width < 1 || r.height < 1) continue
          rects.push({
            left: r.left - contentRect.left,
            top: r.top - contentRect.top,
            width: r.width,
            height: r.height,
          })
        }
      }

      if (rects.length > 0) {
        const last = rects[rects.length - 1]
        const maxLeft = Math.max(8, contentRect.width - 52)
        next.push({
          item,
          rects,
          badge: {
            left: Math.min(maxLeft, last.left + last.width),
            top: last.top,
          },
        })
      } else {
        // Fallback badge pinned near the top-right of the last candidate scope when DOM cannot be exact-matched.
        const fallbackScope = candidates[candidates.length - 1]
        const scopeRect = fallbackScope.getBoundingClientRect()
        if (scopeRect.width > 0 && scopeRect.height > 0) {
          next.push({
            item,
            rects: [],
            badge: {
              left: Math.max(8, scopeRect.right - contentRect.left - 56),
              top: scopeRect.top - contentRect.top + 4,
            },
          })
        }
      }
    }
    setAnnotations(next)
  }

  const scheduleMeasure = () => {
    if (layoutFrame !== undefined) return
    layoutFrame = requestAnimationFrame(measureAnnotations)
  }

  createEffect(() => {
    // Re-measure whenever items change or contentRoot mounts.
    void sessionItems().length
    void props.contentRoot()
    scheduleMeasure()
  })

  createEffect(() => {
    const content = props.contentRoot()
    const root = props.root()
    if (!content || !root) return
    const mutation = new MutationObserver(scheduleMeasure)
    mutation.observe(content, { childList: true, subtree: true, characterData: true })
    const resize = new ResizeObserver(scheduleMeasure)
    resize.observe(content)
    resize.observe(root)
    window.addEventListener("resize", scheduleMeasure)
    scheduleMeasure()
    onCleanup(() => {
      mutation.disconnect()
      resize.disconnect()
      window.removeEventListener("resize", scheduleMeasure)
      if (layoutFrame !== undefined) {
        cancelAnimationFrame(layoutFrame)
        layoutFrame = undefined
      }
    })
  })

  // --- Right-click context menu listener on session timeline ---
  onMount(() => {
    const handleContextMenu = (event: MouseEvent) => {
      const root = props.root()
      if (!root || !root.contains(event.target as Node)) return
      const selected = readSessionSelection(window.getSelection(), root)
      if (!selected) {
        closeMenu()
        return
      }
      const resolved = resolveAnchorFromRange(selected.range, props.sessionID, props.directory)
      if (!resolved) {
        closeMenu()
        return
      }
      event.preventDefault()
      event.stopPropagation()
      const menuWidth = 196
      const menuHeight = 128
      const left = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8))
      const top = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8))
      console.debug(
        `[quick-qa] context-menu session=${props.sessionID} turn=${resolved.anchor.turnID} role=${resolved.anchor.role} len=${resolved.anchor.selectedMarkdown.length}`,
      )
      setMenu({
        left,
        top,
        anchor: resolved.anchor,
        rect: resolved.rect,
      })
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (menu() && !target?.closest(".quick-qa-context-menu")) {
        closeMenu()
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      if (menu()) {
        closeMenu()
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (popover.open) {
        closePopover()
        event.preventDefault()
        event.stopPropagation()
      }
    }

    const handleToolbarQuickQA = (event: Event) => {
      const detail = (event as CustomEvent<{ range?: Range }>).detail
      const range = detail?.range
      const root = props.root()
      if (!range || !root || !root.contains(range.commonAncestorContainer)) return
      const resolved = resolveAnchorFromRange(range, props.sessionID, props.directory)
      if (!resolved) return
      console.debug(
        `[quick-qa] toolbar trigger session=${props.sessionID} turn=${resolved.anchor.turnID} role=${resolved.anchor.role} len=${resolved.anchor.selectedMarkdown.length}`,
      )
      openDraft(resolved.anchor, {
        left: resolved.rect.right + 12,
        top: Math.max(16, resolved.rect.top - 8),
      })
    }

    document.addEventListener("contextmenu", handleContextMenu, true)
    document.addEventListener("pointerdown", handlePointerDown)
    document.addEventListener("keydown", handleKeyDown)
    window.addEventListener(QUICK_QA_SELECTION_EVENT, handleToolbarQuickQA)
    onCleanup(() => {
      document.removeEventListener("contextmenu", handleContextMenu, true)
      document.removeEventListener("pointerdown", handlePointerDown)
      document.removeEventListener("keydown", handleKeyDown)
      window.removeEventListener(QUICK_QA_SELECTION_EVENT, handleToolbarQuickQA)
    })
  })

  // --- Popover drag handling ---
  let dragState: { id: number; dx: number; dy: number } | undefined
  const onHeadPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return
    const target = event.currentTarget as HTMLElement
    target.setPointerCapture(event.pointerId)
    dragState = {
      id: event.pointerId,
      dx: event.clientX - popover.left,
      dy: event.clientY - popover.top,
    }
  }
  const onHeadPointerMove = (event: PointerEvent) => {
    if (dragState?.id !== event.pointerId) return
    const pos = clampPopoverPosition(event.clientX - dragState.dx, event.clientY - dragState.dy)
    setPopover({ left: pos.left, top: pos.top })
  }
  const onHeadLostCapture = () => {
    dragState = undefined
  }

  return (
    <>
      {/* In-place non-destructive highlights and clickable Q&A badges */}
      <Show when={props.contentRoot()}>
        {(mount) => (
          <Portal mount={mount()}>
            <div class="quick-qa-overlay-layer" data-quick-qa-overlay="true">
              <For each={annotations()}>
                {(entry) => {
                  const isActive = () => popover.open && popover.itemID === entry.item.id
                  const qaCount = () => Math.max(1, entry.item.turns.filter((t) => t.role === "user").length)
                  return (
                    <>
                      <For each={entry.rects}>
                        {(rect) => (
                          <div
                            class="quick-qa-highlight-rect"
                            data-quick-qa-id={entry.item.id}
                            data-active={isActive() ? "true" : undefined}
                            style={{
                              left: `${rect.left}px`,
                              top: `${rect.top}px`,
                              width: `${rect.width}px`,
                              height: `${rect.height}px`,
                            }}
                          />
                        )}
                      </For>
                      <button
                        type="button"
                        class="quick-qa-badge"
                        data-testid="quick-qa-badge"
                        data-quick-qa-id={entry.item.id}
                        data-active={isActive() ? "true" : undefined}
                        title={quickQATitle(entry.item, 100)}
                        style={{
                          left: `${entry.badge.left}px`,
                          top: `${entry.badge.top}px`,
                        }}
                        onClick={(event) => {
                          event.stopPropagation()
                          const rect = event.currentTarget.getBoundingClientRect()
                          openItem(entry.item, { left: rect.right + 10, top: rect.top - 12 })
                        }}
                      >
                        <Icon name="speech-bubble" size="small" />
                        <span>{qaCount()}</span>
                      </button>
                    </>
                  )
                }}
              </For>
            </div>
          </Portal>
        )}
      </Show>

      {/* Right-click context menu */}
      <Show when={menu()} keyed>
        {(current) => (
          <Portal>
            <div
              class="quick-qa-context-menu"
              data-testid="quick-qa-context-menu"
              role="menu"
              style={{ left: `${current.left}px`, top: `${current.top}px` }}
              onContextMenu={(event) => event.preventDefault()}
            >
              <button
                type="button"
                role="menuitem"
                class="quick-qa-context-item"
                data-action="quick-qa-ask"
                onClick={() => {
                  window.getSelection()?.removeAllRanges()
                  openDraft(current.anchor, {
                    left: current.rect.right + 12,
                    top: Math.max(16, current.rect.top - 8),
                  })
                }}
              >
                <Icon name="speech-bubble" size="small" />
                <span>{language.t("sessionGraph.quickQA")}</span>
              </button>
              <div class="quick-qa-context-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                class="quick-qa-context-item"
                data-action="quick-qa-copy"
                onClick={() => void copySelection(current.anchor.selectedMarkdown)}
              >
                <Icon name="copy" size="small" />
                <span>{language.t("session.selection.copyMarkdown")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="quick-qa-context-item"
                data-action="quick-qa-to-prompt"
                onClick={() => {
                  closeMenu()
                  window.getSelection()?.removeAllRanges()
                  props.onPrompt(current.anchor.selectedMarkdown)
                }}
              >
                <Icon name="arrow-right" size="small" />
                <span>{language.t("session.selection.toPrompt")}</span>
              </button>
            </div>
          </Portal>
        )}
      </Show>

      {/* Floating draggable inline Quick Q&A popover */}
      <Show when={popover.open && activeAnchor()}>
        {(anchor) => (
          <Portal>
            <section
              class="quick-qa-popover"
              data-testid="quick-qa-popover"
              role="dialog"
              aria-label={language.t("sessionGraph.quickQA")}
              style={{ left: `${popover.left}px`, top: `${popover.top}px` }}
            >
              <header
                class="quick-qa-popover-head"
                onPointerDown={onHeadPointerDown}
                onPointerMove={onHeadPointerMove}
                onLostPointerCapture={onHeadLostCapture}
              >
                <div class="quick-qa-popover-title">
                  <Icon name="speech-bubble" size="small" />
                  <span class="truncate">
                    {activeItem() ? quickQATitle(activeItem()!, 48) : language.t("sessionGraph.quickQA")}
                  </span>
                </div>
                <div class="quick-qa-popover-actions">
                  <Show when={activeItem()}>
                    {(item) => (
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="small"
                        icon="trash"
                        data-action="quick-qa-delete"
                        aria-label={language.t("sessionGraph.quickQADelete")}
                        title={language.t("sessionGraph.quickQADelete")}
                        onClick={() => {
                          quickQA.remove(item().id)
                          closePopover()
                        }}
                      />
                    )}
                  </Show>
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="small"
                    icon="close"
                    data-action="quick-qa-close"
                    aria-label={language.t("common.close")}
                    onClick={closePopover}
                  />
                </div>
              </header>

              <div class="quick-qa-quote">
                <Markdown text={anchor().selectedMarkdown || anchor().selectedText} />
              </div>

              <Show when={activeItem()?.turns.length || activeBusy()}>
                <div ref={turnsEl} class="quick-qa-turns">
                  <For each={activeItem()?.turns ?? []}>
                    {(turn) => (
                      <div class="quick-qa-turn" data-role={turn.role}>
                        <Show when={turn.role === "assistant"} fallback={<span>{turn.text}</span>}>
                          <Markdown text={turn.text} />
                        </Show>
                      </div>
                    )}
                  </For>
                  <Show when={activeBusy()}>
                    <div class="quick-qa-status">
                      <span>{language.t("sessionGraph.quickQAThinking")}</span>
                    </div>
                  </Show>
                </div>
              </Show>

              <Show when={activeError()}>
                {(err) => (
                  <p class="quick-qa-error" role="alert">
                    {err()}
                  </p>
                )}
              </Show>

              <form
                class="quick-qa-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  void submitQuestion()
                }}
              >
                <textarea
                  ref={(el) => {
                    inputEl = el
                  }}
                  class="quick-qa-input"
                  data-testid="quick-qa-input"
                  rows={2}
                  placeholder={language.t("sessionGraph.quickQAPlaceholder")}
                  value={popover.input}
                  disabled={activeBusy()}
                  onInput={(event) => setPopover("input", event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault()
                      event.stopPropagation()
                      closePopover()
                      return
                    }
                    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                      event.preventDefault()
                      event.stopPropagation()
                      void submitQuestion()
                    }
                  }}
                />
                <div class="quick-qa-form-foot">
                  <span class="quick-qa-hint">{language.t("sessionGraph.quickQAHint")}</span>
                  <div class="flex items-center gap-1.5">
                    <Show when={activeBusy() && popover.itemID}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="small"
                        onClick={() => popover.itemID && void quickQA.stop(popover.itemID)}
                      >
                        {language.t("sessionGraph.quickQAStop")}
                      </Button>
                    </Show>
                    <Button
                      type="submit"
                      variant="primary"
                      size="small"
                      data-action="quick-qa-submit"
                      disabled={activeBusy() || !popover.input.trim()}
                    >
                      {language.t("sessionGraph.forkSend")}
                    </Button>
                  </div>
                </div>
              </form>
            </section>
          </Portal>
        )}
      </Show>
    </>
  )
}
