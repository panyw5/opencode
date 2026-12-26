import { For, Show, createEffect, createMemo, createSignal } from "solid-js"
import { Portal } from "solid-js/web"
import { Button } from "@opencode-ai/ui/button"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { useLanguage } from "@/context/language"
import { userMessageRailHeight, userMessageRailMarkWidth } from "@/pages/session/session-user-message-rail-model"

export type SessionUserMessageEntry = {
  id: string
  text: string
  created: number
  meta: string[]
}

function formatMessageTime(value: number, locale: string): string | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value))
}

export function SessionUserMessageRail(props: {
  entries: SessionUserMessageEntry[]
  activeId?: string
  loading: boolean
  complete: boolean
  // Horizontal gap between the panel's left edge and the content column;
  // marks shorten as it shrinks so they never reach the text.
  space?: number
  onOpen: (entry: SessionUserMessageEntry) => void
  onFork?: () => void
  // False when the map is view-only (no native fork for this session).
  forkable?: boolean
}) {
  const language = useLanguage()
  const [preview, setPreview] = createSignal<{
    index: number
    entry: SessionUserMessageEntry
    left: number
    top: number
  }>()
  const hovered = () => preview()?.index
  const active = createMemo(() => {
    const id = props.activeId
    if (id === undefined) return undefined
    const index = props.entries.findIndex((entry) => entry.id === id)
    return index === -1 ? undefined : index
  })

  createEffect(() => {
    console.debug(
      `[user-message-rail] render count=${String(props.entries.length)} loading=${String(props.loading)} complete=${String(props.complete)}`,
    )
  })

  createEffect(() => {
    const index = active()
    console.debug(
      `[user-message-rail] active index=${index === undefined ? "none" : String(index)} id=${props.activeId ?? "none"}`,
    )
  })

  const activate = (
    index: number,
    entry: SessionUserMessageEntry,
    source: "pointer" | "focus",
    target: HTMLButtonElement,
  ) => {
    const rect = target.getBoundingClientRect()
    setPreview({
      index,
      entry,
      left: rect.right + 12,
      top: Math.max(12, Math.min(window.innerHeight - 132, rect.top + rect.height / 2 - 56)),
    })
    console.debug(`[user-message-rail] preview source=${source} index=${String(index)} id=${entry.id}`)
  }

  const deactivate = (index: number) => {
    if (hovered() !== index) return
    setPreview(undefined)
    console.debug(`[user-message-rail] preview-close index=${String(index)}`)
  }

  return (
    <Show when={props.entries.length > 0}>
      <>
        <nav
          data-testid="session-user-message-rail"
          aria-label={language.t("session.userMessages.menuLabel")}
          class="pointer-events-none absolute inset-y-0 left-0 z-[55] hidden w-16 flex-col items-start justify-center md:flex"
        >
          <div
            class="pointer-events-auto flex max-h-[min(64vh,520px)] w-full flex-col py-1"
            style={{ height: `${String(userMessageRailHeight(props.entries.length))}px` }}
          >
            <For each={props.entries}>
              {(entry, index) => {
                const label = () => `${language.t("session.userMessages.index", { index: index() + 1 })}: ${entry.text}`

                return (
                  <div class="min-h-0 flex-1">
                    <button
                      type="button"
                      data-testid="session-user-message-rail-item"
                      data-message-id={entry.id}
                      data-active={active() === index() ? "true" : undefined}
                      aria-current={active() === index() ? "true" : undefined}
                      aria-label={label()}
                      aria-describedby={hovered() === index() ? `user-message-preview-${entry.id}` : undefined}
                      class="group flex size-full items-center pl-3 outline-none"
                      onPointerEnter={(event) => activate(index(), entry, "pointer", event.currentTarget)}
                      onPointerLeave={() => deactivate(index())}
                      onFocus={(event) => activate(index(), entry, "focus", event.currentTarget)}
                      onBlur={() => deactivate(index())}
                      onClick={() => {
                        console.debug(`[user-message-rail] select index=${String(index())} id=${entry.id}`)
                        props.onOpen(entry)
                      }}
                    >
                      <span
                        aria-hidden="true"
                        classList={{
                          "block h-[3px] rounded-full transition-[width,background-color,opacity] duration-150 ease-out motion-reduce:transition-none": true,
                          "bg-text-strong opacity-100": hovered() === index(),
                          "bg-text-strong opacity-90": hovered() !== index() && active() === index(),
                          "bg-text-weak opacity-70":
                            hovered() !== index() && active() !== index() && hovered() !== undefined,
                          "bg-border-strong-base opacity-75": hovered() === undefined && active() !== index(),
                        }}
                        style={{
                          width: `${String(userMessageRailMarkWidth(index(), hovered(), active(), props.space))}px`,
                        }}
                      />
                    </button>
                  </div>
                )
              }}
            </For>
          </div>
          <Show when={props.onFork}>
            {(onFork) => (
              <div class="pointer-events-auto ml-0.5 mt-1.5">
                <Tooltip
                  value={language.t(props.forkable === false ? "sessionGraph.treeReadonly" : "sessionGraph.tree")}
                  placement="right"
                >
                  <Button
                    variant="ghost"
                    class="flex !size-9 !p-0 items-center justify-center rounded-lg text-icon-base hover:text-icon-strong"
                    aria-label={`Fork · ${language.t(props.forkable === false ? "sessionGraph.treeReadonly" : "sessionGraph.tree")}`}
                    data-action="fork-map"
                    onClick={() => onFork()()}
                  >
                    <svg
                      class="size-[26px] shrink-0"
                      width="26"
                      height="26"
                      viewBox="3 2 18 21"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.45"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M14.5 21V4" />
                      <path d="M10.75 7.75L14.5 4L18.25 7.75" />
                      <path d="M14.5 18.2C14.5 15.2 12.2 13.5 9.2 13.5H5.5" />
                      <path d="M8.25 10.75L5.5 13.5L8.25 16.25" />
                    </svg>
                  </Button>
                </Tooltip>
              </div>
            )}
          </Show>
        </nav>
        <Show when={preview()}>
          {(value) => (
            <Portal>
              <div
                id={`user-message-preview-${value().entry.id}`}
                data-testid="session-user-message-preview"
                role="tooltip"
                class="pointer-events-none fixed z-[1000] w-[min(420px,calc(100vw-96px))] rounded-[14px] border border-border-weak-base bg-background-stronger px-4 py-3.5 text-text-strong shadow-md"
                style={{ left: `${String(value().left)}px`, top: `${String(value().top)}px` }}
              >
                <div class="mb-1 flex items-center gap-2 text-11-medium text-text-weak">
                  <span>{language.t("session.userMessages.index", { index: value().index + 1 })}</span>
                  <Show when={formatMessageTime(value().entry.created, language.intl())}>
                    {(time) => <span>{time()}</span>}
                  </Show>
                </div>
                <div class="line-clamp-4 whitespace-pre-wrap break-words text-13-regular leading-5 text-text-strong">
                  {value().entry.text}
                </div>
                <Show when={value().entry.meta.length > 0}>
                  <div class="mt-2.5 flex min-w-0 items-center gap-1.5 border-t border-border-weak-base pt-2 text-11-regular text-text-weak">
                    <For each={value().entry.meta}>
                      {(item, index) => (
                        <>
                          <Show when={index() > 0}>
                            <span aria-hidden="true">·</span>
                          </Show>
                          <span class="min-w-0 truncate">{item}</span>
                        </>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </Portal>
          )}
        </Show>
      </>
    </Show>
  )
}
