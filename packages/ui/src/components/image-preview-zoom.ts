export const IMAGE_PREVIEW_MIN_ZOOM = 0.25
export const IMAGE_PREVIEW_MAX_ZOOM = 4
export const IMAGE_PREVIEW_BUTTON_STEP = 0.25

// Chromium/Electron on macOS maps trackpad pinch (NSEvent.magnification) to
// wheel events with ctrlKey=true and deltaY = -magnification * 100.
// exp(-deltaY * 0.01) reproduces a 1:1 native trackpad pinch feel.
const PINCH_ZOOM_SENSITIVITY = 0.01
const PINCH_MAX_DELTA = 30

// Two-finger vertical trackpad scroll and mouse wheel scroll zoom gently.
const WHEEL_ZOOM_SENSITIVITY = 0.001
const WHEEL_MAX_DELTA = 180

const LINE_DELTA_PX = 16
const PAGE_DELTA_PX = 120

export interface ZoomWheelInput {
  deltaY: number
  deltaMode?: number
  ctrlKey?: boolean
}

export interface ZoomAnchor {
  clientX: number
  clientY: number
}

export interface ZoomRect {
  left: number
  top: number
  width: number
  height: number
}

export function clampImageZoom(value: number, min = IMAGE_PREVIEW_MIN_ZOOM, max = IMAGE_PREVIEW_MAX_ZOOM) {
  return Math.min(max, Math.max(min, value))
}

export function normalizeWheelDelta(event: ZoomWheelInput) {
  const unit = event.deltaMode === 1 ? LINE_DELTA_PX : event.deltaMode === 2 ? PAGE_DELTA_PX : 1
  return event.deltaY * unit
}

export function wheelImageZoom(
  current: number,
  event: ZoomWheelInput,
  limits?: { min?: number; max?: number },
) {
  if (!event.deltaY) return current
  const min = limits?.min ?? IMAGE_PREVIEW_MIN_ZOOM
  const max = limits?.max ?? IMAGE_PREVIEW_MAX_ZOOM
  const raw = normalizeWheelDelta(event)
  const pinch = Boolean(event.ctrlKey)
  const cap = pinch ? PINCH_MAX_DELTA : WHEEL_MAX_DELTA
  const clamped = Math.max(-cap, Math.min(cap, raw))
  const sensitivity = pinch ? PINCH_ZOOM_SENSITIVITY : WHEEL_ZOOM_SENSITIVITY
  return clampImageZoom(current * Math.exp(-clamped * sensitivity), min, max)
}

export function anchoredScrollOffset(
  scroll: { left: number; top: number },
  before: ZoomRect,
  after: ZoomRect,
  target: ZoomAnchor,
) {
  const fx = before.width > 0 ? (target.clientX - before.left) / before.width : 0.5
  const fy = before.height > 0 ? (target.clientY - before.top) / before.height : 0.5
  return {
    left: Math.max(0, scroll.left + (after.left + fx * after.width - target.clientX)),
    top: Math.max(0, scroll.top + (after.top + fy * after.height - target.clientY)),
  }
}

export function applyAnchoredZoom(
  viewport: HTMLElement | undefined,
  setZoom: (next: number) => void,
  next: number,
  anchor?: ZoomAnchor,
) {
  const canvas = viewport?.querySelector<HTMLElement>('[data-slot="image-preview-canvas"]')
  if (!viewport || !canvas) {
    setZoom(next)
    return
  }
  const before = canvas.getBoundingClientRect()
  const bounds = viewport.getBoundingClientRect()
  const target = anchor ?? {
    clientX: bounds.left + bounds.width / 2,
    clientY: bounds.top + bounds.height / 2,
  }
  setZoom(next)
  const after = canvas.getBoundingClientRect()
  const offset = anchoredScrollOffset(
    { left: viewport.scrollLeft, top: viewport.scrollTop },
    before,
    after,
    target,
  )
  viewport.scrollLeft = offset.left
  viewport.scrollTop = offset.top
  return offset
}
