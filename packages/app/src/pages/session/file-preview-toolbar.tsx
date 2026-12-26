import { createEffect, createMemo, For, onCleanup, Show, type ComponentProps, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Popover } from "@opencode-ai/ui/popover"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import {
  breadcrumbSegments,
  FILE_PREVIEW_PATH_TEXT_CLASS,
  pickerTarget,
  type BreadcrumbSegment,
} from "./file-preview-path"
import { FilePreviewPathPicker } from "./file-preview-path-picker"
import type { FileTabMode } from "./file-edit-model"
import { FileEditorStyle, type FileEditorStyleProps } from "./file-editor-style"

export type FilePreviewViewerKind = "source" | "preview" | "edit" | "media" | "pdf" | "extension"

export function FilePreviewToolbar(props: {
  active: boolean
  root: string
  path: string | undefined
  absolute: string | undefined
  viewerKind: FilePreviewViewerKind
  loading: boolean
  html: boolean
  canCopyContent: boolean
  searchReady: boolean
  maximizeReady: boolean
  wrap: boolean
  onToggleWrap: () => void
  onRefresh: () => void
  onCopyContent: () => void
  onDownload: () => void
  onCopyPath: () => void
  onSearch: () => void
  onReveal?: () => void
  onOpenInBrowser: () => void
  onMaximize: () => void
  onOpenFile: (path: string) => void
  viewerSwitch?: JSX.Element
  openInApp?: JSX.Element
  modeSlot: (el: HTMLDivElement) => void
  /** Preview / source / edit switch; hidden with fewer than two modes. */
  modes: readonly FileTabMode[]
  mode: FileTabMode
  onMode: (mode: FileTabMode) => void
  dirty: boolean
  saving: boolean
  onSave: () => void
  onRevert: () => void
  toc: { available: boolean; open: boolean; onToggle: () => void }
  /** Editor text style controls, shown while the editor is the active view. */
  editorStyle: FileEditorStyleProps
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const reveal = () => {
    if (platform.os === "windows") return language.t("session.fileTab.toolbar.revealExplorer")
    if (platform.os === "linux") return language.t("session.fileTab.toolbar.revealFileManager")
    return language.t("session.fileTab.toolbar.revealFinder")
  }
  // Callbacks are read from props at call time, so handlers swapped by the parent stay current.
  const run = (name: string, action: () => void) => () => {
    console.debug(`[file-preview] action=${name} path=${props.path ?? ""}`)
    action()
  }
  // Closing the menu restores focus to its trigger, which would pull focus out of the find input.
  // Search therefore runs at close-auto-focus time, with the restore cancelled.
  let afterClose: (() => void) | undefined
  const closeAutoFocus = (event: Event) => {
    const next = afterClose
    if (!next) return
    afterClose = undefined
    event.preventDefault()
    console.debug(`[file-preview] menu close-auto-focus deferred-action path=${props.path ?? ""}`)
    next()
  }

  return (
    <div
      data-slot="file-preview-toolbar"
      class="h-9 shrink-0 flex items-center gap-1 px-2 border-b border-border-weak-base"
    >
      <FilePreviewBreadcrumb active={props.active} root={props.root} path={props.path} onOpenFile={props.onOpenFile} />
      <div class="flex items-center gap-1 shrink-0">
        <Show when={props.dirty || props.saving}>
          <span data-slot="file-preview-dirty" class="px-1 text-12-regular text-text-weak whitespace-nowrap">
            {props.saving ? language.t("session.fileTab.edit.saving") : language.t("session.fileTab.edit.unsaved")}
          </span>
          <Tooltip value={language.t("session.fileTab.edit.revert")} placement="bottom">
            <IconButton
              icon="reset"
              variant="ghost"
              class="h-8 w-8 rounded-md"
              data-action="file-preview-revert"
              disabled={props.saving}
              aria-label={language.t("session.fileTab.edit.revert")}
              onClick={run("revert", () => props.onRevert())}
            />
          </Tooltip>
          <Tooltip
            value={`${language.t("common.save")} (${platform.os === "macos" ? "⌘S" : "Ctrl+S"})`}
            placement="bottom"
          >
            <IconButton
              icon="save"
              variant="ghost"
              class="h-8 w-8 rounded-md"
              data-action="file-preview-save"
              disabled={props.saving}
              aria-busy={props.saving}
              aria-label={language.t("common.save")}
              onClick={run("save", () => props.onSave())}
            />
          </Tooltip>
        </Show>
        <Show when={props.toc.available}>
          <Tooltip value={language.t("session.fileTab.toc.title")} placement="bottom">
            <IconButton
              icon="bullet-list"
              variant="ghost"
              class="h-8 w-8 rounded-md"
              classList={{ "bg-surface-raised-base-active": props.toc.open }}
              data-action="file-preview-toc"
              aria-pressed={props.toc.open}
              aria-label={language.t("session.fileTab.toc.title")}
              onClick={run("toc", () => props.toc.onToggle())}
            />
          </Tooltip>
        </Show>
        <Show when={props.viewerKind === "edit"}>
          <FileEditorStyle {...props.editorStyle} />
        </Show>
        <Show when={props.modes.length > 1}>
          <FileModeSwitch modes={props.modes} mode={props.mode} onMode={props.onMode} />
        </Show>
        <div ref={props.modeSlot} data-slot="file-preview-mode-slot" class="flex items-center shrink-0" />
        {props.viewerSwitch}
        {props.openInApp}
        <DropdownMenu gutter={4} placement="bottom-end">
          <Tooltip value={language.t("session.fileTab.toolbar.more")} placement="bottom">
            <DropdownMenu.Trigger
              as={IconButton}
              icon="dot-grid"
              variant="ghost"
              class="h-8 w-8 rounded-md"
              data-action="file-preview-more"
              aria-label={language.t("session.fileTab.toolbar.more")}
            />
          </Tooltip>
          <DropdownMenu.Portal>
            <DropdownMenu.Content onCloseAutoFocus={closeAutoFocus}>
              <DropdownMenu.Item
                disabled={!props.canCopyContent}
                onSelect={run("copyContent", () => props.onCopyContent())}
              >
                <Icon name="copy-content" size="small" class="text-icon-weak" />
                <DropdownMenu.ItemLabel>{language.t("session.fileTab.toolbar.copyContent")}</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <DropdownMenu.Item disabled={!props.path} onSelect={run("download", () => props.onDownload())}>
                <Icon name="download" size="small" class="text-icon-weak" />
                <DropdownMenu.ItemLabel>{language.t("session.fileTab.toolbar.download")}</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={run("copyPath", () => props.onCopyPath())}>
                <Icon name="copy" size="small" class="text-icon-weak" />
                <DropdownMenu.ItemLabel>{language.t("session.fileTab.toolbar.copyPath")}</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                disabled={!props.searchReady}
                onSelect={() => (afterClose = run("search", () => props.onSearch()))}
              >
                <Icon name="magnifying-glass" size="small" class="text-icon-weak" />
                <DropdownMenu.ItemLabel>{language.t("session.fileTab.toolbar.search")}</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <Show when={props.onReveal}>
                <DropdownMenu.Item onSelect={run("reveal", () => props.onReveal?.())}>
                  <Icon name="folder" size="small" class="text-icon-weak" />
                  <DropdownMenu.ItemLabel>{reveal()}</DropdownMenu.ItemLabel>
                </DropdownMenu.Item>
              </Show>
              <Show when={props.html || props.maximizeReady}>
                <DropdownMenu.Separator />
              </Show>
              <Show when={props.html}>
                <DropdownMenu.Item onSelect={run("openInBrowser", () => props.onOpenInBrowser())}>
                  <Icon name="globe" size="small" class="text-icon-weak" />
                  <DropdownMenu.ItemLabel>{language.t("session.fileTab.toolbar.openInBrowser")}</DropdownMenu.ItemLabel>
                </DropdownMenu.Item>
              </Show>
              <Show when={props.maximizeReady}>
                <DropdownMenu.Item onSelect={run("maximize", () => props.onMaximize())}>
                  <Icon name="expand" size="small" class="text-icon-weak" />
                  <DropdownMenu.ItemLabel>{language.t("session.fileTab.toolbar.maximize")}</DropdownMenu.ItemLabel>
                </DropdownMenu.Item>
              </Show>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu>
        <Show when={props.viewerKind === "source"}>
          <Tooltip value={language.t("session.fileTab.toolbar.wrap")} placement="bottom">
            <IconButton
              icon="enter"
              variant="ghost"
              class="h-8 w-8 rounded-md"
              classList={{ "bg-surface-raised-base-active": props.wrap }}
              data-action="file-preview-wrap"
              aria-pressed={props.wrap}
              aria-label={language.t("session.fileTab.toolbar.wrap")}
              onClick={run("wrap", () => props.onToggleWrap())}
            />
          </Tooltip>
        </Show>
        <Tooltip value={language.t("common.refresh")} placement="bottom">
          <IconButton
            icon="refresh-small"
            variant="ghost"
            class="h-8 w-8 rounded-md"
            data-action="file-preview-refresh"
            disabled={props.loading}
            aria-busy={props.loading}
            aria-label={language.t("common.refresh")}
            onClick={run("refresh", () => props.onRefresh())}
          />
        </Tooltip>
      </div>
    </div>
  )
}

function FileModeSwitch(props: {
  modes: readonly FileTabMode[]
  mode: FileTabMode
  onMode: (mode: FileTabMode) => void
}) {
  const language = useLanguage()
  const label = (mode: FileTabMode) =>
    mode === "preview"
      ? language.t("ui.file.preview")
      : mode === "source"
        ? language.t("ui.file.source")
        : language.t("session.fileTab.edit.mode")
  return (
    <div
      role="radiogroup"
      aria-label={language.t("session.fileTab.edit.view")}
      data-component="file-mode-switch"
      class="flex items-center h-7 p-0.5 rounded-md bg-surface-base shrink-0"
    >
      <For each={props.modes}>
        {(mode) => (
          <button
            type="button"
            role="radio"
            aria-checked={props.mode === mode}
            data-mode={mode}
            data-active={props.mode === mode ? "" : undefined}
            class="h-6 px-2 rounded-[5px] text-12-medium text-text-weak hover:text-text-base data-[active]:bg-background-base data-[active]:text-text-strong data-[active]:shadow-xs whitespace-nowrap"
            onClick={() => {
              if (props.mode === mode) return
              console.debug(`[file-preview] mode-switch from=${props.mode} to=${mode}`)
              props.onMode(mode)
            }}
          >
            {label(mode)}
          </button>
        )}
      </For>
    </div>
  )
}

export function FilePreviewBreadcrumb(props: {
  active: boolean
  root: string
  path: string | undefined
  onOpenFile: (path: string) => void
}) {
  const language = useLanguage()
  const segments = createMemo(() => breadcrumbSegments(props.root, props.path ?? ""))
  const [store, setStore] = createStore({ open: undefined as string | undefined })
  let container: HTMLElement | undefined
  // Pointer-down opens the picker; Kobalte's trigger then toggles on the following click.
  // `pressed` marks the segment opened by pointer-down so that click-toggle is ignored once.
  let pressed: string | undefined
  let skip = false

  const setOpen = (segment: BreadcrumbSegment, next: boolean, reason: string) => {
    console.debug(
      `[file-preview] breadcrumb ${next ? "open" : "close"} kind=${segment.kind} segment=${segment.path || "/"} reason=${reason} file=${props.path}`,
    )
    setStore("open", next ? segment.path : undefined)
    if (next) return
    // Escape already refocuses the trigger; outside click and picker selection leave focus on <body>.
    requestAnimationFrame(() => {
      const active = document.activeElement
      if (!props.active || (active && active !== document.body)) return
      const button = container?.querySelector<HTMLButtonElement>(`button[data-path="${CSS.escape(segment.path)}"]`)
      console.debug(`[file-preview] breadcrumb refocus segment=${segment.path || "/"} found=${!!button}`)
      button?.focus({ preventScroll: true })
    })
  }

  const change = (segment: BreadcrumbSegment, next: boolean) => {
    if (!next && skip) {
      skip = false
      console.debug(`[file-preview] breadcrumb skip click-toggle segment=${segment.path || "/"}`)
      return
    }
    skip = false
    setOpen(segment, next, "toggle")
  }

  // Keep the file segment in view. Inactive tabs do no DOM measurement (Requirement 7.6).
  createEffect(() => {
    if (!props.active) return
    const count = segments().length
    const frame = requestAnimationFrame(() => {
      if (!container) return
      // In the RTL scroll container the end (file segment) is scrollLeft 0; overflow lies at negative values.
      container.scrollLeft = 0
      console.debug(
        `[file-preview] breadcrumb scroll file=${props.path ?? ""} segments=${count} left=${container.scrollLeft} width=${container.scrollWidth}/${container.clientWidth}`,
      )
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })

  createEffect(() => {
    if (props.active || store.open === undefined) return
    console.debug(`[file-preview] breadcrumb close segment=${store.open || "/"} reason=inactive`)
    setStore("open", undefined)
  })

  return (
    <nav
      ref={container}
      aria-label={language.t("session.fileTab.toolbar.breadcrumb")}
      data-component="file-preview-breadcrumb"
      class={`flex-1 min-w-0 overflow-x-auto no-scrollbar whitespace-nowrap font-normal [direction:rtl] ${FILE_PREVIEW_PATH_TEXT_CLASS}`}
    >
      {/* RTL scroll origin pins the overflow to the left edge, so the file segment stays in view while the
          panel resizes with no measurement work. The LTR row keeps reading and tab order unchanged. */}
      <div class="flex items-center gap-0.5 w-max min-w-full [direction:ltr]">
        <For each={segments()}>
          {(segment, index) => {
            const open = () => store.open === segment.path
            const file = segment.kind === "file"
            const target = () => pickerTarget(segment, props.path ?? "")
            return (
              <>
                <Show when={index() > 0}>
                  <Icon name="chevron-right" size="small" class="text-icon-weak shrink-0" />
                </Show>
                <Tooltip value={segment.absolute} placement="bottom" class="shrink-0 flex">
                  <Popover
                    open={open()}
                    onOpenChange={(next) => change(segment, next)}
                    placement="bottom-start"
                    gutter={4}
                    triggerAs="button"
                    triggerProps={
                      {
                        type: "button",
                        "data-path": segment.path,
                        "data-kind": segment.kind,
                        class: file
                          ? "flex items-center gap-1.5 px-1.5 h-6 rounded font-medium text-text-strong hover:bg-surface-raised-base-hover"
                          : "flex items-center px-1.5 h-6 rounded text-text-weak hover:text-text-base hover:bg-surface-raised-base-hover",
                        onPointerDown: (event: PointerEvent) => {
                          if (event.button !== 0) return
                          if (open()) {
                            pressed = undefined
                            return
                          }
                          pressed = segment.path
                          setOpen(segment, true, "pointerdown")
                        },
                        onClick: () => {
                          skip = pressed === segment.path
                          pressed = undefined
                        },
                      } as ComponentProps<"button">
                    }
                    trigger={
                      <>
                        <Show when={file}>
                          <FileIcon node={{ path: segment.path, type: "file" }} class="size-4 shrink-0" />
                        </Show>
                        <span>{segment.name}</span>
                      </>
                    }
                    class="p-0 overflow-hidden max-w-[min(420px,calc(100vw-24px))] [&>[data-slot=popover-body]]:p-0"
                  >
                    <Show when={open()}>
                      <FilePreviewPathPicker
                        directory={target().directory}
                        highlight={target().highlight}
                        onOpenFile={props.onOpenFile}
                        onClose={() => setOpen(segment, false, "picker")}
                      />
                    </Show>
                  </Popover>
                </Tooltip>
              </>
            )
          }}
        </For>
      </div>
    </nav>
  )
}
