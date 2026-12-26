import {
  For,
  Show,
  createMemo,
  createResource,
  createSignal,
  createRenderEffect,
  on,
  onCleanup,
  onMount,
} from "solid-js"
import { Markdown } from "@opencode-ai/ui/markdown"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { createStore } from "solid-js/store"
import { useNavigate } from "@solidjs/router"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useGlobalSDK } from "@/context/global-sdk"
import { useQuickQA } from "@/context/quick-qa"
import { formatQuickQAPreview, quickQASnippet, quickQATitle, type QuickQAItem } from "@/context/quick-qa-model"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { Identifier } from "@/utils/id"
import { cachedForkFamily, useForkData, type Branch, type TimelineBranch } from "./fork-data"
import { DialogForkBranch } from "./fork-dialog"
import {
  forkFailure,
  nativeFork,
  supportsAnchor,
  supportsNativeHistoryFork,
  type ForkAnchor,
} from "./fork-state"
import { previewBlocks } from "./preview-blocks"
import { forkTree, type Bubble } from "./fork-tree"
import { fitViewport, graphSessionHref, zoomViewport, type Point } from "./model"
import "./session-graph.css"
import "./fork-map.css"

const pitch = 284
const step = 106
const gap = 30
const bubbleHalfWidth = 127
const qaCardWidth = 224
const qaCardHeight = 76
const qaCardGapX = 26
const qaCardStepY = 84
const x = (b: Bubble) => (b.column + 0.5) * pitch
const y = (b: Bubble) => b.row * step + gap / 2

function PinIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M9.8 2.2L13.8 6.2L12.6 7.4L11.6 7L9 9.6L9.4 11.4L8.3 12.5L5.7 9.9L2.5 13.5L6.1 10.3L3.5 7.7L4.6 6.6L6.4 7L9 4.4L8.6 3.4L9.8 2.2Z"
        stroke="currentColor"
        stroke-width="1.35"
        stroke-linejoin="round"
      />
    </svg>
  )
}

function QaConnector(props: {
  fromX: number
  fromY: number
  toX: number
  toY: number
}) {
  const minX = Math.min(props.fromX, props.toX) - 6
  const minY = Math.min(props.fromY, props.toY) - 6
  const width = Math.abs(props.toX - props.fromX) + 12
  const height = Math.abs(props.toY - props.fromY) + 12
  const sx = props.fromX - minX
  const sy = props.fromY - minY
  const ex = props.toX - minX
  const ey = props.toY - minY
  const mx = (sx + ex) / 2
  return (
    <svg
      aria-hidden="true"
      class="absolute text-text-interactive-base pointer-events-none"
      width={width}
      height={height}
      style={{ left: `${minX}px`, top: `${minY}px`, opacity: 0.72 }}
    >
      <path
        fill="none"
        stroke="currentColor"
        stroke-width="1.35"
        stroke-dasharray="3 2.5"
        d={`M${sx} ${sy} C${mx} ${sy} ${mx} ${ey} ${ex} ${ey}`}
      />
      <circle cx={sx} cy={sy} r="2.5" fill="currentColor" />
    </svg>
  )
}

function Connector(props: { from: Bubble; to: Bubble }) {
  const dx = x(props.from) - x(props.to)
  const start = Math.max(0, dx) + 5
  const end = start - dx
  return (
    <svg
      aria-hidden="true"
      class="absolute text-text-weak pointer-events-none"
      width={Math.abs(dx) + 10}
      height={gap}
      style={{ left: `${x(props.to) - end}px`, top: `${y(props.to) - gap}px` }}
    >
      <path fill="none" stroke="currentColor" stroke-width="1.4" d={`M${start} 0 C${start} 24 ${end} 6 ${end} 26`} />
      <path fill="currentColor" d={`M${end} 29 l-4 -6 h8 Z`} />
    </svg>
  )
}

function PreviewBody(props: { text: string }) {
  const blocks = previewBlocks(props.text)
  const [count, setCount] = createSignal(1)
  let end!: HTMLDivElement
  onMount(() => {
    if (blocks.length <= 1) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return
        observer.disconnect()
        setCount((n) => n + 1)
        if (count() < blocks.length) observer.observe(end)
      },
      { root: end.parentElement, rootMargin: "0px 0px 240px" },
    )
    observer.observe(end)
    onCleanup(() => observer.disconnect())
  })
  return (
    <>
      <For each={blocks.slice(0, count())}>{(block) => <Markdown text={block} />}</For>
      <div ref={end} aria-hidden="true" />
    </>
  )
}

export function ForkMap(props: {
  panel?: HTMLElement
  directory: string
  sessionID: string
  activeId?: string
  initial?: TimelineBranch
}) {
  const [bounds, setBounds] = createSignal(props.panel?.getBoundingClientRect())
  onMount(() => {
    const panel = props.panel
    if (!panel) return
    const measure = () => setBounds(panel.getBoundingClientRect())
    const observer = new ResizeObserver(measure)
    observer.observe(panel)
    window.addEventListener("resize", measure)
    onCleanup(() => {
      observer.disconnect()
      window.removeEventListener("resize", measure)
    })
  })
  const language = useLanguage()
  const dialog = useDialog()
  const layout = useLayout()
  const sdk = useGlobalSDK()
  const quickQA = useQuickQA()
  const navigate = useNavigate()
  const load = useForkData()
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [data, { refetch, mutate }] = createResource(() =>
    load(props.directory, props.sessionID, controller.signal, props.initial),
  )
  const initial = cachedForkFamily(props.directory, props.sessionID) ?? (props.initial ? [props.initial.branch] : [])
  const tree = createMemo(() => {
    const branches = data.error ? [] : data.loading ? initial : (data() ?? [])
    return forkTree(branches, props.sessionID, props.activeId)
  })
  createRenderEffect(() => {
    const ids = Array.from(new Set(tree().nodes.map((b) => b.branch.node.id)))
    if (ids.length) quickQA.ensureLoaded(ids)
  })
  const [composer, setComposer] = createStore({
    bubble: undefined as Bubble | undefined,
    left: 0,
    top: 0,
    text: "",
    busy: false,
    error: "",
  })
  let composerInput: HTMLTextAreaElement | undefined
  const closeComposer = () => {
    if (composer.busy) return
    setComposer({ bubble: undefined, text: "", error: "" })
  }
  const openComposer = (bubble: Bubble, origin: { left: number; top: number }) => {
    closeMenu()
    dismiss()
    const canvas = viewport.getBoundingClientRect()
    const width = Math.min(340, canvas.width - 24)
    const height = 176
    const left = Math.max(12, Math.min(origin.left, canvas.width - width - 12))
    const top = Math.max(12, Math.min(origin.top, canvas.height - height - 12))
    console.debug(`[fork-map] inline-composer session=${bubble.branch.node.id} message=${bubble.message?.id ?? "end"}`)
    setComposer({ bubble, left, top, text: "", busy: false, error: "" })
    queueMicrotask(() => composerInput?.focus())
  }
  const submitInlineFork = async () => {
    const bubble = composer.bubble
    const prompt = composer.text.trim()
    if (!bubble || !prompt || composer.busy) return
    const { node } = bubble.branch
    if (!node.directory || node.access !== "live") return
    const anchor = bubbleAnchor(bubble)
    const scope = { directory: node.directory, workspace: node.workspaceID }
    const client = sdk.forDomain(domainFromDirectory(node.directory)).createClient({
      directory: node.directory,
      throwOnError: true,
    })
    setComposer({ busy: true, error: "" })
    console.debug(
      `[fork-map] inline-fork start session=${node.id} anchor=${anchor.kind === "message" ? `${anchor.side}:${anchor.messageID}` : "end"}`,
    )
    try {
      const source = (await client.session.get({ ...scope, sessionID: node.id })).data
      if (!source) throw new Error(language.t("sessionGraph.fork.failed"))
      const { strategy, target } = nativeFork(source.channel)
      const requestID = crypto.randomUUID()
      const previewResult = await client.session.forkPreview({
        ...scope,
        sessionID: node.id,
        requestID,
        strategy,
        anchor,
        target,
      })
      if (!previewResult.data?.snapshot) throw new Error(language.t("sessionGraph.fork.failed"))
      const forkResult = await client.session.fork({
        ...scope,
        sessionID: node.id,
        requestID,
        strategy,
        anchor,
        target,
        expectedSnapshot: previewResult.data.snapshot,
      })
      const created = forkResult.data
      if (!created?.id || !created.directory) throw new Error(language.t("sessionGraph.fork.failed"))

      // Inherit agent/model/variant from the latest user message at or before the fork cut for native sessions.
      const sourceMessages = bubble.branch.messages
      const cutoff =
        anchor.kind === "message"
          ? (() => {
              const i = sourceMessages.findIndex((m) => m.id === anchor.messageID)
              return i >= 0 ? i + Number(anchor.side === "after") : sourceMessages.length
            })()
          : sourceMessages.length
      const inherited =
        [...sourceMessages.slice(0, cutoff)].reverse().find((m) => m.role === "user" && m.model) ??
        [...sourceMessages].reverse().find((m) => m.role === "user" && m.model)
      const messageID = Identifier.ascending("message")

      const targetClient = sdk.forDomain(domainFromDirectory(created.directory)).createClient({
        directory: created.directory,
        throwOnError: true,
      })
      await targetClient.session.promptAsync({
        directory: created.directory,
        workspace: created.workspaceID,
        sessionID: created.id,
        messageID,
        ...(!source.channel && inherited ? { agent: inherited.agent, model: inherited.model } : {}),
        parts: [{ type: "text", text: prompt }],
      })
      console.debug(
        `[fork-map] inline-fork prompt sent session=${created.id} messageID=${messageID} model=${inherited?.model ? `${inherited.model.providerID}/${inherited.model.modelID}` : "channel-default"}`,
      )

      // Immediately insert the new branch and real-ID user message bubble into the graph.
      const prefix = strategy === "native-copy" ? sourceMessages.slice(0, cutoff) : []
      const optimistic: Branch = {
        node: {
          id: created.id,
          directory: created.directory,
          workspaceID: created.workspaceID,
          title: created.title || prompt.slice(0, 60),
          access: "live",
          openable: true,
          runtime: "busy",
        },
        edge: {
          id: `fork:${node.id}:${created.id}`,
          type: "fork",
          source: node.id,
          target: created.id,
          strategy,
          anchor,
        },
        messages: [
          ...prefix,
          {
            id: messageID,
            role: "user",
            userID: messageID,
            text: prompt,
            ...(!source.channel && inherited ? { agent: inherited.agent, model: inherited.model } : {}),
          },
        ],
      }
      mutate((current) => {
        const list = current ?? initial
        if (list.some((item) => item.node.id === created.id)) return list
        return [...list, optimistic]
      })
      setComposer({ bubble: undefined, text: "", busy: false, error: "" })
      console.debug(`[fork-map] inline-fork created session=${created.id} strategy=${strategy}`)
    } catch (error) {
      const detail = forkFailure(error)
      console.warn(`[fork-map] inline-fork failed session=${node.id} code=${detail.code ?? "unknown"}`, error)
      setComposer({ busy: false, error: detail.code ? `${detail.code}: ${detail.message}` : detail.message })
    }
  }
  const open = (bubble: Bubble) => {
    closeMenu()
    closeComposer()
    const { node } = bubble.branch
    const href = graphSessionHref(node, base64Encode, bubble.message?.id)
    if (!href || !node.directory) return
    layout.sessionBar.open(node.directory, node.id, node.title)
    dialog.close()
    console.debug(`[fork-map] jump session=${node.id} message=${bubble.message?.id ?? "end"}`)
    navigate(href, { scroll: false })
  }
  const canFork = (bubble: Bubble) => {
    const { node } = bubble.branch
    if (!node.directory || node.access !== "live") return false
    const anchor = bubbleAnchor(bubble)
    const strategies = node.capabilities?.strategies
    if (strategies?.length) {
      return strategies.some((item) => item.strategy !== "context-seed" && supportsAnchor(item, anchor))
    }
    return supportsNativeHistoryFork(props.initial?.owner)
  }
  const bubbleAnchor = (bubble: Bubble): ForkAnchor => {
    const message = bubble.message
    if (message) {
      return {
        kind: "message",
        store: "legacy",
        messageID: message.id,
        side: message.role === "user" ? "before" : "after",
      }
    }
    return { kind: "end", basis: "local-snapshot" }
  }
  const fork = (bubble: Bubble) => {
    closeMenu()
    closeComposer()
    dismiss()
    const { node } = bubble.branch
    if (!node.directory || node.access !== "live") return
    const anchor = bubbleAnchor(bubble)
    const messages = bubble.branch.messages
      .filter((m) => m.text)
      .map((m) => ({ id: m.id, text: m.text, role: m.role, store: "legacy" as const }))
    console.debug(
      `[fork-map] fork session=${node.id} anchor=${anchor.kind === "message" ? `${anchor.side}:${anchor.messageID}` : "end"}`,
    )
    dialog.showForOwner(() => (
      <DialogForkBranch
        directory={node.directory!}
        workspace={node.workspaceID}
        sessionID={node.id}
        anchor={anchor}
        automatic
        messages={messages}
      />
    ))
  }
  let viewport!: HTMLDivElement
  const [menu, setMenu] = createSignal<{ bubble: Bubble; left: number; top: number }>()
  const closeMenu = () => setMenu(undefined)
  const openMenu = (event: MouseEvent, bubble: Bubble) => {
    event.preventDefault()
    event.stopPropagation()
    dismiss()
    const canvas = viewport.getBoundingClientRect()
    const menuWidth = 184
    const menuHeight = 132
    const left = Math.max(12, Math.min(event.clientX - canvas.left, canvas.width - menuWidth - 12))
    const top = Math.max(12, Math.min(event.clientY - canvas.top, canvas.height - menuHeight - 12))
    console.debug(`[fork-map] context-menu session=${bubble.branch.node.id} message=${bubble.message?.id ?? "end"}`)
    setMenu({ bubble, left, top })
  }
  type PreviewPayload = {
    key: string
    title: string
    subtitle?: string
    text: string
    bubble?: Bubble
    qaItem?: QuickQAItem
  }
  type HoverPreview = PreviewPayload & {
    left?: number
    right?: number
    top?: number
    bottom?: number
    width: number
    fit?: boolean
    height: number
  }
  type PinnedPreview = PreviewPayload & {
    id: string
    left: number
    top: number
    width: number
    height: number
    z: number
  }
  const [preview, setPreview] = createSignal<HoverPreview>()
  const [pinned, setPinned] = createStore<PinnedPreview[]>([])
  let topZ = 1
  let hoverPreviewEl: HTMLElement | undefined
  let pinnedDrag: { id: string; pointerId: number; dx: number; dy: number } | undefined

  const bringPinnedToFront = (id: string) => {
    const idx = pinned.findIndex((item) => item.id === id)
    if (idx < 0) return
    setPinned(idx, "z", ++topZ)
  }

  const unpinPreview = (id: string) => {
    const next = pinned.filter((item) => item.id !== id)
    console.debug(`[fork-map] preview unpinned id=${id} remaining=${next.length}`)
    setPinned(next)
  }

  const pinCurrentPreview = (item: HoverPreview) => {
    const canvas = viewport.getBoundingClientRect()
    const measured = hoverPreviewEl?.getBoundingClientRect()
    const rawW = measured?.width || item.width
    const rawH = measured?.height || Math.min(item.height, 440)
    const width = Math.max(260, Math.min(rawW, canvas.width - 24))
    const height = Math.max(160, Math.min(rawH, canvas.height - 24))
    const rawLeft = measured
      ? measured.left - canvas.left
      : item.left !== undefined
        ? item.left
        : item.right !== undefined
          ? canvas.width - item.right - width
          : 16
    const rawTop = measured
      ? measured.top - canvas.top
      : item.top !== undefined
        ? item.top
        : item.bottom !== undefined
          ? canvas.height - item.bottom - height
          : 16
    const left = Math.max(12, Math.min(rawLeft, canvas.width - width - 12))
    const top = Math.max(12, Math.min(rawTop, canvas.height - height - 12))

    const existingIndex = pinned.findIndex((entry) => entry.key === item.key)
    if (existingIndex >= 0) {
      setPinned(existingIndex, "z", ++topZ)
      dismiss()
      console.debug(`[fork-map] preview already pinned key=${item.key}; focused`)
      return
    }
    const id = crypto.randomUUID()
    setPinned(pinned.length, {
      id,
      key: item.key,
      title: item.title,
      subtitle: item.subtitle,
      text: item.text,
      bubble: item.bubble,
      qaItem: item.qaItem,
      left,
      top,
      width,
      height,
      z: ++topZ,
    })
    dismiss()
    console.debug(`[fork-map] preview pinned id=${id} key=${item.key} total=${pinned.length}`)
  }

  const onPinnedHeadPointerDown = (event: PointerEvent, item: PinnedPreview) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return
    event.stopPropagation()
    bringPinnedToFront(item.id)
    const target = event.currentTarget as HTMLElement
    target.setPointerCapture(event.pointerId)
    pinnedDrag = {
      id: item.id,
      pointerId: event.pointerId,
      dx: event.clientX - item.left,
      dy: event.clientY - item.top,
    }
  }

  const onPinnedHeadPointerMove = (event: PointerEvent) => {
    if (!pinnedDrag || pinnedDrag.pointerId !== event.pointerId) return
    const idx = pinned.findIndex((entry) => entry.id === pinnedDrag!.id)
    if (idx < 0) return
    const canvas = viewport.getBoundingClientRect()
    const card = pinned[idx]
    const left = Math.max(8, Math.min(event.clientX - pinnedDrag.dx, canvas.width - Math.min(card.width, 140) - 8))
    const top = Math.max(8, Math.min(event.clientY - pinnedDrag.dy, canvas.height - 48))
    setPinned(idx, { left, top })
  }

  const onPinnedHeadLostCapture = () => {
    pinnedDrag = undefined
  }

  let timer: ReturnType<typeof setTimeout>
  const dismiss = () => {
    clearTimeout(timer)
    setPreview(undefined)
  }
  const leave = () => {
    clearTimeout(timer)
    timer = setTimeout(dismiss, 160)
  }
  onCleanup(() => clearTimeout(timer))
  const showPreview = (button: HTMLElement, payload?: PreviewPayload) => {
    dismiss()
    if (!payload?.text || menu() || composer.bubble) return
    timer = setTimeout(() => {
      const rect = button.getBoundingClientRect()
      const canvas = viewport.getBoundingClientRect()
      const right = canvas.right - rect.right
      const left = rect.left - canvas.left
      const space = Math.max(left, right) - 28
      const maxWidth = Math.round(Math.max(480, Math.min(820, canvas.width * 0.56)))
      const maxHeight = Math.round(Math.max(420, Math.min(720, canvas.height * 0.72)))
      const width = Math.min(maxWidth, canvas.width - 24, space >= 300 ? space : Infinity)
      const height = Math.min(maxHeight, canvas.height - 24)
      const below = canvas.bottom - rect.bottom
      const above = rect.top - canvas.top
      if (space >= 300) {
        const inset = Math.max(12, Math.min(above, below, canvas.height - height - 12))
        setPreview({
          ...payload,
          width,
          fit: true,
          height,
          ...(below >= above ? { top: inset } : { bottom: inset }),
          ...(right >= left
            ? { left: rect.right - canvas.left + 14 }
            : { right: canvas.right - rect.left + 14 }),
        })
        return
      }
      // On narrow panels use the larger gap above or below the bubble.
      const available = Math.min(height, Math.max(above, below) - 28)
      if (available <= 0) return
      setPreview({
        ...payload,
        width,
        height: available,
        left: (canvas.width - width) / 2,
        ...(below >= above ? { top: rect.bottom - canvas.top + 14 } : { bottom: canvas.bottom - rect.top + 14 }),
      })
    }, 260)
  }
  const [view, setView] = createStore({ x: 0, y: 0, zoom: 1 })
  const [collapsed, setCollapsed] = createSignal(false)
  const toolbarLabel = () => language.t(collapsed() ? "sessionGraph.showTools" : "sessionGraph.hideTools")
  const [size, setSize] = createStore({ width: 0, height: 0 })
  const fitted = createMemo(() =>
    fitViewport(
      { width: tree().columns * pitch, height: tree().rows * step },
      { width: size.width, height: size.height - (collapsed() ? 0 : 72) },
      0.001,
    ),
  )
  const fit = () => setView(fitted())
  // Thin out grid points at overview scales so the dots never merge.
  const grid = () => 20 * view.zoom * 2 ** Math.max(0, Math.ceil(Math.log2(0.6 / view.zoom)))
  const center = (bubble = tree().active, zoom = 1) => {
    if (!bubble) return fit()
    setView({ x: size.width / 2 - x(bubble) * zoom, y: size.height / 2 - (bubble.row + 0.5) * step * zoom, zoom })
  }
  const zoom = (factor: number, pivot: Point = { x: size.width / 2, y: size.height / 2 }) =>
    setView(zoomViewport(view, factor, pivot, Math.min(0.15, fitted().zoom)))
  const keyboard = (event: KeyboardEvent) => {
    if (event.key === "Escape" && (menu() || composer.bubble)) {
      if (menu()) closeMenu()
      else closeComposer()
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if ((event.target as Element).closest(".fork-preview, .fork-context-menu, .fork-composer")) return
    if (event.altKey || event.metaKey || event.ctrlKey) return
    switch (event.key) {
      case "Home":
        fit()
        break
      case "0":
        center()
        break
      case "+":
      case "=":
        zoom(1.2)
        break
      case "-":
        zoom(1 / 1.2)
        break
      case "ArrowLeft":
        setView("x", view.x + 80)
        break
      case "ArrowRight":
        setView("x", view.x - 80)
        break
      case "ArrowUp":
        setView("y", view.y + 80)
        break
      case "ArrowDown":
        setView("y", view.y - 80)
        break
      default:
        return
    }
    dismiss()
    closeMenu()
    event.preventDefault()
    event.stopPropagation()
  }
  const content = () => {
    let drag: (Point & { id: number }) | undefined
    createRenderEffect(
      on(tree, (next, previous) => {
        dismiss()
        closeMenu()
        if (!next.active || !previous?.active) return
        setView({
          x: view.x + (x(previous.active) - x(next.active)) * view.zoom,
          y: view.y + (y(previous.active) - y(next.active)) * view.zoom,
        })
      }),
    )
    onMount(() => {
      setSize({ width: viewport.clientWidth, height: viewport.clientHeight })
      center()
      const resize = new ResizeObserver(() => {
        dismiss()
        closeMenu()
        const width = viewport.clientWidth
        const height = viewport.clientHeight
        setView({ x: view.x + (width - size.width) / 2, y: view.y + (height - size.height) / 2 })
        setSize({ width, height })
      })
      resize.observe(viewport)
      const wheel = (event: WheelEvent) => {
        if ((event.target as Element).closest(".fork-preview, .fork-context-menu, .fork-composer")) return
        dismiss()
        closeMenu()
        event.preventDefault()
        event.stopPropagation()
        const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1
        const page = event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        const delta = event.deltaY * (page ? size.height : unit)
        // Chromium sends trackpad pinches as Ctrl+wheel.
        if (!event.ctrlKey) {
          setView({ x: view.x - event.deltaX * (page ? size.width : unit), y: view.y - delta })
          return
        }
        const rect = viewport.getBoundingClientRect()
        zoom(Math.exp(-Math.max(-100, Math.min(100, delta)) * 0.005), {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        })
      }
      viewport.addEventListener("wheel", wheel, { passive: false })
      onCleanup(() => {
        resize.disconnect()
        viewport.removeEventListener("wheel", wheel)
      })
    })
    return (
      <div
        ref={viewport}
        class="session-graph-canvas fork-map"
        data-testid="fork-map"
        role="group"
        tabIndex={0}
        aria-label={language.t("sessionGraph.tree")}
        data-zoom={view.zoom}
        data-x={view.x}
        data-y={view.y}
        style={{
          "background-position": `${view.x}px ${view.y}px`,
          "background-size": `${grid()}px ${grid()}px`,
        }}
        onKeyDown={keyboard}
        onContextMenu={(event) => {
          if (!(event.target as Element).closest(".fork-bubble, .fork-context-menu")) closeMenu()
        }}
        onPointerDown={(event) => {
          const target = event.target as Element
          if (!target.closest(".fork-context-menu")) closeMenu()
          if (
            !event.isPrimary ||
            event.button !== 0 ||
            target.closest("button, .fork-preview, .fork-context-menu, .fork-composer")
          )
            return
          dismiss()
          viewport.focus({ preventScroll: true })
          viewport.setPointerCapture(event.pointerId)
          drag = { id: event.pointerId, x: event.clientX - view.x, y: event.clientY - view.y }
        }}
        onPointerMove={(event) => {
          if (drag?.id !== event.pointerId) return
          setView({ x: event.clientX - drag.x, y: event.clientY - drag.y })
        }}
        onLostPointerCapture={() => {
          drag = undefined
        }}
      >
        <div
          class="session-graph-plane"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}
        >
          <For each={tree().nodes}>
            {(bubble) => {
              const { node, failed } = bubble.branch
              const message = bubble.message
              const role = () =>
                message ? language.t(message.role === "user" ? "share.user" : "share.assistant") : "Fork"
              const bubblePreview = (): PreviewPayload | undefined =>
                message?.text
                  ? {
                      key: `bubble:${node.id}:${message.id}`,
                      title: role(),
                      subtitle: node.title,
                      text: message.text,
                      bubble,
                    }
                  : undefined
              const qaItems = createMemo(() =>
                quickQA.forBubble(node.id, message?.userID, message?.role, message?.id),
              )
              const qaSide = createMemo<"right" | "left">(() => {
                const nodes = tree().nodes
                const col = Math.round(bubble.column)
                const rightBusy = nodes.some((other) => other.row === bubble.row && Math.round(other.column) === col + 1)
                const leftBusy = nodes.some((other) => other.row === bubble.row && Math.round(other.column) === col - 1)
                return rightBusy && !leftBusy ? "left" : "right"
              })
              const bubbleCenterY = () => y(bubble) + (step - gap) / 2
              return (
                <>
                  <Show when={bubble.parent}>{(parent) => <Connector from={parent()} to={bubble} />}</Show>
                  <button
                    type="button"
                    class="fork-bubble"
                    data-role={message?.role}
                    data-session={node.id}
                    data-message={message?.id}
                    aria-current={bubble === tree().active ? "location" : undefined}
                    disabled={!graphSessionHref(node, base64Encode)}
                    onPointerEnter={(event) => {
                      if (!drag && event.pointerType !== "touch") showPreview(event.currentTarget, bubblePreview())
                    }}
                    onPointerLeave={leave}
                    onBlur={leave}
                    style={{ left: `${x(bubble)}px`, top: `${y(bubble)}px`, height: `${step - gap}px` }}
                    onClick={() => open(bubble)}
                    onContextMenu={(event) => openMenu(event, bubble)}
                    onFocus={(event) => {
                      if (!event.currentTarget.matches(":focus-visible")) return
                      center(bubble, Math.max(0.8, view.zoom))
                      showPreview(event.currentTarget, bubblePreview())
                    }}
                  >
                    <span class="flex items-center gap-2 text-11-medium text-text-weak">
                      <span class="shrink-0">{role()}</span>
                      <Show when={bubble.first}>
                        <span class="truncate">{node.title}</span>
                      </Show>
                      <Show when={qaItems().length > 0}>
                        <span class="fork-bubble-qa-pill" title={language.t("sessionGraph.quickQA")}>
                          <Icon name="speech-bubble" size="small" />
                          <span>{qaItems().length}</span>
                        </span>
                      </Show>
                      <Show when={bubble === tree().active}>
                        <span class="ml-auto shrink-0 text-text-strong">{language.t("sessionGraph.here")}</span>
                      </Show>
                    </span>
                    <span class="line-clamp-2 text-13-regular leading-5 [overflow-wrap:anywhere]">
                      {message?.text.slice(0, 220) ??
                        (failed
                          ? language.t("sessionGraph.previewFailed")
                          : node.access === "live"
                            ? language.t("sessionGraph.open")
                            : language.t(`sessionGraph.access.${node.access}`))}
                    </span>
                  </button>
                  <For each={qaItems()}>
                    {(qa, index) => {
                      const side = qaSide()
                      const count = () => qaItems().length
                      const cardCenterY = () => bubbleCenterY() + (index() - (count() - 1) / 2) * qaCardStepY
                      const cardLeft = () =>
                        side === "right"
                          ? x(bubble) + bubbleHalfWidth + qaCardGapX
                          : x(bubble) - bubbleHalfWidth - qaCardGapX - qaCardWidth
                      const fromX = () => (side === "right" ? x(bubble) + bubbleHalfWidth : x(bubble) - bubbleHalfWidth)
                      const toX = () => (side === "right" ? cardLeft() : cardLeft() + qaCardWidth)
                      const qaPreview = (): PreviewPayload => ({
                        key: `qa:${qa.id}`,
                        title: language.t("sessionGraph.quickQA"),
                        subtitle: quickQASnippet(qa, 36),
                        text: formatQuickQAPreview(qa, {
                          quote: language.t("sessionGraph.quickQAQuote"),
                          question: language.t("sessionGraph.quickQAQuestion"),
                          answer: language.t("sessionGraph.quickQAAnswer"),
                        }),
                        bubble,
                        qaItem: qa,
                      })
                      return (
                        <>
                          <QaConnector
                            fromX={fromX()}
                            fromY={bubbleCenterY()}
                            toX={toX()}
                            toY={cardCenterY()}
                          />
                          <button
                            type="button"
                            class="fork-qa-card"
                            data-testid="fork-qa-card"
                            data-quick-qa-id={qa.id}
                            style={{
                              left: `${cardLeft()}px`,
                              top: `${cardCenterY() - qaCardHeight / 2}px`,
                            }}
                            onPointerEnter={(event) => {
                              if (!drag && event.pointerType !== "touch") showPreview(event.currentTarget, qaPreview())
                            }}
                            onPointerLeave={leave}
                            onBlur={leave}
                            onClick={(event) => {
                              event.stopPropagation()
                              quickQA.requestOpen(qa.id)
                              open(bubble)
                            }}
                          >
                            <span class="fork-qa-card-head">
                              <Icon name="speech-bubble" size="small" />
                              <span class="shrink-0">{language.t("sessionGraph.quickQA")}</span>
                              <span class="fork-qa-card-snippet">· {quickQASnippet(qa, 22)}</span>
                            </span>
                            <span class="fork-qa-card-question">{quickQATitle(qa, 44)}</span>
                          </button>
                        </>
                      )
                    }}
                  </For>
                </>
              )
            }}
          </For>
        </div>
        <Show when={menu()} keyed>
          {(item) => (
            <div
              class="fork-context-menu"
              data-testid="fork-context-menu"
              role="menu"
              style={{ left: `${item.left}px`, top: `${item.top}px` }}
              onContextMenu={(event) => event.preventDefault()}
            >
              <Show when={canFork(item.bubble)}>
                <button
                  type="button"
                  role="menuitem"
                  class="fork-context-item"
                  data-action="fork-menu-jump"
                  onClick={() => fork(item.bubble)}
                >
                  <Icon name="fork" size="small" />
                  <span>{language.t("sessionGraph.forkAndOpen")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="fork-context-item"
                  data-action="fork-menu-inline"
                  onClick={() => openComposer(item.bubble, { left: item.left, top: item.top })}
                >
                  <Icon name="speech-bubble" size="small" />
                  <span>{language.t("sessionGraph.forkNow")}</span>
                </button>
                <div class="fork-context-sep" role="separator" />
              </Show>
              <button
                type="button"
                role="menuitem"
                class="fork-context-item"
                data-action="fork-menu-open"
                disabled={!graphSessionHref(item.bubble.branch.node, base64Encode)}
                onClick={() => open(item.bubble)}
              >
                <Icon name="arrow-right" size="small" />
                <span>{language.t("sessionGraph.open")}</span>
              </button>
            </div>
          )}
        </Show>
        <Show when={composer.bubble}>
          {(bubble) => (
            <form
              class="fork-composer"
              data-testid="fork-inline-composer"
              style={{ left: `${composer.left}px`, top: `${composer.top}px` }}
              onSubmit={(event) => {
                event.preventDefault()
                void submitInlineFork()
              }}
              onContextMenu={(event) => event.stopPropagation()}
            >
              <div class="fork-composer-head">
                <span class="fork-composer-title">
                  <Icon name="fork" size="small" />
                  <span>{language.t("sessionGraph.forkNow")}</span>
                </span>
                <IconButton
                  type="button"
                  variant="ghost"
                  size="small"
                  icon="close"
                  aria-label={language.t("common.close")}
                  disabled={composer.busy}
                  onClick={closeComposer}
                />
              </div>
              <Show when={bubble().message?.text}>
                {(text) => <p class="fork-composer-source">{text().slice(0, 80)}</p>}
              </Show>
              <textarea
                ref={(el) => {
                  composerInput = el
                }}
                class="fork-composer-input"
                data-testid="fork-inline-input"
                rows={3}
                placeholder={language.t("sessionGraph.forkPromptPlaceholder")}
                value={composer.text}
                disabled={composer.busy}
                onInput={(event) => setComposer("text", event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault()
                    event.stopPropagation()
                    closeComposer()
                    return
                  }
                  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                    event.preventDefault()
                    event.stopPropagation()
                    void submitInlineFork()
                  }
                }}
              />
              <Show when={composer.error}>
                <p class="fork-composer-error" role="alert">
                  {composer.error}
                </p>
              </Show>
              <div class="fork-composer-foot">
                <Button type="button" variant="ghost" size="small" disabled={composer.busy} onClick={closeComposer}>
                  {language.t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="small"
                  data-action="fork-inline-submit"
                  disabled={composer.busy || !composer.text.trim()}
                >
                  {language.t(composer.busy ? "sessionGraph.forkSending" : "sessionGraph.forkSend")}
                </Button>
              </div>
            </form>
          )}
        </Show>
        <Show when={preview()} keyed>
          {(item) => (
            <aside
              ref={(el) => {
                hoverPreviewEl = el
              }}
              class="fork-preview"
              data-testid="fork-preview"
              tabIndex={0}
              style={{
                left: item.left === undefined ? undefined : `${item.left}px`,
                right: item.right === undefined ? undefined : `${item.right}px`,
                top: item.top === undefined ? undefined : `${item.top}px`,
                bottom: item.bottom === undefined ? undefined : `${item.bottom}px`,
                width: item.fit ? "fit-content" : `${item.width}px`,
                "max-width": `${item.width}px`,
                "max-height": `${item.height}px`,
              }}
              onPointerEnter={() => clearTimeout(timer)}
              onPointerLeave={leave}
              onFocusIn={() => clearTimeout(timer)}
              onFocusOut={leave}
            >
              <header class="fork-preview-head">
                <div class="fork-preview-meta">
                  <span class="shrink-0">{item.title}</span>
                  <Show when={item.subtitle}>
                    {(sub) => <span class="fork-preview-subtitle">· {sub()}</span>}
                  </Show>
                </div>
                <div class="fork-preview-actions">
                  <button
                    type="button"
                    class="fork-preview-pin-btn"
                    data-action="fork-preview-pin"
                    aria-label={language.t("sessionGraph.previewPin")}
                    title={language.t("sessionGraph.previewPin")}
                    onClick={(event) => {
                      event.stopPropagation()
                      pinCurrentPreview(item)
                    }}
                  >
                    <PinIcon />
                  </button>
                </div>
              </header>
              <div class="fork-preview-body">
                <PreviewBody text={item.text} />
              </div>
            </aside>
          )}
        </Show>
        <For each={pinned}>
          {(item) => (
            <aside
              class="fork-preview fork-preview-pinned"
              data-testid="fork-preview-pinned"
              data-pinned-id={item.id}
              tabIndex={0}
              style={{
                left: `${item.left}px`,
                top: `${item.top}px`,
                width: `${item.width}px`,
                height: `${item.height}px`,
                "z-index": 10 + item.z,
              }}
              onPointerDown={() => bringPinnedToFront(item.id)}
            >
              <header
                class="fork-preview-head"
                onPointerDown={(event) => onPinnedHeadPointerDown(event, item)}
                onPointerMove={onPinnedHeadPointerMove}
                onLostPointerCapture={onPinnedHeadLostCapture}
              >
                <div class="fork-preview-meta">
                  <span class="shrink-0">{item.title}</span>
                  <Show when={item.subtitle}>
                    {(sub) => <span class="fork-preview-subtitle">· {sub()}</span>}
                  </Show>
                </div>
                <div class="fork-preview-actions">
                  <Show when={item.bubble}>
                    {(bubble) => (
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="small"
                        icon="arrow-right"
                        data-action="fork-preview-jump"
                        aria-label={language.t("sessionGraph.previewJump")}
                        title={language.t("sessionGraph.previewJump")}
                        onClick={(event) => {
                          event.stopPropagation()
                          if (item.qaItem) quickQA.requestOpen(item.qaItem.id)
                          open(bubble())
                        }}
                      />
                    )}
                  </Show>
                  <button
                    type="button"
                    class="fork-preview-pin-btn"
                    data-pinned="true"
                    data-action="fork-preview-close"
                    aria-label={language.t("sessionGraph.previewUnpin")}
                    title={language.t("sessionGraph.previewUnpin")}
                    onClick={(event) => {
                      event.stopPropagation()
                      unpinPreview(item.id)
                    }}
                  >
                    <Icon name="close" size="small" />
                  </button>
                </div>
              </header>
              <div class="fork-preview-body">
                <PreviewBody text={item.text} />
              </div>
            </aside>
          )}
        </For>
      </div>
    )
  }
  return (
    <Dialog
      class="fork-map-dialog"
      title={language.t("sessionGraph.tree")}
      titleAction={
        <Show when={tree().nodes.length}>
          <div class="fork-tools" data-collapsed={collapsed()}>
            <Show when={!collapsed()}>
              <Button variant="ghost" aria-label={language.t("sessionGraph.zoomOut")} onClick={() => zoom(1 / 1.2)}>
                −
              </Button>
              <output>{Math.max(0.1, Math.round(view.zoom * 1000) / 10)}%</output>
              <Button variant="ghost" aria-label={language.t("sessionGraph.zoomIn")} onClick={() => zoom(1.2)}>
                +
              </Button>
              <Button variant="ghost" onClick={fit}>
                {language.t("sessionGraph.overview")}
              </Button>
              <Button variant="ghost" onClick={() => center()}>
                {language.t("sessionGraph.here")}
              </Button>
            </Show>
            <IconButton
              variant="ghost"
              size="large"
              icon={collapsed() ? "sliders" : "chevron-down"}
              data-action="fork-toggle-tools"
              aria-expanded={!collapsed()}
              aria-label={toolbarLabel()}
              title={toolbarLabel()}
              onClick={() => setCollapsed((value) => !value)}
            />
          </div>
        </Show>
      }
      size="x-large"
      containerStyle={{
        position: "fixed",
        left: `${bounds()?.left ?? 0}px`,
        top: `${bounds()?.top ?? 0}px`,
        width: `${bounds()?.width ?? window.innerWidth}px`,
        height: `${bounds()?.height ?? window.innerHeight}px`,
      }}
    >
      <Show
        when={tree().nodes.length > 0}
        fallback={
          <div class="m-auto flex flex-col items-center gap-3 text-text-weak" role="status">
            {language.t(
              data.loading ? "sessionGraph.loading" : data.error ? "sessionGraph.previewFailed" : "sessionGraph.empty",
            )}
            <Show when={!data.loading}>
              <Button onClick={() => void refetch()}>{language.t("prompt.session.retry")}</Button>
            </Show>
          </div>
        }
      >
        {content()}
      </Show>
    </Dialog>
  )
}
