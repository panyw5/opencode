import { createEffect, For, onCleanup, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { useLanguage } from "@/context/language"

export type TocHeading = { level: number; text: string }

const HEADINGS = '[data-slot="file-markdown-document"] :is(h1, h2, h3, h4)'
/** A heading counts as current once its top passes this far below the viewport top. */
const ACTIVE_OFFSET = 72
/** Space kept above a heading the outline jumps to. */
const LAND_OFFSET = 12

/**
 * Outline of the rendered Markdown inside `scroller`. Headings are read from the DOM, so the
 * outline follows the progressive Markdown render through a MutationObserver.
 */
export function createFilePreviewToc(input: { scroller: () => HTMLElement | undefined; enabled: () => boolean }) {
  const [store, setStore] = createStore({ headings: [] as TocHeading[], active: -1 })
  let elements: HTMLElement[] = []

  const read = (scroller: HTMLElement) => {
    elements = Array.from(scroller.querySelectorAll<HTMLElement>(HEADINGS))
    const next = elements.map((el) => ({ level: Number(el.tagName.slice(1)), text: el.textContent?.trim() ?? "" }))
    setStore("headings", reconcile(next))
  }

  const track = (scroller: HTMLElement) => {
    const top = scroller.getBoundingClientRect().top + ACTIVE_OFFSET
    let active = elements.length > 0 ? 0 : -1
    for (let i = 0; i < elements.length; i++) {
      if (elements[i].getBoundingClientRect().top <= top) active = i
      else break
    }
    if (active !== store.active) setStore("active", active)
  }

  createEffect(() => {
    const scroller = input.scroller()
    if (!scroller || !input.enabled()) {
      elements = []
      setStore({ headings: [], active: -1 })
      return
    }
    let frame: number | undefined
    const schedule = () => {
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        const before = elements.length
        read(scroller)
        track(scroller)
        if (before !== elements.length) console.debug(`[file-preview-toc] headings=${elements.length}`)
      })
    }
    let scrollFrame: number | undefined
    const onScroll = () => {
      if (scrollFrame !== undefined) return
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = undefined
        track(scroller)
      })
    }
    const observer = new MutationObserver(schedule)
    observer.observe(scroller, { childList: true, subtree: true, characterData: true })
    scroller.addEventListener("scroll", onScroll, { passive: true })
    schedule()
    onCleanup(() => {
      observer.disconnect()
      scroller.removeEventListener("scroll", onScroll)
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame)
    })
  })

  const jump = (index: number) => {
    const scroller = input.scroller()
    const el = elements[index]
    if (!scroller || !el) return
    // Skipped `content-visibility` sections have estimated heights; re-aim until the landing settles.
    const aim = (attempt: number) => {
      const delta = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - LAND_OFFSET
      if (Math.abs(delta) < 1 || attempt >= 4) {
        console.debug(`[file-preview-toc] jump index=${index} attempts=${attempt} delta=${delta.toFixed(1)}`)
        return
      }
      scroller.scrollTop += delta
      requestAnimationFrame(() => aim(attempt + 1))
    }
    aim(0)
    setStore("active", index)
  }

  return { store, jump }
}

export function FilePreviewToc(props: {
  headings: readonly TocHeading[]
  active: number
  docked: boolean
  onJump: (index: number) => void
  onClose: () => void
}) {
  const language = useLanguage()
  const base = () => Math.min(...props.headings.map((heading) => heading.level))
  let list: HTMLDivElement | undefined
  let panel: HTMLElement | undefined

  // The floating outline closes on an outside press or Escape; the toolbar toggle handles itself.
  createEffect(() => {
    if (props.docked) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node) || panel?.contains(target)) return
      if (target instanceof Element && target.closest('[data-action="file-preview-toc"]')) return
      console.debug("[file-preview-toc] close reason=outside")
      props.onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return
      console.debug("[file-preview-toc] close reason=escape")
      props.onClose()
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown)
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown)
    })
  })
  // Keep the current entry visible in a long outline.
  createEffect(() => {
    const index = props.active
    if (index < 0 || !list) return
    list.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" })
  })

  return (
    <aside
      ref={panel}
      data-component="file-preview-toc"
      data-docked={props.docked ? "" : undefined}
      aria-label={language.t("session.fileTab.toc.title")}
      class={
        props.docked
          ? "w-60 shrink-0 flex flex-col min-h-0 border-l border-border-weaker-base"
          : "absolute right-3 top-3 z-20 w-64 max-h-[min(70%,520px)] flex flex-col rounded-lg border border-border-weak-base bg-background-base shadow-lg"
      }
    >
      <div class="h-9 shrink-0 flex items-center justify-between pl-4 pr-1.5">
        <span class="text-12-medium text-text-weak">{language.t("session.fileTab.toc.title")}</span>
        <IconButton
          icon="close-small"
          variant="ghost"
          class="h-7 w-7 rounded-md"
          aria-label={language.t("common.close")}
          onClick={() => props.onClose()}
        />
      </div>
      <div ref={list} class="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <For each={props.headings}>
          {(heading, index) => (
            <button
              type="button"
              data-index={index()}
              data-active={props.active === index() ? "" : undefined}
              title={heading.text}
              class="relative w-full truncate rounded-md py-1 pr-2 text-left text-13-regular text-text-weak hover:bg-surface-raised-base-hover hover:text-text-base data-[active]:text-text-strong data-[active]:font-medium"
              style={{ "padding-left": `${10 + (heading.level - base()) * 12}px` }}
              onClick={() => props.onJump(index())}
            >
              <Show when={props.active === index()}>
                <span class="absolute left-0.5 top-1.5 bottom-1.5 w-0.5 rounded-full bg-text-interactive-base" />
              </Show>
              {heading.text}
            </button>
          )}
        </For>
      </div>
    </aside>
  )
}
