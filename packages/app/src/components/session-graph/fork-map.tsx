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
const x = (b: Bubble) => (b.column + 0.5) * pitch
const y = (b: Bubble) => b.row * step + gap / 2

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
    dialog.show(() => (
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
  const [preview, setPreview] = createSignal<{
    text: string
    left?: number
    right?: number
    top?: number
    bottom?: number
    width: number
    fit?: boolean
    height: number
  }>()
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
  const showPreview = (button: HTMLElement, text?: string) => {
    dismiss()
    if (!text || menu() || composer.bubble) return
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
          text,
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
        text,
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
        const rect = viewport.getBoundingClientRect()
        const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1)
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
                      if (!drag && event.pointerType !== "touch") showPreview(event.currentTarget, message?.text)
                    }}
                    onPointerLeave={leave}
                    onBlur={leave}
                    style={{ left: `${x(bubble)}px`, top: `${y(bubble)}px`, height: `${step - gap}px` }}
                    onClick={() => open(bubble)}
                    onContextMenu={(event) => openMenu(event, bubble)}
                    onFocus={(event) => {
                      if (!event.currentTarget.matches(":focus-visible")) return
                      center(bubble, Math.max(0.8, view.zoom))
                      showPreview(event.currentTarget, message?.text)
                    }}
                  >
                    <span class="flex items-center gap-2 text-11-medium text-text-weak">
                      <span class="shrink-0">{role()}</span>
                      <Show when={bubble.first}>
                        <span class="truncate">{node.title}</span>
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
              <PreviewBody text={item.text} />
            </aside>
          )}
        </Show>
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
