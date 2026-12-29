import { createEffect, For, on, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { menuPlacement, type ExtensionCompletion } from "./extension-completion"

type Bounds = { left: number; top: number; right: number; bottom: number }

const PREFERRED_HEIGHT = 320
const WIDTH = 360

const windowBounds = (): Bounds => {
  const visual = window.visualViewport
  if (!visual) return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
  return {
    left: visual.offsetLeft,
    top: visual.offsetTop,
    right: visual.offsetLeft + visual.width,
    bottom: visual.offsetTop + visual.height,
  }
}

/**
 * Caret-anchored menu for extension completions. It is rendered inside a
 * positioned container of the surface (not portaled) so modal dialogs keep
 * pointer events and focus; coordinates are converted from the viewport to
 * the container.
 */
export function ExtensionCompletionMenu(props: {
  completion: ExtensionCompletion
  container: () => HTMLElement | undefined
  bounds?: () => Bounds | undefined
}) {
  let menu: HTMLDivElement | undefined
  const [place, setPlace] = createStore({ left: 0, top: 0, max: PREFERRED_HEIGHT, width: WIDTH, visible: false })

  const position = () => {
    const anchor = props.completion.state.anchor
    const container = props.container()
    if (!props.completion.state.open || !anchor || !container || !menu) {
      setPlace("visible", false)
      return
    }
    const viewport = props.bounds?.() ?? windowBounds()
    const width = Math.min(WIDTH, Math.max(0, viewport.right - viewport.left - 8))
    const height = Math.min(PREFERRED_HEIGHT, menu.scrollHeight + menu.offsetHeight - menu.clientHeight)
    const next = menuPlacement(anchor, viewport, width, height)
    if (next.maxHeight < 16) {
      setPlace("visible", false)
      return
    }
    const base = container.getBoundingClientRect()
    setPlace({
      left: next.left - base.left + container.scrollLeft,
      top: next.top - base.top + container.scrollTop,
      max: next.maxHeight,
      width,
      visible: true,
    })
  }

  createEffect(
    on(
      () => [props.completion.state.open, props.completion.state.items, props.completion.state.anchor] as const,
      () => requestAnimationFrame(position),
    ),
  )

  createEffect(
    on(
      () => props.completion.state.active,
      (active) => {
        if (!menu) return
        const option = menu.children[active] as HTMLElement | undefined
        option?.scrollIntoView({ block: "nearest" })
      },
    ),
  )

  return (
    <Show when={props.completion.state.open}>
      <div
        ref={menu}
        data-component="extension-completion-menu"
        role="listbox"
        aria-label="Completions"
        class="completion-menu absolute z-50 overflow-auto no-scrollbar"
        style={{
          left: `${place.left}px`,
          top: `${place.top}px`,
          width: `${place.width}px`,
          "max-height": `${place.max}px`,
          visibility: place.visible ? "visible" : "hidden",
        }}
        onMouseDown={(event) => event.preventDefault()}
      >
        <For each={props.completion.state.items}>
          {(item, index) => (
            <button
              type="button"
              role="option"
              tabIndex={-1}
              data-slot="completion-menu-item"
              data-active={props.completion.state.active === index() ? "" : undefined}
              aria-selected={props.completion.state.active === index()}
              class="grid! grid-cols-[auto_minmax(0,1fr)] gap-x-3"
              onMouseEnter={() => props.completion.setActive(index())}
              onClick={() => props.completion.accept(index())}
            >
              <code class="font-mono text-text-strong">{item.label}</code>
              <span class="truncate text-text-weak">{item.detail}</span>
            </button>
          )}
        </For>
      </div>
    </Show>
  )
}
