import { Icon } from "@opencode-ai/ui/icon"
import { type Component, createEffect, Show } from "solid-js"

type GhostTextProps = {
  /** The contenteditable editor whose content the ghost continues. */
  editor: HTMLElement | undefined
  text: string
  /** Draft the suggestion was computed for; empty means "next message" prediction. */
  draft: string
  loading: boolean
  mono: boolean
  acceptLabel: string
  refreshLabel: string
  onAccept: () => void
  onRefresh: () => void
}

const Hints: Component<Pick<GhostTextProps, "loading" | "acceptLabel" | "refreshLabel" | "onAccept" | "onRefresh">> = (
  props,
) => (
  <span class="inline-flex items-center gap-1 align-middle ml-1.5 shrink-0 select-none font-sans! opacity-70">
    <button
      type="button"
      data-action="prompt-autocomplete-accept"
      title={props.acceptLabel}
      aria-label={props.acceptLabel}
      class="pointer-events-auto inline-flex h-[18px] items-center rounded-[4px] border border-border-weak-base px-1 text-11-regular leading-none text-text-weak hover:text-text-base hover:border-border-base"
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        props.onAccept()
      }}
    >
      Tab
    </button>
    <button
      type="button"
      data-action="prompt-autocomplete-refresh"
      title={props.refreshLabel}
      aria-label={props.refreshLabel}
      class="pointer-events-auto inline-flex size-[18px] items-center justify-center rounded-[4px] text-icon-weak hover:text-icon-base hover:bg-surface-base-hover"
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        props.onRefresh()
      }}
    >
      <Icon name="refresh-small" size="small" classList={{ "animate-spin": props.loading }} />
    </button>
  </span>
)

const TYPOGRAPHY = [
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "font-feature-settings",
  "padding-top",
  "padding-left",
  "padding-right",
] as const

/**
 * Ghost-text suggestion for the composer.
 * - Empty draft: rendered in the placeholder slot as a predicted next message.
 * - Non-empty draft: an overlay mirrors the editor content invisibly, so the
 *   suggestion starts exactly after the last character, pills included.
 */
export const GhostText: Component<GhostTextProps> = (props) => {
  let mirror: HTMLSpanElement | undefined
  let layer: HTMLDivElement | undefined
  // Themes restyle the editor (e.g. font size, line height) through selectors the
  // overlay does not match, so copy the typography the editor actually renders with.
  const sync = () => {
    const editor = props.editor
    if (!layer || !editor || !props.text) return
    const style = getComputedStyle(editor)
    for (const key of TYPOGRAPHY) layer.style.setProperty(key, style.getPropertyValue(key))
  }
  const fill = () => {
    sync()
    const editor = props.editor
    if (!mirror || !editor || !props.draft || !props.text) return
    mirror.replaceChildren(...Array.from(editor.childNodes, (node) => node.cloneNode(true)))
  }
  createEffect(fill)
  return (
    <Show when={props.text}>
      <Show
        when={props.draft}
        fallback={
          <div
            ref={(el) => {
              layer = el
              sync()
            }}
            data-slot="prompt-autocomplete"
            data-mode="next"
            class="absolute top-0 inset-x-0 px-4 pt-3 pb-3 text-14-regular pointer-events-none flex items-center min-w-0"
          >
            <span data-slot="prompt-autocomplete-text" class="truncate min-w-0 text-text-weak opacity-50">
              {props.text}
            </span>
            <Hints {...props} />
          </div>
        }
      >
        <div
          ref={(el) => {
            layer = el
            sync()
          }}
          data-slot="prompt-autocomplete"
          data-mode="continue"
          aria-hidden="true"
          class="absolute top-0 inset-x-0 px-4 pt-3 pb-3 text-14-regular pointer-events-none whitespace-pre-wrap break-words"
          classList={{ "font-mono!": props.mono }}
        >
          <span
            ref={(el) => {
              mirror = el
              fill()
            }}
            style={{ visibility: "hidden" }}
          />
          <span data-slot="prompt-autocomplete-text" class="text-text-weak opacity-50">
            {props.text}
          </span>
          <Hints {...props} />
        </div>
      </Show>
    </Show>
  )
}
