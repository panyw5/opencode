import { onCleanup } from "solid-js"

const GUARDED = Symbol("opencode.hoverScrollGuard")

type GuardedElement = HTMLElement & {
  [GUARDED]?: () => void
}

/**
 * Prevents programmatic `scrollTop`/`scrollLeft` writes (such as Kobalte's
 * `scrollIntoView` on pointer hover) while the user is interacting via pointer,
 * while still allowing initial auto-focus scrolling, keyboard navigation
 * scrolling, and native wheel/scrollbar scrolling.
 */
export function attachHoverScrollGuard(element: HTMLElement): () => void {
  const target = element as GuardedElement
  target[GUARDED]?.()

  let suppress = false
  let lastX: number | undefined
  let lastY: number | undefined

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") return
    if (lastX !== undefined && lastY !== undefined && event.clientX === lastX && event.clientY === lastY) return
    lastX = event.clientX
    lastY = event.clientY
    suppress = true
  }

  const onKeyDown = () => {
    suppress = false
  }

  const topDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")
  const leftDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollLeft")

  if (topDesc?.get && topDesc.set) {
    Object.defineProperty(element, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        return topDesc.get!.call(this)
      },
      set(this: HTMLElement, value: number) {
        if (!suppress) topDesc.set!.call(this, value)
      },
    })
  }

  if (leftDesc?.get && leftDesc.set) {
    Object.defineProperty(element, "scrollLeft", {
      configurable: true,
      get(this: HTMLElement) {
        return leftDesc.get!.call(this)
      },
      set(this: HTMLElement, value: number) {
        if (!suppress) leftDesc.set!.call(this, value)
      },
    })
  }

  element.addEventListener("pointermove", onPointerMove, true)
  window.addEventListener("keydown", onKeyDown, true)

  const cleanup = () => {
    element.removeEventListener("pointermove", onPointerMove, true)
    window.removeEventListener("keydown", onKeyDown, true)
    if (topDesc?.get && topDesc.set) delete (element as { scrollTop?: number }).scrollTop
    if (leftDesc?.get && leftDesc.set) delete (element as { scrollLeft?: number }).scrollLeft
    if (target[GUARDED] === cleanup) delete target[GUARDED]
  }

  target[GUARDED] = cleanup
  return cleanup
}

export function createHoverScrollGuardRef<T extends HTMLElement>(
  externalRef?: T | ((el: T) => void),
): (el: T) => void {
  let cleanup: (() => void) | undefined

  onCleanup(() => {
    cleanup?.()
    cleanup = undefined
  })

  return (el: T) => {
    cleanup?.()
    cleanup = attachHoverScrollGuard(el)
    if (typeof externalRef === "function") externalRef(el)
  }
}
