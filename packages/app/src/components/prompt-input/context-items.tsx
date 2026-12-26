import { Component, For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { A } from "@solidjs/router"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { getDirectory, getFilename } from "@opencode-ai/core/util/path"
import { useFile } from "@/context/file"
import { useSDK } from "@/context/sdk"
import type { ContextItem, FileContextItem } from "@/context/prompt"
import { attachmentKind } from "./composer-attachments"
import { contentByteSize, formatFileSize, getCachedFileByteSize, loadFileByteSize } from "./file-card-size"

type PromptContextItem = ContextItem & { key: string }
type PromptFileContextItem = FileContextItem & { key: string }

type ContextItemsProps = {
  items: PromptContextItem[]
  active: (item: PromptFileContextItem) => boolean
  openItem: (item: PromptFileContextItem) => void
  remove: (item: PromptContextItem) => void
  t: (key: string) => string
}

const FileContextCard: Component<{
  item: PromptFileContextItem
  selected: boolean
  onOpen: () => void
  onRemove: () => void
  removeLabel: string
}> = (props) => {
  const sdk = useSDK()
  const files = useFile()

  const isDir = createMemo(() => props.item.path.endsWith("/"))
  const directory = createMemo(() => getDirectory(props.item.path))
  const filename = createMemo(() => {
    const raw = isDir() ? props.item.path.replace(/\/+$/, "") : props.item.path
    return getFilename(raw) || props.item.path
  })

  const [fetchedSize, setFetchedSize] = createSignal<number | undefined>(undefined)

  const storeSize = createMemo(() => {
    if (isDir()) return undefined
    const normalized = files.normalize(props.item.path)
    const state = files.get(normalized)
    if (state?.loaded && state.content) return contentByteSize(state.content)
    return undefined
  })

  createEffect(() => {
    if (isDir()) {
      setFetchedSize(undefined)
      return
    }
    const existing = storeSize()
    if (existing !== undefined) {
      setFetchedSize(existing)
      return
    }
    const normalized = files.normalize(props.item.path)
    const dir = sdk.directory
    const cached = getCachedFileByteSize(dir, normalized)
    if (cached !== undefined) {
      setFetchedSize(cached)
      return
    }

    let cancelled = false
    setFetchedSize(undefined)
    void loadFileByteSize({
      directory: dir,
      normalizedPath: normalized,
      read: (path) => sdk.client.file.read({ path }).then((res) => res.data),
    }).then((bytes) => {
      if (cancelled) return
      setFetchedSize(bytes)
    })
    onCleanup(() => {
      cancelled = true
    })
  })

  const sizeLabel = createMemo(() => {
    if (isDir()) return "Folder"
    const bytes = storeSize() ?? fetchedSize()
    if (bytes === undefined) return ""
    return formatFileSize(bytes)
  })

  const lineRange = createMemo(() => {
    const sel = props.item.selection
    if (!sel) return ""
    return sel.startLine === sel.endLine ? `:${sel.startLine}` : `:${sel.startLine}-${sel.endLine}`
  })

  return (
    <Tooltip
      value={
        <span class="flex max-w-[320px]">
          <span class="truncate-start [unicode-bidi:plaintext] min-w-0">{directory()}</span>
          <span class="shrink-0">{filename()}</span>
        </span>
      }
      placement="top"
      openDelay={800}
    >
      <div
        role="button"
        tabIndex={0}
        data-component="file-context-card"
        data-attachment-kind={attachmentKind(props.item)}
        data-attachment-key={props.item.key}
        data-file-path={props.item.path}
        classList={{
          "group shrink-0 flex items-center gap-2.5 rounded-xl border px-2.5 py-1.5 min-w-[148px] max-w-[240px] cursor-pointer transition-all duration-150": true,
          "border-border-weak-base/80 bg-background-stronger hover:border-border-strong-base hover:bg-surface-base-hover hover:shadow-xs":
            !props.selected,
          "border-border-strong-base bg-surface-interactive-hover hover:bg-surface-interactive-hover shadow-xs":
            props.selected,
        }}
        onClick={() => props.onOpen()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault()
            props.onOpen()
          }
        }}
      >
        <FileIcon node={{ path: props.item.path, type: isDir() ? "directory" : "file" }} class="size-6 shrink-0" />

        <div class="min-w-0 flex-1 flex flex-col justify-center gap-0.5">
          <div class="flex items-center gap-1 min-w-0">
            <span class="truncate text-12-medium leading-tight text-text-strong">{filename()}</span>
            <Show when={lineRange()}>
              {(range) => (
                <span class="shrink-0 text-11-regular leading-tight text-text-weak tabular-nums">{range()}</span>
              )}
            </Show>
          </div>
          <div class="flex items-center gap-1.5 min-w-0 h-3.5">
            <Show
              when={props.item.comment}
              fallback={
                <span
                  data-slot="file-context-size"
                  class="truncate text-11-regular leading-tight text-text-weak tabular-nums"
                >
                  {sizeLabel()}
                </span>
              }
            >
              {(comment) => (
                <span class="truncate text-11-regular leading-tight text-text-base">{comment()}</span>
              )}
            </Show>
          </div>
        </div>

        <button
          type="button"
          data-slot="file-context-remove"
          class="ml-auto flex size-6 shrink-0 items-center justify-center rounded-full text-text-weak opacity-75 transition-all duration-150 group-hover:opacity-100 hover:bg-text-base/15 hover:text-text-strong hover:ring-1 hover:ring-border-strong-base focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-strong-base"
          onClick={(e) => {
            e.stopPropagation()
            props.onRemove()
          }}
          aria-label={props.removeLabel}
        >
          <Icon name="close-small" size="small" />
        </button>
      </div>
    </Tooltip>
  )
}

export const PromptContextItems: Component<ContextItemsProps> = (props) => {
  return (
    <Show when={props.items.length > 0}>
      <div class="flex flex-nowrap items-start gap-2 px-2.5 pt-2.5 pb-1 overflow-x-auto no-scrollbar">
        <For each={props.items}>
          {(item) => {
            if (item.type === "session")
              return (
                <div
                  data-component="session-reference"
                  data-attachment-kind={attachmentKind(item)}
                  data-attachment-key={item.key}
                  data-session-id={item.sessionID}
                  data-directory={item.directory}
                  class="shrink-0 flex flex-col gap-1.5 rounded-xl border border-border-weak-base/70 p-3 w-72 max-w-[calc(100vw-64px)] bg-background-stronger transition-colors duration-150 hover:border-border-base"
                >
                  <div class="flex items-center gap-2">
                    <div class="flex size-6 shrink-0 items-center justify-center rounded-md bg-surface-raised-base">
                      <Icon name="speech-bubble" size="small" class="text-icon-weak" />
                    </div>
                    <A
                      class="min-w-0 flex-1 truncate text-12-medium text-text-strong hover:underline"
                      href={`/${base64Encode(item.directory)}/session/${item.sessionID}`}
                      title={props.t("prompt.session.open")}
                    >
                      {item.title || props.t("prompt.session.menuTitle")}
                    </A>
                    <IconButton
                      type="button"
                      icon="close-small"
                      variant="ghost"
                      class="ml-auto shrink-0 size-5 rounded-full opacity-60 transition-opacity hover:opacity-100 focus-visible:opacity-100"
                      aria-label={props.t("prompt.session.remove")}
                      onClick={() => props.remove(item)}
                    />
                  </div>
                  <div class="pl-8 truncate text-11-regular text-text-weak" title={item.directory}>
                    {getFilename(item.directory)}
                  </div>
                  <div
                    class="mt-1 border-l-2 border-border-base/60 pl-2 text-12-regular leading-relaxed text-text-weak line-clamp-2 whitespace-pre-wrap"
                    title={item.summary}
                  >
                    {item.summary || props.t("prompt.session.noMessages")}
                  </div>
                </div>
              )

            return (
              <FileContextCard
                item={item}
                selected={props.active(item)}
                onOpen={() => props.openItem(item)}
                onRemove={() => props.remove(item)}
                removeLabel={props.t("prompt.context.removeFile")}
              />
            )
          }}
        </For>
      </div>
    </Show>
  )
}
