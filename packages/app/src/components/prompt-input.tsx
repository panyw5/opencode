import { useFilteredList } from "@opencode-ai/ui/hooks"
import { enabledCliAdvisors, type LocalAgentToggles } from "@opencode-ai/util/cli-capabilities"
import { CliModePicker } from "./cli-mode-picker"
import { useSpring } from "@opencode-ai/ui/motion-spring"
import { PromptFileHoverPreview } from "./prompt-input/file-hover-preview"
import {
  createEffect,
  createComputed,
  on,
  Component,
  Show,
  onCleanup,
  onMount,
  Switch,
  Match,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  untrack,
} from "solid-js"
import { createStore } from "solid-js/store"
import { useLocal } from "@/context/local"
import { loadAgentProfilesSummary, loadChannelOptions, loadSessionChannel } from "@/context/channel-options-cache"
import {
  channelTargetKey,
  isChannelToolbarReady,
  updateReadyChannelTarget,
} from "./prompt-input/channel-toolbar-state"
import { selectionFromLines, type SelectedLineRange, useFile } from "@/context/file"
import {
  ContentPart,
  createEmptyPrompt,
  isPromptEqual,
  Prompt,
  usePrompt,
  AgentPart,
  FileAttachmentPart,
  ImPart,
  SkillPart,
  SessionPart,
} from "@/context/prompt"
import { useLayout } from "@/context/layout"
import { useSDK } from "@/context/sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useGlobalSDK } from "@/context/global-sdk"
import { useSync } from "@/context/sync"
import { useComments } from "@/context/comments"
import { Button } from "@opencode-ai/ui/button"
import { DockShellForm, DockTray } from "@opencode-ai/ui/dock-surface"
import { Icon } from "@opencode-ai/ui/icon"
import { Spinner } from "@opencode-ai/ui/spinner"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { Tooltip, TooltipKeybind } from "@opencode-ai/ui/tooltip"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Select } from "@opencode-ai/ui/select"
import { useTheme } from "@opencode-ai/ui/theme/context"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ModelSelectorPopover } from "@/components/dialog-select-model"
import {
  ChannelBadge,
  ChannelControls,
  ChannelToggles,
  ExternalAgentAccountPicker,
  loadLocalAgentToggles,
  readyChannels,
  sessionChoices,
  type ChannelID,
} from "@/components/session-channel-picker"
import { fetchAgentProfilesSummary, isMultiAccountAdvisor } from "@/components/external-agent-profiles-card"
import { createChannelBrandIconElement } from "@/components/channel-brand-icon"
import { composerControls } from "./prompt-input/composer-controls"
import { DialogSelectModelUnpaid } from "@/components/dialog-select-model-unpaid"
import { useProviders } from "@/hooks/use-providers"
import { useCommand } from "@/context/command"
import { Persist, persisted } from "@/utils/persist"
import { usePermission } from "@/context/permission"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { dict as enDict } from "@/i18n/en"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { useSessionLayout } from "@/pages/session/session-layout"
import {
  domainFromDirectory,
  extraAgentByDirectory,
  extraAgentCapabilities,
  mainDomain,
} from "@/pages/layout/extra-agents"
import { loadProjectConfig } from "@/context/project-config-request"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { createSessionTabs } from "@/pages/session/helpers"
import { promptEnabled, promptProbe } from "@/testing/prompt"
import {
  createTextFragment,
  getCursorPosition,
  getTextLength,
  isBreakAnchorNode,
  isBreakNode,
  isPillNode,
  needsBreakAnchor,
  normalizeBreakAnchors,
  serialize,
  setCursorPosition,
  setRangeEdge,
} from "./prompt-input/editor-dom"
import { createPromptAttachments } from "./prompt-input/attachments"
import { createExtensionCompletion, selectionCaretAnchor } from "./prompt-input/extension-completion"
import { ExtensionCompletionMenu } from "./prompt-input/extension-completion-menu"
import { ACCEPTED_FILE_TYPES } from "./prompt-input/files"
import {
  canNavigateHistoryAtCursor,
  type PromptHistoryComment,
  type PromptHistoryEntry,
  promptLength,
} from "./prompt-input/history"
import { createPromptHistoryStorage, type PromptHistoryKind } from "./prompt-input/history-storage"
import { createPromptSubmit, type FollowupDraft, type SubmitOptions } from "./prompt-input/submit"
import { PromptPopover, type PromptAtOption as AtOption, type SlashCommand } from "./prompt-input/slash-popover"
import {
  atReferenceText,
  cycleAtCategory,
  inAtCategory,
  projectSessions,
  type AtCategory,
  type AtReference,
} from "./prompt-input/at-references"
import {
  filterAgentsForConsultMentions,
  loadReadyConsultMentions,
  type ReadyConsultMention,
} from "./prompt-input/consult-mentions"
import { PromptContextItems } from "./prompt-input/context-items"
import { useComponentMountProfile } from "@/utils/component-mount-profile"
import { PromptImageAttachments } from "./prompt-input/image-attachments"
import { PromptDragOverlay } from "./prompt-input/drag-overlay"
import { promptPlaceholder, promptPlaceholderSuggestions } from "./prompt-input/placeholder"
import { usePromptSurface } from "./prompt-input/surface"
import { PromptImagePreview } from "./prompt-input/image-preview"
import { createPromptPair } from "./prompt-input/autocomplete-pair"
import { createModelAutocomplete, type CompletionErrorCode } from "./prompt-input/autocomplete-model"
import { GhostText } from "./prompt-input/ghost-text"
import { createEditorSync, shouldRender } from "./prompt-input/sync"
import { DialogPromptEditor } from "@/components/dialog-prompt-editor"
import { DialogSettings } from "@/components/dialog-settings"
import { Popover } from "@opencode-ai/ui/popover"
import { showToast } from "@opencode-ai/ui/toast"
import { getFilename } from "@opencode-ai/core/util/path"
import { merge, value } from "./prompt-input/expand"
import { SessionPickerPopover } from "./prompt-input/session-picker"
import { loadSessionReference, removeInlineSessionReference } from "./prompt-input/session-reference"
import { createSessionPill, readSessionPill } from "./prompt-input/session-pill"
import { sessionReferencePart } from "./prompt-input/session-reference-clipboard"
import { type SessionHistoryEntry } from "@/context/session-history"
import { working as sessionWorking } from "@opencode-ai/ui/session-activity"
import type { ChannelOptions } from "@opencode-ai/sdk/v2/client"
import {
  composerHistoryKey,
  createComposerHistory,
  interceptNativeHistory,
  nativeHistoryDirection,
  navigateComposerHistory,
} from "./prompt-input/composer-history"
import { workspaceKey } from "@/pages/layout/helpers"
import { uiPerfTriggerDown, uiPerfOpen } from "@/utils/ui-perf"
import { mayFocusComposer } from "./prompt-input/composer-boundary"
import { filterAtFileSources } from "./prompt-input/gpt-pro-private-files"
import { pendingSessionSubmissions } from "./prompt-input/pending-session"
import {
  commentCount as countComments,
  imagesOf,
  removeInlineFileReference,
  visibleContextEntries,
} from "./prompt-input/composer-attachments"
import { useComposerAttachments } from "./prompt-input/use-composer-attachments"
import { ApprovalModeSelect, type ApprovalChoice } from "./approval-mode-select"

interface PromptInputProps {
  class?: string
  ref?: (el: HTMLDivElement) => void
  newSessionWorktree?: string
  onNewSessionWorktreeReset?: () => void
  edit?: { id: string; prompt: Prompt; context: FollowupDraft["context"] }
  onEditLoaded?: () => void
  shouldQueue?: () => boolean
  onQueue?: (draft: FollowupDraft, options?: { paused?: boolean }) => void
  onAbort?: () => void | Promise<void>
  transformPromptText?: (text: string) => string
  onUserMessageCreated?: (messageID: string) => void
  /** False while the composer is blocked on a permission/question ask — hides the intervention button. */
  canIntervene?: () => boolean
  onSubmit?: (sessionID: string, options?: SubmitOptions) => void
  onSubmitFailed?: (sessionID: string) => void
  onSubmitted?: (options?: SubmitOptions) => void
  onScrollToBottom?: () => void
  scrollState?: { overflow: boolean; bottom: boolean }
}

const NON_EMPTY_TEXT = /[^\s\u200B]/
const promptTooltipDelay = 350

function dbg() {
  if (typeof window === "undefined") return false
  try {
    return window.localStorage.getItem("opencode.ui.debug") === "1"
  } catch {
    return false
  }
}

function logPromptHover(name: string, phase: string, event?: { timeStamp?: number }) {
  if (!dbg()) return
  const now = typeof performance === "undefined" ? undefined : performance.now()
  console.debug("[prompt:hover]", {
    name,
    phase,
    eventTime: event?.timeStamp,
    now,
  })
}

function logPromptOpen(name: string, fields: Record<string, string | number | boolean | undefined>) {
  if (!dbg()) return
  console.debug("[prompt:open]", { name, ...fields })
}

const isAbsolutePath = (input: string) =>
  input.startsWith("/") ||
  /^[A-Za-z]:[\\/]/.test(input) ||
  /^[A-Za-z]:$/.test(input) ||
  input.startsWith("\\\\") ||
  input.startsWith("//")

const joinPath = (directory: string, input: string) => {
  if (!directory || isAbsolutePath(input)) return input
  const separator = directory.includes("\\") && !directory.includes("/") ? "\\" : "/"
  return `${directory.replace(/[\\/]+$/, "")}${separator}${input.replace(/^[\\/]+/, "")}`
}

const GitContext = () => {
  const sdk = useSDK()
  const sync = useSync()
  const language = useLanguage()
  const platform = usePlatform()
  const { params } = useSessionLayout()
  const [open, setOpen] = createSignal(false)
  const [snap, setSnap] = createSignal(sync.data.vcs)
  const [copyState, setCopyState] = createStore({ path: "" })
  let copiedTimer: ReturnType<typeof setTimeout> | undefined

  const rawBranch = createMemo(() => sync.data.vcs?.branch?.trim())
  const info = createMemo(() => (params.id ? sync.session.get(params.id) : undefined))
  const dir = createMemo(() => info()?.directory || sync.data.path.directory || sdk.directory)
  const listed = createMemo(() => {
    const items = snap()?.worktrees ?? sync.data.vcs?.worktrees ?? []
    const fallback = sync.data.path.worktree || sync.project?.worktree || sdk.directory
    if (items.some((item) => workspaceKey(item.path) === workspaceKey(fallback))) return items
    return [{ path: fallback, branch: rawBranch() }, ...items]
  })
  const current = createMemo(() => {
    const key = workspaceKey(dir())
    return listed()
      .filter((item) => key === workspaceKey(item.path) || key.startsWith(`${workspaceKey(item.path)}/`))
      .toSorted((a, b) => b.path.length - a.path.length)[0]
  })
  const root = createMemo(() => current()?.path || sync.data.path.worktree || sync.project?.worktree || sdk.directory)
  const repo = createMemo(() => sync.project?.name || getFilename(root()))
  const local = createMemo(() => workspaceKey(dir()) === workspaceKey(root()))
  const kind = createMemo(() => (local() ? language.t("workspace.type.local") : language.t("workspace.type.sandbox")))
  const worktrees = createMemo(() => {
    if (listed().some((item) => workspaceKey(item.path) === workspaceKey(root()))) return listed()
    return [{ path: root(), branch: current()?.branch || rawBranch() }, ...listed()]
  })
  const branch = createMemo(
    () =>
      worktrees()
        .find((item) => item.path === root())
        ?.branch?.trim() || rawBranch(),
  )
  const branches = createMemo(() => {
    const items = (snap()?.branches ?? sync.data.vcs?.branches ?? []).filter(Boolean)
    if (items.length) return items
    return branch() ? [branch()!] : []
  })
  const showBranches = createMemo(() => branches().length > 1)
  const win = createMemo(() => platform.platform === "desktop" && platform.os === "windows")

  createEffect(() => {
    setSnap(sync.data.vcs)
  })

  createEffect(() => {
    if (!open()) return
    sdk.client.vcs
      .get()
      .then((result) => result.data)
      .then((data) => data && setSnap(data))
      .catch(() => undefined)
  })

  const copy = (path: string) => {
    console.debug("[GitContext] copy worktree path", { path })
    const clip = typeof navigator === "undefined" ? undefined : navigator.clipboard
    if (!clip?.writeText) {
      console.debug("[GitContext] clipboard unavailable", { path })
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: path,
      })
      return
    }
    void clip.writeText(path).then(
      () => {
        console.debug("[GitContext] copied worktree path", { path })
        setCopyState("path", path)
        if (copiedTimer) clearTimeout(copiedTimer)
        copiedTimer = setTimeout(() => setCopyState("path", ""), 1_200)
      },
      (err: unknown) => {
        console.debug("[GitContext] failed to copy worktree path", { path, err })
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: err instanceof Error ? err.message : String(err),
        })
      },
    )
  }

  onCleanup(() => {
    if (copiedTimer) clearTimeout(copiedTimer)
  })

  return (
    <Show when={sync.project?.vcs === "git" && branch()}>
      <Popover
        open={open()}
        onOpenChange={setOpen}
        placement="top-start"
        gutter={6}
        triggerAs={Button}
        triggerProps={{
          variant: "ghost",
          size: "normal",
          "data-select-trigger": "inline",
          class: "min-w-0 max-w-[320px] group",
        }}
        class="w-[560px] max-w-[calc(100vw-40px)]"
        trigger={
          <div class="min-w-0 flex items-center gap-1.5 px-1.5">
            <Icon name="branch" size="small" class="shrink-0 text-icon-base" />
            <span class="truncate text-text-strong">{branch()}</span>
            <Icon name="chevron-down" size="small" class="shrink-0 text-icon-weak" />
          </div>
        }
      >
        <div class="flex flex-col gap-4">
          <div class="flex flex-col gap-1">
            <div class="text-11-medium uppercase tracking-[0.08em] text-text-weak">Git context</div>
            <div class="flex items-center gap-2 min-w-0">
              <Icon name="branch" size="small" class="shrink-0 text-icon-base" />
              <div class="min-w-0 flex-1">
                <div class="truncate text-14-medium text-text-strong">{branch()}</div>
                <div class="truncate text-12-regular text-text-weak">
                  {repo()} - {kind()}
                </div>
              </div>
            </div>
          </div>

          <Show when={worktrees().length > 0}>
            <div class="min-w-0">
              <div class="mb-2 text-11-medium uppercase tracking-[0.08em] text-text-weak">Worktrees</div>
              <div class="flex flex-col gap-1.5">
                <For each={worktrees().slice(0, 8)}>
                  {(item) => {
                    const active = () => item.path === root()
                    return (
                      <div class="flex items-start gap-2 min-w-0 px-2 py-1.5 text-12-regular">
                        <Icon
                          name="folder"
                          size="small"
                          class="mt-0.5 shrink-0"
                          classList={{
                            "text-icon-weak": !active(),
                            "text-icon-success-base": active(),
                          }}
                        />
                        <div class="min-w-0 flex-1">
                          <div
                            class="truncate"
                            style={{
                              color: active() ? "var(--icon-success-active)" : undefined,
                              "font-weight": active() ? "600" : undefined,
                            }}
                            classList={{ "text-text-base": !active() }}
                          >
                            {getFilename(item.path)}
                          </div>
                          <button
                            type="button"
                            class="group/path inline-flex max-w-full items-start gap-1 rounded-sm text-left"
                            aria-label={`${language.t("command.project.copyPath")}: ${item.path}`}
                            title={item.path}
                            onClick={() => copy(item.path)}
                          >
                            <span
                              class="break-all font-mono text-[12px] leading-5 transition-colors group-hover/path:underline"
                              style={{ color: active() ? "var(--icon-success-active)" : undefined }}
                              classList={{
                                "text-text-weak": !active(),
                                "hover:text-text-strong": !active(),
                              }}
                            >
                              {item.path}
                            </span>
                            <Icon
                              name={copyState.path === item.path ? "check" : "copy"}
                              size="small"
                              class="mt-0.5 shrink-0 transition-colors"
                              classList={{
                                "text-icon-weak group-hover/path:text-icon-base": !active(),
                                "text-icon-success-base group-hover/path:text-icon-success-active": active(),
                              }}
                            />
                          </button>
                        </div>
                      </div>
                    )
                  }}
                </For>
              </div>
            </div>
          </Show>

          <Show when={showBranches()}>
            <div class="min-w-0">
              <div class="mb-2 text-11-medium uppercase tracking-[0.08em] text-text-weak">Branches</div>
              <div class="flex flex-col gap-1.5">
                <For each={branches().slice(0, 8)}>
                  {(item) => (
                    <div class="flex items-center gap-2 min-w-0 text-12-regular">
                      <Icon
                        name="branch"
                        size="small"
                        class="shrink-0"
                        classList={{
                          "text-icon-weak": item !== branch(),
                          "text-icon-success-base": item === branch(),
                        }}
                      />
                      <span
                        class="truncate"
                        style={{
                          color: item === branch() ? "var(--icon-success-active)" : undefined,
                          "font-weight": item === branch() ? "600" : undefined,
                        }}
                        classList={{ "text-text-base": item !== branch() }}
                      >
                        {item}
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>
        </div>
      </Popover>
    </Show>
  )
}

export const PromptInput: Component<PromptInputProps> = (props) => {
  const sdk = useSDK()
  const globalSync = useGlobalSync()
  const globalSDK = useGlobalSDK()
  const sync = useSync()
  const local = useLocal()
  const files = useFile()
  const prompt = usePrompt()
  const attachments = useComposerAttachments()
  const layout = useLayout()
  const comments = useComments()
  const dialog = useDialog()
  const providers = useProviders()
  const command = useCommand()
  const permission = usePermission()
  const language = useLanguage()
  const settings = useSettings()
  const theme = useTheme()
  const claudeTheme = createMemo(() => theme.themeId() === "claude")
  type DictKey = keyof typeof enDict
  const kw = (...keys: DictKey[]) => (language.locale() === "en" ? undefined : keys.map((k) => enDict[k]).join(" "))
  const platform = usePlatform()
  const server = useServer()
  const surface = usePromptSurface()
  const [composerSize, setComposerSize] = createStore({ width: surface.width })
  const compactComposer = () => composerControls({ width: composerSize.width }).compact
  let composerElement: HTMLDivElement | undefined
  onMount(() => {
    if (!composerElement) return
    if (typeof ResizeObserver === "undefined") {
      setComposerSize("width", composerElement.clientWidth)
      return
    }
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      if (entry.contentRect.width > 0) surface.width = entry.contentRect.width
      setComposerSize("width", entry.contentRect.width)
    })
    observer.observe(composerElement)
    onCleanup(() => observer.disconnect())
  })
  createEffect(
    on(compactComposer, (compact) => {
      console.debug(
        `[responsive-composer] layout=${compact ? "compact" : "full"} width=${composerSize.width} client=${platform.platform}`,
      )
    }),
  )
  const win = createMemo(() => platform.platform === "desktop" && platform.os === "windows")
  const placeholderSuggestions = createMemo(() =>
    promptPlaceholderSuggestions({
      desktop: platform.platform === "desktop",
      remoteMode: platform.remoteMode,
      remoteAccess: !!platform.remoteAccess,
      tempAttachment: !!platform.createTempMarkdownAttachment,
    }),
  )
  const { params, tabs, view } = useSessionLayout()
  useComponentMountProfile(() => ({
    name: "PromptInput",
    session: params.id,
    workspace: sdk.directory,
    surface: "composer",
  }))
  const extraAgentIntegration = createMemo(
    () => extraAgentByDirectory(sdk.directory)?.id ?? server.current?.integration,
  )
  const extraAgentCaps = createMemo(() => extraAgentCapabilities(extraAgentIntegration()))
  const hasAgentChoose = createMemo(() => !!extraAgentCaps()?.agentChoose)
  const hideAgentSelector = createMemo(() => !!extraAgentCaps()?.hideAgent)
  const hideVariantSelector = createMemo(() => !!extraAgentCaps()?.hideVariant)
  const hideChannelSelector = createMemo(() => !!extraAgentCaps()?.hideAgent)
  const [channelState, setChannelState] = createStore<{
    config?: Parameters<typeof readyChannels>[0]
    pending: boolean
    // True once this directory's GET /config answered; cached seeds are not authoritative.
    fresh: boolean
    // Desktop advisor toggles; the config file overrides them.
    local: LocalAgentToggles
  }>({ pending: false, fresh: false, local: {} })
  const channelChoices = createMemo(() => readyChannels(channelState.config, channelState.local))
  const cliChoices = createMemo(() => enabledCliAdvisors(channelState.config, channelState.local))
  const sessionOptions = createMemo(() =>
    sessionChoices(
      channelChoices().map((item) => item.id),
      cliChoices(),
      (advisor) => settings.sessions.transport(advisor),
    ),
  )
  let editorRef!: HTMLDivElement
  let fileInputRef: HTMLInputElement | undefined
  let scrollRef!: HTMLDivElement
  let popoverRef: HTMLDivElement | undefined
  let completionContainer: HTMLDivElement | undefined
  let historyLogBudget = 12
  const logHistoryBoundary = (
    stage: "scope-reset" | "stale-page" | "native-history-recovered" | "append-queued" | "append-failed" | "page-failed",
  ) => {
    if (historyLogBudget <= 0) return
    historyLogBudget--
    console.debug("[prompt-history] isolation", { stage })
  }
  const composerHistory = createComposerHistory(
    () => composerHistoryKey(sdk.url, params.dir, params),
    () => logHistoryBoundary("scope-reset"),
  )
  // Observe every route transition, even if nothing reads history while on the intervening route.
  createComputed(() => composerHistory())
  let mounted = true
  onCleanup(() => (mounted = false))

  const mirror = { input: false }
  const formID = `prompt-shell-${createUniqueId()}`
  const inset = 16

  const scrollCursorIntoView = () => {
    const container = scrollRef
    const selection = window.getSelection()
    if (!container || !selection || selection.rangeCount === 0) return

    const range = selection.getRangeAt(0)
    if (!editorRef.contains(range.startContainer)) return

    const cursor = getCursorPosition(editorRef)
    const length = promptLength(prompt.current().filter((part) => part.type !== "image"))
    if (cursor >= length) {
      container.scrollTop = container.scrollHeight
      return
    }

    const rect = range.getClientRects().item(0) ?? range.getBoundingClientRect()
    if (!rect.height) return

    const containerRect = container.getBoundingClientRect()
    const top = rect.top - containerRect.top + container.scrollTop
    const bottom = rect.bottom - containerRect.top + container.scrollTop
    const padding = 12

    if (top < container.scrollTop + padding) {
      container.scrollTop = Math.max(0, top - padding)
      return
    }

    if (bottom > container.scrollTop + container.clientHeight - inset) {
      container.scrollTop = bottom - container.clientHeight + inset
    }
  }

  const queueScroll = (count = 2) => {
    requestAnimationFrame(() => {
      scrollCursorIntoView()
      if (count > 1) queueScroll(count - 1)
    })
  }

  const activeFileTab = createSessionTabs({
    tabs,
    pathFromTab: files.pathFromTab,
    normalizeTab: (tab) => (tab.startsWith("file://") ? files.tab(tab) : tab),
  }).activeFileTab

  const commentInReview = (path: string) => {
    const sessionID = params.id
    if (!sessionID) return false

    const diffs = globalSync.session.diff.get(sdk.directory, sessionID)
    if (!diffs) return false
    return diffs.some((diff) => diff.file === path)
  }

  const openContextFile = (item: {
    path: string
    selection?: { startLine: number; endLine: number }
    commentID?: string
    commentOrigin?: "review" | "file"
  }) => {
    if (!item.commentID) {
      if (item.path.endsWith("/")) {
        if (!view().filePreview.opened()) view().filePreview.open()
        layout.fileTree.setTab("all")
        console.debug(`[prompt-context] open-dir path=${item.path}`)
        return
      }
      const tab = files.tab(item.path)
      void tabs().open(tab)
      if (!view().filePreview.opened()) view().filePreview.open()
      layout.fileTree.setTab("all")
      tabs().setActive(tab)
      if (item.selection) {
        files.setSelectedLines(item.path, {
          start: item.selection.startLine,
          end: item.selection.endLine,
        })
      }
      requestAnimationFrame(() => {
        void files.preparePreview(item.path)
      })
      console.debug(
        `[prompt-context] open-file-preview path=${item.path} selection=${item.selection ? `${item.selection.startLine}-${item.selection.endLine}` : "none"}`,
      )
      return
    }

    const focus = { file: item.path, id: item.commentID }
    comments.setActive(focus)

    const queueCommentFocus = (attempts = 6) => {
      const schedule = (left: number) => {
        requestAnimationFrame(() => {
          comments.setFocus({ ...focus })
          if (left <= 0) return
          requestAnimationFrame(() => {
            const current = comments.focus()
            if (!current) return
            if (current.file !== focus.file || current.id !== focus.id) return
            schedule(left - 1)
          })
        })
      }

      schedule(attempts)
    }

    const wantsReview = item.commentOrigin === "review" || (item.commentOrigin !== "file" && commentInReview(item.path))
    if (wantsReview) {
      if (!view().reviewPanel.opened()) view().reviewPanel.open()
      layout.fileTree.setTab("changes")
      tabs().setActive("review")
      queueCommentFocus()
      return
    }

    if (!view().filePreview.opened()) view().filePreview.open()
    layout.fileTree.setTab("all")
    const tab = files.tab(item.path)
    tabs().open(tab)
    tabs().setActive(tab)
    Promise.resolve(files.load(item.path)).finally(() => queueCommentFocus())
  }

  const recent = createMemo(() => {
    const all = tabs().all()
    const active = activeFileTab()
    const order = active ? [active, ...all.filter((x) => x !== active)] : all
    const seen = new Set<string>()
    const paths: string[] = []

    for (const tab of order) {
      const path = files.pathFromTab(tab)
      if (!path) continue
      if (seen.has(path)) continue
      seen.add(path)
      paths.push(path)
    }

    return paths
  })
  const info = createMemo(() => (params.id ? sync.session.get(params.id) : undefined))
  // While the first message's session is being created the route already
  // points at it but no server record exists yet; the channel it was
  // created with keeps the toolbar unchanged across that window.
  const pendingChannel = createMemo(() => {
    if (!params.id || info()) return undefined
    return pendingSessionSubmissions.get(sdk.url, sdk.directory, params)?.creation.channel
  })
  const sessionChannel = createMemo(() => info()?.channel?.advisor ?? pendingChannel()?.advisor)
  // Server requests for the session need its record; the pending channel only drives display.
  const boundSessionID = () => (info() ? params.id : undefined)
  const draftChannel = createMemo(() => local.channel.current()?.advisor)
  const draftChannelModel = createMemo(() => local.channel.current()?.model)
  const draftChannelMode = createMemo(() => local.channel.current()?.mode)
  const currentChannel = createMemo(() => (params.id ? sessionChannel() : draftChannel()))
  const channelKind = () =>
    params.id ? (info()?.channel?.kind ?? pendingChannel()?.kind) : local.channel.current()?.kind
  const channelProfileID = createMemo(() =>
    params.id ? (info()?.channel?.profileID ?? pendingChannel()?.profileID) : local.channel.current()?.profileID,
  )
  const acpAdvisor = createMemo(() => (channelKind() !== "cli" ? currentChannel() : undefined))
  const acpTargetKey = createMemo(() =>
    channelTargetKey({
      url: sdk.url,
      directory: sdk.directory,
      advisor: acpAdvisor(),
      sessionID: boundSessionID(),
    }),
  )
  const promotedChannelSession = createMemo(() => {
    const id = boundSessionID()
    if (!id) return false
    return Boolean(pendingSessionSubmissions.get(sdk.url, sdk.directory, { id }))
  })
  const [readyChannelTarget, setReadyChannelTarget] = createSignal("")
  const handleChannelReadyTarget = (target: string, ready: boolean) => {
    setReadyChannelTarget((current) => updateReadyChannelTarget(current, target, ready))
  }
  const channelToolbarReady = createMemo(() =>
    isChannelToolbarReady({
      targetKey: acpTargetKey(),
      readyTargetKey: readyChannelTarget(),
    }),
  )
  const controls = createMemo(() =>
    composerControls({
      width: composerSize.width,
      advisor: currentChannel(),
      sessionID: params.id,
      hideAgent: hideAgentSelector(),
      hideVariant: hideVariantSelector(),
      agentChoose: hasAgentChoose(),
    }),
  )
  const isChannel = createMemo(() => !!currentChannel())
  const setChannel = (advisor: string | undefined, kind: "acp" | "cli" = "acp") => {
    console.debug(`[channel] select draft advisor=${advisor ?? "opencode"} sessionImport=${!!advisor}`)
    local.channel.set(advisor ? { advisor, kind } : undefined)
  }
  const setChannelModel = (model: string) => {
    const advisor = draftChannel()
    if (advisor) local.channel.set({ ...local.channel.current(), advisor, model })
  }
  const setChannelMode = (mode: string | undefined) => {
    const advisor = draftChannel()
    if (advisor) local.channel.set({ ...local.channel.current(), advisor, mode })
  }
  const setChannelProfile = (profileID: string) => {
    const advisor = draftChannel()
    if (advisor) local.channel.set({ ...local.channel.current(), advisor, profileID })
  }
  const status = createMemo(() => (params.id ? sync.session.status.get(params.id) : undefined))
  const messages = createMemo(() => {
    const id = params.id
    if (!id) return []
    return sync.data.message[id] ?? []
  })
  const backendStopAfterStep = createMemo(() => {
    const current = status()
    return (current?.type === "busy" || current?.type === "retry") && current.stopAfterStep === true
  })
  const backendStopping = createMemo(() => {
    const current = status()
    return (current?.type === "busy" || current?.type === "retry") && current.stopping === true
  })
  const working = createMemo(() => sessionWorking(status(), messages()))
  const tip = () => {
    if (working()) {
      return (
        <div class="flex items-center gap-2">
          <span>{backendStopping() ? language.t("prompt.action.stopping") : language.t("prompt.action.stop")}</span>
          <span class="text-icon-base text-12-medium text-[10px]!">{language.t("common.key.esc")}</span>
        </div>
      )
    }

    return (
      <div class="flex items-center gap-2">
        <span>{language.t("prompt.action.send")}</span>
        <Icon name="enter" size="small" class="text-icon-base" />
      </div>
    )
  }
  const imageAttachments = createMemo(() => imagesOf(prompt.current()))

  const [store, setStore] = createStore<{
    editor: HTMLDivElement | undefined
    hoveredFile?: HTMLElement
    popover: "at" | "slash" | null
    placeholder: number
    draggingType: "image" | "@mention" | null
    mode: "normal" | "shell"
    submitting: boolean
  }>({
    editor: undefined,
    popover: null,
    placeholder: (surface.suggestion ??= Math.floor(Math.random() * placeholderSuggestions().length)),
    draggingType: null,
    mode: "normal",
    submitting: false,
  })

  const buttonsSpring = useSpring(() => (store.mode === "normal" ? 1 : 0), { visualDuration: 0.2, bounce: 0 })
  const motion = (value: number) => ({
    opacity: value,
    transform: `scale(${0.95 + value * 0.05})`,
    "pointer-events": value > 0.5 ? ("auto" as const) : ("none" as const),
  })
  const buttons = createMemo(() => motion(buttonsSpring()))
  const shell = createMemo(() => motion(1 - buttonsSpring()))
  const control = createMemo(() => ({ height: "28px", ...buttons() }))
  // Do not set background-color here — theme CSS owns the fill (Arc/aether/etc).
  // Inline bg was overriding theme tokens and kept the Arc shell too light.
  const glass = createMemo(() => ({
    "backdrop-filter": "none",
    "-webkit-backdrop-filter": "none",
  }))
  const commentCount = createMemo(() => countComments(attachments.context(), store.mode))
  const contextItems = createMemo(() => visibleContextEntries(prompt.current(), attachments.context(), store.mode))
  const sessionReferenceCount = createMemo(() => contextItems().filter((item) => item.type === "session").length)
  createEffect(
    on(
      () =>
        contextItems()
          .filter((item) => item.type === "session")
          .map((item) => item.key)
          .join(","),
      (keys) => console.debug(`[session-reference] cards updated references=${sessionReferenceCount()} keys=${keys}`),
    ),
  )

  const hasUserPrompt = createMemo(() => {
    const sessionID = params.id
    if (!sessionID) return false
    const messages = sync.data.message[sessionID]
    if (!messages) return false
    return messages.some((m) => m.role === "user")
  })
  const [submit, setSubmit] = createSignal(false)

  const historyStorage = createPromptHistoryStorage(platform)
  const historyWrites: Record<PromptHistoryKind, Promise<unknown>> = {
    normal: Promise.resolve(),
    shell: Promise.resolve(),
  }
  createEffect(
    on(
      () => params.id,
      () => {
        setStore("submitting", false)
        setPendingStopAfterStep(undefined)
      },
      { defer: true },
    ),
  )
  const [prefs, setPrefs] = persisted(
    Persist.global("prompt-layout", ["prompt-layout.v1"]),
    createStore({
      read: false,
    }),
  )

  createEffect(() => {
    if (!submit()) return
    if (!prompt.dirty() && !hasUserPrompt()) return
    setSubmit(false)
  })

  // Reset submitting state when working becomes true
  createEffect(() => {
    if (working() && store.submitting) {
      console.debug("[prompt-submit]", { stage: "submitting-reset", reason: "session-working" })
      setStore("submitting", false)
    }
  })

  const suggest = createMemo(() => !prompt.dirty() && !submit())
  const read = createMemo(() => prefs.read)

  const placeholder = createMemo(() =>
    promptPlaceholder({
      mode: store.mode,
      commentCount: commentCount(),
      suggestion: suggest()
        ? language.t(placeholderSuggestions()[store.placeholder] ?? placeholderSuggestions()[0])
        : "",
      suggest: suggest() && !compactComposer(),
      t: (key, params) => language.t(key as Parameters<typeof language.t>[0], params as never),
    }),
  )
  const [animatedPlaceholder, setAnimatedPlaceholder] = createSignal("")
  const [placeholderTyping, setPlaceholderTyping] = createSignal(false)

  createEffect(
    on(placeholder, (next) => {
      if (!next) {
        setAnimatedPlaceholder("")
        setPlaceholderTyping(false)
        return
      }
      if (params.id || !suggest() || compactComposer() || typeof window === "undefined") {
        setAnimatedPlaceholder(next)
        setPlaceholderTyping(false)
        return
      }

      const chars = Array.from(next)
      const stepMs = Math.max(18, Math.min(42, Math.floor(900 / Math.max(chars.length, 1))))
      let index = 0
      setAnimatedPlaceholder("")
      setPlaceholderTyping(true)
      const interval = window.setInterval(() => {
        index += 1
        setAnimatedPlaceholder(chars.slice(0, index).join(""))
        if (index >= chars.length) {
          setPlaceholderTyping(false)
          window.clearInterval(interval)
        }
      }, stepMs)
      onCleanup(() => {
        setPlaceholderTyping(false)
        window.clearInterval(interval)
      })
    }),
  )

  const historyComments = () => {
    const byID = new Map(comments.all().map((item) => [`${item.file}\n${item.id}`, item] as const))
    return attachments.context().flatMap((item) => {
      if (item.type !== "file") return []
      const comment = item.comment?.trim()
      if (!comment) return []

      const selection = item.commentID ? byID.get(`${item.path}\n${item.commentID}`)?.selection : undefined
      const nextSelection =
        selection ??
        (item.selection
          ? ({
              start: item.selection.startLine,
              end: item.selection.endLine,
            } satisfies SelectedLineRange)
          : undefined)
      if (!nextSelection) return []

      return [
        {
          id: item.commentID ?? item.key,
          path: item.path,
          selection: { ...nextSelection },
          comment,
          time: item.commentID ? (byID.get(`${item.path}\n${item.commentID}`)?.time ?? Date.now()) : Date.now(),
          origin: item.commentOrigin,
          preview: item.preview,
        } satisfies PromptHistoryComment,
      ]
    })
  }

  const applyHistoryComments = (items: PromptHistoryComment[]) => {
    comments.replace(
      items.map((item) => ({
        id: item.id,
        file: item.path,
        selection: { ...item.selection },
        comment: item.comment,
        time: item.time,
      })),
    )
    attachments.replaceComments(
      items.map((item) => ({
        type: "file" as const,
        path: item.path,
        selection: selectionFromLines(item.selection),
        comment: item.comment,
        commentID: item.id,
        commentOrigin: item.origin,
        preview: item.preview,
      })),
    )
  }

  const applyHistoryPrompt = (entry: PromptHistoryEntry, position: "start" | "end") => {
    const p = entry.prompt
    const length = position === "start" ? 0 : promptLength(p)
    applyHistoryComments(entry.comments)
    resetInputUndo()
    prompt.set(p, length)
    focusHistoryCursor(length)
  }

  const getCaretState = () => {
    const selection = window.getSelection()
    const textLength = promptLength(prompt.current())
    if (!selection || selection.rangeCount === 0) {
      return { collapsed: false, cursorPosition: 0, textLength }
    }
    const anchorNode = selection.anchorNode
    if (!anchorNode || !editorRef.contains(anchorNode)) {
      return { collapsed: false, cursorPosition: 0, textLength }
    }
    return {
      collapsed: selection.isCollapsed,
      cursorPosition: getCursorPosition(editorRef),
      textLength,
    }
  }

  const escBlur = () => platform.platform === "desktop" && platform.os === "macos"

  const pick = () => fileInputRef?.click()

  const attachMarkdown = () => {
    if (store.mode !== "normal") return
    const createTempMarkdownAttachment = platform.createTempMarkdownAttachment
    if (!createTempMarkdownAttachment) return
    dialog.showForOwner(() => (
      <DialogPromptEditor
        text=""
        placeholder={placeholder()}
        title={language.t("prompt.editor.markdownAttachmentTitle")}
        description={language.t("prompt.editor.markdownAttachmentDescription")}
        saveOnClose={false}
        saveExtension={{ defaultValue: "md" }}
        save={(text, extension) => {
          const content = text.trim()
          if (!content) {
            showToast({
              title: language.t("prompt.toast.markdownAttachmentEmpty.title"),
              description: language.t("prompt.toast.markdownAttachmentEmpty.description"),
            })
            return
          }

          const session = prompt.capture()
          void createTempMarkdownAttachment(info()?.directory || sdk.directory, text, extension)
            .then((path) => {
              if (!mounted || !session.visible()) {
                console.debug("[session-editor] detached markdown attachment")
                return
              }
              editorRef.focus()
              addPart({ type: "file", path, content: "@" + path, start: 0, end: 0 })
            })
            .catch((err: unknown) => {
              showToast({
                variant: "error",
                title: language.t("prompt.toast.markdownAttachmentFailed.title"),
                description: err instanceof Error ? err.message : String(err),
              })
            })
        }}
      />
    ))
  }

  const setMode = (mode: "normal" | "shell") => {
    if (platform.remoteMode && mode === "shell") return
    updateMode(mode)
    setStore("popover", null)
    requestAnimationFrame(() => {
      if (!mayFocusComposer(editorRef)) {
        console.debug("[prompt-isolation] mode focus skipped foreign composer")
        return
      }
      editorRef.focus()
    })
  }

  const shellModeKey = "mod+shift+x"
  const normalModeKey = "mod+shift+e"

  command.register("prompt-input", () => {
    const commands = [
      {
        id: "file.attach",
        title: language.t("prompt.action.attachFile"),
        keywords: kw("prompt.action.attachFile"),
        category: language.t("command.category.file"),
        keybind: "mod+u",
        disabled: store.mode !== "normal",
        onSelect: pick,
      },
      {
        id: "file.attachMarkdown",
        title: language.t("prompt.action.markdownAttachment"),
        keywords: kw("prompt.action.markdownAttachment"),
        category: language.t("command.category.file"),
        disabled: store.mode !== "normal" || !platform.createTempMarkdownAttachment,
        onSelect: attachMarkdown,
      },
      {
        id: "prompt.mode.shell",
        title: language.t("command.prompt.mode.shell"),
        keywords: kw("command.prompt.mode.shell"),
        category: language.t("command.category.session"),
        keybind: shellModeKey,
        disabled: store.mode === "shell",
        onSelect: () => setMode("shell"),
      },
      {
        id: "prompt.mode.normal",
        title: language.t("command.prompt.mode.normal"),
        keywords: kw("command.prompt.mode.normal"),
        category: language.t("command.category.session"),
        keybind: normalModeKey,
        disabled: store.mode === "normal",
        onSelect: () => setMode("normal"),
      },
    ]
    return platform.remoteMode ? commands.filter((item) => item.id !== "prompt.mode.shell") : commands
  })

  const closePopover = () => setStore("popover", null)

  const resetHistoryNavigation = (force = false) => {
    const current = composerHistory()
    if (!force && current.navigation.historyIndex < 0 && !current.pages[store.mode].loading) return
    current.resetNavigation()
  }

  const updateMode = (mode: "normal" | "shell") => {
    if (store.mode !== mode) resetHistoryNavigation(true)
    setStore("mode", mode)
  }

  const resetInputUndo = () => composerHistory().resetUndo()
  createComputed(
    on(prompt.queueRecoveryRevision, () => {
      resetInputUndo()
      resetHistoryNavigation(true)
    }, { defer: true }),
  )

  const syncInputUndo = (next: Prompt, cursor: number, prev = prompt.current()) => {
    composerHistory().record(prev, prompt.cursor() ?? promptLength(prev), next, cursor, Date.now())
  }

  const focusHistoryCursor = (cursor: number) => {
    const token = composerHistory().token
    const editor = editorRef
    requestAnimationFrame(() => {
      if (!mounted || token !== composerHistory().token || editor !== editorRef || !mayFocusComposer(editor)) return
      editor.focus()
      setCursorPosition(editor, cursor)
      queueScroll()
    })
  }

  const applyInputUndoEntry = (entry: { prompt: Prompt; cursor: number }) => {
    closePopover()
    resetHistoryNavigation(true)
    prompt.set(entry.prompt, entry.cursor)
    focusHistoryCursor(entry.cursor)
  }

  const stepComposerUndo = (dir: "undo" | "redo") => {
    const entry = composerHistory().step(dir)
    if (entry) applyInputUndoEntry(entry)
  }

  const handleBeforeInput = (event: InputEvent) => {
    if (event.defaultPrevented || !composerElement?.contains(editorRef)) return
    interceptNativeHistory(event, stepComposerUndo)
  }

  const clearEditor = () => {
    setStore("hoveredFile", undefined)
    editorRef.innerHTML = ""
  }

  const setEditorText = (text: string) => {
    clearEditor()
    editorRef.textContent = text
  }

  const focusEditorEnd = () => {
    requestAnimationFrame(() => {
      if (!mayFocusComposer(editorRef)) return
      editorRef.focus()
      const range = document.createRange()
      const selection = window.getSelection()
      range.selectNodeContents(editorRef)
      range.collapse(false)
      selection?.removeAllRanges()
      selection?.addRange(range)
    })
  }

  const currentCursor = () => {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || !editorRef.contains(selection.anchorNode)) return null
    return getCursorPosition(editorRef)
  }

  const renderEditorWithCursor = (parts: Prompt) => {
    const cursor = currentCursor()
    renderEditor(parts)
    if (cursor !== null) setCursorPosition(editorRef, cursor)
  }

  createEffect(() => {
    if (!suggest()) return
    const interval = setInterval(() => {
      setStore("placeholder", (prev) => (surface.suggestion = (prev + 1) % placeholderSuggestions().length))
    }, 6500)
    onCleanup(() => clearInterval(interval))
  })

  const [composing, setComposing] = createSignal(false)
  const isImeComposing = (event: KeyboardEvent) => event.isComposing || composing() || event.keyCode === 229

  const handleBlur = () => {
    closePopover()
    extensionCompletion.close()
    setComposing(false)
  }

  const handleCompositionStart = () => {
    setComposing(true)
  }

  const handleCompositionEnd = () => {
    setComposing(false)
    const token = composerHistory().token
    requestAnimationFrame(() => {
      if (!mounted || token !== composerHistory().token || composing()) return
      reconcile(prompt.current().filter((part) => part.type !== "image"))
    })
  }

  const agentList = createMemo((): AtOption[] =>
    filterAgentsForConsultMentions(sync.data.agent.filter((agent) => !agent.hidden && agent.mode !== "primary")).map(
      (agent) => ({ type: "agent" as const, name: agent.name, display: agent.name }),
    ),
  )
  const [readyConsults, setReadyConsults] = createSignal<ReadyConsultMention[]>([])
  const [proMode, setProMode] = createStore({ background: false })
  createEffect(() => {
    const api = platform.cliAgents
    const client = sdk.client
    const directory = sdk.directory
    let cancelled = false
    let request = 0
    // Seed from the directory store's cached config so the channel row renders
    // immediately; GET /config can queue behind background provider refreshes
    // right after a provider save.
    const cached = untrack(() => sync.data.config)
    const seeded = cached && Object.keys(cached).length > 0 ? cached : undefined
    const loading = seeded ? undefined : window.setTimeout(() => setChannelState("pending", true), 150)
    setChannelState({ config: seeded, pending: false, fresh: false })
    console.debug(
      `[agent-backend] channel config seed directory=${directory} cached=${String(!!seeded)} acp=${Object.values(seeded?.agent_backends ?? {}).filter((item) => item?.type === "acp").length}`,
    )
    // Bootstrap and this composer both read GET /config on a project switch;
    // share the in-flight request for the same connection and project.
    const scope = untrack(() => ({
      url: sdk.url,
      version: globalSDK.forDomain(domainFromDirectory(directory)).version,
      directory: workspaceKey(directory, sdk.pathContext),
    }))
    const refresh = async (event?: Event) => {
      const id = ++request
      const started = performance.now()
      const config = await loadProjectConfig(
        scope,
        () => client.config.get().then((result) => result.data),
        `composer-${event?.type ?? "mount"}`,
      ).catch(() => undefined)
      if (cancelled || id !== request) return
      window.clearTimeout(loading)
      setChannelState((state) => ({ pending: false, fresh: state.fresh || !!config, config: config ?? state.config }))
      console.debug(
        `[agent-backend] loading consult mentions directory=${directory} ms=${(performance.now() - started).toFixed(0)} acp=${Object.values(config?.agent_backends ?? {}).filter((item) => item?.type === "acp").length}`,
      )
      void loadLocalAgentToggles(api).then((local) => {
        if (!cancelled && id === request) setChannelState("local", local)
      })
      void loadReadyConsultMentions(api, platform.gptPro, config, (advisor) =>
        loadAgentProfilesSummary(
          { url: sdk.url, advisor },
          () => fetchAgentProfilesSummary(client, advisor),
          { force: event?.type === "focus" },
        ),
      ).then((items) => {
        if (!cancelled && id === request) setReadyConsults(items)
      })
    }
    refresh()
    window.addEventListener("gpt-pro:changed", refresh)
    window.addEventListener("focus", refresh)
    onCleanup(() => {
      cancelled = true
      window.clearTimeout(loading)
      window.removeEventListener("gpt-pro:changed", refresh)
      window.removeEventListener("focus", refresh)
    })
  })
  createEffect(() => {
    const current = local.channel.current()
    if (!channelState.fresh || !current || params.id) return
    const choice = sessionOptions().find((item) => item.id === current.advisor)
    if (choice && choice.kind === (current.kind ?? "acp")) return
    if (choice) {
      console.debug(
        `[channel] draft transport follows settings advisor=${current.advisor} from=${current.kind ?? "acp"} to=${choice.kind}`,
      )
      local.channel.set({ advisor: choice.id, kind: choice.kind })
      return
    }
    console.debug(
      `[channel] draft channel no longer ready, clearing advisor=${current.advisor} kind=${current.kind ?? "acp"}`,
    )
    local.channel.set(undefined)
  })
  const consultList = createMemo((): AtOption[] =>
    readyConsults().map((item) => ({
      type: "consult" as const,
      id: item.id,
      name: item.name,
      display: item.display,
    })),
  )
  const [imChannels, setImChannels] = createSignal<Array<{ channelName: string; platform?: string; botName?: string }>>(
    [],
  )
  createEffect(() => {
    if (platform.remoteMode) {
      console.info("[prompt-im] channels load skipped reason=remote-mode")
      setImChannels([])
      return
    }
    let cancelled = false
    const imClient = globalSDK.forDomain(mainDomain).createClient({ directory: sdk.directory, throwOnError: true })
    console.info("[prompt-im] channels load started", { directory: sdk.directory })
    void imClient.im
      .channels({ directory: sdk.directory })
      .then((result) => {
        if (cancelled) return
        const channels = result.data ?? []
        console.info("[prompt-im] channels loaded", { directory: sdk.directory, count: channels.length })
        setImChannels(
          channels.map((channel) => ({
            channelName: channel.channelName,
            platform: channel.platform,
            botName: channel.recipient?.name || channel.platform,
          })),
        )
      })
      .catch(() => {
        console.warn("[prompt-im] channels load failed", { directory: sdk.directory })
        if (!cancelled) setImChannels([])
      })
    onCleanup(() => {
      cancelled = true
    })
  })
  const imOptions = createMemo<AtOption[]>(() => {
    if (platform.remoteMode) return []
    const channels = imChannels()
    if (channels.length === 0) return [{ type: "im", display: language.t("prompt.at.im") }]
    return channels.map((channel) => ({
      type: "im" as const,
      channelName: channel.channelName,
      platform: channel.platform,
      botName: channel.botName,
      display: channel.botName ? `${channel.channelName} · ${channel.botName}` : channel.channelName,
    }))
  })
  const lockedAgent = createMemo(() => local.agent.locked()?.name)
  const agentNames = createMemo(() => {
    const locked = lockedAgent()
    if (locked) return [locked]
    return local.agent.list().map((agent) => agent.name)
  })
  const genericAgentAtDirectory = createMemo(() => {
    if (extraAgentIntegration() !== "genericagent") return
    const sessionCwd = (info() as { cwd?: string } | undefined)?.cwd?.trim()
    if (sessionCwd) return sessionCwd
    if (params.id) return
    const selected = props.newSessionWorktree?.trim()
    if (!selected || selected === "main" || selected === "create") return
    return selected
  })

  const [atSources, setAtSources] = createStore({
    category: "all" as AtCategory,
    items: [] as AtReference[],
    loading: false,
    error: false,
  })
  const changeAtCategory = (category: AtCategory) => {
    console.debug(`[prompt-at] category changed from=${atSources.category} to=${category}`)
    setAtSources("category", category)
    const list = popoverRef?.querySelector<HTMLElement>("[data-prompt-popover-list]")
    if (list) list.scrollTop = 0
  }
  createEffect(
    on(
      () => [store.popover, sdk.directory] as const,
      ([popover, directory]) => {
        if (popover !== "at") return
        setAtSources({ category: "all", items: [], loading: true, error: false })
        let cancelled = false
        onCleanup(() => {
          cancelled = true
        })
        const client = globalSDK.forDomain(mainDomain).createClient({ directory, throwOnError: true })
        console.debug("[prompt-at] reference load started")
        void Promise.allSettled([
          client.project.current().then(async (project) => {
            const result = await client.session.list({ directory })
            return projectSessions(result.data ?? [], project.data!.id).map(
              (item): AtReference => ({
                type: "session",
                id: item.id,
                directory: item.directory,
                name: item.title,
                display: `${item.title} ${item.id}`,
              }),
            )
          }),
          client.projectTask.list({}).then((result) =>
            (result.data ?? []).map(
              (item): AtReference => ({
                type: "projectTask",
                id: item.id,
                name: item.title,
                display: `${item.title} ${item.id}`,
              }),
            ),
          ),
          client.scheduledTask.list({ directory }).then((result) =>
            (result.data ?? []).map(
              (item): AtReference => ({
                type: "scheduledTask",
                id: item.id,
                name: item.name,
                display: `${item.name} ${item.id}`,
              }),
            ),
          ),
        ]).then((results) => {
          if (cancelled) return
          const items = results.flatMap((result) => (result.status === "fulfilled" ? result.value : []))
          const failed = results.filter((result) => result.status === "rejected").length
          console.debug(`[prompt-at] reference load finished count=${items.length} failed=${failed}`)
          setAtSources({ items, loading: false, error: failed > 0 })
        })
      },
    ),
  )

  let sessionMentionRequest = 0
  onCleanup(() => sessionMentionRequest++)

  const handleAtSelect = async (option: AtOption | undefined) => {
    if (!option) return
    console.debug(`[prompt-at] item selected category=${atSources.category} type=${option.type}`)
    if (option.type === "session") {
      const request = ++sessionMentionRequest
      const scope = { dir: params.dir, id: params.id ?? params.draftID }
      const cursor = getCursorPosition(editorRef)
      const match = value(prompt.current())
        .slice(0, cursor)
        .match(/@(\S*)$/)
      if (!match) return
      // A live range follows surrounding edits while the snapshot is loading.
      const range = document.createRange()
      setRangeEdge(editorRef, range, "start", match.index ?? cursor)
      setRangeEdge(editorRef, range, "end", cursor)
      const directory = option.directory ?? sdk.directory
      closePopover()
      console.debug(`[prompt-at] session snapshot started session=${option.id}`)
      try {
        const client = globalSDK.forDomain(mainDomain).createClient({ directory, throwOnError: true })
        const reference = await loadSessionReference(client, { id: option.id, directory })
        if (
          request !== sessionMentionRequest ||
          params.dir !== scope.dir ||
          (params.id ?? params.draftID) !== scope.id ||
          !editorRef.contains(range.startContainer) ||
          !editorRef.contains(range.endContainer) ||
          serialize(range.cloneContents()) !== match[0] ||
          !mayFocusComposer(editorRef)
        ) {
          console.debug(`[prompt-at] session snapshot discarded session=${option.id} reason=prompt-changed`)
          return
        }
        editorRef.focus()
        const selection = window.getSelection()
        if (!selection) return
        selection.removeAllRanges()
        selection.addRange(range)
        const inserted = addPart(sessionReferencePart(reference))
        console.debug(`[prompt-at] session pill attached session=${option.id} inserted=${inserted}`)
      } catch (error) {
        console.warn(`[prompt-at] session snapshot failed session=${option.id} error=${String(error)}`)
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: language.t("prompt.session.unavailable"),
        })
      }
      return
    }
    if (option.type === "projectTask" || option.type === "scheduledTask") {
      const cursor = getCursorPosition(editorRef)
      const text = prompt
        .current()
        .map((part) => ("content" in part ? part.content : ""))
        .join("")
      const match = text.slice(0, cursor).match(/@(\S*)$/)
      const selection = window.getSelection()
      if (!selection?.rangeCount || !match) return
      const range = selection.getRangeAt(0)
      setRangeEdge(editorRef, range, "start", match.index ?? cursor)
      setRangeEdge(editorRef, range, "end", cursor)
      addPart({ type: "text", content: atReferenceText(option), start: 0, end: 0 })
      return
    }
    if (option.type === "im") {
      addPart({
        type: "im",
        content: `@${option.display}`,
        channelName: option.channelName,
        platform: option.platform,
        botName: option.botName,
        start: 0,
        end: 0,
      })
    } else if (option.type === "agent" || option.type === "consult") {
      addPart({ type: "agent", name: option.name, content: "@" + option.name, start: 0, end: 0 })
    } else {
      addPart({ type: "file", path: option.path, content: option.content ?? "@" + option.path, start: 0, end: 0 })
    }
  }

  const atKey = (x: AtOption | undefined) => {
    if (!x) return ""
    if (x.type === "im") return `im:${x.channelName ?? "all"}`
    if (x.type === "consult") return `consult:${x.name}`
    if (x.type === "agent") return `agent:${x.name}`
    if (x.type !== "file") return `${x.type}:${x.id}`
    return `file:${x.path}`
  }

  const {
    flat: atFlat,
    active: atActive,
    activeSource: atActiveSource,
    setActive: setAtActive,
    onInput: atOnInput,
    onKeyDown: atOnKeyDown,
  } = useFilteredList<AtOption>({
    items: async (query) => {
      const category = atSources.category
      const references = atSources.items
      if (category !== "all")
        return [...consultList(), ...references].filter((item) => inAtCategory(item.type, category))
      const consults = consultList()
      const agents = agentList()
      const open = recent()
      const atDirectory = genericAgentAtDirectory()
      let paths: string[] = []
      if (query.trim()) {
        paths = atDirectory
          ? await sdk
              .createClient({ directory: atDirectory, throwOnError: true })
              .find.files({ query, dirs: "true" })
              .then((x) => x.data ?? [])
              .catch(() => [])
          : await files.searchFilesAndDirectories(query)
      }
      const sources = filterAtFileSources(open, paths)
      if (sources.excluded > 0) {
        console.debug(`[gpt-pro-attachments] filtered legacy private autocomplete paths excluded=${sources.excluded}`)
      }
      const safeRecent = sources.recent
      const safePaths = sources.search
      const seen = new Set(safeRecent)
      const pinned: AtOption[] = safeRecent.map((path) => ({ type: "file", path, display: path, recent: true }))
      const toFileOptions = (paths: string[]): AtOption[] =>
        paths
          .filter((path) => !seen.has(path))
          .map((path) => {
            if (!atDirectory) return { type: "file", path, display: path }
            return {
              type: "file",
              path: joinPath(atDirectory, path),
              display: path,
              content: "@" + path,
            }
          })
      if (!query.trim()) {
        return [...imOptions(), ...consults, ...agents, ...pinned, ...references]
      }
      return [...imOptions(), ...consults, ...agents, ...pinned, ...toFileOptions(safePaths), ...references]
    },
    key: atKey,
    filterKeys: ["display", "name"],
    groupBy: (item) => {
      if (item.type === "im") return "im"
      if (item.type === "consult") return "consult"
      if (item.type === "agent") return "agent"
      if (item.type === "file" && item.recent) return "recent"
      return "file"
    },
    sortGroupsBy: (a, b) => {
      const rank = (category: string) => {
        if (category === "consult") return 0
        if (category === "im") return 1
        if (category === "agent") return 2
        if (category === "recent") return 3
        return 4
      }
      return rank(a.category) - rank(b.category)
    },
    onSelect: handleAtSelect,
  })

  // Slash commands the external ACP agent advertises for this channel session
  // (or for the channel picked on a draft). session.channel reuses the already
  // spawned channel process; channelOptions runs a one-off probe.
  const [channelCommands, setChannelCommands] = createSignal<ChannelOptions["commands"]>([])
  let channelCommandsKey = ""
  createEffect(() => {
    const advisor = channelKind() === "cli" ? undefined : currentChannel()
    const sessionID = info()?.channel ? params.id : undefined
    const key = advisor ? `${advisor}|${sessionID ?? "draft"}` : ""
    if (key === channelCommandsKey) return
    const sameAdvisor = channelCommandsKey.split("|")[0] === advisor
    channelCommandsKey = key
    // A draft binding to its session keeps the draft's commands until the session answers.
    if (!sameAdvisor) setChannelCommands([])
    if (!advisor) return
    const request = sessionID
      ? loadSessionChannel({ url: sdk.url, sessionID }, () => sdk.client.session.channel({ sessionID }))
      : loadChannelOptions({ url: sdk.url, directory: sdk.directory, advisor }, () =>
          sdk.client.agentBackend.channelOptions({ advisor: advisor as ChannelID }),
        )
    request
      .then((result) => {
        if (channelCommandsKey === key) setChannelCommands(result.data?.commands ?? [])
      })
      .catch((error) => console.warn(`[channel] commands load failed advisor=${advisor} error=${String(error)}`))
  })

  const slashCommands = createMemo<SlashCommand[]>(() => {
    const integration = extraAgentIntegration()
    const caps = extraAgentCaps()
    if (integration && caps?.slashCommands) {
      return caps.slashCommands.map(([trigger, description]) => ({
        id: `${integration}.${trigger}`,
        trigger,
        title: trigger,
        description,
        type: "extra-agent" as const,
        agentId: integration,
      }))
    }

    const builtin = command.options
      .filter((opt) => !opt.disabled && !opt.id.startsWith("suggested.") && opt.slash)
      .map((opt) => ({
        id: opt.id,
        trigger: opt.slash!,
        title: opt.title,
        description: opt.description,
        keybind: opt.keybind,
        type: "builtin" as const,
      }))

    const custom = sync.data.command.map((cmd) => ({
      id: `custom.${cmd.name}`,
      trigger: cmd.name,
      title: cmd.name,
      description: cmd.description,
      type: "custom" as const,
      source: cmd.source,
    }))

    const channel = channelCommands().map((cmd) => ({
      id: `channel.${cmd.name}`,
      trigger: cmd.name,
      title: cmd.name,
      description: cmd.description ?? cmd.hint,
      type: "channel" as const,
      agentId: currentChannel(),
    }))

    return [...channel, ...custom, ...builtin]
  })

  const handleSlashSelect = (cmd: SlashCommand | undefined) => {
    if (!cmd) return
    promptProbe.select(cmd.id)
    closePopover()

    if (cmd.type === "custom" || cmd.type === "extra-agent" || cmd.type === "channel") {
      const text = `/${cmd.trigger} `
      setEditorText(text)
      resetInputUndo()
      prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
      focusEditorEnd()
      return
    }

    clearEditor()
    resetInputUndo()
    prompt.set([{ type: "text", content: "", start: 0, end: 0 }], 0)
    command.trigger(cmd.id, "slash")
  }

  const {
    flat: slashFlat,
    active: slashActive,
    activeSource: slashActiveSource,
    setActive: setSlashActive,
    onInput: slashOnInput,
    onKeyDown: slashOnKeyDown,
    refetch: slashRefetch,
  } = useFilteredList<SlashCommand>({
    items: slashCommands,
    key: (x) => x?.id,
    filterKeys: ["trigger", "title"],
    onSelect: handleSlashSelect,
  })

  const createPill = (part: FileAttachmentPart | AgentPart | ImPart | SkillPart | SessionPart) => {
    if (part.type === "session") return createSessionPill(part)
    const pill = document.createElement("span")
    pill.setAttribute("data-type", part.type)
    if (part.type === "im") {
      pill.dataset.content = part.content
      if (part.channelName) pill.dataset.channelName = part.channelName
      if (part.platform) pill.dataset.platform = part.platform
      if (part.botName) pill.dataset.botName = part.botName
      pill.className =
        "inline-flex items-center gap-1 rounded-full border border-border-weak-base bg-surface-raised-base px-2 align-middle text-syntax-property"
      const icon = createChannelBrandIconElement(part.platform)
      const label = document.createElement("span")
      label.textContent = part.channelName || "IM"
      pill.append(icon, label)
    } else if (part.type === "skill") {
      pill.dataset.name = part.name
      pill.dataset.content = part.content
      pill.className =
        "inline-flex items-center gap-1 rounded-full border border-border-weak-base bg-surface-raised-base px-2 align-middle text-syntax-keyword"
      pill.textContent = language.t("prompt.skill.pill", { name: part.name })
    } else if (part.type === "file") {
      pill.className =
        "inline-flex max-w-full items-center rounded-full border border-border-weak-base bg-syntax-string/12 px-2 align-middle text-syntax-string"
      pill.dataset.content = part.content
      const label = document.createElement("span")
      label.className = "truncate"
      label.textContent = `@${getFilename(part.path)}`
      pill.append(label)
    } else {
      pill.textContent = part.content
    }
    if (part.type === "file") pill.setAttribute("data-path", part.path)
    if (part.type === "agent") pill.setAttribute("data-name", part.name)
    pill.setAttribute("contenteditable", "false")
    pill.style.userSelect = "text"
    pill.style.cursor = "default"
    return pill
  }

  const isNormalizedEditor = () =>
    Array.from(editorRef.childNodes).every((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? ""
        if (!text.includes("\u200B")) return true
        return isBreakAnchorNode(node)
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return false
      if (isPillNode(node)) return true
      if (isBreakNode(node)) return !needsBreakAnchor(node.nextSibling)
      return false
    })

  const renderEditor = (parts: Prompt) => {
    clearEditor()
    for (const part of parts) {
      if (part.type === "text") {
        editorRef.appendChild(createTextFragment(part.content))
        continue
      }
      if (
        part.type === "file" ||
        part.type === "agent" ||
        part.type === "im" ||
        part.type === "skill" ||
        part.type === "session"
      ) {
        editorRef.appendChild(createPill(part))
      }
    }

    normalizeBreakAnchors(editorRef)
  }

  createEffect(
    on(
      () => sync.data.command,
      () => slashRefetch(),
      { defer: true },
    ),
  )

  const scrollActivePopoverItemIntoView = () => {
    const container = popoverRef
    if (!container) return

    requestAnimationFrame(() => {
      const element = container.querySelector<HTMLElement>("[data-prompt-popover-active]")
      element?.scrollIntoView({ block: "nearest" })
    })
  }

  // Auto-scroll active popover item into view when navigating with keyboard.
  createEffect(() => {
    const popover = store.popover
    const active = popover === "at" ? atActive() : popover === "slash" ? slashActive() : undefined
    const source = popover === "at" ? atActiveSource() : popover === "slash" ? slashActiveSource() : undefined
    if (!active || source === "pointer") return
    scrollActivePopoverItemIntoView()
  })

  if (promptEnabled()) {
    createEffect(() => {
      promptProbe.set({
        popover: store.popover,
        slash: {
          active: slashActive() ?? null,
          ids: slashFlat().map((cmd) => cmd.id),
        },
      })
    })

    onCleanup(() => promptProbe.clear())
  }

  const selectPopoverActive = () => {
    if (store.popover === "at") {
      const items = atFlat()
      if (items.length === 0) return
      const active = atActive()
      const item = items.find((entry) => atKey(entry) === active) ?? items[0]
      handleAtSelect(item)
      return
    }

    if (store.popover === "slash") {
      const items = slashFlat()
      if (items.length === 0) return
      const active = slashActive()
      const item = items.find((entry) => entry.id === active) ?? items[0]
      handleSlashSelect(item)
    }
  }

  const reconcile = (input: Prompt) => {
    if (read() || !store.editor) {
      console.debug("[prompt-editor-sync] reconcile deferred reason=editor-unmounted")
      return
    }
    if (mirror.input) {
      mirror.input = false
      if (isNormalizedEditor()) return

      renderEditorWithCursor(input)
      return
    }

    const dom = parseFromDOM()
    if (isNormalizedEditor() && isPromptEqual(input, dom)) return

    renderEditorWithCursor(input)
  }

  const editorState = createMemo(() => ({ token: composerHistory().token, parts: prompt.current() }))
  let renderedVisit: symbol | undefined
  createEditorSync({
    editor: () => (read() ? undefined : store.editor),
    current: editorState,
    ready: () => prompt.ready(),
    sync: ({ token, parts }) => {
      const inputParts = parts.filter((part) => part.type !== "image")
      if (renderedVisit !== token) {
        renderedVisit = token
        mirror.input = false
        setComposing(false)
        closePopover()
        renderEditor(inputParts)
        if (document.activeElement === editorRef) setCursorPosition(editorRef, prompt.cursor() ?? promptLength(parts))
        return
      }
      const mirrorMode = mirror.input
      if (mirrorMode) mirror.input = false
      const normalized = isNormalizedEditor()

      if (mirrorMode) {
        if (!shouldRender({ composing: composing(), mirror: true, normalized, equal: false })) return
        renderEditorWithCursor(inputParts)
        return
      }

      if (composing()) return

      const domParts = parseFromDOM()
      const equal = isPromptEqual(inputParts, domParts)
      if (!shouldRender({ composing: false, mirror: false, normalized, equal })) return

      renderEditorWithCursor(inputParts)
    },
  })

  const parseFromDOM = (): Prompt => {
    const parts: Prompt = []
    let position = 0
    let buffer = ""

    const flushText = () => {
      let content = buffer
      if (content.includes("\r")) content = content.replace(/\r\n?/g, "\n")
      if (content.includes("\u200B")) content = content.replace(/\u200B/g, "")
      buffer = ""
      if (!content) return
      parts.push({ type: "text", content, start: position, end: position + content.length })
      position += content.length
    }

    const pushFile = (file: HTMLElement) => {
      const content = file.dataset.content ?? file.textContent ?? ""
      parts.push({
        type: "file",
        path: file.dataset.path!,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const pushAgent = (agent: HTMLElement) => {
      const content = agent.textContent ?? ""
      parts.push({
        type: "agent",
        name: agent.dataset.name!,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const pushIm = (im: HTMLElement) => {
      const content = im.dataset.content ?? "@IM"
      parts.push({
        type: "im",
        content,
        channelName: im.dataset.channelName,
        platform: im.dataset.platform,
        botName: im.dataset.botName,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const pushSkill = (skill: HTMLElement) => {
      const content = skill.dataset.content ?? skill.textContent ?? ""
      parts.push({
        type: "skill",
        name: skill.dataset.name!,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const visit = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        buffer += node.textContent ?? ""
        return
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return

      const el = node as HTMLElement
      if (el.dataset.type === "session") {
        flushText()
        const part = readSessionPill(el, position)
        if (part) {
          parts.push(part)
          position = part.end
        } else {
          buffer += el.dataset.content ?? el.textContent ?? ""
        }
        return
      }
      if (el.dataset.type === "file") {
        flushText()
        pushFile(el)
        return
      }
      if (el.dataset.type === "agent") {
        flushText()
        pushAgent(el)
        return
      }
      if (el.dataset.type === "im") {
        flushText()
        pushIm(el)
        return
      }
      if (el.dataset.type === "skill") {
        flushText()
        pushSkill(el)
        return
      }
      if (el.tagName === "BR") {
        buffer += "\n"
        return
      }

      for (const child of Array.from(el.childNodes)) {
        visit(child)
      }
    }

    const children = Array.from(editorRef.childNodes)
    children.forEach((child, index) => {
      const isBlock = child.nodeType === Node.ELEMENT_NODE && ["DIV", "P"].includes((child as HTMLElement).tagName)
      visit(child)
      if (isBlock && index < children.length - 1) {
        buffer += "\n"
      }
    })

    flushText()

    if (parts.length === 0) parts.push(...createEmptyPrompt())
    return parts
  }

  const handleInput = (event?: InputEvent) => {
    const direction = event && nativeHistoryDirection(event)
    if (direction) {
      // Some platform undo commands cannot be canceled. Never import their DOM payload.
      const parts = prompt.current()
      mirror.input = false
      renderEditor(parts.filter((part) => part.type !== "image"))
      setCursorPosition(editorRef, prompt.cursor() ?? promptLength(parts))
      stepComposerUndo(direction)
      logHistoryBoundary("native-history-recovered")
      return
    }
    if (!store.hoveredFile?.isConnected) setStore("hoveredFile", undefined)
    const prev = prompt.current()
    const rawParts = parseFromDOM()
    const images = imageAttachments()
    const cursorPosition = getCursorPosition(editorRef)
    const rawText =
      rawParts.length === 1 && rawParts[0]?.type === "text"
        ? rawParts[0].content
        : rawParts.map((p) => ("content" in p ? p.content : "")).join("")
    const hasNonText = rawParts.some((part) => part.type !== "text")
    const shouldReset = !NON_EMPTY_TEXT.test(rawText) && !hasNonText && images.length === 0

    if (shouldReset) {
      closePopover()
      extensionCompletion.reset()
      resetHistoryNavigation()
      if (prompt.dirty()) {
        syncInputUndo(createEmptyPrompt(), 0, prev)
        mirror.input = true
        prompt.set(createEmptyPrompt(), 0)
      }
      queueScroll()
      return
    }

    const shellMode = store.mode === "shell"

    if (!shellMode) {
      const atMatch = rawText.substring(0, cursorPosition).match(/@(\S*)$/)
      const slashMatch = rawText.match(/^\/(\S*)$/)

      if (atMatch) {
        atOnInput(atMatch[1])
        setStore("popover", "at")
      } else if (slashMatch) {
        slashOnInput(slashMatch[1])
        setStore("popover", "slash")
      } else {
        closePopover()
      }
    } else {
      closePopover()
    }
    extensionCompletion.update()

    resetHistoryNavigation()

    syncInputUndo([...rawParts, ...images], cursorPosition, prev)
    mirror.input = true
    prompt.set([...rawParts, ...images], cursorPosition)
    queueScroll()
  }

  const addPart = (part: ContentPart) => {
    if (part.type === "image") return false

    const selection = window.getSelection()
    if (!selection) return false

    if (selection.rangeCount === 0 || !editorRef.contains(selection.anchorNode)) {
      editorRef.focus()
      const cursor = prompt.cursor() ?? promptLength(prompt.current())
      setCursorPosition(editorRef, cursor)
    }

    if (selection.rangeCount === 0) return false
    const range = selection.getRangeAt(0)
    if (!editorRef.contains(range.startContainer)) return false

    if (
      part.type === "file" ||
      part.type === "agent" ||
      part.type === "im" ||
      part.type === "skill" ||
      part.type === "session"
    ) {
      const cursorPosition = getCursorPosition(editorRef)
      const rawText = prompt
        .current()
        .map((p) => ("content" in p ? p.content : ""))
        .join("")
      const textBeforeCursor = rawText.substring(0, cursorPosition)
      const atMatch = textBeforeCursor.match(/@(\S*)$/)
      const pill = createPill(part)
      const gap = document.createTextNode(" ")

      if (atMatch) {
        const start = atMatch.index ?? cursorPosition - atMatch[0].length
        setRangeEdge(editorRef, range, "start", start)
        setRangeEdge(editorRef, range, "end", cursorPosition)
      }

      range.deleteContents()
      range.insertNode(gap)
      range.insertNode(pill)
      range.setStartAfter(gap)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }

    if (part.type === "text") {
      const fragment = createTextFragment(part.content)
      const last = fragment.lastChild
      range.deleteContents()
      range.insertNode(fragment)
      if (last) {
        if (last.nodeType === Node.TEXT_NODE) {
          const text = last.textContent ?? ""
          if (text === "\u200B") {
            range.setStart(last, 0)
          }
          if (text !== "\u200B") {
            range.setStart(last, text.length)
          }
        }
        if (last.nodeType !== Node.TEXT_NODE) {
          const isBreak = last.nodeType === Node.ELEMENT_NODE && (last as HTMLElement).tagName === "BR"
          const next = last.nextSibling
          const emptyText = next?.nodeType === Node.TEXT_NODE && (next.textContent ?? "") === ""
          if (isBreak && (!next || emptyText)) {
            const placeholder = next && emptyText ? next : document.createTextNode("\u200B")
            if (!next) last.parentNode?.insertBefore(placeholder, null)
            placeholder.textContent = "\u200B"
            range.setStart(placeholder, 1)
          } else {
            range.setStartAfter(last)
          }
        }
      }
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }

    handleInput()
    closePopover()

    // Reset IME context after programmatic DOM manipulation.
    // Chromium loses IME tracking when contenteditable DOM is modified
    // with non-editable elements (pills) via Range API.
    // Blur/refocus forces the browser to reinitialize IME handling.
    if (
      part.type === "file" ||
      part.type === "agent" ||
      part.type === "im" ||
      part.type === "skill" ||
      part.type === "session"
    ) {
      const cursorPos = getCursorPosition(editorRef)
      requestAnimationFrame(() => {
        if (!mayFocusComposer(editorRef)) return
        editorRef.blur()
        editorRef.focus()
        setCursorPosition(editorRef, cursorPos)
      })
    }

    return true
  }

  const addToHistory = (prompt: Prompt, mode: "normal" | "shell") => {
    const comments = mode === "shell" ? [] : historyComments()
    const visit = composerHistory()
    visit.invalidatePage(mode)
    visit.resetNavigation()
    logHistoryBoundary("append-queued")
    historyWrites[mode] = historyWrites[mode]
      .then(() => historyStorage.append(mode, prompt, comments))
      .catch(() => logHistoryBoundary("append-failed"))
  }

  createEffect(
    on(
      () => props.edit?.id,
      (id) => {
        const edit = props.edit
        if (!id || !edit) return

        updateMode("normal")
        setStore("popover", null)
        resetHistoryNavigation(true)
        attachments.replace({ prompt: edit.prompt, context: edit.context }, { cursor: promptLength(edit.prompt) })
        resetInputUndo()
        focusHistoryCursor(promptLength(edit.prompt))
        props.onEditLoaded?.()
      },
      { defer: true },
    ),
  )

  const navigateHistory = (direction: "up" | "down") =>
    navigateComposerHistory({
      direction,
      mode: store.mode,
      visit: () => (mounted ? composerHistory() : undefined),
      async load(mode, offset) {
        await historyWrites[mode]
        return historyStorage.page(mode, offset, 10)
      },
      prompt: prompt.current,
      comments: historyComments,
      apply: applyHistoryPrompt,
      stale: () => logHistoryBoundary("stale-page"),
      failed: () => logHistoryBoundary("page-failed"),
    })

  const { addAttachments, removeAttachment, handlePaste } = createPromptAttachments({
    prompt,
    scope: () => JSON.stringify([sdk.directory, params.id ?? params.draftID]),
    editor: () => editorRef,
    isDialogActive: () => !!dialog.active,
    setDraggingType: (type) => setStore("draggingType", type),
    focusEditor: () => {
      editorRef.focus()
      setCursorPosition(editorRef, promptLength(prompt.current()))
    },
    addPart,
    readClipboardImage: platform.readClipboardImage,
    allowSessionReferences: () => store.mode === "normal",
  })

  const { handlePairKeyDown } = createPromptPair({
    editor: () => editorRef,
    addPart,
  })

  // Extension-provided inline completions (for example LaTeX commands). The
  // host owns the caret-anchored menu and Tab-stop navigation.
  const readEditorSelection = () => {
    if (!editorRef || document.activeElement !== editorRef || store.mode === "shell") return undefined
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return undefined
    const range = selection.getRangeAt(0)
    if (!editorRef.contains(range.startContainer)) return undefined
    const tail = range.cloneRange()
    tail.selectNodeContents(editorRef)
    tail.setEnd(range.endContainer, range.endOffset)
    return { text: serialize(editorRef), start: getCursorPosition(editorRef), end: getTextLength(tail.cloneContents()) }
  }
  const selectEditorRange = (start: number, end: number) => {
    const selection = window.getSelection()
    if (!selection) return
    const range = document.createRange()
    setRangeEdge(editorRef, range, "start", start)
    setRangeEdge(editorRef, range, "end", end)
    selection.removeAllRanges()
    selection.addRange(range)
  }
  const extensionCompletion = createExtensionCompletion({
    surface: "prompt",
    locale: () => language.locale(),
    read: readEditorSelection,
    apply: (edit) => {
      selectEditorRange(edit.start, edit.end)
      if (edit.text) {
        addPart({ type: "text", content: edit.text, start: 0, end: 0 })
      } else {
        window.getSelection()?.getRangeAt(0).deleteContents()
        handleInput()
      }
      queueScroll()
    },
    select: selectEditorRange,
    anchor: () => selectionCaretAnchor(editorRef),
    blocked: () => !!store.popover,
  })

  const autocompleteDraft = createMemo(() => value(prompt.current()))
  const autocompleteContextKey = createMemo(() => messages().at(-1)?.id ?? "")
  const autocompleteActive = createMemo(
    () =>
      settings.autocomplete.enabled() &&
      // IME commits can finish without another input event. Reschedule on compositionend.
      !composing() &&
      store.mode === "normal" &&
      !store.popover &&
      !props.edit &&
      // Predicting the next message only makes sense once the agent is idle.
      (autocompleteDraft() !== "" || !working()),
  )
  const autocomplete = createModelAutocomplete({
    enabled: () => settings.autocomplete.enabled(),
    model: () => {
      const model = settings.autocomplete.model()
      return typeof model === "object" ? model : undefined
    },
    sessionModel: () => {
      const model = local.model.current()
      return model?.provider?.id ? { providerID: model.provider.id, modelID: model.id } : undefined
    },
    sessionID: () => params.id,
    contextKey: autocompleteContextKey,
    draft: autocompleteDraft,
    eligible: () => {
      if (!autocompleteActive()) return false
      if (extensionCompletion.state.open) return false
      // Kept-alive background composers must not spend model calls.
      if (!editorRef?.isConnected || !editorRef.checkVisibility()) return false
      const length = promptLength(prompt.current())
      // Only complete at the end of the draft.
      if (editorRef && document.activeElement === editorRef) return getCursorPosition(editorRef) === length
      return (prompt.cursor() ?? length) === length
    },
    request: (body, signal) => sdk.client.session.complete(body, { signal }).then((result) => result.data ?? undefined),
    insert: (text) => {
      addPart({ type: "text", content: text, start: 0, end: 0 })
      queueScroll()
    },
  })
  const autocompleteWarningTitle = (code: CompletionErrorCode) => {
    if (code === "unavailable") return language.t("prompt.autocomplete.error.unavailable")
    if (code === "timeout") return language.t("prompt.autocomplete.error.timeout")
    return language.t("prompt.autocomplete.error.failed")
  }
  createEffect(
    on([autocompleteDraft, autocompleteActive, autocompleteContextKey, () => settings.autocomplete.model()], () =>
      autocomplete.schedule("prompt-change"),
    ),
  )

  const apply = (raw: string, base: Prompt) => {
    const text = raw.replace(/\r\n?/g, "\n")
    const next = merge(text, base)
    const cursor = promptLength(next)
    closePopover()
    resetHistoryNavigation(true)
    syncInputUndo(next, cursor)
    prompt.set(next, cursor)
    queueScroll()
    setTimeout(() => {
      if (!mayFocusComposer(editorRef)) return
      editorRef?.focus()
      setCursorPosition(editorRef, cursor)
      queueScroll()
    }, 120)
  }

  const insertTextAtCursor = (raw: string) => {
    const text = raw.replace(/\r\n?/g, "\n")
    if (!text) return
    const base = prompt.current()
    const baseValue = value(base)
    const cursor =
      editorRef && document.activeElement && editorRef.contains(document.activeElement)
        ? getCursorPosition(editorRef)
        : promptLength(base)
    const before = baseValue.slice(0, cursor)
    const after = baseValue.slice(cursor)
    const leadPad = before.length > 0 && !before.endsWith("\n") ? "\n" : ""
    const tailPad = after.length > 0 && !after.startsWith("\n") ? "\n" : ""
    const insertion = `${leadPad}${text}${tailPad}`
    const merged = `${before}${insertion}${after}`
    const next = merge(merged, base)
    const newCursor = cursor + insertion.length
    closePopover()
    resetHistoryNavigation(true)
    syncInputUndo(next, newCursor)
    prompt.set(next, newCursor)
    queueScroll()
    requestAnimationFrame(() => {
      if (!mayFocusComposer(editorRef)) return
      editorRef?.focus()
      setCursorPosition(editorRef, newCursor)
      queueScroll()
    })
  }

  const insertSessionRef = async (entry: SessionHistoryEntry) => {
    const scope = { dir: params.dir!, id: params.id ?? params.draftID }
    const client = globalSDK.forDomain(mainDomain).createClient({ directory: entry.directory, throwOnError: true })
    const reference = await loadSessionReference(client, entry)
    attachments.add({ kind: "session", reference }, { scope, source: "session-picker" })
    console.debug(`[session-reference] attached session=${entry.id} mode=context`)
  }

  const expand = () => {
    const base = prompt.current()
    dialog.showForOwner(() => (
      <DialogPromptEditor text={value(base)} placeholder={placeholder()} save={(text) => apply(text, base)} />
    ))
  }

  const accepting = createMemo(() => {
    const id = params.id
    if (!id) return false
    return permission.isAutoAccepting(id, sdk.directory)
  })
  // Without a session the selector edits the directory default.
  const approval = createMemo(() => permission.mode(params.id, sdk.directory))
  const chooseApproval = (choice: ApprovalChoice) => {
    if (choice === "auto-current-consultation") return
    permission.setMode(params.id, sdk.directory, choice)
  }
  const toggleRead = () => setPrefs("read", (v) => !v)

  const { abort, handleSubmit, handlePrimaryAction } = createPromptSubmit({
    gptProBackground: () => proMode.background,
    info,
    imageAttachments,
    commentCount,
    autoAccept: accepting,
    mode: () => store.mode,
    working,
    editor: () => editorRef,
    queueScroll,
    promptLength,
    addToHistory,
    resetHistoryNavigation: () => {
      resetHistoryNavigation(true)
    },
    setMode: updateMode,
    setPopover: (popover) => setStore("popover", popover),
    resetInputUndo: (entry) => {
      // Submit recovery can restore a different persisted scope before navigating to it.
      if (entry && !isPromptEqual(entry, prompt.current())) return
      resetInputUndo()
    },
    newSessionWorktree: () => props.newSessionWorktree,
    onNewSessionWorktreeReset: props.onNewSessionWorktreeReset,
    shouldQueue: props.shouldQueue,
    onQueue: props.onQueue,
    onAbort: props.onAbort,
    transformPromptText: props.transformPromptText,
    onUserMessageCreated: props.onUserMessageCreated,
    onSubmit: (sessionID, options) => {
      console.debug("[prompt-submit]", { stage: "submitting-set" })
      setStore("submitting", true)
      props.onSubmit?.(sessionID, options)
    },
    onSubmitFailed: (sessionID) => {
      if (store.submitting) {
        console.debug("[prompt-submit]", { stage: "submitting-reset", reason: "submit-failed", sessionID })
        setStore("submitting", false)
      }
      props.onSubmitFailed?.(sessionID)
    },
    onSubmitted: (options) => {
      setSubmit(true)
      props.onSubmitted?.(options)
    },
  })

  const [actionsHovered, setActionsHovered] = createSignal(false)
  const [pendingStopAfterStep, setPendingStopAfterStep] = createSignal<
    { sessionID: string; armed: boolean } | undefined
  >()
  const stopAfterToolArmed = createMemo(() => {
    const sessionID = params.id
    if (!sessionID || !working()) return false
    const pending = pendingStopAfterStep()
    if (pending && pending.sessionID === sessionID) return pending.armed
    return backendStopAfterStep()
  })
  createEffect(() => {
    const pending = pendingStopAfterStep()
    if (!pending) return
    if (pending.sessionID !== params.id || !working() || backendStopAfterStep() === pending.armed) {
      setPendingStopAfterStep(undefined)
    }
  })

  const stopAfterToolRevealed = createMemo(() => actionsHovered() || stopAfterToolArmed())
  const pauseRevealed = createMemo(() => actionsHovered())

  // 32px button + 10px gap to the next button
  const STOP_REVEAL_WIDTH = 42
  const stopRevealSpring = useSpring(() => (stopAfterToolRevealed() ? 1 : 0), {
    visualDuration: 0.35,
    bounce: 0.5,
  })
  const stopRevealMotion = createMemo(() => {
    const v = stopRevealSpring()
    return {
      width: `${Math.max(0, STOP_REVEAL_WIDTH * v)}px`,
      opacity: `${Math.min(1, Math.max(0, v))}`,
      // Clip only mid-flight (the reveal wipe); at rest the circle must render
      // unclipped — anti-aliasing and the overshoot scale bleed past the box.
      overflow: v > 0.01 && v < 0.99 ? ("hidden" as const) : ("visible" as const),
      "pointer-events": v > 0.5 ? ("auto" as const) : ("none" as const),
    }
  })
  // Slides in from the right (tucked toward the stop button) while springing
  // open; the bounce carries it a few px past its resting spot before settling.
  const stopAfterStepMotion = createMemo(() => {
    const v = stopRevealSpring()
    return {
      transform: `translateX(${(1 - v) * 20}px) scale(${0.5 + 0.5 * v})`,
    }
  })

  const pauseRevealSpring = useSpring(() => (pauseRevealed() ? 1 : 0), {
    visualDuration: 0.35,
    bounce: 0.5,
  })
  const pauseRevealMotion = createMemo(() => {
    const v = pauseRevealSpring()
    return {
      width: `${Math.max(0, STOP_REVEAL_WIDTH * v)}px`,
      opacity: `${Math.min(1, Math.max(0, v))}`,
      overflow: v > 0.01 && v < 0.99 ? ("hidden" as const) : ("visible" as const),
      "pointer-events": v > 0.5 ? ("auto" as const) : ("none" as const),
    }
  })
  const pauseButtonMotion = createMemo(() => {
    const v = pauseRevealSpring()
    return {
      transform: `translateX(${(1 - v) * 20}px) scale(${0.5 + 0.5 * v})`,
    }
  })

  const toggleStopAfterTool = () => {
    const sessionID = params.id
    if (!sessionID || !working()) return
    if (stopAfterToolArmed()) {
      console.debug(`[stop-after-step] disarming sessionID=${sessionID}`)
      setPendingStopAfterStep({ sessionID, armed: false })
      void sdk.client.session
        .clearStopAfterStep({ sessionID })
        .then(() => {
          console.debug(`[stop-after-step] disarmed sessionID=${sessionID}`)
        })
        .catch((error) => {
          const msg = error instanceof Error ? error.message : JSON.stringify(error)
          console.warn(`[stop-after-step] disarm failed sessionID=${sessionID} error=${msg}`)
          setPendingStopAfterStep((current) => (current?.sessionID === sessionID ? undefined : current))
          showToast({
            title: language.t("common.requestFailed"),
            description: msg,
          })
        })
      return
    }
    console.debug(`[stop-after-step] arming sessionID=${sessionID}`)
    setPendingStopAfterStep({ sessionID, armed: true })
    void sdk.client.session
      .stopAfterStep({ sessionID })
      .then(() => {
        console.debug(`[stop-after-step] armed sessionID=${sessionID}`)
      })
      .catch((error) => {
        const msg = error instanceof Error ? error.message : JSON.stringify(error)
        console.warn(`[stop-after-step] arm failed sessionID=${sessionID} error=${msg}`)
        setPendingStopAfterStep((current) => (current?.sessionID === sessionID ? undefined : current))
        showToast({
          title: language.t("common.requestFailed"),
          description: msg,
        })
      })
  }

  const pauseSession = () => {
    const sessionID = params.id
    if (!sessionID || !working()) return
    console.debug(`[pause] requesting pause abort sessionID=${sessionID}`)
    void abort(sessionID, { mode: "pause" })
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    // Extension completions own their keys while open or inside a snippet.
    if (!store.popover && extensionCompletion.onKeyDown(event)) return
    // Popovers own Tab; otherwise ghost text can accept it.
    if (!store.popover && autocomplete.handleKeyDown(event)) return
    const mod = event.metaKey || event.ctrlKey

    const key = event.key.toLowerCase()
    const ctrlRedo = key === "y" && platform.os !== "macos" && event.ctrlKey && !event.metaKey
    if (mod && !event.altKey && (key === "z" || ctrlRedo)) {
      event.preventDefault()
      stepComposerUndo(key === "y" || event.shiftKey ? "redo" : "undo")
      return
    }

    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "u") {
      event.preventDefault()
      if (store.mode !== "normal") return
      pick()
      return
    }

    if (
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      const selection = window.getSelection()
      if (selection && selection.isCollapsed) {
        const node = selection.anchorNode
        const offset = selection.anchorOffset
        if (node && node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent ?? ""
          if (/^\u200B+$/.test(text)) {
            if (event.key === "ArrowLeft" && offset > 0) {
              const range = document.createRange()
              range.setStart(node, 0)
              range.collapse(true)
              selection.removeAllRanges()

              selection.addRange(range)
            } else if (event.key === "ArrowRight" && offset < text.length) {
              const range = document.createRange()
              range.setStart(node, text.length)
              range.collapse(true)
              selection.removeAllRanges()
              selection.addRange(range)
            }
          }
        }
      }
    }

    if (event.key === "Backspace" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const selection = window.getSelection()
      if (selection && selection.isCollapsed) {
        const node = selection.anchorNode
        const offset = selection.anchorOffset
        const isAnchor = node && node.nodeType === Node.TEXT_NODE && /^\u200B+$/.test(node.textContent ?? "")
        const brBeforeAnchor = isAnchor && isBreakNode(node.previousSibling) ? node.previousSibling : undefined
        const brBeforeEditorOffset =
          !brBeforeAnchor && node === editorRef && offset > 0 && isBreakNode(editorRef.childNodes[offset - 1])
            ? (editorRef.childNodes[offset - 1] as HTMLElement)
            : undefined
        const targetBr = brBeforeAnchor ?? brBeforeEditorOffset

        if (targetBr) {
          event.preventDefault()
          const cursorBeforeBr = Math.max(0, getCursorPosition(editorRef) - 1)
          const anchorToRemove = brBeforeAnchor ? (node as Text) : undefined
          targetBr.remove()
          const keepAnchor = anchorToRemove ? isBreakAnchorNode(anchorToRemove) : false
          if (anchorToRemove && !keepAnchor) {
            anchorToRemove.remove()
          }
          setCursorPosition(editorRef, cursorBeforeBr)
          handleInput()
          return
        }

        if (isAnchor && offset > 0) {
          const range = document.createRange()
          range.setStart(node, 0)
          range.collapse(true)
          selection.removeAllRanges()
          selection.addRange(range)
        }
      }
    }

    // Pair auto-completion - call before other key logic
    // The pair handler skips when metaKey/ctrlKey/altKey are held or IME is composing
    // It does NOT interfere with @, /, or ! triggers (those are not pair chars)
    if (!store.popover && store.mode !== "shell" && !isImeComposing(event)) {
      if (handlePairKeyDown(event)) return
    }

    if (!platform.remoteMode && event.key === "!" && store.mode === "normal") {
      const cursorPosition = getCursorPosition(editorRef)
      if (cursorPosition === 0) {
        updateMode("shell")
        setStore("popover", null)
        event.preventDefault()
        return
      }
    }

    if (event.key === "Escape") {
      if (store.popover) {
        closePopover()
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (store.mode === "shell") {
        updateMode("normal")
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (working()) {
        abort()
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (escBlur()) {
        editorRef.blur()
        event.preventDefault()
        event.stopPropagation()
        return
      }
    }

    if (store.mode === "shell") {
      const { collapsed, cursorPosition, textLength } = getCaretState()
      if (event.key === "Backspace" && collapsed && cursorPosition === 0 && textLength === 0) {
        updateMode("normal")
        event.preventDefault()
        return
      }
    }

    // Handle Shift+Enter BEFORE IME check - Shift+Enter is never used for IME input
    // and should always insert a newline regardless of composition state
    if (event.key === "Enter" && event.shiftKey) {
      addPart({ type: "text", content: "\n", start: 0, end: 0 })
      event.preventDefault()
      return
    }

    if (event.key === "Enter" && isImeComposing(event)) {
      return
    }

    const ctrl = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey

    if (store.popover) {
      if (event.key === "Tab") {
        if (isImeComposing(event)) return
        if (store.popover === "at") {
          changeAtCategory(cycleAtCategory(atSources.category, event.shiftKey))
        } else {
          selectPopoverActive()
        }
        event.preventDefault()
        event.stopPropagation()
        return
      }
      const nav = event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Enter"
      const ctrlNav = ctrl && (event.key === "n" || event.key === "p")
      if (nav || ctrlNav) {
        if (store.popover === "at") {
          if (event.key === "Enter") selectPopoverActive()
          else atOnKeyDown(event)
          event.preventDefault()
          return
        }
        if (store.popover === "slash") {
          slashOnKeyDown(event)
        }
        event.preventDefault()
        return
      }
    }

    if (ctrl && event.code === "KeyG") {
      if (store.popover) {
        closePopover()
        event.preventDefault()
        return
      }
      if (working()) {
        abort()
        event.preventDefault()
      }
      return
    }

    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const { collapsed } = getCaretState()
      if (!collapsed) return

      const cursorPosition = getCursorPosition(editorRef)
      const textContent = prompt
        .current()
        .map((part) => ("content" in part ? part.content : ""))
        .join("")
      const direction = event.key === "ArrowUp" ? "up" : "down"
      const inHistory = composerHistory().navigation.historyIndex >= 0
      if (!canNavigateHistoryAtCursor(direction, textContent, cursorPosition, inHistory)) return
      event.preventDefault()
      void navigateHistory(direction)
      return
    }

    // Note: Shift+Enter is handled earlier, before IME check
    if (event.key === "Enter" && !event.shiftKey) {
      performance.mark("submit:keydown")
      console.debug("[perf:submit] Enter keydown", {
        timeStamp: event.timeStamp,
        now: performance.now(),
        delta: `${Math.round(performance.now() - event.timeStamp)}ms since event created`,
      })
      event.preventDefault()
      if (event.repeat) {
        console.debug("[prompt-submit]", { stage: "keydown-skip", reason: "repeat" })
        return
      }
      if (
        working() &&
        prompt
          .current()
          .map((part) => ("content" in part ? part.content : ""))
          .join("")
          .trim().length === 0 &&
        imageAttachments().length === 0 &&
        commentCount() === 0
      ) {
        console.debug("[prompt-submit]", { stage: "keydown-skip", reason: "working-empty" })
        return
      }
      handleSubmit(event)
    }
  }

  const trace = dbg()
  const hover = { skipDelayDuration: 0 }
  surface.bind({
    get normal() { return store.mode === "normal" },
    get read() { return read() },
    get style() { return buttons() },
    pick, attachMarkdown, expand, toggleRead,
  })

  const ProBackgroundToggle = () => (
    <Show when={prompt.current().some((part) => part.type === "agent" && part.name === "gpt-pro")}>
      <Button
        type="button"
        variant="ghost"
        size="small"
        data-testid="gpt-pro-background-toggle"
        aria-pressed={proMode.background}
        title={language.t("gptPro.backgroundHint")}
        onClick={() => {
          const background = !proMode.background
          setProMode("background", background)
          console.debug(`[gpt-pro-composer] background=${background}`)
        }}
      >
        {language.t(proMode.background ? "gptPro.background" : "gptPro.foreground")}
      </Button>
    </Show>
  )

  const openComposerOptions = () => {
    console.debug(
      `[responsive-composer] options-open width=${composerSize.width} advisor=${currentChannel() ?? "opencode"}`,
    )
    dialog.showForOwner(() => (
      <Dialog title={language.t("prompt.mobile.options")} fit class="composer-options">
        <div class="flex min-h-0 flex-col gap-4 overflow-y-auto p-4 pt-0">
          <Show when={controls().nativeAgent}>
            <label class="flex flex-col gap-2 text-13-medium text-text-weak">
              {language.t("command.agent.cycle")}
              <Select
                options={agentNames()}
                current={local.agent.current()?.name ?? ""}
                onSelect={local.agent.set}
                disabled={!!lockedAgent()}
                class="w-full capitalize"
                triggerProps={{ "aria-label": language.t("command.agent.cycle") }}
              />
            </label>
          </Show>
          <Show when={platform.createTempMarkdownAttachment}>
            <Button
              variant="secondary"
              onClick={() => {
                dialog.close()
                void attachMarkdown()
              }}
            >
              <Icon name="sticky-note" />
              {language.t("prompt.action.markdownAttachment")}
            </Button>
          </Show>
          <SessionPickerPopover
            onSelect={async (item) => {
              await insertSessionRef(item)
              dialog.close()
            }}
            currentSessionID={params.id}
            ariaLabel={language.t("prompt.action.insertSession")}
            headerText={language.t("prompt.session.menuTitle")}
            emptyText={language.t("prompt.session.empty")}
            placement="top-start"
          />
          <Show when={platform.platform === "desktop"}>
            <Button
              variant="secondary"
              onClick={() => {
                dialog.close()
                expand()
              }}
            >
              <Icon name="expand-corners" />
              {language.t("prompt.action.expand")}
            </Button>
          </Show>
          <GitContext />
          <ProBackgroundToggle />
          <Button
            variant="secondary"
            onClick={() => {
              toggleRead()
              dialog.close()
            }}
            aria-pressed={read()}
          >
            <Icon name="glasses" />
            {language.t("session.read")}
          </Button>
          <ApprovalModeSelect current={approval()} onSelect={chooseApproval} action="prompt-permissions-dialog" />
        </div>
      </Dialog>
    ))
  }

  return (
    <div
      data-prompt-composer={formID}
      ref={(element) => {
        composerElement = element
      }}
      data-prompt-kind="main"
      inert={!!pendingSessionSubmissions.get(sdk.url, sdk.directory, params)}
      aria-busy={!!pendingSessionSubmissions.get(sdk.url, sdk.directory, params)}
      data-compact={compactComposer() ? "true" : undefined}
      data-narrow={controls().narrow ? "true" : undefined}
      data-prompt-scope={JSON.stringify([sdk.directory, params.id ?? params.draftID])}
      class="relative size-full _max-h-[320px] flex flex-col gap-0"
    >
      <Show when={!read()}>
        <Show
          when={
            !hideChannelSelector() &&
            !params.id &&
            (channelState.pending || sessionOptions().length > 0)
          }
        >
          <div data-slot="prompt-channels-row" class="flex justify-center px-3 pb-4">
            <Show
              when={!channelState.pending}
              fallback={
                <div
                  data-slot="prompt-channels-loading"
                  role="status"
                  class="flex h-10 items-center gap-2 text-13-regular text-text-weak"
                >
                  <span aria-hidden="true">
                    <Spinner class="size-4" />
                  </span>
                  {language.t("prompt.channel.loadingAgents")}
                </div>
              }
            >
              <ChannelToggles
                options={sessionOptions()}
                kind={channelKind()}
                current={currentChannel()}
                profileID={local.channel.current()?.profileID}
                onSelect={setChannel}
              />
            </Show>
          </div>
        </Show>
        <div class="relative" ref={completionContainer}>
          <ExtensionCompletionMenu completion={extensionCompletion} container={() => completionContainer} />
          <PromptPopover
            popover={store.popover}
            setPopoverRef={(el) => (popoverRef = el)}
            atFlat={atFlat()}
            atCategory={atSources.category}
            setAtCategory={changeAtCategory}
            atLoading={atSources.loading}
            atError={atSources.error}
            atActive={atActive() ?? undefined}
            atKey={atKey}
            setAtActive={setAtActive}
            onAtSelect={handleAtSelect}
            slashFlat={slashFlat()}
            slashActive={slashActive() ?? undefined}
            setSlashActive={setSlashActive}
            onSlashSelect={handleSlashSelect}
            commandKeybind={command.keybind}
            t={(key) => language.t(key as Parameters<typeof language.t>[0])}
          />
          <DockShellForm
            id={formID}
            onSubmit={handleSubmit}
            data-slot="prompt-shell"
            style={glass()}
            classList={{
              "group/prompt-input": true,
              "prompt-shell-shadow": true,
              "border-icon-info-active border-dashed": store.draggingType !== null,
              [props.class ?? ""]: !!props.class,
            }}
          >
            <PromptDragOverlay
              type={store.draggingType}
              label={language.t(
                store.draggingType === "@mention" ? "prompt.dropzone.file.label" : "prompt.dropzone.label",
              )}
            />
            <PromptContextItems
              items={contextItems()}
              active={(item) => {
                const active = comments.active()
                return !!item.commentID && item.commentID === active?.id && item.path === active?.file
              }}
              openItem={openContextFile}
              remove={(item) => {
                if (item.type === "session") {
                  const prev = prompt.current()
                  const next = removeInlineSessionReference(prev, item, prompt.cursor() ?? promptLength(prev))
                  if (!isPromptEqual(prev, next.prompt)) {
                    syncInputUndo(next.prompt, next.cursor, prev)
                    prompt.set(next.prompt, next.cursor)
                  }
                  attachments.remove(item, { source: "chip-close" })
                  console.debug(
                    `[session-reference] card removed session=${item.sessionID} directory=${item.directory}`,
                  )
                  return
                }
                if (item.type === "file" && item.commentID) {
                  comments.remove(item.path, item.commentID)
                  attachments.remove(item, { source: "chip-close" })
                  return
                }
                const prev = prompt.current()
                const next = removeInlineFileReference(prev, item, prompt.cursor() ?? promptLength(prev))
                if (!isPromptEqual(prev, next.prompt)) {
                  syncInputUndo(next.prompt, next.cursor, prev)
                  prompt.set(next.prompt, next.cursor)
                }
                attachments.remove(item, { source: "chip-close" })
                console.debug(`[prompt-context] file card removed path=${item.path} key=${item.key}`)
              }}
              t={(key) => language.t(key as Parameters<typeof language.t>[0])}
            />
            <PromptImageAttachments
              attachments={imageAttachments()}
              onOpen={(attachment) => {
                const session = { id: params.id }
                const images = imageAttachments()
                dialog.showForOwner(() => <PromptImagePreview attachment={attachment} attachments={images} session={session} />)
              }}
              onRemove={removeAttachment}
              removeLabel={language.t("prompt.attachment.remove")}
            />
            <div
              class="relative"
              onMouseDown={(e) => {
                const target = e.target
                if (!(target instanceof HTMLElement)) return
                if (
                  target.closest(
                    '[data-action="prompt-attach"], [data-action="prompt-markdown-attachment"], [data-action="prompt-expand"], [data-action="prompt-submit"], [data-action="prompt-autocomplete-error"]',
                  )
                ) {
                  return
                }
                editorRef?.focus()
              }}
            >
              <div
                data-slot="prompt-editor-scroll"
                class="relative min-h-[96px] max-h-[280px] overflow-y-auto no-scrollbar"
                ref={(el) => (scrollRef = el)}
                onScroll={() => setStore("hoveredFile", undefined)}
              >
                <surface.Editor
                  bind={(el) => {
                    editorRef = el
                    renderedVisit = undefined
                    mirror.input = false
                    el.addEventListener("beforeinput", handleBeforeInput)
                    setStore("editor", el)
                    console.debug("[prompt-editor-sync] editor mounted")
                    onCleanup(() => {
                      el.removeEventListener("beforeinput", handleBeforeInput)
                      if (store.editor !== el) return
                      setStore("editor", undefined)
                      // Late async work owned by the old route must never target
                      // the editor that now belongs to another project.
                      editorRef = document.createElement("div")
                      console.debug("[prompt-editor-sync] editor unmounted")
                    })
                    props.ref?.(el)
                  }}
                  aria-label={placeholder()}
                  onPointerOver={(event) => {
                    if (event.pointerType === "touch" || !(event.target instanceof Element)) return
                    const pill = event.target.closest<HTMLElement>('[data-type="file"][data-path]')
                    if (pill && event.currentTarget.contains(pill)) setStore("hoveredFile", pill)
                  }}
                  onPointerOut={(event) => {
                    const next = event.relatedTarget
                    if (next instanceof Node && store.hoveredFile?.contains(next)) return
                    setStore("hoveredFile", undefined)
                  }}
                  onPointerDown={() => {
                    setStore("hoveredFile", undefined)
                    extensionCompletion.close()
                    // A click may move the caret away from the end of the draft.
                    if (autocompleteDraft()) autocomplete.dismiss("pointer")
                  }}
                  onInput={handleInput}
                  onPaste={handlePaste}
                  onCompositionStart={handleCompositionStart}
                  onCompositionEnd={handleCompositionEnd}
                  onBlur={handleBlur}
                  onKeyDown={handleKeyDown}
                  classList={{
                    "select-text": true,
                    "w-full min-h-[96px] px-4 pt-3 pb-3 text-14-regular text-text-strong focus:outline-none whitespace-pre-wrap": true,
                    "[&_[data-type=file]]:text-syntax-string": true,
                    "[&_[data-type=agent]]:text-syntax-type": true,
                    "[&_[data-type=im]]:text-syntax-property": true,
                    "[&_[data-type=skill]]:text-syntax-keyword": true,
                    "[&_[data-type=session]]:text-syntax-property": true,
                    "font-mono!": !compactComposer(),
                  }}
                />
                {/* Keep tooltip content outside the contenteditable so it never enters the prompt. */}
                <Show keyed when={store.hoveredFile}>
                  {(pill) => <PromptFileHoverPreview anchor={pill} path={pill.dataset.path ?? ""} />}
                </Show>
                <GhostText
                  editor={store.editor}
                  text={autocomplete.state.text}
                  draft={autocomplete.state.draft}
                  loading={autocomplete.state.loading}
                  mono={!compactComposer()}
                  acceptLabel={language.t("prompt.autocomplete.accept")}
                  refreshLabel={language.t("prompt.autocomplete.refresh")}
                  onAccept={() => autocomplete.accept()}
                  onRefresh={() => autocomplete.refresh()}
                />
                <Show
                  keyed
                  when={
                    // Autocomplete replaces the rotating hint placeholder in normal mode.
                    !prompt.dirty() && !(settings.autocomplete.enabled() && store.mode === "normal")
                      ? placeholder()
                      : undefined
                  }
                >
                  {(text) => (
                    <div
                      data-slot="prompt-placeholder"
                      data-typing={placeholderTyping() || undefined}
                      class="absolute top-0 inset-x-0 px-4 pt-3 pb-3 text-14-regular pointer-events-none whitespace-nowrap truncate"
                      classList={{ "font-mono!": store.mode === "shell" }}
                    >
                      <span data-slot="prompt-placeholder-text">{animatedPlaceholder() || "\u00A0"}</span>
                    </div>
                  )}
                </Show>
              </div>
              <Show
                when={
                  settings.autocomplete.enabled() && store.mode === "normal" && !props.edit
                    ? autocomplete.warning()
                    : undefined
                }
              >
                {(warning) => (
                  <div class="absolute right-2 bottom-2 z-10">
                    <Tooltip
                      {...hover}
                      placement="top"
                      value={
                        <div class="flex flex-col gap-0.5 max-w-[260px]">
                          <span class="font-medium">{autocompleteWarningTitle(warning().code)}</span>
                          <span class="text-11-regular opacity-85 break-words">
                            {language.t("prompt.autocomplete.error.detail", {
                              count: autocomplete.state.failures,
                              message: warning().message,
                            })}
                          </span>
                          <span class="text-11-regular opacity-70">{language.t("prompt.autocomplete.error.hint")}</span>
                        </div>
                      }
                    >
                      <button
                        type="button"
                        data-action="prompt-autocomplete-error"
                        data-error-code={warning().code}
                        data-error-count={autocomplete.state.failures}
                        aria-label={autocompleteWarningTitle(warning().code)}
                        class="flex size-5 items-center justify-center rounded-full text-icon-warning-base/80 hover:text-icon-warning-base hover:bg-surface-warning-base/15 transition-colors cursor-pointer"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.stopPropagation()
                          dialog.showForOwner(() => <DialogSettings defaultTab="assistant" />)
                        }}
                      >
                        <Icon name="circle-exclamation" size="small" />
                      </button>
                    </Tooltip>
                  </div>
                )}
              </Show>
            </div>
          </DockShellForm>
        </div>
      </Show>
      <Show when={store.mode === "normal" || store.mode === "shell"}>
        <DockTray attach="top">
          <div
            data-slot="prompt-toolbar"
            class="px-1.75 pb-2 flex items-center gap-2 min-w-0 pt-[calc(8px+var(--dock-shell-radius,var(--radius-4xl)))]"
          >
            <div class="flex items-center gap-1.5 min-w-0 flex-1 relative">
              <div
                class="h-7 flex items-center gap-1.5 max-w-[160px] min-w-0 absolute inset-y-0 left-0"
                style={{
                  padding: "0 4px 0 8px",
                  ...shell(),
                }}
              >
                <span class="truncate text-13-medium text-text-strong">{language.t("prompt.mode.shell")}</span>
                <div class="size-4 shrink-0" />
              </div>
              <div class="flex items-center gap-1.5 min-w-0 flex-1">
                <div
                  data-slot="prompt-actions"
                  aria-hidden={store.mode !== "normal"}
                  class="flex items-center gap-2.5 shrink-0 transition-all duration-200 ease-out"
                  classList={{
                    "opacity-100 translate-y-0 scale-100 pointer-events-auto": store.mode === "normal",
                    "opacity-0 translate-y-2 scale-95 pointer-events-none": store.mode !== "normal",
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept={ACCEPTED_FILE_TYPES.join(",")}
                    class="hidden"
                    onChange={(e) => {
                      const list = e.currentTarget.files
                      if (list) void addAttachments(Array.from(list))
                      e.currentTarget.value = ""
                    }}
                  />
                  {surface.attach}
                  <Show when={!compactComposer() && platform.createTempMarkdownAttachment}>
                    {surface.markdown}
                  </Show>
                  <Show when={!compactComposer()}>
                    <Tooltip {...hover} placement="top" value={language.t("prompt.action.insertSession")}>
                      <SessionPickerPopover
                        onSelect={insertSessionRef}
                        currentSessionID={params.id}
                        ariaLabel={language.t("prompt.action.insertSession")}
                        headerText={language.t("prompt.session.menuTitle")}
                        emptyText={language.t("prompt.session.empty")}
                        triggerStyle={{ ...buttons(), width: "32px", height: "32px", "border-radius": "50%" }}
                        placement="top-start"
                      />
                    </Tooltip>
                  </Show>
                  <Show when={!compactComposer()}>
                    <ProBackgroundToggle />
                  </Show>
                  <Show when={!compactComposer() && platform.platform === "desktop"}>
                    {surface.expand}
                  </Show>
                </div>
                <Show when={!compactComposer()}>
                  {surface.read}
                </Show>
                <Show
                  when={hasAgentChoose()}
                  fallback={
                    <>
                      <Show when={!compactComposer() && controls().nativeAgent}>
                        <TooltipKeybind
                          {...hover}
                          placement="top"
                          gutter={4}
                          openDelay={promptTooltipDelay}
                          lazyExpand={true}
                          onOpenChange={
                            trace
                              ? (open) => {
                                  logPromptHover("agent-selector", open ? "tooltip-open" : "tooltip-close")
                                }
                              : undefined
                          }
                          title={
                            lockedAgent()
                              ? language.t("session.mathMode.agentLocked")
                              : language.t("command.agent.cycle")
                          }
                          keybind={command.keybind("agent.cycle")}
                        >
                          <Select
                            debugName={trace ? "agent-selector" : undefined}
                            triggerVariant="inline"
                            options={agentNames()}
                            current={local.agent.current()?.name ?? ""}
                            onSelect={local.agent.set}
                            class="prompt-agent capitalize"
                            valueClass="truncate"
                            triggerStyle={control()}
                            triggerProps={{
                              disabled: !!lockedAgent(),
                              "aria-label": lockedAgent()
                                ? language.t("session.mathMode.agentLocked")
                                : language.t("command.agent.cycle"),
                              ...(trace
                                ? {
                                    onPointerEnter: (e: PointerEvent) =>
                                      logPromptHover("agent-selector", "pointer-enter", e),
                                    onPointerLeave: (e: PointerEvent) =>
                                      logPromptHover("agent-selector", "pointer-leave", e),
                                    onFocus: () => logPromptHover("agent-selector", "focus"),
                                    onBlur: () => logPromptHover("agent-selector", "blur"),
                                    onPointerDown: (e: PointerEvent) => uiPerfTriggerDown("agent-selector", e),
                                  }
                                : {}),
                            }}
                            onOpenChange={
                              trace
                                ? (open) => {
                                    logPromptHover("agent-selector", open ? "select-open" : "select-close")
                                    logPromptOpen("agent-selector", {
                                      open,
                                      count: agentNames().length,
                                      current: local.agent.current()?.name ?? "none",
                                    })
                                    uiPerfOpen("agent-selector", open)
                                  }
                                : undefined
                            }
                          />
                        </TooltipKeybind>
                      </Show>
                      <Show when={!isChannel()}>
                        <Show
                          when={providers.paid().length > 0}
                          fallback={
                            <TooltipKeybind
                              {...hover}
                              placement="top"
                              gutter={4}
                              openDelay={promptTooltipDelay}
                              lazyExpand={true}
                              onOpenChange={
                                trace
                                  ? (open) => {
                                      logPromptHover("model-selector-unpaid", open ? "tooltip-open" : "tooltip-close")
                                    }
                                  : undefined
                              }
                              title={language.t("command.model.choose")}
                              keybind={command.keybind("model.choose")}
                            >
                              <Button
                                as="div"
                                variant="ghost"
                                size="normal"
                                data-select-trigger={compactComposer() ? undefined : "inline"}
                                class={
                                  compactComposer()
                                    ? "prompt-model-trigger min-w-0 flex-1 h-11 justify-start gap-1 px-2"
                                    : "min-w-0 max-w-[320px] group"
                                }
                                style={compactComposer() ? undefined : control()}
                                aria-label={language.t("command.model.choose")}
                                onPointerEnter={
                                  trace
                                    ? (e: PointerEvent) => logPromptHover("model-selector-unpaid", "pointer-enter", e)
                                    : undefined
                                }
                                onPointerLeave={
                                  trace
                                    ? (e: PointerEvent) => logPromptHover("model-selector-unpaid", "pointer-leave", e)
                                    : undefined
                                }
                                onFocus={trace ? () => logPromptHover("model-selector-unpaid", "focus") : undefined}
                                onBlur={trace ? () => logPromptHover("model-selector-unpaid", "blur") : undefined}
                                onClick={(e: MouseEvent) => {
                                  logPromptHover("model-selector-unpaid", "click", e)
                                  dialog.showForOwner(() => <DialogSelectModelUnpaid />)
                                }}
                              >
                                <Show when={!compactComposer() && local.model.current()?.provider?.id}>
                                  <ProviderIcon
                                    id={local.model.current()!.provider.id}
                                    class="size-4 shrink-0 opacity-100"
                                  />
                                </Show>
                                <span class="truncate">
                                  {local.model.current()
                                    ? compactComposer()
                                      ? local.model.current()!.name
                                      : `${local.model.current()!.provider?.id} / ${local.model.current()!.name}`
                                    : language.t("dialog.model.select.title")}
                                </span>
                                <Icon name="chevron-down" size="small" class="shrink-0" />
                              </Button>
                            </TooltipKeybind>
                          }
                        >
                          <TooltipKeybind
                            {...hover}
                            placement="top"
                            gutter={4}
                            openDelay={promptTooltipDelay}
                            lazyExpand={true}
                            onOpenChange={
                              trace
                                ? (open) => {
                                    logPromptHover("model-selector", open ? "tooltip-open" : "tooltip-close")
                                  }
                                : undefined
                            }
                            title={language.t("command.model.choose")}
                            keybind={command.keybind("model.choose")}
                          >
                            <ModelSelectorPopover
                              debugName={trace ? "model-selector" : undefined}
                              variants={controls().nativeVariant}
                              triggerAs={Button}
                              triggerProps={{
                                variant: "ghost",
                                size: "normal",
                                "data-select-trigger": compactComposer() ? undefined : "inline",
                                style: compactComposer() ? undefined : control(),
                                class: compactComposer()
                                  ? "prompt-model-trigger min-w-0 flex-1 h-11 justify-start gap-1 px-2"
                                  : "min-w-0 max-w-[320px] group",
                                "aria-label": language.t("command.model.choose"),
                                ...(trace
                                  ? {
                                      onPointerEnter: (e: PointerEvent) =>
                                        logPromptHover("model-selector", "pointer-enter", e),
                                      onPointerLeave: (e: PointerEvent) =>
                                        logPromptHover("model-selector", "pointer-leave", e),
                                      onFocus: () => logPromptHover("model-selector", "focus"),
                                      onBlur: () => logPromptHover("model-selector", "blur"),
                                      onPointerDown: (e: PointerEvent) => uiPerfTriggerDown("model-selector", e),
                                    }
                                  : {}),
                              }}
                              onOpenChange={
                                trace
                                  ? (open) => {
                                      logPromptHover("model-selector", open ? "popover-open" : "popover-close")
                                      const list = local.model.list()
                                      const visible = list.filter((item) =>
                                        local.model.visible({ modelID: item.id, providerID: item.provider.id }),
                                      )
                                      const providers = new Set(visible.map((item) => item.provider.id))
                                      logPromptOpen("model-selector", {
                                        open,
                                        total: list.length,
                                        visible: visible.length,
                                        providers: providers.size,
                                        current: local.model.current()?.id ?? "none",
                                        current_provider: local.model.current()?.provider?.id ?? "none",
                                      })
                                      uiPerfOpen("model-selector", open)
                                    }
                                  : undefined
                              }
                            >
                              <Show when={!compactComposer() && local.model.current()?.provider?.id}>
                                <ProviderIcon
                                  id={local.model.current()!.provider.id}
                                  class="size-4 shrink-0 opacity-100"
                                />
                              </Show>
                              <span class="truncate">
                                {local.model.current()
                                  ? compactComposer()
                                    ? local.model.current()!.name
                                    : `${local.model.current()!.provider?.id} / ${local.model.current()!.name}`
                                  : language.t("dialog.model.select.title")}
                              </span>
                              <Icon name="chevron-down" size="small" class="shrink-0" />
                            </ModelSelectorPopover>
                          </TooltipKeybind>
                        </Show>
                      </Show>
                      <Show when={channelKind() === "cli" && currentChannel()} keyed>
                        {(advisor) => (
                          <>
                            <Show when={isMultiAccountAdvisor(advisor)}>
                              <ExternalAgentAccountPicker
                                advisor={advisor}
                                sessionID={boundSessionID()}
                                profileID={channelProfileID()}
                                onSelectProfile={setChannelProfile}
                                compact={compactComposer()}
                                triggerStyle={control()}
                              />
                            </Show>
                            <CliModePicker
                              advisor={advisor}
                              sessionID={boundSessionID()}
                              draftID={params.draftID}
                              mode={params.id ? (info()?.channel?.mode ?? pendingChannel()?.mode) : draftChannelMode()}
                              onSelectMode={setChannelMode}
                              compact={compactComposer()}
                              triggerStyle={control()}
                            />
                          </>
                        )}
                      </Show>
                      <Show when={channelKind() !== "cli" && currentChannel()} keyed>
                        {(advisor) => (
                          <ChannelControls
                            sessionID={boundSessionID()}
                            promoted={promotedChannelSession()}
                            advisor={advisor}
                            profileID={channelProfileID()}
                            onSelectProfile={setChannelProfile}
                            model={draftChannelModel()}
                            onSelectModel={setChannelModel}
                            mode={draftChannelMode()}
                            onSelectMode={setChannelMode}
                            onReadyTarget={handleChannelReadyTarget}
                            compact={compactComposer()}
                            importSessions={controls().channelImport}
                            triggerStyle={control()}
                          />
                        )}
                      </Show>
                    </>
                  }
                >
                  <div class="flex items-center gap-1.5 min-w-0">
                    <Button
                      as="div"
                      variant="ghost"
                      size="normal"
                      data-select-trigger="inline"
                      class="min-w-0 max-w-[160px]"
                      style={control()}
                    >
                      <span class="truncate">OpenClaw</span>
                    </Button>
                    <Button
                      as="div"
                      variant="ghost"
                      size="normal"
                      data-select-trigger="inline"
                      class="min-w-0 max-w-[220px]"
                      style={control()}
                    >
                      <span class="truncate">Claw</span>
                    </Button>
                  </div>
                </Show>
                <Show when={!compactComposer()}>
                  <div
                    data-slot="prompt-session-meta-controls"
                    data-channel-toolbar-ready={channelToolbarReady() ? "true" : "false"}
                    style={{ display: channelToolbarReady() ? "contents" : "none" }}
                  >
                    <GitContext />
                    <TooltipKeybind
                      {...hover}
                      placement="top"
                      gutter={8}
                      title={language.t("session.permission.mode.label")}
                      keybind={command.keybind("permissions.autoaccept")}
                    >
                      <div
                        class="flex items-stretch shrink-0"
                        classList={{
                          "rounded-md border border-border-success-base bg-surface-success-base": approval() === "auto-internal",
                          "rounded-md border border-border-critical-base bg-surface-critical-base": approval() === "auto-all",
                        }}
                        style={control()}
                      >
                        <ApprovalModeSelect
                          current={approval()}
                          onSelect={chooseApproval}
                          action="prompt-permissions"
                          triggerVariant="inline"
                          triggerStyle={approval() === "user" ? { height: "28px" } : undefined}
                          triggerClass={approval() === "user" ? undefined : "!h-full"}
                        />
                      </div>
                    </TooltipKeybind>
                  </div>
                </Show>
                <Show when={compactComposer()}>
                  <IconButton
                    data-action="prompt-options"
                    type="button"
                    icon="settings-gear"
                    variant="ghost"
                    class="size-11 shrink-0 rounded-full"
                    aria-label={language.t("prompt.mobile.options")}
                    onClick={openComposerOptions}
                  />
                </Show>
              </div>
            </div>
            <div data-slot="prompt-send-actions" class="flex items-center gap-2.5 shrink-0">
              <Show when={(controls().channelBadge || channelKind() === "cli") && currentChannel()}>
                {(channel) => (
                  <ChannelBadge
                    id={channel()}
                    cli={channelKind() === "cli"}
                    working={working()}
                    profileID={channelProfileID()}
                  />
                )}
              </Show>
              <Show when={working() && prompt.dirty() && (props.canIntervene?.() ?? true)}>
                <Tooltip {...hover} placement="top" value={language.t("prompt.action.intervene")}>
                  <IconButton
                    data-action="prompt-intervene"
                    type="button"
                    icon="chevron-double-right"
                    variant="secondary"
                    iconSize="normal"
                    class="size-8 shrink-0 rounded-full"
                    onClick={(event) => {
                      event.preventDefault()
                      void handleSubmit(event, { intervene: true })
                    }}
                    aria-label={language.t("prompt.action.intervene")}
                  />
                </Tooltip>
              </Show>
              <div
                class="flex items-center shrink-0"
                onMouseEnter={() => setActionsHovered(true)}
                onMouseLeave={() => setActionsHovered(false)}
              >
                <Show when={working()}>
                  <div class="flex justify-end overflow-hidden py-[3px] -my-[3px]" style={stopRevealMotion()}>
                    <div class="flex w-[42px] shrink-0 items-center pr-2.5">
                      <Tooltip
                        {...hover}
                        placement="top"
                        value={
                          stopAfterToolArmed()
                            ? language.t("prompt.action.stopAfterToolArmed")
                            : language.t("prompt.action.stopAfterTool")
                        }
                      >
                        <div class="relative size-8 shrink-0" style={stopAfterStepMotion()}>
                          <IconButton
                            data-action="prompt-stop-after-tool"
                            icon="play-pause"
                            variant="secondary"
                            iconSize="normal"
                            tabIndex={stopAfterToolRevealed() ? undefined : -1}
                            onClick={toggleStopAfterTool}
                            class="size-8 shrink-0 rounded-full"
                            classList={{
                              "text-icon-warning-base": stopAfterToolArmed(),
                            }}
                            aria-label={
                              stopAfterToolArmed()
                                ? language.t("prompt.action.stopAfterToolArmed")
                                : language.t("prompt.action.stopAfterTool")
                            }
                          />
                          <Show when={stopAfterToolArmed()}>
                            <div
                              aria-hidden="true"
                              data-component="prompt-stop-after-tool-spin"
                              class="pointer-events-none absolute -inset-[2.5px] rounded-full border-2 border-transparent border-t-current text-icon-warning-base"
                            />
                          </Show>
                        </div>
                      </Tooltip>
                    </div>
                  </div>
                  <div class="flex justify-end overflow-hidden py-[3px] -my-[3px]" style={pauseRevealMotion()}>
                    <div class="flex w-[42px] shrink-0 items-center pr-2.5">
                      <Tooltip {...hover} placement="top" value={language.t("prompt.action.pause")}>
                        <div class="relative size-8 shrink-0" style={pauseButtonMotion()}>
                          <IconButton
                            data-action="prompt-pause"
                            icon="pause"
                            variant="secondary"
                            iconSize="normal"
                            tabIndex={pauseRevealed() ? undefined : -1}
                            onClick={pauseSession}
                            class="size-8 shrink-0 rounded-full"
                            aria-label={language.t("prompt.action.pause")}
                          />
                        </div>
                      </Tooltip>
                    </div>
                  </div>
                </Show>
                <div data-slot="prompt-primary-action" class="relative size-10 shrink-0">
                  <Show when={working()}>
                    <div
                      data-component="prompt-stop-halo"
                      aria-hidden="true"
                      class="pointer-events-none absolute inset-0 z-0 flex"
                    >
                      <span
                        data-slot="prompt-stop-halo-ripple"
                        class="absolute inline-flex h-full w-full rounded-full"
                      />
                    </div>
                  </Show>
                  <Tooltip {...hover} placement="top" inactive={!prompt.dirty() && !working()} value={tip()}>
                    <IconButton
                      data-action="prompt-submit"
                      type="button"
                      form={formID}
                      onClick={(event) => {
                        event.preventDefault()
                        void handlePrimaryAction(event, event.currentTarget.dataset.icon === "stop" ? "stop" : "send")
                      }}
                      disabled={
                        working()
                          ? store.mode !== "normal"
                          : store.mode !== "normal" ||
                            store.submitting ||
                            (!!params.id && globalSync.session.history.pending(sdk.directory, params.id)) ||
                            (!prompt.dirty() && commentCount() === 0 && sessionReferenceCount() === 0)
                      }
                      tabIndex={store.mode === "normal" ? undefined : -1}
                      icon={
                        working()
                          ? "stop"
                          : store.submitting
                            ? "arrow-sync"
                            : claudeTheme()
                              ? "arrow-up"
                              : "arrow-up-bold"
                      }
                      variant="primary"
                      iconSize={working() ? "normal" : "medium"}
                      class="relative z-1 size-10 rounded-full shadow-xs-border"
                      classList={{
                        "animate-spin": store.submitting && !working(),
                      }}
                      style={buttons()}
                      aria-label={working() ? language.t("prompt.action.stop") : language.t("prompt.action.send")}
                    />
                  </Tooltip>
                </div>
              </div>
            </div>
          </div>
        </DockTray>
      </Show>
    </div>
  )
}
