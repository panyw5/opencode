import { createEffect, createMemo, For, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Virtualizer, type VirtualizerHandle } from "virtua/solid"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { Spinner } from "@opencode-ai/ui/spinner"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import {
  FILE_PREVIEW_PATH_TEXT_CLASS,
  flattenPickerRows,
  moveHighlight,
  PICKER_VIRTUALIZE_THRESHOLD,
  sortPickerEntries,
  type PickerRow,
} from "./file-preview-path"

const ROW_HEIGHT = 32

type PickerItem =
  | { kind: "row"; row: PickerRow; index: number }
  | { kind: "loading" | "error"; dir: string; depth: number; message?: string }

export function FilePreviewPathPicker(props: {
  directory: string
  highlight: string
  onOpenFile: (path: string) => void
  onClose: () => void
}): JSX.Element {
  const file = useFile()
  const language = useLanguage()
  const [store, setStore] = createStore({ expanded: [] as string[], cursor: -1 })
  let container: HTMLDivElement | undefined
  let handle: VirtualizerHandle | undefined

  onCleanup(file.tree.acquireDemand("picker"))

  const load = (dir: string) => {
    const state = file.tree.state(dir)
    const cache = state?.loaded && !state.dirty ? "hit" : "miss"
    console.debug(`[file-preview] picker list dir=${dir} cache=${cache}`)
    void file.tree.list(dir).then(() => {
      const error = file.tree.state(dir)?.error
      console.debug(
        `[file-preview] picker listed dir=${dir} count=${file.tree.children(dir).length} cache=${cache}` +
          (error ? ` error=${error}` : ""),
      )
    })
  }

  const expanded = createMemo(() => new Set(store.expanded))
  const rows = createMemo(() =>
    flattenPickerRows({
      directory: props.directory,
      expanded: expanded(),
      children: (dir) => {
        const state = file.tree.state(dir)
        return state?.loaded && !state.error ? sortPickerEntries(file.tree.children(dir)) : undefined
      },
    }),
  )

  // Loading and error rows sit in place of a directory's entries; they are not keyboard targets.
  const status = (dir: string, depth: number): PickerItem[] => {
    const state = file.tree.state(dir)
    if (state?.error) return [{ kind: "error", dir, depth, message: state.error }]
    if (!state?.loaded) return [{ kind: "loading", dir, depth }]
    return []
  }
  const items = createMemo<PickerItem[]>(() => [
    ...status(props.directory, 0),
    ...rows().flatMap((row, index): PickerItem[] => [
      { kind: "row", row, index },
      ...(row.expanded && row.node.type === "directory" ? status(row.node.path, row.depth + 1) : []),
    ]),
  ])
  const virtual = () => rows().length > PICKER_VIRTUALIZE_THRESHOLD

  const reveal = (index: number) => {
    if (virtual() && handle) {
      handle.scrollToIndex(
        items().findIndex((item) => item.kind === "row" && item.index === index),
        { align: "nearest" },
      )
      return true
    }
    const row = container?.querySelector(`[data-index="${index}"]`)
    row?.scrollIntoView({ block: "nearest" })
    return !!row
  }

  // The initial highlight is set in the same tick the listing arrives. The virtualizer (or the plain list)
  // has not mounted or measured its rows yet, so the reveal waits for layout and retries a few frames.
  let revealFrame: number | undefined
  const revealSoon = (index: number, attempt = 1) => {
    revealFrame = requestAnimationFrame(() => {
      revealFrame = undefined
      const ok = reveal(index)
      const row = container?.querySelector(`[data-index="${index}"]`)
      const box = container?.getBoundingClientRect()
      const rect = row?.getBoundingClientRect()
      const visible = !!box && !!rect && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1
      console.debug(
        `[file-preview] picker reveal index=${index} attempt=${attempt} virtual=${virtual()} handle=${!!handle} ok=${ok} visible=${visible}`,
      )
      if (!visible && attempt < 5) revealSoon(index, attempt + 1)
    })
  }
  onCleanup(() => revealFrame !== undefined && cancelAnimationFrame(revealFrame))

  const toggle = (row: PickerRow) => {
    const path = row.node.path
    if (row.expanded) {
      console.debug(`[file-preview] picker collapse dir=${path}`)
      setStore("expanded", (list) => list.filter((item) => item !== path))
      return
    }
    console.debug(`[file-preview] picker expand dir=${path}`)
    setStore("expanded", (list) => [...list, path])
    load(path)
  }

  const activate = (index: number) => {
    const row = rows()[index]
    console.debug(`[file-preview] picker activate index=${index} path=${row?.node.path} type=${row?.node.type}`)
    if (!row) return
    if (row.node.type === "directory") return toggle(row)
    props.onOpenFile(row.node.path)
    props.onClose()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const row = rows()[store.cursor]
    console.debug(`[file-preview] picker key=${event.key} cursor=${store.cursor} path=${row?.node.path}`)
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const next = moveHighlight(store.cursor, event.key === "ArrowUp" ? -1 : 1, rows().length)
      setStore("cursor", next)
      reveal(next)
    } else if (event.key === "Enter") activate(store.cursor)
    else if (event.key === "ArrowRight" && row?.node.type === "directory" && !row.expanded) toggle(row)
    else if (event.key === "ArrowLeft" && row?.expanded) toggle(row)
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  onMount(() => {
    console.debug(`[file-preview] picker open dir=${props.directory} highlight=${props.highlight}`)
    load(props.directory)
    container?.focus({ preventScroll: true })
  })

  // Initial cursor: the entry on the previewed file's path, once the listing is available.
  createEffect(() => {
    if (store.cursor !== -1) return
    const index = rows().findIndex((row) => row.node.path === props.highlight)
    if (index === -1) return
    console.debug(`[file-preview] picker highlight index=${index} path=${props.highlight}`)
    setStore("cursor", index)
    revealSoon(index)
  })

  const indent = (depth: number) => ({ "padding-left": `${6 + depth * 14}px` })

  const renderItem = (item: PickerItem) => (
    <Switch>
      <Match when={item.kind === "row" && item}>
        {(entry) => {
          const node = () => entry().row.node
          const directory = () => node().type === "directory"
          const active = () => store.cursor === entry().index
          return (
            <div
              role="option"
              data-index={entry().index}
              aria-selected={active()}
              aria-expanded={directory() ? entry().row.expanded : undefined}
              class={`flex h-8 items-center gap-1.5 rounded-md pr-2.5 font-normal cursor-default select-none ${FILE_PREVIEW_PATH_TEXT_CLASS}`}
              classList={{
                "bg-surface-raised-base-hover text-text-strong": active(),
                "text-text-weaker": !active() && node().ignored,
                "text-text-weak": !active() && !node().ignored,
              }}
              style={indent(entry().row.depth)}
              onPointerMove={() => store.cursor !== entry().index && setStore("cursor", entry().index)}
              onClick={() => activate(entry().index)}
            >
              <div class="size-3.5 shrink-0 flex items-center justify-center text-icon-weaker">
                <Show when={directory()}>
                  <Icon name={entry().row.expanded ? "chevron-down" : "chevron-right"} size="small" />
                </Show>
              </div>
              <FileIcon node={node()} expanded={entry().row.expanded} mono={node().ignored} class="size-4 shrink-0" />
              <span class="truncate">{node().name}</span>
            </div>
          )
        }}
      </Match>
      <Match when={item.kind !== "row" && item}>
        {(entry) => (
          <div
            data-slot={`picker-${entry().kind}`}
            class={`flex h-8 items-center gap-2 pr-2.5 font-normal text-text-weak ${FILE_PREVIEW_PATH_TEXT_CLASS}`}
            style={indent(entry().depth)}
          >
            <Show
              when={entry().kind === "loading"}
              fallback={<span class="truncate text-text-danger-base">{entry().message}</span>}
            >
              <Spinner class="size-3.5" />
              <span>{language.t("common.loading")}</span>
            </Show>
          </div>
        )}
      </Match>
    </Switch>
  )

  return (
    <div
      ref={container}
      role="listbox"
      tabIndex={0}
      data-component="file-preview-path-picker"
      class="max-h-[calc(var(--kb-popper-content-available-height,calc(100dvh-120px))-16px)] w-[min(300px,calc(100vw-24px))] overflow-auto p-1.5 outline-none"
      onKeyDown={onKeyDown}
    >
      <Show when={virtual()} fallback={<For each={items()}>{renderItem}</For>}>
        <Virtualizer data={items()} itemSize={ROW_HEIGHT} ref={(value) => (handle = value)}>
          {renderItem}
        </Virtualizer>
      </Show>
    </div>
  )
}
