import { Dialog as Kobalte } from "@kobalte/core/dialog"
import { Show, type JSX } from "solid-js"
import { useI18n } from "../context/i18n"
import { IconButton } from "./icon-button"

export interface ImagePreviewProps {
  inline?: boolean
  src?: string
  alt?: string
  fallback?: JSX.Element
  fit?: "contain" | "width"
  zoom?: number
  toolbar?: JSX.Element
  overlay?: JSX.Element
  onImageLoad?: (image: HTMLImageElement) => void
  onEscapeKeyDown?: (event: KeyboardEvent) => void
  toolbarPosition?: "top" | "bottom"
  onKeyDown?: JSX.EventHandler<HTMLDivElement, KeyboardEvent>
  bodyRef?: (element: HTMLDivElement) => void
  onWheel?: JSX.EventHandler<HTMLDivElement, WheelEvent>
  onPointerDown?: JSX.EventHandler<HTMLDivElement, PointerEvent>
  onPointerMove?: JSX.EventHandler<HTMLDivElement, PointerEvent>
  onPointerUp?: JSX.EventHandler<HTMLDivElement, PointerEvent>
  onPointerCancel?: JSX.EventHandler<HTMLDivElement, PointerEvent>
}

export function ImagePreview(props: ImagePreviewProps) {
  const i18n = useI18n()
  const toolbar = () => (
    <div data-slot={props.toolbarPosition === "bottom" ? "image-preview-footer" : "image-preview-header"}>
      {props.toolbar}
      <Show when={!props.inline}>
        <Kobalte.CloseButton
          data-slot="image-preview-close"
          as={IconButton}
          icon="close"
          variant="ghost"
          aria-label={i18n.t("ui.common.close")}
          title={i18n.t("ui.common.close")}
        />
      </Show>
    </div>
  )
  // The dialog panel fills most of the window, so its outer overlay does not see
  // clicks in the space around the picture. Track those clicks on the existing
  // content node without changing the original flex layout.
  let pressing = false
  const isImageArea = (target: EventTarget | null, x: number, y: number) => {
    if (!(target instanceof Element)) return false
    if (target.closest('[data-slot="image-preview-header"], [data-slot="image-preview-footer"]')) return true

    const canvas = target.closest('[data-slot="image-preview-canvas"]')
    const image = target.closest('img[data-slot="image-preview-image"]') ?? canvas?.querySelector('img')
    if (!(image instanceof HTMLImageElement)) return false
    if (!image.naturalWidth || !image.naturalHeight) return true

    const box = image.getBoundingClientRect()
    const scale = Math.min(box.width / image.naturalWidth, box.height / image.naturalHeight)
    const width = image.naturalWidth * scale
    const height = image.naturalHeight * scale
    const left = box.left + (box.width - width) / 2
    const top = box.top + (box.height - height) / 2
    return x >= left && x <= left + width && y >= top && y <= top + height
  }
  const dismissOnBackdrop = (event: PointerEvent) => {
    pressing = !isImageArea(event.target, event.clientX, event.clientY)
  }
  const dismissOnPointerUp = (event: PointerEvent) => {
    const backdrop = pressing && !isImageArea(event.target, event.clientX, event.clientY)
    pressing = false
    if (!backdrop) return
    event.stopPropagation()
    console.debug(`[image-preview] backdrop click closed filename=${props.alt ?? "none"}`)
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
  }
  const Content = (content: { children: JSX.Element }) =>
    props.inline ? (
      <div data-slot="image-preview-content" role="group" aria-label={props.alt} onKeyDown={props.onKeyDown}>
        {content.children}
      </div>
    ) : (
      <Kobalte.Content
        data-slot="image-preview-content"
        aria-label={props.alt}
        onKeyDown={props.onKeyDown}
        onEscapeKeyDown={props.onEscapeKeyDown}
        onPointerDown={dismissOnBackdrop}
        onPointerUp={dismissOnPointerUp}
      >
        {content.children}
      </Kobalte.Content>
    )
  return (
    <div
      data-component="image-preview"
      data-inline={props.inline || undefined}
      data-fit={props.fit ?? "contain"}
      data-toolbar-position={props.toolbarPosition}
      data-zoomable={props.zoom !== undefined ? "true" : undefined}
      data-zoom={props.zoom}
    >
      <div data-slot="image-preview-container">
        <Content>
          <Show when={props.toolbarPosition !== "bottom"}>{toolbar()}</Show>
          <div
            data-slot="image-preview-body"
            ref={props.bodyRef}
            tabIndex={props.zoom !== undefined ? 0 : undefined}
            onWheel={props.onWheel}
            onPointerDown={props.onPointerDown}
            onPointerMove={props.onPointerMove}
            onPointerUp={props.onPointerUp}
            onPointerCancel={props.onPointerCancel}
            onDragStart={(event) => event.preventDefault()}
          >
            <Show when={props.src} fallback={props.fallback}>
              {(src) => (
                <Show
                  when={props.zoom !== undefined}
                  fallback={
                    <img
                      src={src()}
                      alt={props.alt ?? i18n.t("ui.imagePreview.alt")}
                      data-slot="image-preview-image"
                      draggable={false}
                    />
                  }
                >
                  <div
                    data-slot="image-preview-canvas"
                    style={{
                      width: `${(props.zoom ?? 1) * 100}%`,
                      height: props.fit === "width" ? "auto" : `${(props.zoom ?? 1) * 100}%`,
                    }}
                  >
                    <img
                      src={src()}
                      alt={props.alt ?? i18n.t("ui.imagePreview.alt")}
                      data-slot="image-preview-image"
                      draggable={false}
                      onLoad={(event) => props.onImageLoad?.(event.currentTarget)}
                    />
                    {props.overlay}
                  </div>
                </Show>
              )}
            </Show>
          </div>
          <Show when={props.toolbarPosition === "bottom"}>{toolbar()}</Show>
        </Content>
      </div>
    </div>
  )
}
