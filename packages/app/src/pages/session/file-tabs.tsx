import {
  createEffect,
  createMemo,
  createSignal,
  For,
  getOwner,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
  untrack,
  type JSX,
} from "solid-js"
import { createStore } from "solid-js/store"
import { Dynamic } from "solid-js/web"
import type { FileSearchHandle, FileScrollControl, FileScrollHandle, TextFileProps } from "@opencode-ai/ui/file"
import { useFileComponent } from "@opencode-ai/ui/context/file"
import { mediaKindFromPath } from "@opencode-ai/ui/pierre/media"
import {
  fileViewerTabKey,
  fileViewerTabState,
  fileViewerTarget,
  resolveFileViewers,
  saveFileViewerTab,
} from "@opencode-ai/ui/file-viewer-registry"
import { Icon } from "@opencode-ai/ui/icon"
import { showToast } from "@opencode-ai/ui/toast"
import {
  cloneSelectedLineRange,
  lineInSelectedRange,
  previewSelectedLines,
} from "@opencode-ai/ui/pierre/selection-bridge"
import { createLineCommentController } from "@opencode-ai/ui/line-comment-annotations"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tabs } from "@opencode-ai/ui/tabs"
import { ScrollView } from "@opencode-ai/ui/scroll-view"
import { selectionFromLines, useFile, type FileSelection, type SelectedLineRange } from "@/context/file"
import { useComments } from "@/context/comments"
import { useLanguage } from "@/context/language"
import { useComposerAttachments } from "@/components/prompt-input/use-composer-attachments"
import { usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useServer } from "@/context/server"
import { authTokenFromCredentials } from "@/utils/server"
import { getFilename } from "@opencode-ai/core/util/path"
import { getSessionHandoff } from "@/pages/session/handoff"
import { useSessionLayout } from "@/pages/session/session-layout"
import { useLayout } from "@/context/layout"
import { FilePreviewToolbar, type FilePreviewViewerKind } from "@/pages/session/file-preview-toolbar"
import { fileContentCacheKey } from "@/pages/session/file-cache-key"
import { openInBrowserTab } from "@/pages/session/browser-panel"
import { createFileViewerContent } from "@/pages/session/file-viewer-content"
import {
  advanceFileViewerRevision,
  fileViewerReadsSelf,
  fileViewerSelectionRequest,
  fileViewerSwitchAllowed,
  type FileViewerRevision,
} from "@/pages/session/file-viewer-policy"
import { useExtensionHost } from "@/extensions/host"
import { OpenInApp } from "@/components/open-in-app"

const DEFAULT_VIEWER = "default"

function FileCommentMenu(props: {
  moreLabel: string
  editLabel: string
  deleteLabel: string
  onEdit: VoidFunction
  onDelete: VoidFunction
}) {
  return (
    <div onMouseDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      <DropdownMenu gutter={4} placement="bottom-end">
        <DropdownMenu.Trigger
          as={IconButton}
          icon="dot-grid"
          variant="ghost"
          size="small"
          class="size-6 rounded-md"
          aria-label={props.moreLabel}
        />
        <DropdownMenu.Portal>
          <DropdownMenu.Content>
            <DropdownMenu.Item onSelect={props.onEdit}>
              <DropdownMenu.ItemLabel>{props.editLabel}</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={props.onDelete}>
              <DropdownMenu.ItemLabel>{props.deleteLabel}</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </div>
  )
}

export function FileTabContent(props: { tab: string; active: boolean }) {
  const file = useFile()
  const extensionHost = useExtensionHost()
  const comments = useComments()
  const language = useLanguage()
  const attachments = useComposerAttachments()
  const platform = usePlatform()
  const server = useServer()
  const sdk = useSDK()
  const fileComponent = useFileComponent()
  const layout = useLayout()
  const { sessionKey, tabs, view } = useSessionLayout()

  let scroll: HTMLDivElement | undefined
  const [actionsMount, setActionsMount] = createSignal<HTMLDivElement>()
  let scrollFrame: number | undefined
  let restoreFrame: number | undefined
  let pending: { x: number; y: number } | undefined
  let codeScroll: HTMLElement[] = []

  const [ui, setUi] = createStore({
    search: false,
    maximize: false,
    downloading: false,
    mode: "source" as "preview" | "source",
  })
  // The maximized dialog mounts a second File that registers its own handles and unregisters them on
  // close. Stacking keeps the outer viewer's handle alive. Unregister names the handle it drops, so a
  // remount of the outer viewer while the dialog is open removes its own entry, never the dialog's.
  const finds: FileSearchHandle[] = []
  const maximizers: (() => void)[] = []
  const find = () => finds[finds.length - 1]
  const maximizeOpen = () => maximizers[maximizers.length - 1]
  const unstack = <T,>(stack: T[], previous: T | undefined) => {
    const index = previous === undefined ? stack.length - 1 : stack.lastIndexOf(previous)
    if (index >= 0) stack.splice(index, 1)
  }
  const search = {
    register: (handle: FileSearchHandle | null, previous?: FileSearchHandle) => {
      if (handle) finds.push(handle)
      else unstack(finds, previous)
      setUi("search", finds.length > 0)
      console.debug(
        `[file-preview] search-register path=${path() ?? ""} op=${handle ? "push" : "drop"} named=${!!previous} handles=${finds.length}`,
      )
    },
  }
  const maximizeControl = {
    register: (open: (() => void) | null, previous?: () => void) => {
      if (open) maximizers.push(open)
      else unstack(maximizers, previous)
      setUi("maximize", maximizers.length > 0)
      console.debug(
        `[file-preview] maximize-register path=${path() ?? ""} op=${open ? "push" : "drop"} named=${!!previous} handles=${maximizers.length}`,
      )
    },
  }
  const onModeChange = (mode: "preview" | "source") => {
    console.debug(`[file-preview] mode=${mode} path=${path() ?? ""}`)
    setUi("mode", mode)
  }

  const path = createMemo(() => file.pathFromTab(props.tab))
  const state = createMemo(() => {
    const p = path()
    if (!p) return
    return file.get(p)
  })
  const pdf = createMemo(() => mediaKindFromPath(path()) === "pdf")
  const image = createMemo(() => {
    const kind = mediaKindFromPath(path())
    return kind === "image" || kind === "svg"
  })
  const contents = createMemo(() => state()?.content?.content ?? "")
  // Images arrive as `type: "text"` with base64 bytes. Raster images are not copyable text (Requirement 6.3);
  // SVG is text even when the preview ships it base64-encoded.
  const textContent = createMemo(() => {
    const content = state()?.content
    if (pdf() || content?.type !== "text") return false
    return content.encoding !== "base64" || mediaKindFromPath(path()) === "svg"
  })
  const decodedText = () => {
    const content = state()?.content
    if (content?.encoding !== "base64") return contents()
    return new TextDecoder().decode(Uint8Array.from(atob(content.content), (char) => char.charCodeAt(0)))
  }
  createEffect(() =>
    console.debug(
      `[file-preview] copy-content ready=${textContent()} path=${path() ?? ""} type=${state()?.content?.type ?? "none"} encoding=${state()?.content?.encoding ?? "none"}`,
    ),
  )
  const fullPath = createMemo(() => {
    const p = path()
    if (!p) return
    return `${sdk.directory.replace(/[\\/]+$/, "")}/${p}`
  })
  const html = createMemo(() => /\.html?$/i.test(path() ?? ""))
  const refresh = async () => {
    const target = path()
    if (!target || state()?.loading) return
    console.debug(`[file-preview] refresh start path=${target}`)
    await file.refresh(target)
    const result = file.get(target)
    console.debug(
      `[file-preview] refresh complete path=${target} loaded=${!!result?.loaded} error=${result?.error ?? "none"}`,
    )
  }
  // Hand the file to the embedded browser panel: it renders the page natively
  // (the preview here shows source). Opening the panel first matters — tab
  // visibility follows opened() + active(), and the side panel docks are
  // mutually exclusive, so the preview unmounts as the browser takes over.
  const openInEmbeddedBrowser = () => {
    const target = fullPath()
    if (!target) return
    console.debug(`[file-preview] open-in-browser path=${target}`)
    view().browser.open()
    openInBrowserTab(target)
  }
  // Mirrors dialog-select-file.tsx `open()`: picker selections open (or focus) a preview tab.
  const openFile = (target: string) => {
    const tab = file.tab(target)
    console.debug(`[file-preview] open-file path=${target} tab=${tab} from=${path() ?? ""}`)
    void tabs().open(tab)
    if (!view().filePreview.opened()) view().filePreview.open()
    tabs().setActive(tab)
    requestAnimationFrame(() => void file.preparePreview(target))
  }

  // Replace-mode viewers (registered by extensions) can take over the whole tab.
  // The default viewer is always available through the "Open with" menu.
  const [viewer, setViewer] = createStore({ choice: undefined as string | undefined })
  const viewerCandidates = createMemo(() => {
    const p = path()
    if (!p) return []
    const mime = state()?.content?.mimeType
    return resolveFileViewers(fileViewerTarget(p, mime)).filter((entry) => entry.mode === "replace")
  })
  const activeViewer = createMemo(() => {
    if (!extensionHost.ready()) return
    const list = viewerCandidates()
    const choice = viewer.choice
    if (choice === DEFAULT_VIEWER) return
    return list.find((entry) => entry.id === choice) ?? list[0]
  })
  const selfReading = createMemo(() => (activeViewer() ? fileViewerReadsSelf(activeViewer()) : pdf()))
  // Toolbar viewer kind: only path-derived and mode flags, never the file text (Requirement 7.1).
  const viewerKind = createMemo<FilePreviewViewerKind>(() => {
    if (activeViewer()) return "extension"
    const kind = mediaKindFromPath(path())
    if (kind === "pdf") return "pdf"
    // Only the Markdown/SVG layout of the UI File reports "preview" through onModeChange.
    if (ui.mode === "preview") return "preview"
    if (kind === "image" || kind === "audio" || state()?.content?.type === "binary") return "media"
    return "source"
  })
  createEffect(() => console.debug(`[file-preview] viewer-kind=${viewerKind()} path=${path() ?? ""}`))
  // A self reader must never checksum a possibly cached notebook JSON. Text
  // viewers and Source keep the existing cache identity/revision contract.
  const cacheKey = createMemo(() => {
    const target = path() ?? ""
    if (!extensionHost.ready() || selfReading()) return target
    return fileContentCacheKey(target, contents())
  })
  createEffect(() => {
    const target = path()
    if (!target || !props.active || !extensionHost.ready()) return
    const content = selfReading() ? "self" : "text"
    const release = file.watch(target, { content })
    onCleanup(release)
    // The manifest is now known. Only the selected text/Source branch asks
    // for full content; self preview preparation never performs that read.
    untrack(() => {
      if (content === "self") void file.preparePreview(target)
      else void file.load(target)
    })
  })
  const selectViewer = (id: string) => {
    // A dirty tab means the active extension viewer holds unsaved edits that
    // only that component instance has. Switching viewers would silently drop
    // the draft, so block the switch and prompt for a save instead — the
    // current viewer and its draft stay untouched.
    if (!fileViewerSwitchAllowed(viewerSave.dirty(), activeViewer()?.id, id)) {
      console.debug(`[file-preview] viewer switch blocked dirty path=${path() ?? ""} viewer=${id}`)
      showToast({ variant: "error", title: language.t("common.unsavedChanges") })
      return false
    }
    console.debug(`[file-preview] select viewer path=${path() ?? ""} viewer=${id}`)
    setViewer("choice", id)
    // Source is an explicit full-text request, even when manifest preparation
    // elsewhere still prefers the self-reading viewer. Never clear its draft
    // or dirty flag here; a blocked switch performs no load at all.
    const target = path()
    if (id === DEFAULT_VIEWER && target && !pdf()) void file.load(target)
    return true
  }
  const fileViewer = createMemo(() => {
    const p = path() ?? ""
    return {
      ...fileViewerTarget(p, state()?.content?.mimeType),
      absolutePath: fullPath() ?? p,
      directory: sdk.directory,
    }
  })
  const readBytes = async (signal?: AbortSignal) => {
    const p = path()
    const connection = server.current
    if (!p || !connection) throw new Error("File path is unavailable")
    const url = new URL("/file/raw", connection.http.url)
    url.searchParams.set("directory", sdk.directory)
    url.searchParams.set("path", p)
    const headers = new Headers()
    if (connection.http.password) {
      headers.set(
        "authorization",
        `Basic ${authTokenFromCredentials({
          username: connection.http.username,
          password: connection.http.password,
        })}`,
      )
    }
    const response = await (platform.fetch ?? fetch)(url, { headers, signal })
    if (!response.ok) throw new Error(`Failed to read raw file ${p} (${response.status})`)
    return new Uint8Array(await response.arrayBuffer())
  }
  const readText = async () => new TextDecoder().decode(await readBytes())
  // Bytes are fetched only on demand (Requirement 7.7) and handed to the browser download flow.
  const download = async () => {
    const target = path()
    if (!target || ui.downloading) {
      console.debug(`[file-preview] download skipped path=${target ?? ""} busy=${ui.downloading}`)
      return
    }
    const name = getFilename(target)
    setUi("downloading", true)
    console.debug(`[file-preview] download start path=${target} name=${name}`)
    let url: string | undefined
    try {
      const bytes = await readBytes()
      console.debug(`[file-preview] download bytes path=${target} size=${bytes.byteLength}`)
      url = URL.createObjectURL(new Blob([bytes]))
      const link = document.createElement("a")
      link.href = url
      link.download = name
      link.style.display = "none"
      document.body.appendChild(link)
      link.click()
      link.remove()
      console.debug(`[file-preview] download saved path=${target} name=${name} size=${bytes.byteLength}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[file-preview] download failed path=${target} err=${message}`)
      showToast({
        variant: "error",
        title: language.t("session.fileTab.toolbar.downloadFailed"),
        description: message,
      })
    } finally {
      const created = url
      if (created) setTimeout(() => URL.revokeObjectURL(created), 0)
      setUi("downloading", false)
    }
  }
  const reveal = () => {
    const target = fullPath()
    if (!target || !platform.openInFinder) return
    console.debug(`[file-preview] reveal path=${target} os=${platform.os ?? "unknown"}`)
    Promise.resolve(platform.openInFinder(target)).then(
      () => console.debug(`[file-preview] revealed path=${target}`),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        console.debug(`[file-preview] reveal failed path=${target} err=${message}`)
        showToast({ variant: "error", title: language.t("common.requestFailed"), description: message })
      },
    )
  }
  const focusSearch = () => {
    const handle = find()
    console.debug(`[file-preview] search focus path=${path() ?? ""} handles=${finds.length} found=${!!handle}`)
    handle?.focus()
  }
  const showSource = () => selectViewer(DEFAULT_VIEWER)

  // The tab strip and the mounted viewer share save state until the tab closes.
  const viewerSave = fileViewerTabState(fileViewerTabKey(sessionKey(), props.tab))
  const [revision, setRevision] = createSignal(0)
  let revisionState: FileViewerRevision | undefined
  createEffect(() => {
    const mode = !extensionHost.ready() ? undefined : selfReading() ? "self" : "text"
    const value = mode === "self" ? (state()?.changeRevision ?? 0) : mode === "text" ? cacheKey() : undefined
    const next = advanceFileViewerRevision(revisionState, mode, value)
    const changed = next.revision !== (revisionState?.revision ?? 0)
    revisionState = next
    if (!changed) return
    setRevision(next.revision)
    console.debug(`[file-preview] revision path=${path() ?? ""} revision=${String(next.revision)} mode=${mode}`)
  })
  const viewerMenu = () => (
    <Show when={viewerCandidates().length > 0}>
      <DropdownMenu gutter={4} placement="bottom-end">
        <DropdownMenu.Trigger
          as={IconButton}
          icon="layout-right"
          variant="ghost"
          class="h-8 w-8 rounded-md"
          aria-label={language.t("session.fileTab.viewer.openWith")}
        />
        <DropdownMenu.Portal>
          <DropdownMenu.Content class="[&_[data-slot=dropdown-menu-radio-item]]:pl-1">
            <DropdownMenu.Group>
              <DropdownMenu.GroupLabel class="!px-1 !py-1">
                {language.t("session.fileTab.viewer.openWith")}
              </DropdownMenu.GroupLabel>
              <DropdownMenu.RadioGroup class="mt-1" value={activeViewer()?.id ?? DEFAULT_VIEWER}>
                <DropdownMenu.RadioItem value={DEFAULT_VIEWER} onSelect={() => selectViewer(DEFAULT_VIEWER)}>
                  <DropdownMenu.ItemLabel>{language.t("session.fileTab.viewer.default")}</DropdownMenu.ItemLabel>
                  <DropdownMenu.ItemIndicator>
                    <Icon name="check-small" size="small" class="text-icon-weak" />
                  </DropdownMenu.ItemIndicator>
                </DropdownMenu.RadioItem>
                <For each={viewerCandidates()}>
                  {(entry) => (
                    <DropdownMenu.RadioItem value={entry.id} onSelect={() => selectViewer(entry.id)}>
                      <DropdownMenu.ItemLabel>{entry.title}</DropdownMenu.ItemLabel>
                      <DropdownMenu.ItemIndicator>
                        <Icon name="check-small" size="small" class="text-icon-weak" />
                      </DropdownMenu.ItemIndicator>
                    </DropdownMenu.RadioItem>
                  )}
                </For>
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Group>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </Show>
  )
  const copyPath = () => {
    const target = fullPath()
    if (!target) return

    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    console.debug(`[file-preview] copy path path=${target}`)
    if (!clipboard?.writeText) {
      console.debug(`[file-preview] clipboard unavailable path=${target}`)
      showToast({ variant: "error", title: language.t("common.requestFailed") })
      return
    }

    void clipboard.writeText(target).then(
      () => {
        console.debug(`[file-preview] copied path path=${target}`)
        showToast({ variant: "success", title: language.t("session.fileTab.toolbar.copiedPath") })
      },
      (err: unknown) => {
        console.debug(
          `[file-preview] copy path failed path=${target} err=${err instanceof Error ? err.message : String(err)}`,
        )
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: err instanceof Error ? err.message : String(err),
        })
      },
    )
  }
  const copyContent = () => {
    const target = path()
    const text = textContent() ? decodedText() : undefined
    if (!target || text === undefined) {
      console.debug(`[file-preview] copy content skipped path=${target ?? ""} text=${text !== undefined}`)
      return
    }

    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    console.debug(`[file-preview] copy content path=${target}`)
    if (!clipboard?.writeText) {
      console.debug(`[file-preview] clipboard unavailable path=${target}`)
      showToast({ variant: "error", title: language.t("common.requestFailed") })
      return
    }

    // The sidecar's preview text is trimmed; local desktop copies must preserve the original whitespace.
    const source =
      server.isLocal() && platform.readLocalFile ? platform.readLocalFile(fullPath()!) : Promise.resolve(text)
    void source
      .then((value) => {
        if (value === null) throw new Error("Unable to read original file")
        console.debug(`[file-preview] copy content resolved path=${target} chars=${value.length}`)
        return clipboard.writeText(value)
      })
      .then(
        () => {
          console.debug(`[file-preview] copied content path=${target}`)
          showToast({ variant: "success", title: language.t("session.fileTab.toolbar.copiedContent") })
        },
        (err: unknown) => {
          console.debug(
            `[file-preview] copy content failed path=${target} err=${err instanceof Error ? err.message : String(err)}`,
          )
          showToast({
            variant: "error",
            title: language.t("common.requestFailed"),
            description: err instanceof Error ? err.message : String(err),
          })
        },
      )
  }
  const selectedLines = createMemo<SelectedLineRange | null>(() => {
    const p = path()
    if (!p) return null
    if (file.ready()) return (file.selectedLines(p) as SelectedLineRange | undefined) ?? null
    return (getSessionHandoff(sessionKey())?.files[p] as SelectedLineRange | undefined) ?? null
  })

  let handledSelection: { path: string; seq: number } | undefined
  createEffect(() => {
    const target = path()
    if (!target || !extensionHost.ready()) return
    const seq = file.selectionSeq(target)
    if (
      !fileViewerSelectionRequest({
        path: target,
        seq,
        active: props.active,
        pending: file.selectionPending(target),
        hasRange: !!selectedLines(),
        handled: handledSelection,
      })
    )
      return
    handledSelection = { path: target, seq }
    // requestSelection (including the same range requested twice) is an
    // explicit Source intent. Dirty rejection must not be retried on save or
    // clear a draft; a new selection sequence can ask again.
    untrack(showSource)
  })

  const selectionPreview = (source: string, selection: FileSelection) => {
    return previewSelectedLines(source, {
      start: selection.startLine,
      end: selection.endLine,
    })
  }

  const addCommentToContext = (input: {
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
    origin?: "review" | "file"
  }) => {
    const selection = selectionFromLines(input.selection)
    const preview =
      input.preview ??
      (() => {
        if (input.file === path()) return selectionPreview(contents(), selection)
        const source = file.get(input.file)?.content?.content
        if (!source) return undefined
        return selectionPreview(source, selection)
      })()

    const saved = comments.add({
      file: input.file,
      selection: input.selection,
      comment: input.comment,
    })
    attachments.add(
      {
        kind: "comment",
        path: input.file,
        selection,
        comment: input.comment,
        commentID: saved.id,
        commentOrigin: input.origin,
        preview,
      },
      { source: "file-comment" },
    )
  }

  const updateCommentInContext = (input: {
    id: string
    file: string
    selection: SelectedLineRange
    comment: string
  }) => {
    comments.update(input.file, input.id, input.comment)
    const preview =
      input.file === path() ? selectionPreview(contents(), selectionFromLines(input.selection)) : undefined
    attachments.updateComment(input.file, input.id, {
      comment: input.comment,
      ...(preview ? { preview } : {}),
    })
  }

  const removeCommentFromContext = (input: { id: string; file: string }) => {
    comments.remove(input.file, input.id)
    attachments.removeComment(input.file, input.id)
  }

  const fileComments = createMemo(() => {
    const p = path()
    if (!p) return []
    return comments.list(p)
  })

  const commentedLines = createMemo(() => fileComments().map((comment) => comment.selection))

  const [note, setNote] = createStore({
    openedComment: null as string | null,
    commenting: null as SelectedLineRange | null,
    selected: null as SelectedLineRange | null,
  })

  const syncSelected = (range: SelectedLineRange | null) => {
    const p = path()
    if (!p) return
    file.setSelectedLines(p, range ? cloneSelectedLineRange(range) : null)
  }

  const activeSelection = () => note.selected ?? selectedLines()

  const commentsUi = createLineCommentController({
    comments: fileComments,
    label: language.t("ui.lineComment.submit"),
    draftKey: () => path() ?? props.tab,
    state: {
      opened: () => note.openedComment,
      setOpened: (id) => setNote("openedComment", id),
      selected: () => note.selected,
      setSelected: (range) => setNote("selected", range),
      commenting: () => note.commenting,
      setCommenting: (range) => setNote("commenting", range),
      syncSelected,
      hoverSelected: syncSelected,
    },
    getHoverSelectedRange: activeSelection,
    cancelDraftOnCommentToggle: true,
    clearSelectionOnSelectionEndNull: true,
    onSubmit: ({ comment, selection }) => {
      const p = path()
      if (!p) return
      addCommentToContext({ file: p, selection, comment, origin: "file" })
    },
    onUpdate: ({ id, comment, selection }) => {
      const p = path()
      if (!p) return
      updateCommentInContext({ id, file: p, selection, comment })
    },
    onDelete: (comment) => {
      const p = path()
      if (!p) return
      removeCommentFromContext({ id: comment.id, file: p })
    },
    editSubmitLabel: language.t("common.save"),
    renderCommentActions: (_, controls) => (
      <FileCommentMenu
        moreLabel={language.t("common.moreOptions")}
        editLabel={language.t("common.edit")}
        deleteLabel={language.t("common.delete")}
        onEdit={controls.edit}
        onDelete={controls.remove}
      />
    ),
  })

  const lineNumberActions: NonNullable<TextFileProps["lineNumberActions"]> = (line) => {
    const p = path()
    if (!p) return []
    const selected = activeSelection()
    const range =
      selected && lineInSelectedRange(selected, line) ? cloneSelectedLineRange(selected) : { start: line, end: line }
    const selection = selectionFromLines(range)
    const { startLine, endLine } = selection
    const copy = async (text: string) => {
      try {
        await navigator.clipboard.writeText(text)
      } catch (error) {
        console.warn(`[file-preview] copy lines failed path=${p} lines=${startLine}-${endLine}`, error)
        showToast({ variant: "error", title: language.t("common.requestFailed") })
      }
    }

    return [
      {
        label: language.t("session.selection.copyContent"),
        icon: "copy-content",
        onSelect: () =>
          void copy(
            contents()
              .split("\n")
              .slice(startLine - 1, endLine)
              .join("\n")
              .replace(/\r$/, ""),
          ),
      },
      {
        label: language.t("session.selection.copyLineNumber"),
        icon: "code-lines",
        onSelect: () => void copy(startLine === endLine ? String(startLine) : `${startLine}-${endLine}`),
      },
      {
        label: language.t("session.selection.toPrompt"),
        icon: "arrow-up",
        onSelect: () => {
          attachments.add(
            { kind: "selection", path: p, selection, preview: selectionPreview(contents(), selection) },
            { source: "file-line-menu" },
          )
        },
      },
      {
        label: language.t("session.selection.commentToPrompt"),
        icon: "comment",
        onSelect: () => commentsUi.note.openDraft(range),
      },
    ]
  }

  createEffect(() => {
    if (typeof window === "undefined" || !props.active) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return

      const key = event.key.toLowerCase()
      if (key === "f") {
        event.preventDefault()
        event.stopPropagation()
        find()?.focus()
        return
      }

      // Save bridge: only intercept when the active extension viewer
      // registered a save handler, so read-only tabs keep the platform
      // default behaviour. A successful run clears the dirty flag; a failure
      // leaves the tab dirty and surfaces the error.
      if (key === "s") {
        if (!viewerSave.hasSave()) return
        event.preventDefault()
        event.stopPropagation()
        console.debug(`[file-preview] save path=${path() ?? ""}`)
        saveFileViewerTab(fileViewerTabKey(sessionKey(), props.tab)).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          console.warn(`[file-preview] save failed path=${path() ?? ""} error=${message}`)
          showToast({ variant: "error", title: language.t("common.requestFailed"), description: message })
        })
      }
    }

    window.addEventListener("keydown", onKeyDown, { capture: true })
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, { capture: true }))
  })

  createEffect(
    on(
      path,
      () => {
        commentsUi.note.reset()
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    const focus = comments.focus()
    const p = path()
    if (!focus || !p) return
    if (focus.file !== p) return
    if (!props.active) return

    const target = fileComments().find((comment) => comment.id === focus.id)
    if (!target) return

    commentsUi.note.openComment(target.id, target.selection, { cancelDraft: true })
    requestAnimationFrame(() => comments.clearFocus())
  })

  const codeRoot = () => {
    const host = scroll?.querySelector("diffs-container")
    return host instanceof HTMLElement ? host.shadowRoot : null
  }

  const getCodeScroll = () => {
    const root = codeRoot()
    if (!root) return []

    return Array.from(root.querySelectorAll("[data-code]")).filter(
      (node): node is HTMLElement => node instanceof HTMLElement && node.clientWidth > 0,
    )
  }

  const queueScrollUpdate = (next: { x: number; y: number }) => {
    pending = next
    if (scrollFrame !== undefined) return

    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = undefined

      const out = pending
      pending = undefined
      if (!out) return

      view().setScroll(props.tab, out)
    })
  }

  const handleCodeScroll = (event: Event) => {
    const el = scroll
    if (!el) return

    const target = event.currentTarget
    if (!(target instanceof HTMLElement)) return

    queueScrollUpdate({
      x: target.scrollLeft,
      y: el.scrollTop,
    })
  }

  const syncCodeScroll = () => {
    const next = getCodeScroll()
    if (next.length === codeScroll.length && next.every((el, i) => el === codeScroll[i])) return

    for (const item of codeScroll) {
      item.removeEventListener("scroll", handleCodeScroll)
    }

    codeScroll = next

    for (const item of codeScroll) {
      item.addEventListener("scroll", handleCodeScroll)
    }
  }

  // Wrap toggle anchor (Requirement 5.5): the first visible line and its offset from the viewport top,
  // captured before the toggle and restored on the next render. Pending anchors expire so a viewer that
  // never reports a render (preview mode, extension viewers) cannot block the persisted restore forever.
  // Virtualized files may not render the anchor line after the toggle (the new virtualizer window
  // follows the unchanged scrollTop under different line heights): jump to the virtualizer's estimate
  // of the line's top, then correct against the rendered row until the error is below 1px.
  const ANCHOR_TTL = 3000
  const ANCHOR_FRAMES = 60
  const ANCHOR_FIXES = 4
  let anchor: { line: number; offset: number; at: number; fixes: number } | undefined
  let anchorFrame: number | undefined
  const anchorPending = () => {
    if (anchor && performance.now() - anchor.at > ANCHOR_TTL) {
      console.debug(`[file-preview] wrap-anchor expired line=${anchor.line} path=${path() ?? ""}`)
      anchor = undefined
    }
    return !!anchor
  }

  const captureWrapAnchor = () => {
    const el = scroll
    const root = codeRoot()
    if (!el || !root) {
      console.debug(`[file-preview] wrap-anchor capture skipped path=${path() ?? ""} scroll=${!!el} root=${!!root}`)
      return
    }
    const top = el.getBoundingClientRect().top
    const row = Array.from(root.querySelectorAll<HTMLElement>("[data-line]")).find(
      (node) => node.getBoundingClientRect().bottom > top,
    )
    const line = Number(row?.dataset.line)
    if (!row || !Number.isFinite(line)) {
      console.debug(`[file-preview] wrap-anchor capture skipped path=${path() ?? ""} row=${!!row}`)
      return
    }
    anchor = { line, offset: row.getBoundingClientRect().top - top, at: performance.now(), fixes: 0 }
    console.debug(
      `[file-preview] wrap-anchor capture line=${line} offset=${anchor.offset.toFixed(1)} scrollTop=${el.scrollTop} path=${path() ?? ""}`,
    )
  }

  const restoreWrapAnchor = (attempts = 1) => {
    anchorFrame = undefined
    const target = anchor
    if (!target || !anchorPending()) return
    const el = scroll
    const row = codeRoot()?.querySelector<HTMLElement>(`[data-line="${target.line}"]`)
    const estimate = el ? scrollHandle()?.estimateLineTop(target.line) : undefined
    const virtual = estimate !== undefined
    const retry = () => {
      anchorFrame = requestAnimationFrame(() => restoreWrapAnchor(attempts + 1))
    }
    if (!el || !row) {
      if (attempts >= ANCHOR_FRAMES) {
        console.debug(
          `[file-preview] wrap-anchor restore failed line=${target.line} attempts=${attempts} virtual=${virtual}`,
        )
        anchor = undefined
        queueRestore()
        return
      }
      if (el && estimate !== undefined) {
        const next = estimate - target.offset
        if (Math.abs(el.scrollTop - next) > 1) {
          const from = el.scrollTop
          el.scrollTop = next
          console.debug(
            `[file-preview] wrap-anchor jump line=${target.line} estimate=${estimate.toFixed(1)} from=${from} to=${el.scrollTop} attempts=${attempts} virtual=true`,
          )
        }
      }
      retry()
      return
    }
    const delta = row.getBoundingClientRect().top - el.getBoundingClientRect().top - target.offset
    const settled = virtual && Math.abs(delta) < 1
    if (!settled) {
      el.scrollTop += delta
      target.fixes += 1
      console.debug(
        `[file-preview] wrap-anchor correct line=${target.line} delta=${delta.toFixed(1)} fixes=${target.fixes} attempts=${attempts} scrollTop=${el.scrollTop} virtual=${virtual}`,
      )
    }
    // Virtualized: the correction scroll re-renders the window, so verify on the next frame.
    if (virtual && !settled && target.fixes < ANCHOR_FIXES && attempts < ANCHOR_FRAMES) {
      retry()
      return
    }
    anchor = undefined
    const inner = getCodeScroll()[0]
    view().setScroll(props.tab, { x: inner?.scrollLeft ?? el.scrollLeft, y: el.scrollTop })
    console.debug(
      `[file-preview] wrap-anchor restore line=${target.line} delta=${delta.toFixed(1)} fixes=${target.fixes} attempts=${attempts} scrollTop=${el.scrollTop} virtual=${virtual}`,
    )
  }

  const toggleWrap = () => {
    const next = !layout.filePreview.wrap()
    console.debug(`[file-preview] wrap-toggle next=${next} path=${path() ?? ""}`)
    captureWrapAnchor()
    layout.filePreview.setWrap(next)
  }

  const onSourceRendered = () => {
    if (!anchorPending()) {
      queueRestore()
      return
    }
    if (anchorFrame !== undefined) cancelAnimationFrame(anchorFrame)
    restoreWrapAnchor()
  }

  const restoreScroll = () => {
    const el = scroll
    if (!el) return

    const s = view().scroll(props.tab)
    if (!s) return

    if (anchorPending()) {
      console.debug(`[file-preview] restore skipped wrap-anchor pending path=${path() ?? ""}`)
      return
    }

    // While a selection jump is pending (see view-cache selectionSeq), the
    // viewport belongs to that jump; restoring the persisted position here
    // would fight it. The jump settles by writing its own viewport position
    // back into the persisted store, after which restore becomes a no-op.
    const p = path()
    if (!p || file.selectionPending(p)) return

    syncCodeScroll()

    if (codeScroll.length > 0) {
      for (const item of codeScroll) {
        if (item.scrollLeft !== s.x) item.scrollLeft = s.x
      }
    }

    if (el.scrollTop !== s.y) el.scrollTop = s.y
    if (codeScroll.length > 0) return
    if (el.scrollLeft !== s.x) el.scrollLeft = s.x
  }

  const queueRestore = () => {
    if (restoreFrame !== undefined) return

    restoreFrame = requestAnimationFrame(() => {
      restoreFrame = undefined
      restoreScroll()
    })
  }

  // Scroll-intent arbitration (single source of truth: view-cache sequences).
  //
  // - `setSelectedLines(path, range)` bumps `selectionSeq` → a jump is pending.
  // - This effect asks the viewer handle to scroll the selection into view once
  //   the content is loaded and the handle is registered (the handle retries
  //   internally until the target lines are rendered).
  // - On completion the settled viewport position is written back into the
  //   persisted scroll store, so any later restore is a no-op.
  // - `restoreScroll` skips while a jump is pending; there are no timers and
  //   the two writers can never run against the viewport at the same time.
  const [scrollHandle, setScrollHandle] = createSignal<FileScrollHandle | null>(null)
  const scrollControl: FileScrollControl = {
    register: setScrollHandle,
  }

  createEffect(() => {
    const p = path()
    if (!p) return
    const seq = file.selectionSeq(p)
    if (!file.selectionPending(p)) return
    const range = selectedLines()
    const handle = scrollHandle()
    if (!range || !handle) return
    if (!state()?.loaded) return

    handle.scrollToSelection(() => {
      file.settleSelection(p, seq)
      const el = scroll
      if (!el) return
      const inner = getCodeScroll()[0]
      view().setScroll(props.tab, { x: inner?.scrollLeft ?? el.scrollLeft, y: el.scrollTop })
    })
  })

  const handleScroll = (event: Event & { currentTarget: HTMLDivElement }) => {
    if (codeScroll.length === 0) syncCodeScroll()

    queueScrollUpdate({
      x: codeScroll[0]?.scrollLeft ?? event.currentTarget.scrollLeft,
      y: event.currentTarget.scrollTop,
    })
  }

  const cancelCommenting = () => {
    const p = path()
    if (p) file.setSelectedLines(p, null)
    setNote("commenting", null)
  }

  let prev = {
    loaded: false,
    ready: false,
    active: false,
  }

  createEffect(() => {
    const loaded = !!state()?.loaded
    const ready = file.ready()
    const active = props.active
    const restore = (loaded && !prev.loaded) || (ready && !prev.ready) || (active && loaded && !prev.active)
    prev = { loaded, ready, active }
    if (!restore) return
    queueRestore()
  })

  onCleanup(() => {
    for (const item of codeScroll) {
      item.removeEventListener("scroll", handleCodeScroll)
    }

    if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame)
    if (restoreFrame !== undefined) cancelAnimationFrame(restoreFrame)
    if (anchorFrame !== undefined) cancelAnimationFrame(anchorFrame)
  })

  const renderSource = () => (
    <div class={`relative flex flex-col overflow-hidden ${pdf() || image() ? "h-full" : "min-h-full"}`}>
      <Dynamic
        component={fileComponent}
        mode="text"
        file={{
          name: path() ?? "",
          contents: contents(),
          cacheKey: cacheKey(),
        }}
        enableLineSelection
        selectedLines={activeSelection()}
        commentedLines={commentedLines()}
        onRendered={onSourceRendered}
        annotations={commentsUi.annotations()}
        renderAnnotation={commentsUi.renderAnnotation}
        onLineSelected={commentsUi.onLineSelected}
        onLineSelectionEnd={commentsUi.onLineSelectionEnd}
        lineNumberActions={lineNumberActions}
        search={search}
        scrollControl={scrollControl}
        class="select-text"
        actionsMount={actionsMount}
        actionsVariant="inline"
        wrap={layout.filePreview.wrap()}
        maximizeControl={maximizeControl}
        onModeChange={onModeChange}
        media={{
          mode: "auto",
          imageEditor: image(),
          path: path(),
          current: pdf() ? undefined : state()?.content,
          pdf: pdf() ? { readBytes, revision: revision(), active: props.active } : undefined,
          onLoad: queueRestore,
          viewer: {
            file: fileViewer(),
            readBytes,
            readText,
          },
        }}
      />
    </div>
  )

  const renderScroll = (content: () => JSX.Element) => (
    <ScrollView
      class="h-full"
      viewportRef={(el: HTMLDivElement) => {
        scroll = el
        restoreScroll()
      }}
      onScroll={handleScroll as any}
    >
      {content()}
    </ScrollView>
  )
  // Loading/error are Source state, not tab state. The self surface remains
  // mounted even if another consumer fails a text read or evicts its cache.
  const renderFile = () =>
    createFileViewerContent({
      activeViewer,
      loaded: () => !!state()?.loaded,
      // WLS owns its code/output scrollports; an outer ScrollView would
      // scroll the REPL input away along with the entire viewer.
      wrapViewer: (surface) =>
        pdf() || activeViewer()?.owner === "local.wls-repl" ? surface : renderScroll(() => surface),
      defaultContent: () => (
        <Show
          when={pdf() && extensionHost.ready() && !activeViewer()}
          fallback={renderScroll(() => (
            <Switch>
              <Match when={extensionHost.ready() && state()?.loaded}>{renderSource()}</Match>
              <Match when={!extensionHost.ready() || state()?.loading}>
                <div class="px-6 py-4 text-text-weak">{language.t("common.loading")}...</div>
              </Match>
              <Match when={state()?.error}>{(err) => <div class="px-6 py-4 text-text-weak">{err()}</div>}</Match>
            </Switch>
          ))}
        >
          {renderSource()}
        </Show>
      ),
      text: () => (selfReading() ? undefined : contents()),
      revision,
      file: fileViewer,
      setDirty: (dirty: boolean) => viewerSave.setDirty(dirty),
      onSave: (handler: () => Promise<void>) => {
        // Host-side lifecycle guarantee: the handler is unregistered
        // when the viewer component instance that registered it is
        // disposed, even if the viewer forgets to call the returned
        // disposer itself. The disposer contract stays intact.
        const dispose = viewerSave.onSave(handler)
        if (getOwner()) onCleanup(dispose)
        return dispose
      },
      readBytes,
      readText,
      showSource,
      path: () => path() ?? "",
      // "Open with" and "Open in app" live in FilePreviewToolbar; the surface row only hosts viewer toolbars.
      onRenderError: ({ id, path: errorPath, message }) =>
        console.error(`[file-viewer] render failed id=${id} path=${errorPath} error=${message}`),
      errorFallback: (message) => (
        <div class="flex flex-col items-start gap-3 px-6 py-4 text-text-weak">
          <div>{message}</div>
          <button type="button" class="text-text-strong underline" onClick={showSource}>
            {language.t("session.fileTab.viewer.default")}
          </button>
        </div>
      ),
    })

  return (
    <Tabs.Content
      value={props.tab}
      forceMount
      classList={{ hidden: !props.active }}
      inert={!props.active}
      class="relative h-full flex flex-col"
    >
      <FilePreviewToolbar
        active={props.active}
        root={sdk.directory}
        path={path()}
        absolute={fullPath()}
        viewerKind={viewerKind()}
        loading={!!state()?.loading}
        html={html()}
        canCopyContent={textContent()}
        searchReady={ui.search}
        maximizeReady={ui.maximize}
        wrap={layout.filePreview.wrap()}
        onToggleWrap={toggleWrap}
        onRefresh={() => void refresh()}
        onCopyContent={copyContent}
        onDownload={() => void download()}
        onCopyPath={copyPath}
        onSearch={focusSearch}
        onReveal={platform.openInFinder ? reveal : undefined}
        onOpenInBrowser={openInEmbeddedBrowser}
        onMaximize={() => maximizeOpen()?.()}
        onOpenFile={openFile}
        viewerSwitch={viewerMenu()}
        openInApp={<OpenInApp path={fullPath()} logPrefix="file-preview" />}
        modeSlot={setActionsMount}
      />
      <div class="relative flex-1 min-h-0">{renderFile()}</div>
    </Tabs.Content>
  )
}
