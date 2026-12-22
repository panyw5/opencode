import { Popper } from "@kobalte/core/popper"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Spinner } from "@opencode-ai/ui/spinner"
import { For, Match, Show, Switch, createEffect, createSignal, onCleanup } from "solid-js"
import { Portal } from "solid-js/web"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import {
  buildHoverPreviewData,
  classifyHoverPreviewKind,
  type HoverPreviewData,
  type HoverPreviewKind,
} from "./file-hover-preview-model"

const HOVER_FETCH_DELAY_MS = 100
const CACHE_TTL_MS = 15_000
const CACHE_MAX_ENTRIES = 40

type CacheEntry = {
  data: HoverPreviewData | undefined
  at: number
}

const previewCache = new Map<string, CacheEntry>()

function cacheGet(key: string): CacheEntry | undefined {
  const entry = previewCache.get(key)
  if (!entry) return undefined
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    previewCache.delete(key)
    return undefined
  }
  return entry
}

function cacheSet(key: string, data: HoverPreviewData | undefined) {
  if (previewCache.has(key)) previewCache.delete(key)
  previewCache.set(key, { data, at: Date.now() })
  while (previewCache.size > CACHE_MAX_ENTRIES) {
    const oldest = previewCache.keys().next().value
    if (oldest === undefined) break
    previewCache.delete(oldest)
  }
}

function extensionBadge(path: string): string | undefined {
  const base = path.split(/[\\/]/).pop() ?? ""
  const dot = base.lastIndexOf(".")
  if (dot <= 0 || dot === base.length - 1) return undefined
  return base.slice(dot + 1).toUpperCase()
}

export function PromptFileHoverPreview(props: { anchor: HTMLElement; path: string }) {
  const sdk = useSDK()
  const files = useFile()
  const language = useLanguage()
  const [content, setContent] = createSignal<HTMLDivElement>()
  const [loading, setLoading] = createSignal(false)
  const [preview, setPreview] = createSignal<HoverPreviewData | undefined>(undefined)
  const [imageFailed, setImageFailed] = createSignal(false)

  const kind = (): HoverPreviewKind => classifyHoverPreviewKind(props.path)

  createEffect(() => {
    const rawPath = props.path
    const currentKind = kind()
    setImageFailed(false)

    if (currentKind === "none") {
      setLoading(false)
      setPreview(undefined)
      console.debug(`[prompt-file-hover-preview] skip non-previewable path=${rawPath}`)
      return
    }

    const normalized = files.normalize(rawPath)
    const directory = sdk.directory
    const key = `${directory}\0${normalized}`

    const existing = files.get(normalized)
    if (existing?.loaded && existing.content) {
      const built = buildHoverPreviewData(currentKind, existing.content)
      setLoading(false)
      setPreview(built)
      console.debug(`[prompt-file-hover-preview] hit file-store path=${normalized} kind=${built?.kind ?? "none"}`)
      return
    }

    const cached = cacheGet(key)
    if (cached) {
      setLoading(false)
      setPreview(cached.data)
      console.debug(`[prompt-file-hover-preview] hit cache path=${normalized} kind=${cached.data?.kind ?? "none"}`)
      return
    }

    let cancelled = false
    setPreview(undefined)
    setLoading(true)

    const timer = window.setTimeout(() => {
      if (cancelled) return
      console.debug(`[prompt-file-hover-preview] fetch start path=${normalized} kind=${currentKind}`)
      void sdk.client.file
        .read({ path: normalized })
        .then((res) => {
          if (cancelled) return
          const built = buildHoverPreviewData(currentKind, res.data)
          cacheSet(key, built)
          setPreview(built)
          setLoading(false)
          console.debug(
            `[prompt-file-hover-preview] fetch done path=${normalized} kind=${built?.kind ?? "none"}`,
          )
        })
        .catch((error) => {
          if (cancelled) return
          setPreview(undefined)
          setLoading(false)
          console.debug(`[prompt-file-hover-preview] fetch failed path=${normalized}`, error)
        })
    }, HOVER_FETCH_DELAY_MS)

    onCleanup(() => {
      cancelled = true
      window.clearTimeout(timer)
    })
  })

  const showCard = () => {
    if (kind() === "none") return false
    if (loading()) return true
    const data = preview()
    if (!data) return false
    if (data.kind === "image" && imageFailed()) return false
    return true
  }

  return (
    <Portal>
      <Popper anchorRef={() => props.anchor} contentRef={content} placement="top-start" gutter={6}>
        <Popper.Positioner class="pointer-events-none z-[1000]" style={{ "pointer-events": "none", "z-index": 1000 }}>
          <Show
            when={showCard()}
            fallback={
              <div
                ref={setContent}
                role="tooltip"
                data-component="tooltip"
                data-slot="prompt-file-hover-path"
                class="whitespace-pre-wrap"
                style={{
                  "font-family": "var(--font-family-mono)",
                  "font-size": "calc(var(--font-size-small) + 1px)",
                  "border-radius": "var(--radius-lg)",
                  "overflow-wrap": "anywhere",
                  "max-width": "min(320px, calc(100vw - 16px))",
                }}
              >
                {props.path}
              </div>
            }
          >
            <div
              ref={setContent}
              role="tooltip"
              data-component="prompt-file-hover-preview"
              data-preview-kind={preview()?.kind ?? "loading"}
              class="relative z-[1000] pointer-events-none overflow-hidden rounded-xl border border-border-base bg-surface-raised-stronger-non-alpha text-text-strong shadow-[var(--shadow-lg-border-base)]"
              style={{
                "max-width": "min(440px, calc(100vw - 24px))",
                "min-width": "200px",
              }}
            >
              <div
                data-slot="prompt-file-hover-header"
                class="flex items-center gap-2 border-b border-border-weak-base/80 px-2.5 py-1.5"
              >
                <FileIcon node={{ path: props.path, type: "file" }} class="size-3.5 shrink-0" />
                <span
                  class="min-w-0 flex-1 truncate font-mono text-[11px] font-medium text-text-strong"
                  title={props.path}
                >
                  {props.path}
                </span>
                <Switch>
                  <Match when={preview()?.kind === "text" && preview()}>
                    {(data) => {
                      const textData = () => data() as Extract<HoverPreviewData, { kind: "text" }>
                      return (
                        <Show when={!textData().empty}>
                          <span class="shrink-0 font-mono text-[10px] text-text-weak">
                            {textData().truncated
                              ? `${textData().lines.length}/${textData().totalLines}`
                              : `${textData().totalLines}L`}
                          </span>
                        </Show>
                      )
                    }}
                  </Match>
                  <Match when={preview()?.kind === "image"}>
                    <Show when={extensionBadge(props.path)}>
                      {(ext) => <span class="shrink-0 font-mono text-[10px] text-text-weak">{ext()}</span>}
                    </Show>
                  </Match>
                </Switch>
              </div>

              <div data-slot="prompt-file-hover-body" class="p-2.5">
                <Switch>
                  <Match when={loading()}>
                    <div class="flex items-center gap-2 py-1 text-12-regular text-text-weak">
                      <Spinner class="size-3.5" />
                      <span>{language.t("common.loading")}</span>
                    </div>
                  </Match>

                  <Match when={preview()?.kind === "image" && preview()}>
                    {(data) => {
                      const imgData = () => data() as Extract<HoverPreviewData, { kind: "image" }>
                      return (
                        <div class="flex items-center justify-center rounded-lg bg-surface-base/70 p-1.5">
                          <img
                            src={imgData().src}
                            alt={props.path}
                            class="max-h-[200px] max-w-[320px] rounded object-contain"
                            onError={() => {
                              console.debug(`[prompt-file-hover-preview] image decode failed path=${props.path}`)
                              setImageFailed(true)
                            }}
                          />
                        </div>
                      )
                    }}
                  </Match>

                  <Match when={preview()?.kind === "text" && preview()}>
                    {(data) => {
                      const textData = () => data() as Extract<HoverPreviewData, { kind: "text" }>
                      return (
                        <Show
                          when={!textData().empty}
                          fallback={<div class="font-mono text-[11px] text-text-weak">(empty)</div>}
                        >
                          <div class="max-h-[288px] overflow-hidden font-mono text-[11px] leading-[1.45] text-text-base">
                            <For each={textData().lines}>
                              {(line, index) => (
                                <div class="flex gap-2.5">
                                  <span class="w-5 shrink-0 select-none text-right text-text-weak/60">
                                    {index() + 1}
                                  </span>
                                  <span class="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-pre">
                                    {line || " "}
                                  </span>
                                </div>
                              )}
                            </For>
                            <Show when={textData().truncated}>
                              <div class="mt-1 pl-7.5 text-[10px] text-text-weak">
                                {textData().totalLines > textData().lines.length
                                  ? `… +${textData().totalLines - textData().lines.length}`
                                  : "…"}
                              </div>
                            </Show>
                          </div>
                        </Show>
                      )
                    }}
                  </Match>
                </Switch>
              </div>
            </div>
          </Show>
        </Popper.Positioner>
      </Popper>
    </Portal>
  )
}
