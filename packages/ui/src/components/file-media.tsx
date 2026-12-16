import type { FileContent } from "@opencode-ai/sdk/v2"
import {
  ErrorBoundary,
  createEffect,
  createMemo,
  createSignal,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
  type JSX,
} from "solid-js"
import { loadPdfUrl } from "../pierre/pdf"
import { Dynamic } from "solid-js/web"
import { useI18n } from "../context/i18n"
import {
  dataUrlFromMediaValue,
  hasMediaValue,
  isBinaryContent,
  mediaKindFromPath,
  normalizeMimeType,
  svgTextFromValue,
} from "../pierre/media"
import { fileViewerTarget, resolveFileViewers, type FileViewerFile } from "./file-viewer-registry"
import "./file-table-preview"
import { IconButton } from "./icon-button"
import { Tooltip } from "./tooltip"
import { AttachmentImagePreview } from "./attachment-image-preview"

export type FileMediaOptions = {
  imageEditor?: boolean
  mode?: "auto" | "off"
  path?: string
  current?: unknown
  pdf?: { readBytes(signal: AbortSignal): Promise<Uint8Array>; revision: number; active: boolean }
  before?: unknown
  after?: unknown
  readFile?: (path: string) => Promise<FileContent | undefined>
  onLoad?: () => void
  onError?: (ctx: { kind: "image" | "audio" | "svg" | "pdf" }) => void
  viewer?: {
    file: FileViewerFile
    readBytes(): Promise<Uint8Array>
    readText(): Promise<string>
  }
}

export function FileImage(props: { src: string; path?: string; editable?: boolean; onLoad: () => void }) {
  return (
    <Show
      when={props.editable}
      fallback={
        <div class="flex justify-center">
          <img
            src={props.src}
            alt={props.path}
            onLoad={props.onLoad}
            class="max-h-[60vh] max-w-full rounded border border-border-weak-base bg-background-base object-contain"
          />
        </div>
      }
    >
      <Show when={props.src} keyed>
        {(src) => (
          <AttachmentImagePreview
            inline
            src={src}
            filename={props.path?.split(/[\\/]/).pop() || "image"}
            onLoad={props.onLoad}
          />
        )}
      </Show>
    </Show>
  )
}

function mediaValue(cfg: FileMediaOptions, mode: "image" | "audio" | "pdf") {
  if (cfg.current !== undefined) return cfg.current
  if (mode === "image") return cfg.after ?? cfg.before
  return cfg.after ?? cfg.before
}

export function FileMedia(props: {
  media?: FileMediaOptions
  fallback: () => JSX.Element
  openFolder?: () => void
  openWith?: JSX.Element
  copyPath?: () => void
  copyContent?: () => void
  copyPathCopied?: boolean
  copyContentCopied?: boolean
}) {
  const i18n = useI18n()
  // The JSX getter can create nested memos. Evaluate it under this component's
  // owner so load events and async errors only read the latest cached value.
  const cfg = createMemo(() => props.media)
  const kind = createMemo(() => {
    const media = cfg()
    if (!media || media.mode === "off") return
    return mediaKindFromPath(media.path)
  })
  const textSource = createMemo(() => {
    const value = cfg()?.current
    if (typeof value === "string") return value
    if (!value || typeof value !== "object") return
    const record = value as { type?: unknown; content?: unknown }
    if (record.type === "text" && typeof record.content === "string") return record.content
  })
  // Text files can get a "preview" viewer (built-in table, or one registered by an
  // extension); the source view stays one click away.
  const previewViewer = createMemo(() => {
    const media = cfg()
    if (!media || media.mode === "off" || !media.path || textSource() === undefined) return
    return resolveFileViewers(fileViewerTarget(media.path)).find(
      (entry) => entry.mode === "preview" && (entry.owner === "builtin" || !!media.viewer),
    )
  })
  const [sourceMode, setSourceMode] = createSignal(false)
  const textPreviewHeader = () => (
    <div class="flex justify-end border-b border-border-weak-base px-3 py-2">
      <div class="inline-flex rounded-md border border-border-weak-base p-0.5">
        <button
          type="button"
          class="rounded px-2 py-1 text-12-medium"
          classList={{ "bg-background-stronger text-text-strong": !sourceMode(), "text-text-weak": sourceMode() }}
          aria-pressed={!sourceMode()}
          onClick={() => setSourceMode(false)}
        >
          {i18n.t("ui.file.preview")}
        </button>
        <button
          type="button"
          class="rounded px-2 py-1 text-12-medium"
          classList={{ "bg-background-stronger text-text-strong": sourceMode(), "text-text-weak": !sourceMode() }}
          aria-pressed={sourceMode()}
          onClick={() => setSourceMode(true)}
        >
          {i18n.t("ui.file.source")}
        </button>
      </div>
    </div>
  )

  const isBinary = createMemo(() => {
    const media = cfg()
    if (!media || media.mode === "off") return false
    if (kind()) return false
    return isBinaryContent(media.current as any)
  })

  const onLoad = () => cfg()?.onLoad?.()

  const deleted = createMemo(() => {
    const media = cfg()
    const k = kind()
    if (!media || !k) return false
    if (k === "svg") return false
    if (media.current !== undefined) return false
    return !hasMediaValue(media.after as any) && hasMediaValue(media.before as any)
  })

  const direct = createMemo(() => {
    const media = cfg()
    const k = kind()
    if (!media || (k !== "image" && k !== "audio" && k !== "pdf")) return
    return dataUrlFromMediaValue(mediaValue(media, k), k)
  })

  const request = createMemo(() => {
    const media = cfg()
    const k = kind()
    if (!media || (k !== "image" && k !== "audio" && k !== "pdf")) return
    if (media.current !== undefined) return
    if (deleted()) return
    if (direct()) return
    if (!media.path || !media.readFile) return

    return {
      key: `${k}:${media.path}`,
      kind: k,
      path: media.path,
      readFile: media.readFile,
      onError: media.onError,
    }
  })

  type LoadedMedia = { key: string; error?: true; src?: string; mime?: string }

  // Signal-based fetch: reading a createResource inside the `remote` memo
  // would suspend the nearest Suspense boundary (router-level for timeline
  // attachments) on every mount and path change.
  const [loaded, setLoaded] = createSignal<LoadedMedia | undefined>()
  let loadRun = 0
  createEffect(
    on(request, (input) => {
      const run = ++loadRun
      if (!input) return
      void input.readFile(input.path).then(
        (result) => {
          if (run !== loadRun) return
          const src = dataUrlFromMediaValue(result as any, input.kind)
          if (!src) {
            input.onError?.({ kind: input.kind })
            setLoaded({ key: input.key, error: true })
            return
          }

          setLoaded({
            key: input.key,
            src,
            mime: input.kind === "audio" ? normalizeMimeType(result?.mimeType) : undefined,
          })
        },
        () => {
          if (run !== loadRun) return
          input.onError?.({ kind: input.kind })
          setLoaded({ key: input.key, error: true })
        },
      )
    }),
  )

  const remote = createMemo(() => {
    const input = request()
    const value = loaded()
    if (!input || !value || value.key !== input.key) return
    return value
  })

  const src = createMemo(() => {
    const value = remote()
    return direct() ?? (value && "src" in value ? value.src : undefined)
  })
  const status = createMemo(() => {
    if (direct()) return "ready" as const
    if (!request()) return "idle" as const
    if (!remote()) return "loading" as const
    if (remote()?.error) return "error" as const
    if (src()) return "ready" as const
    return "idle" as const
  })
  const audioMime = createMemo(() => {
    const value = remote()
    return value && "mime" in value ? value.mime : undefined
  })

  const svgSource = createMemo(() => {
    const media = cfg()
    if (!media || kind() !== "svg") return
    return svgTextFromValue(media.current as any)
  })
  const svgSrc = createMemo(() => {
    const media = cfg()
    if (!media || kind() !== "svg") return
    return dataUrlFromMediaValue(media.current as any, "svg")
  })
  const svgInvalid = createMemo(() => {
    const media = cfg()
    if (!media || kind() !== "svg") return
    if (svgSource() !== undefined) return
    if (!hasMediaValue(media.current as any)) return
    return [media.path, media.current] as const
  })

  createEffect(
    on(
      svgInvalid,
      (value) => {
        if (!value) return
        cfg()?.onError?.({ kind: "svg" })
      },
      { defer: true },
    ),
  )

  const kindLabel = (value: "image" | "audio" | "pdf") =>
    i18n.t(
      value === "image"
        ? "ui.fileMedia.kind.image"
        : value === "audio"
          ? "ui.fileMedia.kind.audio"
          : "ui.fileMedia.kind.pdf",
    )
  const hasActions = () => Boolean(props.openWith || props.openFolder || props.copyPath || props.copyContent)
  const actions = () => (
    <Show when={hasActions()}>
      <div class="flex items-center justify-center gap-2">
        {props.openWith}
        <Show when={props.copyContent}>
          {(copyContent) => (
            <Tooltip value={i18n.t("ui.file.copyContent")} placement="bottom">
              <IconButton
                icon={props.copyContentCopied ? "check" : "copy-content"}
                variant="secondary"
                class="h-8 w-8 rounded-md"
                onClick={copyContent()}
                aria-label={i18n.t("ui.file.copyContent")}
              />
            </Tooltip>
          )}
        </Show>
        <Show when={props.openFolder}>
          {(openFolder) => (
            <Tooltip value={i18n.t("ui.file.openFolder")} placement="bottom">
              <IconButton
                icon="folder"
                variant="secondary"
                class="h-8 w-8 rounded-md"
                onClick={openFolder()}
                aria-label={i18n.t("ui.file.openFolder")}
              />
            </Tooltip>
          )}
        </Show>
        <Show when={props.copyPath}>
          {(copyPath) => (
            <Tooltip value={i18n.t("ui.file.copyPath")} placement="bottom">
              <IconButton
                icon={props.copyPathCopied ? "check" : "copy"}
                variant="secondary"
                class="h-8 w-8 rounded-md"
                onClick={copyPath()}
                aria-label={i18n.t("ui.file.copyPath")}
              />
            </Tooltip>
          )}
        </Show>
      </div>
    </Show>
  )
  const notice = (message: string, showActions = false) => (
    <div class="flex min-h-40 flex-col items-center justify-center gap-3 px-6 py-4 text-center text-text-weak">
      <div>{message}</div>
      <Show when={showActions}>{actions()}</Show>
    </div>
  )

  const pdfFrame = () => {
    const [url, setUrl] = createSignal<string | null>()
    // Keep toolbar changes from reloading the document and losing the page position.
    const path = createMemo(() => cfg()?.path)
    const revision = createMemo(() => cfg()?.pdf?.revision)
    const source = createMemo(() => cfg()?.pdf?.readBytes ?? src())
    createEffect(
      on([path, revision, source] as const, ([file, version, input]) => {
        setUrl(undefined)
        if (!input) return
        console.debug(`[pdf-preview] load path=${file} revision=${version ?? 0}`)
        onCleanup(
          loadPdfUrl(
            input,
            (value, size) => {
              console.debug(`[pdf-preview] ready path=${file} bytes=${size}`)
              setUrl(value)
            },
            (error) => {
              console.warn(`[pdf-preview] failed path=${file} error=${String(error)}`)
              setUrl(null)
              cfg()?.onError?.({ kind: "pdf" })
            },
          ),
        )
      }),
    )
    return (
      <Show
        when={url()}
        fallback={notice(
          i18n.t(url() === null ? "ui.fileMedia.state.error" : "ui.fileMedia.state.loading", {
            kind: kindLabel("pdf"),
          }),
        )}
      >
        {(value) => (
          <iframe src={`${value()}#zoom=page-fit`} title={path()} class="size-full min-h-0 min-w-0" onLoad={onLoad} />
        )}
      </Show>
    )
  }

  return (
    <Switch>
      <Match when={previewViewer() && sourceMode()}>
        <div class="flex min-h-full flex-col">
          {textPreviewHeader()}
          {props.fallback()}
        </div>
      </Match>
      <Match when={previewViewer()}>
        {(viewer) => (
          <div class="flex min-h-full flex-col bg-background-base">
            {textPreviewHeader()}
            <ErrorBoundary
              fallback={(error) => {
                const message = error instanceof Error ? error.message : String(error)
                console.error(
                  `[file-viewer] preview render failed id=${viewer().id} path=${cfg()?.path ?? ""} error=${message}`,
                )
                return (
                  <div class="flex flex-col items-start gap-3 px-6 py-4 text-text-weak">
                    <div>{message}</div>
                    <button type="button" class="text-text-strong underline" onClick={() => setSourceMode(true)}>
                      {i18n.t("ui.file.source")}
                    </button>
                  </div>
                )
              }}
            >
              <Dynamic
                component={viewer().component}
                file={
                  cfg()?.viewer?.file ?? {
                    ...fileViewerTarget(cfg()?.path ?? ""),
                    absolutePath: cfg()?.path ?? "",
                    directory: "",
                  }
                }
                text={textSource}
                readBytes={cfg()?.viewer?.readBytes ?? (async () => new TextEncoder().encode(textSource() ?? ""))}
                readText={cfg()?.viewer?.readText ?? (async () => textSource() ?? "")}
                showSource={() => setSourceMode(true)}
              />
            </ErrorBoundary>
          </div>
        )}
      </Match>
      <Match when={kind() === "pdf" && (cfg()?.pdf || src())}>
        <div class="flex h-full min-h-full flex-col bg-background-stronger">
          <Show when={hasActions()}>
            <div class="flex justify-end px-3 py-2">{actions()}</div>
          </Show>
          <div class="min-h-0 flex-1 overflow-hidden bg-background-base">
            {/* Inactive tabs release the native viewer and its document bytes. */}
            <Show when={cfg()?.pdf?.active !== false}>{pdfFrame()}</Show>
          </div>
        </div>
      </Match>
      <Match when={kind() === "image" || kind() === "audio" || kind() === "pdf"}>
        <Show
          when={src()}
          fallback={(() => {
            const media = cfg()
            const k = kind()
            if (!media || (k !== "image" && k !== "audio" && k !== "pdf")) return props.fallback()
            const label = kindLabel(k)

            if (deleted()) {
              return notice(i18n.t("ui.fileMedia.state.removed", { kind: label }))
            }
            if (status() === "loading") {
              return notice(i18n.t("ui.fileMedia.state.loading", { kind: label }))
            }
            if (status() === "error") {
              return notice(i18n.t("ui.fileMedia.state.error", { kind: label }), true)
            }
            return notice(i18n.t("ui.fileMedia.state.unavailable", { kind: label }), true)
          })()}
        >
          {(value) => {
            const k = kind()
            if (k !== "image" && k !== "audio") return props.fallback()
            if (k === "image") {
              return (
                <div class="flex flex-col bg-background-stronger" classList={{ "h-full min-h-0": cfg()?.imageEditor }}>
                  <Show when={hasActions()}>
                    <div class="flex justify-end px-3 py-2">{actions()}</div>
                  </Show>
                  <div class={cfg()?.imageEditor ? "min-h-0 flex-1" : "px-6 pb-4"}>
                    <FileImage src={value()} path={cfg()?.path} editable={cfg()?.imageEditor} onLoad={onLoad} />
                  </div>
                </div>
              )
            }

            return (
              <div class="flex flex-col bg-background-stronger">
                <Show when={hasActions()}>
                  <div class="flex justify-end px-3 py-2">{actions()}</div>
                </Show>
                <div class="flex justify-center px-6 pb-4">
                  <audio class="w-full max-w-xl" controls preload="metadata" onLoadedMetadata={onLoad}>
                    <source src={value()} type={audioMime()} />
                  </audio>
                </div>
              </div>
            )
          }}
        </Show>
      </Match>
      <Match when={kind() === "svg"}>
        {(() => {
          if (svgSource() === undefined && svgSrc() == null) return props.fallback()

          return (
            <div class="flex flex-col gap-4 px-6 py-4">
              <Show when={svgSource() !== undefined}>{props.fallback()}</Show>
              <Show when={svgSrc()}>
                {(value) => (
                  <div class="flex justify-center">
                    <img
                      src={value()}
                      alt={cfg()?.path}
                      class="max-h-[60vh] max-w-full rounded border border-border-weak-base bg-background-base object-contain"
                      onLoad={onLoad}
                    />
                  </div>
                )}
              </Show>
            </div>
          )
        })()}
      </Match>
      <Match when={isBinary()}>
        <div class="flex min-h-56 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
          <div class="text-14-semibold text-text-strong">
            {cfg()?.path?.split("/").pop() ?? i18n.t("ui.fileMedia.binary.title")}
          </div>
          <div class="text-14-regular text-text-weak">
            {(() => {
              const path = cfg()?.path
              if (!path) return i18n.t("ui.fileMedia.binary.description.default")
              return i18n.t("ui.fileMedia.binary.description.path", { path })
            })()}
          </div>
          <Show when={hasActions()}>
            <div class="pt-1">{actions()}</div>
          </Show>
        </div>
      </Match>
      <Match when={true}>{props.fallback()}</Match>
    </Switch>
  )
}
