import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js"
import type { JSX } from "solid-js"
import { useDialog } from "../context/dialog"
import { useI18n } from "../context/i18n"
import { Button } from "./button"
import { IconButton } from "./icon-button"
import { ImagePreview } from "./image-preview"
import { applyAnchoredZoom, wheelImageZoom } from "./image-preview-zoom"
import { Spinner } from "./spinner"
import {
  currentDiagramPalette,
  renderDiagramSvg,
  svgAspectRatio,
  themeSvgSource,
  type DiagramSyntax,
} from "./diagram-render"

type DiagramMetadata = {
  id: string
  syntax: DiagramSyntax | "flowchart"
  title: string
  caption?: string
  bytes: number
  /** Compiled Mermaid source, present when syntax is "flowchart". */
  mermaid?: string
}

export type DiagramCardProps = {
  sessionID: string
  partID: string
  status: string
  input: Record<string, unknown>
  metadata: Record<string, unknown>
  error?: string
}

export function readDiagramMetadata(input: DiagramCardProps["input"], metadata: DiagramCardProps["metadata"]) {
  const value = metadata.diagram
  if (!value || typeof value !== "object") return
  const item = value as Partial<DiagramMetadata>
  if (typeof item.id !== "string") return
  if (item.syntax !== "svg" && item.syntax !== "mermaid" && item.syntax !== "flowchart") return
  if (typeof input.source !== "string" || !input.source.trim()) return
  // Flowchart tool input is the structured JSON spec; the backend compiles it to
  // Mermaid and ships the result in metadata, so render from there.
  const source =
    item.syntax === "flowchart"
      ? typeof item.mermaid === "string" && item.mermaid.trim()
        ? item.mermaid
        : undefined
      : input.source.trim()
  if (!source) return
  return {
    id: item.id,
    syntax: item.syntax,
    source,
    title: typeof item.title === "string" ? item.title : "Diagram",
    caption: typeof item.caption === "string" ? item.caption : undefined,
  }
}

function DiagramLightbox(props: { svg: string; title: string; tall: boolean }): JSX.Element {
  const [zoom, setZoom] = createSignal(1)
  const url = URL.createObjectURL(new Blob([props.svg], { type: "image/svg+xml" }))
  let body: HTMLDivElement | undefined
  let drag: { pointerID: number; x: number; y: number; left: number; top: number } | undefined
  onCleanup(() => URL.revokeObjectURL(url))
  const scale = (direction: "in" | "out") => {
    const previous = zoom()
    const next = nextDiagramZoom(previous, direction)
    if (next === previous) return
    applyAnchoredZoom(body, setZoom, next)
    console.debug(`[diagram] lightbox scale title=${props.title} direction=${direction} from=${previous} to=${next}`)
  }
  const wheel = (event: WheelEvent & { currentTarget: HTMLDivElement }) => {
    if (event.ctrlKey) event.preventDefault()
    if (!event.deltaY) return
    event.preventDefault()
    const previous = zoom()
    const next = wheelImageZoom(previous, event, { min: 0.25, max: 3 })
    if (next === previous) return
    const offset = applyAnchoredZoom(event.currentTarget, setZoom, next, {
      clientX: event.clientX,
      clientY: event.clientY,
    })
    console.debug(
      `[diagram] lightbox wheel title=${props.title} mode=${event.ctrlKey ? "pinch" : "scroll"} delta=${event.deltaY} from=${previous.toFixed(4)} to=${next.toFixed(4)} anchor=${Math.round(event.clientX)},${Math.round(event.clientY)} scroll=${offset ? `${Math.round(offset.left)},${Math.round(offset.top)}` : "none"}`,
    )
  }
  const pointerDown = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (event.button !== 0) return
    const target = event.currentTarget
    drag = {
      pointerID: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: target.scrollLeft,
      top: target.scrollTop,
    }
    target.setPointerCapture(event.pointerId)
    console.debug(`[diagram] lightbox pan start title=${props.title} pointer=${event.pointerId}`)
  }
  const pointerMove = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (!drag || drag.pointerID !== event.pointerId) return
    event.preventDefault()
    event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x)
    event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y)
    console.debug(
      `[diagram] lightbox pan move title=${props.title} pointer=${event.pointerId} left=${event.currentTarget.scrollLeft} top=${event.currentTarget.scrollTop}`,
    )
  }
  const pointerEnd = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (!drag || drag.pointerID !== event.pointerId) return
    drag = undefined
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    console.debug(`[diagram] lightbox pan end title=${props.title} pointer=${event.pointerId}`)
  }
  return (
    <ImagePreview
      src={url}
      alt={props.title}
      fit={props.tall ? "width" : "contain"}
      zoom={zoom()}
      bodyRef={(element) => (body = element)}
      toolbar={<DiagramZoomControls zoom={zoom()} onZoom={scale} />}
      onWheel={wheel}
      onPointerDown={pointerDown}
      onPointerMove={pointerMove}
      onPointerUp={pointerEnd}
      onPointerCancel={pointerEnd}
    />
  )
}

export function nextDiagramZoom(current: number, direction: "in" | "out") {
  return Math.min(3, Math.max(0.25, current + (direction === "in" ? 0.25 : -0.25)))
}

export function diagramZoomScrollPosition(
  viewport: Pick<HTMLDivElement, "scrollLeft" | "scrollTop">,
  anchorX: number,
  anchorY: number,
  previous: number,
  next: number,
) {
  const ratio = next / previous
  return {
    left: (viewport.scrollLeft + anchorX) * ratio - anchorX,
    top: (viewport.scrollTop + anchorY) * ratio - anchorY,
  }
}

function DiagramZoomControls(props: { zoom: number; onZoom: (direction: "in" | "out") => void }) {
  const i18n = useI18n()
  return (
    <>
      <IconButton
        icon="minus"
        variant="secondary"
        aria-label={i18n.t("ui.diagram.zoomOut")}
        title={i18n.t("ui.diagram.zoomOut")}
        disabled={props.zoom <= 0.25}
        onClick={() => props.onZoom("out")}
      />
      <IconButton
        icon="plus"
        variant="secondary"
        aria-label={i18n.t("ui.diagram.zoomIn")}
        title={i18n.t("ui.diagram.zoomIn")}
        disabled={props.zoom >= 3}
        onClick={() => props.onZoom("in")}
      />
    </>
  )
}

export function DiagramCard(props: DiagramCardProps): JSX.Element {
  const dialog = useDialog()
  const i18n = useI18n()
  const [url, setUrl] = createSignal<string>()
  const [svg, setSvg] = createSignal<string>()
  const [renderError, setRenderError] = createSignal<string>()
  const [rendering, setRendering] = createSignal(false)
  const [tall, setTall] = createSignal(false)
  const [zoom, setZoom] = createSignal(1)
  const [panning, setPanning] = createSignal(false)
  const [palette, setPalette] = createSignal(currentDiagramPalette())
  const diagram = () => readDiagramMetadata(props.input, props.metadata)
  let element: HTMLElement | undefined
  let activeID: string | undefined
  let generation = 0
  let drag: { pointerID: number; x: number; y: number; left: number; top: number } | undefined

  onMount(() => {
    const observer = new MutationObserver(() => setPalette(currentDiagramPalette()))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-color-scheme", "data-theme"],
    })
    onCleanup(() => observer.disconnect())
  })

  const render = async () => {
    const value = diagram()
    if (!value || props.status !== "completed" || rendering() || svg()) return
    const run = generation
    setRendering(true)
    setRenderError(undefined)
    console.debug(`[diagram] render start session=${props.sessionID} part=${props.partID} syntax=${value.syntax}`)
    try {
      const colors = palette()
      const source = await renderDiagramSvg({
        ...value,
        syntax: value.syntax === "flowchart" ? "mermaid" : value.syntax,
        palette: colors,
      })
      const rendered = value.syntax === "svg" ? themeSvgSource(source, colors) : source
      if (run !== generation) return
      const next = URL.createObjectURL(new Blob([rendered], { type: "image/svg+xml" }))
      const previous = url()
      if (previous) URL.revokeObjectURL(previous)
      setTall((svgAspectRatio(rendered) ?? 1) < 0.5)
      setSvg(rendered)
      setUrl(next)
      console.debug(`[diagram] render success session=${props.sessionID} part=${props.partID} bytes=${rendered.length}`)
    } catch (error) {
      if (run !== generation) return
      const message = error instanceof Error ? error.message : i18n.t("ui.diagram.renderError")
      setRenderError(message)
      console.warn(`[diagram] render failed session=${props.sessionID} part=${props.partID} error=${message}`)
    } finally {
      if (run === generation) setRendering(false)
    }
  }

  createEffect(() => {
    const id = diagram()?.id ? `${palette().key}:${diagram()!.id}` : undefined
    if (id !== activeID) {
      generation++
      const previous = url()
      if (previous) URL.revokeObjectURL(previous)
      setUrl(undefined)
      setSvg(undefined)
      setRenderError(undefined)
      setRendering(false)
      setTall(false)
      setZoom(1)
      activeID = id
    }
    if (!id || !element || props.status !== "completed") return
    if (typeof IntersectionObserver === "undefined") {
      void render()
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer.disconnect()
        void render()
      },
      { rootMargin: "320px" },
    )
    observer.observe(element)
    onCleanup(() => observer.disconnect())
  })

  onCleanup(() => {
    generation++
    const current = url()
    if (current) URL.revokeObjectURL(current)
  })

  const open = () => {
    const content = svg()
    if (!content) return
    console.debug(`[diagram] zoom open session=${props.sessionID} part=${props.partID}`)
    dialog.show(() => (
      <DiagramLightbox svg={content} title={diagram()?.title ?? i18n.t("ui.diagram.title")} tall={tall()} />
    ))
  }

  const scale = (direction: "in" | "out") => {
    const previous = zoom()
    const next = nextDiagramZoom(previous, direction)
    setZoom(next)
    console.debug(
      `[diagram] scale session=${props.sessionID} part=${props.partID} direction=${direction} from=${previous} to=${next}`,
    )
  }

  const panStart = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (event.button !== 0) return
    event.preventDefault()
    const target = event.currentTarget
    drag = {
      pointerID: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: target.scrollLeft,
      top: target.scrollTop,
    }
    target.setPointerCapture(event.pointerId)
    setPanning(true)
    console.debug(`[diagram] card pan start session=${props.sessionID} part=${props.partID} pointer=${event.pointerId}`)
  }

  const panMove = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (!drag || drag.pointerID !== event.pointerId) return
    event.preventDefault()
    event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x)
    event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y)
    console.debug(
      `[diagram] card pan move session=${props.sessionID} part=${props.partID} pointer=${event.pointerId} left=${event.currentTarget.scrollLeft} top=${event.currentTarget.scrollTop}`,
    )
  }

  const panEnd = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (!drag || drag.pointerID !== event.pointerId) return
    drag = undefined
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    setPanning(false)
    console.debug(`[diagram] card pan end session=${props.sessionID} part=${props.partID} pointer=${event.pointerId}`)
  }

  const imageError = (event: Event & { currentTarget: HTMLImageElement }) => {
    const current = url()
    if (!current || event.currentTarget.src !== current) return
    URL.revokeObjectURL(current)
    setUrl(undefined)
    setSvg(undefined)
    setRenderError(i18n.t("ui.diagram.renderError"))
    console.warn(`[diagram] image decode failed session=${props.sessionID} part=${props.partID}`)
  }

  const state = () =>
    props.status === "error" || !!props.error || !!renderError() ? "error" : svg() ? "ready" : "pending"
  const title = () =>
    diagram()?.title ?? (typeof props.input.title === "string" ? props.input.title : i18n.t("ui.diagram.title"))

  return (
    <article
      ref={element}
      class="diagram-card"
      data-component="diagram-card"
      data-diagram-state={state()}
      data-diagram-syntax={diagram()?.syntax}
      data-diagram-layout={tall() ? "tall" : "normal"}
      data-diagram-zoom={zoom()}
      data-diagram-panning={panning() ? "true" : undefined}
    >
      <div
        class="diagram-card__preview"
        data-scrollable
        role="region"
        aria-label={title()}
        tabIndex={tall() || zoom() > 1 ? 0 : undefined}
        onPointerDown={panStart}
        onPointerMove={panMove}
        onPointerUp={panEnd}
        onPointerCancel={panEnd}
        onDragStart={(event) => event.preventDefault()}
      >
        <Show
          when={url()}
          fallback={
            <div class="diagram-card__placeholder">
              <Show when={renderError() || props.error} fallback={<Spinner />}>
                {renderError() ?? props.error}
              </Show>
            </div>
          }
        >
          {(src) => (
            <div
              class="diagram-card__canvas"
              style={{ width: `${zoom() * 100}%`, height: tall() ? "auto" : `${zoom() * 100}%` }}
            >
              <img
                src={src()}
                alt={title()}
                loading="lazy"
                decoding="async"
                draggable={false}
                onLoad={(event) =>
                  console.debug(
                    `[diagram] image loaded session=${props.sessionID} part=${props.partID} width=${event.currentTarget.naturalWidth} height=${event.currentTarget.naturalHeight}`,
                  )
                }
                onError={imageError}
              />
            </div>
          )}
        </Show>
      </div>
      <Show when={svg()}>
        <div class="diagram-card__tools">
          <DiagramZoomControls zoom={zoom()} onZoom={scale} />
          <IconButton
            icon="expand"
            class="diagram-card__zoom"
            variant="secondary"
            aria-label={`${i18n.t("ui.presentation.zoom")} ${title()}`}
            onClick={open}
          />
        </div>
      </Show>
      <div class="diagram-card__body">
        <div class="diagram-card__heading">
          <div class="diagram-card__title-row">
            <strong title={title()}>{title()}</strong>
            <Show when={diagram()?.syntax}>
              <span>
                {diagram()?.syntax === "svg" ? "SVG" : diagram()?.syntax === "flowchart" ? "Flowchart" : "Mermaid"}
              </span>
            </Show>
          </div>
          <Show when={diagram()?.caption}>
            <p>{diagram()?.caption}</p>
          </Show>
        </div>
        <Show when={!!renderError()}>
          <Button class="diagram-card__retry" size="small" variant="secondary" onClick={() => void render()}>
            {i18n.t("ui.presentation.retry")}
          </Button>
        </Show>
      </div>
    </article>
  )
}
