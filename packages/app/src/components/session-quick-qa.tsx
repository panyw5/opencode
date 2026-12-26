import { For, Show, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup, onMount, type Accessor } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Portal } from "solid-js/web"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Markdown } from "@opencode-ai/ui/markdown"
import { formatUserMessageMarkdown } from "@opencode-ai/ui/user-message-markdown"
import { Select } from "@opencode-ai/ui/select"
import { TextShimmer } from "@opencode-ai/ui/text-shimmer"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { useTheme } from "@opencode-ai/ui/theme/context"
import { showToast } from "@opencode-ai/ui/toast"
import { ModelSelectorPopover, parseModelRef, useBoundModelState } from "@/components/dialog-select-model"
import { clonePromptParts } from "@/components/prompt-input/history"
import { QuickAssistantEditor } from "@/components/quick-assistant/editor"
import { emptyQuickPrompt, quickPromptCanSend, quickPromptText } from "@/components/quick-assistant/editor-model"
import { loadQuickRequestSessions } from "@/components/quick-assistant/helpers"
import { QuickAssistantRequests } from "@/components/quick-assistant/requests"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { usePermission } from "@/context/permission"
import type { Prompt } from "@/context/prompt"
import { useQuickQA } from "@/context/quick-qa"
import { useSync } from "@/context/sync"
import {
  extractSelectionContext,
  findSelectionRangeInContainer,
  quickQATitle,
  type QuickQAAnchor,
  type QuickQAChannel,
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

function clampPopoverPosition(left: number, top: number, width = 560, height = 460) {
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
  const dialog = useDialog()
  const quickQA = useQuickQA()
  const globalSync = useGlobalSync()
  const permissionManager = usePermission()
  const sync = useSync()
  const theme = useTheme()
  const claudeTheme = createMemo(() => theme.themeId() === "claude")
  const formID = createUniqueId()

  const sessionItems = createMemo(() => quickQA.forSession(props.sessionID))
  createEffect(() => {
    if (props.sessionID) quickQA.ensureLoaded([props.sessionID])
  })

  const [hoveredID, setHoveredID] = createSignal<string | undefined>()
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
    prompt: Prompt
    history: Prompt[]
    selectedAgent?: string
    selectedModel?: { providerID: string; modelID: string }
    selectedVariant?: string
    channelMode: "opencode" | "session-channel"
  }>({
    open: false,
    itemID: undefined,
    draftAnchor: undefined,
    left: 0,
    top: 0,
    prompt: emptyQuickPrompt(),
    history: [],
    selectedAgent: undefined,
    selectedModel: undefined,
    selectedVariant: undefined,
    channelMode: "opencode",
  })

  const activeItem = createMemo(() => quickQA.byId(popover.itemID))
  const sessionChannel = createMemo<QuickQAChannel | undefined>(() => {
    const ch = sync.session.get(props.sessionID)?.channel
    if (!ch?.advisor) return undefined
    return {
      kind: ch.kind === "cli" ? "cli" : "acp",
      advisor: ch.advisor,
      ...(ch.model ? { model: ch.model } : {}),
      ...(ch.mode ? { mode: ch.mode } : {}),
    }
  })
  const activeChannel = createMemo<QuickQAChannel | undefined>(() => {
    const existing = activeItem()
    if (existing?.qaSessionID) return existing.qaChannel
    if (popover.channelMode === "session-channel") return sessionChannel()
    return undefined
  })
  const channelLocked = createMemo(() => !!activeItem()?.qaSessionID)
  const channelLabel = (mode: "opencode" | "session-channel") => {
    if (mode === "opencode") return "OpenCode"
    const ch = activeItem()?.qaChannel ?? sessionChannel()
    if (!ch) return "ACP"
    return `${(ch.kind ?? "acp").toUpperCase()} · ${ch.advisor}`
  }

  const availableAgents = createMemo(() => {
    const list = quickQA.agents().length ? quickQA.agents() : sync.data.agent
    return list.filter((agent) => agent.mode !== "subagent" && !agent.hidden)
  })
  const availableCommands = createMemo(() =>
    quickQA.commands().length ? quickQA.commands() : sync.data.command,
  )
  const effectiveAgent = createMemo(() => {
    const chosen = popover.selectedAgent ?? props.sessionAgent?.()
    const list = availableAgents()
    if (chosen && list.some((a) => a.name === chosen)) return chosen
    return list.find((a) => a.name === "build")?.name ?? list.find((a) => a.name === "assistant")?.name ?? list[0]?.name ?? "build"
  })
  const effectiveModel = createMemo(() => popover.selectedModel ?? props.sessionModel?.())
  const boundModel = useBoundModelState({
    value: () => {
      const m = effectiveModel()
      return m ? `${m.providerID}/${m.modelID}` : ""
    },
    onChange: (next) => {
      const parsed = parseModelRef(next)
      if (!parsed) return
      setPopover({ selectedModel: parsed, selectedVariant: undefined })
    },
    variant: () => popover.selectedVariant,
    onVariantChange: (next) => setPopover("selectedVariant", next),
  })
  const modelLabel = createMemo(() => {
    const m = effectiveModel()
    if (!m) return language.t("command.model.choose")
    return boundModel.current()?.name ?? `${m.providerID}/${m.modelID}`
  })

  const activeAnchor = createMemo(() => activeItem()?.anchor ?? popover.draftAnchor)
  const activeBusy = createMemo(() => quickQA.isBusy(activeItem()))
  const activeError = createMemo(() => quickQA.error(popover.itemID))
  const activeQADirectory = createMemo(() => quickQA.qaDirectory(activeItem()))
  const activePermissions = createMemo(() => quickQA.permissions(activeItem()))
  const activeVisiblePermissions = createMemo(() => {
    const dir = activeQADirectory()
    if (!dir) return []
    return activePermissions().filter((item) => !permissionManager.autoResponds(item, dir))
  })
  const activeQuestions = createMemo(() => quickQA.questions(activeItem()))
  const activeWaiting = createMemo(() => activeVisiblePermissions().length > 0 || activeQuestions().length > 0)
  const canSend = createMemo(() =>
    quickPromptCanSend({
      prompt: popover.prompt,
      busy: activeBusy() || activeWaiting(),
      loading: false,
      ready: true,
    }),
  )

  createEffect(() => {
    const item = activeItem()
    const sid = item?.qaSessionID
    const dir = activeQADirectory()
    const store = quickQA.qaStore(item)
    if (!popover.open || !sid || !dir || !store) return
    const requests = [...Object.values(store.permission).flat(), ...Object.values(store.question).flat()]
    const known = new Map(store.session.map((session) => [session.id, session]))
    const missing = new Set<string>()
    for (const request of requests) {
      let id: string | undefined = request?.sessionID
      const seen = new Set<string>()
      while (id && !seen.has(id)) {
        seen.add(id)
        const session = known.get(id)
        if (!session) {
          missing.add(id)
          break
        }
        id = session.parentID
      }
    }
    if (!missing.size) return
    console.debug(`[quick-qa] request ancestry load item=${item.id} session=${sid} count=${missing.size}`)
    void loadQuickRequestSessions([...missing], (id) => globalSync.session.info.ensure(dir, id)).catch((error) =>
      console.error(`[quick-qa] request ancestry load failed item=${item.id} error=${String(error)}`),
    )
  })

  createEffect(() => {
    if (!popover.open) return
    const item = activeItem()
    console.debug(
      `[quick-qa] pending requests item=${item?.id ?? "draft"} qaSession=${item?.qaSessionID ?? "none"} dir=${activeQADirectory() || "none"} permissions=${activePermissions().length} visiblePermissions=${activeVisiblePermissions().length} questions=${activeQuestions().length}`,
    )
  })

  let editorEl: HTMLDivElement | undefined
  let turnsEl: HTMLDivElement | undefined
  let stickTurnsToBottom = true
  // Last scrollTop seen or written; only upward motion from here can detach.
  let lastTurnsTop = 0

  const turnsBottomThreshold = 32
  const turnsGap = (element: HTMLElement) => element.scrollHeight - element.clientHeight - element.scrollTop

  const setTurnsFollow = (next: boolean, reason: string, element?: HTMLElement) => {
    if (next === stickTurnsToBottom) return
    console.debug(
      `[quick-qa] scroll-follow changed follow=${next ? 1 : 0} reason=${reason} gap=${element ? Math.round(turnsGap(element)) : "n/a"} top=${element ? Math.round(element.scrollTop) : "n/a"} last=${Math.round(lastTurnsTop)}`,
    )
    stickTurnsToBottom = next
  }

  const scrollTurnsToBottom = (source: string) => {
    if (!turnsEl || !stickTurnsToBottom) return
    const gap = turnsGap(turnsEl)
    turnsEl.scrollTop = turnsEl.scrollHeight
    lastTurnsTop = turnsEl.scrollTop
    if (gap > turnsBottomThreshold)
      console.debug(
        `[quick-qa] scroll-follow catch-up source=${source} gap=${Math.round(gap)} top=${Math.round(lastTurnsTop)}`,
      )
  }

  // A programmatic bottom write dispatches its scroll event a frame later, and streamed
  // markdown may have grown past the threshold by then. Growth never moves scrollTop up,
  // so only upward motion counts as the user leaving the bottom.
  const handleTurnsScroll = (event: Event) => {
    const element = event.currentTarget
    if (!(element instanceof HTMLElement)) return
    const top = element.scrollTop
    if (turnsGap(element) <= turnsBottomThreshold) setTurnsFollow(true, "near-bottom", element)
    else if (top < lastTurnsTop - 1) setTurnsFollow(false, "scrolled-up", element)
    lastTurnsTop = top
  }

  // Markdown renders asynchronously after a text delta, so follow layout growth too.
  const turnsResize =
    typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => scrollTurnsToBottom("resize"))
  onCleanup(() => turnsResize?.disconnect())
  const observeTurnsNode = (node: HTMLElement) => {
    if (!turnsResize) return
    turnsResize.observe(node)
    onCleanup(() => turnsResize.unobserve(node))
  }

  const closeMenu = () => setMenu(undefined)
  const closePopover = () => {
    setPopover({
      open: false,
      itemID: undefined,
      draftAnchor: undefined,
      prompt: emptyQuickPrompt(),
    })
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
      prompt: emptyQuickPrompt(),
      channelMode: "opencode",
    })
    queueMicrotask(() => editorEl?.focus())
  }

  const openItem = (item: QuickQAItem, origin?: { left: number; top: number }) => {
    closeMenu()
    const fallbackLeft = Math.round((window.innerWidth - 560) / 2)
    const fallbackTop = Math.round(window.innerHeight * 0.14)
    const pos = clampPopoverPosition(origin?.left ?? fallbackLeft, origin?.top ?? fallbackTop)
    console.debug(`[quick-qa] open item id=${item.id} turns=${item.turns.length}`)
    setPopover({
      open: true,
      itemID: item.id,
      draftAnchor: undefined,
      left: pos.left,
      top: pos.top,
      prompt: emptyQuickPrompt(),
      channelMode: item.qaChannel ? "session-channel" : "opencode",
    })
    queueMicrotask(() => {
      setTurnsFollow(true, "open-item")
      scrollTurnsToBottom("open-item")
      editorEl?.focus()
    })
  }

  // Handle jump-to-QA requests originating from ForkMap side cards.
  createEffect(() => {
    const pending = quickQA.consumeOpen(props.sessionID)
    if (!pending) return
    openItem(pending)
  })

  // Auto-close the floating Quick Q&A popover and context menu when switching to
  // Session Tree (ForkMap) or opening any other modal dialog.
  createEffect(
    on(
      () => dialog.active?.id,
      (curr, prev) => {
        if (!curr || curr === prev) return
        if (!popover.open && !menu()) return
        console.debug(`[quick-qa] auto-close on dialog open dialog=${curr}`)
        closeMenu()
        closePopover()
      },
      { defer: true },
    ),
  )

  // Reopen/reload: pull the QA child session's messages so user-turn image parts can be rendered.
  createEffect(() => {
    if (!popover.open) return
    const item = activeItem()
    if (!item?.qaSessionID || !item.turns.some((t) => t.role === "user")) return
    void quickQA.loadHistory(item)
  })

  // Auto-scroll turns list as assistant streams.
  createEffect(() => {
    const item = activeItem()
    if (!popover.open || !item) return
    const lastTurn = item.turns.at(-1)
    void lastTurn?.text.length
    queueMicrotask(() => {
      scrollTurnsToBottom("stream")
    })
  })

  const submitQuestion = async () => {
    const anchor = activeAnchor()
    if (!anchor || !canSend()) return
    const draft = clonePromptParts(popover.prompt)
    const question = quickPromptText(draft).trim()
    const hasImages = draft.some((p) => p.type === "image")
    if (!question && !hasImages) return
    setPopover("history", (prev) => [...prev.slice(-19), draft])
    setPopover("prompt", reconcile(emptyQuickPrompt()))
    const result = await quickQA.ask({
      anchor,
      question: question || "Please analyze the attached image(s).",
      prompt: draft,
      itemID: popover.itemID,
      sessionModel: props.sessionModel?.(),
      sessionAgent: props.sessionAgent?.(),
      model: effectiveModel(),
      agent: effectiveAgent(),
      variant: popover.selectedVariant,
      channel: activeChannel(),
    })
    if (result && !popover.itemID) {
      setPopover({ itemID: result.id, draftAnchor: undefined })
    }
    console.debug(`[quick-qa] submitted follow=${stickTurnsToBottom ? 1 : 0}`)
    queueMicrotask(() => {
      scrollTurnsToBottom("submit")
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
  const [annotations, setAnnotations] = createStore<Record<string, AnnotationLayout | undefined>>({})
  let layoutFrame: number | undefined

  const measureAnnotations = () => {
    layoutFrame = undefined
    const content = props.contentRoot()
    const items = sessionItems()
    if (!content || !items.length) {
      for (const key of Object.keys(annotations)) setAnnotations(key, undefined)
      return
    }
    // Mutations in unrelated virtual rows must not force a layout read.
    let contentRect: DOMRect | undefined

    const seen = new Set<string>()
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
      contentRect ??= content.getBoundingClientRect()
      if (!contentRect.width && !contentRect.height) return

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
        seen.add(item.id)
        setAnnotations(
          item.id,
          reconcile({
            item,
            rects,
            badge: {
              left: Math.min(maxLeft, last.left + last.width),
              top: last.top,
            },
          }),
        )
      } else {
        // Fallback badge pinned near the top-right of the last candidate scope when DOM cannot be exact-matched.
        const fallbackScope = candidates[candidates.length - 1]
        const scopeRect = fallbackScope.getBoundingClientRect()
        if (scopeRect.width > 0 && scopeRect.height > 0) {
          seen.add(item.id)
          setAnnotations(
            item.id,
            reconcile({
              item,
              rects: [],
              badge: {
                left: Math.max(8, scopeRect.right - contentRect.left - 56),
                top: scopeRect.top - contentRect.top + 4,
              },
            }),
          )
        }
      }
    }
    for (const key of Object.keys(annotations)) {
      if (!seen.has(key)) setAnnotations(key, undefined)
    }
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
    const mutation = new MutationObserver((records) => {
      const relevant = records.some((record) => {
        const target = record.target instanceof Element ? record.target : record.target.parentElement
        return !target?.closest("[data-quick-qa-overlay]")
      })
      if (relevant) scheduleMeasure()
    })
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
              <For each={sessionItems()}>
                {(item) => {
                  const entry = () => annotations[item.id]
                  const isActive = () => popover.open && popover.itemID === item.id
                  const isHovered = () => hoveredID() === item.id
                  const qaCount = () => Math.max(1, item.turns.filter((t) => t.role === "user").length)
                  return (
                    <Show when={entry()}>
                      {(layout) => (
                        <>
                          <For each={layout().rects}>
                            {(rect) => (
                              <div
                                class="quick-qa-highlight-rect"
                                data-quick-qa-id={item.id}
                                data-hovered={isHovered() ? "true" : undefined}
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
                            data-quick-qa-id={item.id}
                            data-active={isActive() ? "true" : undefined}
                            title={quickQATitle(item, 100)}
                            style={{
                              left: `${layout().badge.left}px`,
                              top: `${layout().badge.top}px`,
                            }}
                            onPointerEnter={() => setHoveredID(item.id)}
                            onPointerLeave={() => setHoveredID((prev) => (prev === item.id ? undefined : prev))}
                            onFocus={() => setHoveredID(item.id)}
                            onBlur={() => setHoveredID((prev) => (prev === item.id ? undefined : prev))}
                            onPointerDown={(event) => {
                              event.stopPropagation()
                              event.preventDefault()
                            }}
                            onMouseDown={(event) => {
                              event.stopPropagation()
                              event.preventDefault()
                            }}
                            onClick={(event) => {
                              event.stopPropagation()
                              const rect = event.currentTarget.getBoundingClientRect()
                              openItem(item, { left: rect.right + 10, top: rect.top - 12 })
                            }}
                          >
                            <Icon name="speech-bubble" size="small" />
                            <span>{qaCount()}</span>
                          </button>
                        </>
                      )}
                    </Show>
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
              data-waiting={activeWaiting() ? "true" : undefined}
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

              <div
                ref={(el) => {
                  turnsEl = el
                  lastTurnsTop = el.scrollTop
                }}
                class="quick-qa-turns"
                onScroll={handleTurnsScroll}
              >
                <For each={activeItem()?.turns ?? []}>
                  {(turn) => (
                    <div ref={observeTurnsNode} class="quick-qa-turn" data-role={turn.role}>
                      <Show when={turn.role === "user" && quickQA.turnImages(activeItem(), turn.id)}>
                        {(images) => (
                          <Show when={images().length > 0}>
                            <div class="quick-qa-turn-images" data-count={images().length}>
                              <For each={images()}>
                                {(image) => (
                                  <img
                                    class="quick-qa-turn-image"
                                    src={image.url}
                                    alt={image.filename || language.t("model.input.image")}
                                    title={image.filename}
                                    loading="lazy"
                                  />
                                )}
                              </For>
                            </div>
                          </Show>
                        )}
                      </Show>
                      <Markdown
                        text={turn.role === "user" ? formatUserMessageMarkdown(turn.text) : turn.text}
                        math="full"
                      />
                    </div>
                  )}
                </For>
                <Show when={activeBusy() && !activeWaiting()}>
                  <div ref={observeTurnsNode} class="quick-qa-status" data-slot="session-turn-thinking">
                    <Icon name="lightbulb" size="small" />
                    <TextShimmer text={language.t("sessionGraph.quickQAThinking")} active />
                  </div>
                </Show>
              </div>

              <Show when={activeError()}>
                {(err) => (
                  <p class="quick-qa-error" role="alert">
                    {err()}
                  </p>
                )}
              </Show>

              <Show when={activeQADirectory()}>
                {(dir) => (
                  <QuickAssistantRequests
                    directory={dir()}
                    permissions={activePermissions()}
                    questions={activeQuestions()}
                  />
                )}
              </Show>

              <Show when={!activeWaiting()}>
                <div class="quick-qa-composer-wrap">
                <form
                  id={formID}
                  data-prompt-composer={formID}
                  data-prompt-kind="quick"
                  data-prompt-scope="quick-qa"
                  data-prevent-autofocus
                  class="quick-qa-composer"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void submitQuestion()
                  }}
                >
                  <QuickAssistantEditor
                    setRef={(el) => {
                      editorEl = el
                    }}
                    prompt={popover.prompt}
                    directory={props.directory}
                    scope="quick-qa"
                    agents={availableAgents()}
                    commands={availableCommands()}
                    history={popover.history}
                    placeholder={language.t("sessionGraph.quickQAPlaceholder")}
                    onChange={(next) => setPopover("prompt", reconcile(next))}
                    onClose={closePopover}
                    onSend={() => void submitQuestion()}
                  />
                  <div class="quick-qa-composer-bar">
                    <Show when={sessionChannel() || activeItem()?.qaChannel}>
                      <Select
                        triggerVariant="inline"
                        options={["opencode", "session-channel"] as const}
                        current={activeChannel() ? "session-channel" : "opencode"}
                        label={channelLabel}
                        disabled={channelLocked()}
                        onSelect={(mode) => mode && setPopover("channelMode", mode)}
                        class="min-w-0 max-w-[150px] shrink-0"
                        valueClass="truncate"
                        triggerStyle={{ "max-width": "100%" }}
                        triggerProps={{
                          "data-action": "quick-qa-channel-select",
                          "aria-label": "Channel",
                        }}
                      />
                    </Show>
                    <Show
                      when={!activeChannel()}
                      fallback={
                        <Show when={activeChannel()?.model}>
                          {(m) => <span class="truncate text-12-regular text-text-weak px-1">{m()}</span>}
                        </Show>
                      }
                    >
                      <Show when={availableAgents().length > 0}>
                        <Select
                          triggerVariant="inline"
                          options={availableAgents().map((a) => a.name)}
                          current={effectiveAgent()}
                          label={(name) => name.charAt(0).toUpperCase() + name.slice(1)}
                          onSelect={(name) => name && setPopover("selectedAgent", name)}
                          class="min-w-0 max-w-[130px] shrink-0"
                          valueClass="truncate"
                          triggerStyle={{ "max-width": "100%" }}
                          triggerProps={{
                            "data-action": "quick-qa-agent-select",
                            "aria-label": language.t("command.agent.cycle"),
                          }}
                        />
                      </Show>
                      <ModelSelectorPopover
                        model={boundModel}
                        showSummary
                        triggerAs={Button}
                        triggerProps={{
                          type: "button",
                          variant: "ghost",
                          size: "normal",
                          "data-select-trigger": "inline",
                          class: "min-w-0 max-w-[min(280px,52%)] shrink group",
                          "data-action": "quick-qa-model-select",
                          "aria-label": language.t("command.model.choose"),
                        }}
                      >
                        <span class="truncate">{modelLabel()}</span>
                        <Show when={boundModel.variant.current()}>
                          {(v) => <span class="shrink-0 text-text-weaker capitalize">· {v()}</span>}
                        </Show>
                        <Icon name="chevron-down" size="small" class="shrink-0" />
                      </ModelSelectorPopover>
                    </Show>
                    <div class="min-w-0 flex-1" />
                    <Tooltip
                      placement="top"
                      value={activeBusy() ? language.t("prompt.action.stop") : language.t("prompt.action.send")}
                      class="shrink-0"
                    >
                      <IconButton
                        type="button"
                        onClick={() =>
                          activeBusy() && popover.itemID ? void quickQA.stop(popover.itemID) : void submitQuestion()
                        }
                        data-action="quick-qa-submit"
                        icon={activeBusy() ? "stop" : claudeTheme() ? "arrow-up" : "arrow-up-bold"}
                        variant="primary"
                        iconSize="normal"
                        class="size-8 shrink-0 rounded-full shadow-xs-border disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={!activeBusy() && !canSend()}
                        aria-label={activeBusy() ? language.t("prompt.action.stop") : language.t("prompt.action.send")}
                      />
                    </Tooltip>
                  </div>
                </form>
              </div>
              </Show>
            </section>
          </Portal>
        )}
      </Show>
    </>
  )
}
