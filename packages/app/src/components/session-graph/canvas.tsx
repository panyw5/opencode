import { For, Show, createEffect, createMemo, on, onCleanup, onMount, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { useLanguage } from "@/context/language"
import {
  card,
  fitViewport,
  layeredLayout,
  topology,
  zoomViewport,
  type GraphModel,
  type GraphNode,
  type Viewport,
} from "./model"

export function SessionGraphCanvas(props: {
  model: GraphModel
  current?: string
  selected?: string
  viewKey: string
  initialViewport?: Viewport
  reveal?: number
  onViewport: (view: Viewport) => void
  onSelect: (id: string) => void
  onOpen: (node: GraphNode) => void
}) {
  const language = useLanguage()
  let root!: HTMLDivElement
  const [state, setState] = createStore({
    view: { x: 24, y: 24, zoom: 1 },
    width: 600,
    height: 400,
    initialized: false,
    drag: undefined as undefined | { id: number; x: number; y: number; view: Viewport },
  })
  const signature = createMemo(() => topology(props.model))
  const layout = createMemo(() => {
    signature()
    return untrack(() => layeredLayout(props.model))
  })
  const fit = () => setState("view", fitViewport(layout(), state))
  const locate = (id?: string) => {
    const point = id && layout().positions.get(id)
    if (!point) return
    setState("view", {
      x: state.width / 2 - (point.x + card.width / 2) * state.view.zoom,
      y: state.height / 2 - (point.y + card.height / 2) * state.view.zoom,
    })
    props.onSelect(id)
  }
  const zoom = (factor: number, pivot = { x: state.width / 2, y: state.height / 2 }) =>
    setState("view", zoomViewport(state.view, factor, pivot))
  createEffect(
    on(
      () => props.viewKey,
      () => {
        const saved = untrack(() => props.initialViewport)
        setState({ initialized: !!saved, view: saved ?? { x: 24, y: 24, zoom: 1 } })
      },
    ),
  )
  createEffect(
    on(
      () => props.reveal,
      () => {
        if (props.selected) locate(props.selected)
      },
      { defer: true },
    ),
  )
  createEffect(() => {
    if (!props.model.nodes.length || state.initialized) return
    fit()
    setState("initialized", true)
  })
  createEffect(() => {
    const view = { ...state.view }
    if (!state.initialized) return
    untrack(() => props.onViewport(view))
  })
  onMount(() => {
    const resize = new ResizeObserver(([entry]) =>
      setState({ width: entry.contentRect.width, height: entry.contentRect.height }),
    )
    resize.observe(root)
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const rect = root.getBoundingClientRect()
      zoom(Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.005), {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      })
    }
    root.addEventListener("wheel", wheel, { passive: false })
    onCleanup(() => {
      resize.disconnect()
      root.removeEventListener("wheel", wheel)
    })
  })
  const visible = createMemo(() =>
    props.model.nodes.filter((node) => {
      const point = layout().positions.get(node.id)
      if (!point) return false
      const x = point.x * state.view.zoom + state.view.x
      const y = point.y * state.view.zoom + state.view.y
      return (
        node.id === props.selected ||
        (x > -card.width * state.view.zoom - 150 &&
          x < state.width + 150 &&
          y > -card.height * state.view.zoom - 150 &&
          y < state.height + 150)
      )
    }),
  )
  const edges = createMemo(() => {
    const ids = new Set(visible().map((node) => node.id))
    return props.model.edges.filter((edge) => ids.has(edge.source) || ids.has(edge.target))
  })
  const keyboard = (event: KeyboardEvent) => {
    if (["+", "=", "-", "Home"].includes(event.key)) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === "Home") fit()
      else zoom(event.key === "-" ? 1 / 1.2 : 1.2)
      return
    }
    if (event.key === "Enter" && event.target === root) {
      const node = props.model.nodes.find((node) => node.id === props.selected)
      if (node) props.onOpen(node)
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (!event.key.startsWith("Arrow")) return
    event.preventDefault()
    event.stopPropagation()
    const current = (props.selected && layout().positions.get(props.selected)) || { x: -1, y: 0 }
    const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight"
    const positive = event.key === "ArrowRight" || event.key === "ArrowDown"
    const next = props.model.nodes
      .map((node) => ({ node, point: layout().positions.get(node.id)! }))
      .filter(({ point }) =>
        positive
          ? horizontal
            ? point.x > current.x
            : point.y > current.y
          : horizontal
            ? point.x < current.x
            : point.y < current.y,
      )
      .sort((a, b) => {
        const score = (point: typeof current) =>
          horizontal
            ? Math.abs(point.x - current.x) + Math.abs(point.y - current.y) * 2
            : Math.abs(point.y - current.y) + Math.abs(point.x - current.x) * 2
        return score(a.point) - score(b.point)
      })[0]?.node
    if (next) locate(next.id)
  }
  return (
    <div class="session-graph-canvas-wrap">
      <div class="session-graph-tools">
        <Button variant="ghost" onClick={() => zoom(1.2)} aria-label={language.t("sessionGraph.zoomIn")}>
          +
        </Button>
        <output aria-label={language.t("sessionGraph.scope")}>{Math.round(state.view.zoom * 100)}%</output>
        <Button variant="ghost" onClick={() => zoom(1 / 1.2)} aria-label={language.t("sessionGraph.zoomOut")}>
          -
        </Button>
        <Button variant="ghost" onClick={fit}>
          {language.t("sessionGraph.fit")}
        </Button>
        <Button
          variant="ghost"
          disabled={!props.current || !layout().positions.has(props.current)}
          onClick={() => locate(props.current)}
        >
          {language.t("sessionGraph.locate")}
        </Button>
      </div>
      <div
        ref={root}
        class="session-graph-canvas"
        data-component="session-graph-canvas"
        data-zoom={state.view.zoom}
        data-x={state.view.x}
        data-y={state.view.y}
        tabIndex={0}
        role="group"
        aria-label={language.t("sessionGraph.title")}
        onKeyDown={keyboard}
        onPointerDown={(event) => {
          if (event.button !== 0 || (event.target as Element).closest("[data-graph-node]")) return
          event.currentTarget.focus({ preventScroll: true })
          event.currentTarget.setPointerCapture(event.pointerId)
          setState("drag", { id: event.pointerId, x: event.clientX, y: event.clientY, view: { ...state.view } })
        }}
        onPointerMove={(event) => {
          const drag = state.drag
          if (!drag || drag.id !== event.pointerId) return
          setState("view", {
            ...drag.view,
            x: drag.view.x + event.clientX - drag.x,
            y: drag.view.y + event.clientY - drag.y,
          })
        }}
        onPointerUp={() => setState("drag", undefined)}
        onPointerCancel={() => setState("drag", undefined)}
        onLostPointerCapture={() => setState("drag", undefined)}
      >
        <div
          class="session-graph-plane"
          style={{
            width: `${layout().width}px`,
            height: `${layout().height}px`,
            transform: `translate(${state.view.x}px, ${state.view.y}px) scale(${state.view.zoom})`,
          }}
        >
          <svg width={layout().width} height={layout().height} class="session-graph-edges" aria-hidden="true">
            <defs>
              <marker
                id="session-graph-arrow"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
              </marker>
            </defs>
            <For each={edges()}>
              {(edge) => {
                const path = () => {
                  const source = layout().positions.get(edge.source)!
                  const target = layout().positions.get(edge.target)!
                  const x = source.x + card.width,
                    y = source.y + card.height / 2
                  const endX = target.x,
                    endY = target.y + card.height / 2
                  return `M ${x} ${y} C ${x + 40} ${y}, ${endX - 40} ${endY}, ${endX} ${endY}`
                }
                return (
                  <path
                    d={path()}
                    data-relation={edge.type}
                    data-status={edge.status}
                    marker-end="url(#session-graph-arrow)"
                  />
                )
              }}
            </For>
          </svg>
          <For each={visible()}>
            {(node) => (
              <div
                class="session-graph-node"
                data-graph-node={node.id}
                data-selected={props.selected === node.id}
                data-current={props.current === node.id}
                data-access={node.access}
                style={{
                  left: `${layout().positions.get(node.id)?.x}px`,
                  top: `${layout().positions.get(node.id)?.y}px`,
                  width: `${card.width}px`,
                  height: `${card.height}px`,
                }}
              >
                <button
                  class="session-graph-node-title"
                  onClick={() => props.onOpen(node)}
                  disabled={!node.openable}
                  title={`${language.t("sessionGraph.open")}: ${node.title ?? node.id}`}
                >
                  {node.title ?? language.t(`sessionGraph.access.${node.access}`)}
                </button>
                <button
                  class="session-graph-node-meta"
                  aria-pressed={props.selected === node.id}
                  onClick={() => props.onSelect(node.id)}
                  aria-label={`${language.t("sessionGraph.details")}: ${node.title ?? node.id}`}
                >
                  <span>
                    {language.t(`sessionGraph.kind.${node.kind}`)}
                    <Show when={node.archived}> · {language.t("sessionGraph.archived")}</Show>
                  </span>
                  <span>
                    {language.t(`sessionGraph.access.${node.access}`)} ·{" "}
                    {node.fork && node.fork.status !== "ready"
                      ? language.t(`sessionGraph.fork.${node.fork.status}`)
                      : language.t(`sessionGraph.runtime.${node.runtime}`)}
                  </span>
                </button>
              </div>
            )}
          </For>
        </div>
      </div>
      <p class="session-graph-help">{language.t("sessionGraph.keyboard")}</p>
      <Show when={layout().cyclic}>
        <p role="alert">{language.t("sessionGraph.cycle")}</p>
      </Show>
    </div>
  )
}
