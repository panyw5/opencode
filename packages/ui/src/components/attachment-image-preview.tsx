import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  useContext,
} from "solid-js"
import { createStore } from "solid-js/store"
import { useI18n } from "../context/i18n"
import { Button } from "./button"
import { IconButton } from "./icon-button"
import { ImagePreview } from "./image-preview"
import {
  applyAnchoredZoom,
  clampImageZoom,
  IMAGE_PREVIEW_BUTTON_STEP,
  IMAGE_PREVIEW_MAX_ZOOM,
  IMAGE_PREVIEW_MIN_ZOOM,
  wheelImageZoom,
  type ZoomAnchor,
} from "./image-preview-zoom"
import { createImageEditor } from "./image-annotation-editor"
import { Spinner } from "./spinner"

export type PreviewImage = { id: string; src: string; filename: string }
export const ImagePromptContext = createContext<(inline?: boolean) => ((image: PreviewImage) => boolean) | undefined>()
type GalleryImage = Omit<PreviewImage, "src"> & { src?: string }

export function downloadPreviewImage(src: string, filename: string) {
  const link = document.createElement("a")
  link.href = src
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
}

export function AttachmentImagePreview(props: {
  inline?: boolean
  onLoad?: () => void
  src?: string
  filename: string
  gallery?: { selected: string; images: () => readonly GalleryImage[] }
  loadImage?: (id: string, signal: AbortSignal) => Promise<Blob>
}) {
  const i18n = useI18n()
  const promptTarget = useContext(ImagePromptContext)
  // A file tab can stay mounted while the active prompt changes. Dialogs keep their original target.
  const toPrompt = createMemo(() => (props.inline ? promptTarget?.(true) : untrack(() => promptTarget?.())))
  const [state, setState] = createStore({ zoom: 1, selected: props.gallery?.selected })
  const images = () => props.gallery?.images() ?? []
  const index = createMemo(() => images().findIndex((image) => image.id === state.selected))
  const current = () => images()[index()] ?? props
  const [original, setOriginal] = createSignal<{ id: string; src?: string; error?: string }>()
  const loaded = () => {
    const result = original()
    return result?.id === state.selected ? result : undefined
  }
  const src = () => current().src ?? loaded()?.src
  const editor = createImageEditor(() => state.selected ?? current().filename, src)
  const saveLabel = () => i18n.t(editor.edited() ? "ui.imagePreview.saveCopy" : "ui.imagePreview.save")
  let body: HTMLDivElement | undefined
  let drag: { id: number; x: number; y: number; left: number; top: number } | undefined

  onMount(() => console.debug(`[image-preview] opened filename=${props.filename}`))
  onCleanup(() => console.debug(`[image-preview] closed filename=${props.filename}`))

  const loadImage = props.loadImage
  if (loadImage) {
    createEffect(
      on(
        () => state.selected,
        (id) => {
          if (id === undefined) return
          const request = new AbortController()
          const filename = current().filename
          let url: string | undefined
          onCleanup(() => {
            request.abort()
            if (url) URL.revokeObjectURL(url)
          })
          setOriginal(undefined)
          console.debug(`[image-preview] original load start id=${id} filename=${filename}`)
          void loadImage(id, request.signal)
            .then((blob) => {
              if (request.signal.aborted) return
              url = URL.createObjectURL(blob)
              setOriginal({ id, src: url })
              console.debug(`[image-preview] original load success id=${id} bytes=${blob.size}`)
            })
            .catch((error) => {
              if (request.signal.aborted) return
              console.warn(`[image-preview] original load failed id=${id}: ${String(error)}`)
              setOriginal({ id, error: error instanceof Error ? error.message : i18n.t("ui.presentation.loadError") })
            })
        },
      ),
    )
  }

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

  const zoom = (value: number, anchor?: ZoomAnchor) => {
    const next = clampImageZoom(value)
    if (next === state.zoom) return
    const from = state.zoom
    const offset = applyAnchoredZoom(body, (scale) => setState("zoom", scale), next, anchor)
    console.debug(
      `[image-preview] zoom filename=${current().filename} from=${from.toFixed(4)} to=${next.toFixed(4)} anchor=${anchor ? `${Math.round(anchor.clientX)},${Math.round(anchor.clientY)}` : "center"} scroll=${offset ? `${Math.round(offset.left)},${Math.round(offset.top)}` : "none"}`,
    )
  }
  const pngName = () =>
    current()
      .filename.replace(/\.[^.]+$/, "")
      .replace(/-annotated$/, "") + (editor.edited() ? "-annotated.png" : ".png")
  const returnImage = () => {
    const url = src()
    const attach = toPrompt()
    if (!url || !attach) return
    const send = (src: string, filename: string) => {
      if (!src.startsWith("data:image/") || !attach({ id: state.selected ?? "", src, filename })) editor.setError(true)
    }
    if (!editor.edited() && url.startsWith("data:image/") && !url.startsWith("data:image/svg+xml")) {
      return send(url, current().filename)
    }
    editor.renderImage((canvas) => send(canvas.toDataURL("image/png"), pngName()))
  }
  const save = () => {
    const url = src()
    if (!url) return
    console.debug(`[image-preview] save requested filename=${current().filename}`)
    if (editor.edited()) {
      const name = pngName()
      return editor.renderImage((canvas) =>
        canvas.toBlob((blob) => {
          if (!blob) return editor.setError(true)
          const url = URL.createObjectURL(blob)
          downloadPreviewImage(url, name)
          setTimeout(() => URL.revokeObjectURL(url), 30000)
        }, "image/png"),
      )
    }
    downloadPreviewImage(url, current().filename)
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
      inline={props.inline}
      src={src()}
      alt={current().filename}
      fallback={
        <div data-slot="image-preview-status" role="status">
          <Show when={loaded()?.error} fallback={<Spinner />}>
            {(error) => error()}
          </Show>
        </div>
      }
      zoom={state.zoom}
      overlay={editor.overlay()}
      onImageLoad={(image) => {
        editor.setImage(image)
        props.onLoad?.()
      }}
      onEscapeKeyDown={editor.escape}
      toolbarPosition="bottom"
      bodyRef={(element) => (body = element)}
      onKeyDown={(event) => {
        if (props.inline && event.key === "Escape") {
          editor.escape(event)
          if (event.defaultPrevented) event.stopPropagation()
          return
        }
        if (!props.gallery || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0
        if (!offset) return
        event.preventDefault()
        event.stopPropagation()
        move(offset)
      }}
      toolbar={
        <>
          <Show when={index() >= 0}>
            <div data-slot="image-preview-controls">
              <IconButton
                icon="chevron-left"
                variant="ghost"
                data-action="image-preview-previous"
                aria-label={i18n.t("ui.imagePreview.previous")}
                title={i18n.t("ui.imagePreview.previous")}
                disabled={!canMove(-1)}
                onClick={() => move(-1)}
              />
              <span data-slot="image-preview-count" aria-live="polite" title={current().filename}>
                {index() + 1} / {images().length}
              </span>
              <IconButton
                icon="chevron-right"
                variant="ghost"
                data-action="image-preview-next"
                aria-label={i18n.t("ui.imagePreview.next")}
                title={i18n.t("ui.imagePreview.next")}
                disabled={!canMove(1)}
                onClick={() => move(1)}
              />
            </div>
          </Show>
          <div data-slot="image-preview-controls">
            <IconButton
              icon="minus"
              variant="ghost"
              data-action="image-preview-zoom-out"
              aria-label={i18n.t("ui.imagePreview.zoomOut")}
              title={i18n.t("ui.imagePreview.zoomOut")}
              disabled={!src() || state.zoom <= IMAGE_PREVIEW_MIN_ZOOM}
              onClick={() => zoom(state.zoom - IMAGE_PREVIEW_BUTTON_STEP)}
            />
            <Button
              variant="ghost"
              size="small"
              data-slot="image-preview-zoom-value"
              data-action="image-preview-reset"
              aria-label={i18n.t("ui.imagePreview.reset")}
              title={i18n.t("ui.imagePreview.reset")}
              disabled={!src()}
              onClick={() => {
                zoom(1)
                body?.scrollTo(0, 0)
              }}
            >
              {Math.round(state.zoom * 100)}%
            </Button>
            <IconButton
              icon="plus"
              variant="ghost"
              data-action="image-preview-zoom-in"
              aria-label={i18n.t("ui.imagePreview.zoomIn")}
              title={i18n.t("ui.imagePreview.zoomIn")}
              disabled={!src() || state.zoom >= IMAGE_PREVIEW_MAX_ZOOM}
              onClick={() => zoom(state.zoom + IMAGE_PREVIEW_BUTTON_STEP)}
            />
          </div>
          {editor.toolbar()}
          <div data-slot="image-preview-controls">
            <Button
              icon="download"
              variant="ghost"
              size="small"
              data-action="image-preview-save"
              aria-label={saveLabel()}
              title={saveLabel()}
              disabled={!src()}
              onClick={save}
            >
              <span data-slot="image-preview-save-label">{saveLabel()}</span>
            </Button>
            <Show when={toPrompt()}>
              <Button
                size="small"
                variant="ghost"
                icon="enter"
                data-action="image-preview-prompt"
                aria-label={i18n.t("ui.imagePreview.toPrompt")}
                title={i18n.t("ui.imagePreview.toPrompt")}
                disabled={!editor.ready()}
                onClick={returnImage}
              >
                <span data-slot="image-preview-prompt-label">{i18n.t("ui.imagePreview.toPrompt")}</span>
              </Button>
            </Show>
          </div>
        </>
      }
      onWheel={(event) => {
        if (!src()) return
        if (event.ctrlKey) event.preventDefault()
        if (!event.deltaY) return
        event.preventDefault()
        const next = wheelImageZoom(state.zoom, event)
        console.debug(
          `[image-preview] wheel filename=${current().filename} mode=${event.ctrlKey ? "pinch" : "scroll"} deltaY=${event.deltaY} deltaMode=${event.deltaMode}`,
        )
        zoom(next, { clientX: event.clientX, clientY: event.clientY })
      }}
      onPointerDown={(event) => {
        if (!src() || event.button !== 0) return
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
