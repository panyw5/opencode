import { createMemo, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useI18n } from "../context/i18n"
import { Button } from "./button"
import { IconButton } from "./icon-button"
import { ImagePreview } from "./image-preview"

export type PreviewImage = { id: string; src: string; filename: string }

export function AttachmentImagePreview(props: {
  src: string
  filename: string
  gallery?: { selected: string; images: () => readonly PreviewImage[] }
}) {
  const i18n = useI18n()
  const [state, setState] = createStore({ zoom: 1, selected: props.gallery?.selected })
  const images = () => props.gallery?.images() ?? []
  const index = createMemo(() => images().findIndex((image) => image.id === state.selected))
  const current = () => images()[index()] ?? props
  let body: HTMLDivElement | undefined
  let drag: { id: number; x: number; y: number; left: number; top: number } | undefined

  onMount(() => console.debug(`[image-preview] opened filename=${props.filename}`))
  onCleanup(() => console.debug(`[image-preview] closed filename=${props.filename}`))

  const canMove = (offset: number) => index() >= 0 && !!images()[index() + offset]
  const move = (offset: number) => {
    if (!canMove(offset)) return
    const next = images()[index() + offset]
    if (drag && body?.hasPointerCapture(drag.id)) body.releasePointerCapture(drag.id)
    drag = undefined
    setState({ selected: next.id, zoom: 1 })
    body?.scrollTo(0, 0)
    console.debug(`[image-preview] switched filename=${next.filename} index=${index() + 1} count=${images().length}`)
  }

  const zoom = (value: number) => {
    const next = Math.min(4, Math.max(0.25, value))
    console.debug(`[image-preview] zoom filename=${current().filename} from=${state.zoom} to=${next}`)
    setState("zoom", next)
  }
  const save = () => {
    console.debug(`[image-preview] save requested filename=${current().filename}`)
    const link = document.createElement("a")
    link.href = current().src
    link.download = current().filename
    document.body.appendChild(link)
    link.click()
    link.remove()
  }
  const end = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (drag?.id !== event.pointerId) return
    drag = undefined
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    console.debug(`[image-preview] pan ended filename=${current().filename}`)
  }

  return (
    <ImagePreview
      src={current().src}
      alt={current().filename}
      zoom={state.zoom}
      toolbarPosition="bottom"
      bodyRef={(element) => (body = element)}
      onKeyDown={(event) => {
        if (!props.gallery || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0
        if (!offset) return
        event.preventDefault()
        event.stopPropagation()
        move(offset)
      }}
      toolbar={
        <>
          <Show when={props.gallery}>
            <IconButton
              icon="chevron-left"
              variant="ghost"
              data-action="image-preview-previous"
              aria-label={i18n.t("ui.imagePreview.previous")}
              title={i18n.t("ui.imagePreview.previous")}
              disabled={!canMove(-1)}
              onClick={() => move(-1)}
            />
            <IconButton
              icon="chevron-right"
              variant="ghost"
              data-action="image-preview-next"
              aria-label={i18n.t("ui.imagePreview.next")}
              title={i18n.t("ui.imagePreview.next")}
              disabled={!canMove(1)}
              onClick={() => move(1)}
            />
          </Show>
          <span class="max-w-40 truncate px-2 text-12-regular text-text-weak" title={current().filename} aria-live="polite">
            {current().filename}
          </span>
          <IconButton
            icon="minus"
            variant="ghost"
            data-action="image-preview-zoom-out"
            aria-label={i18n.t("ui.imagePreview.zoomOut")}
            title={i18n.t("ui.imagePreview.zoomOut")}
            disabled={state.zoom <= 0.25}
            onClick={() => zoom(state.zoom - 0.25)}
          />
          <Button
            variant="ghost"
            size="small"
            class="shrink-0 tabular-nums"
            data-action="image-preview-reset"
            aria-label={i18n.t("ui.imagePreview.reset")}
            title={i18n.t("ui.imagePreview.reset")}
            onClick={() => zoom(1)}
          >
            {Math.round(state.zoom * 100)}%
          </Button>
          <IconButton
            icon="plus"
            variant="ghost"
            data-action="image-preview-zoom-in"
            aria-label={i18n.t("ui.imagePreview.zoomIn")}
            title={i18n.t("ui.imagePreview.zoomIn")}
            disabled={state.zoom >= 4}
            onClick={() => zoom(state.zoom + 0.25)}
          />
          <Button icon="download" variant="secondary" size="small" data-action="image-preview-save" onClick={save}>
            {i18n.t("ui.imagePreview.save")}
          </Button>
        </>
      }
      onWheel={(event) => {
        if (!event.deltaY) return
        event.preventDefault()
        zoom(state.zoom + (event.deltaY < 0 ? 0.25 : -0.25))
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        const target = event.currentTarget
        drag = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          left: target.scrollLeft,
          top: target.scrollTop,
        }
        target.setPointerCapture(event.pointerId)
        console.debug(`[image-preview] pan started filename=${current().filename}`)
      }}
      onPointerMove={(event) => {
        if (drag?.id !== event.pointerId) return
        event.preventDefault()
        event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x)
        event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y)
      }}
      onPointerUp={end}
      onPointerCancel={end}
    />
  )
}
