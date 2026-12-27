import type { Part, SnapshotFileDiff as FileDiff, Project, UserMessage } from "@opencode-ai/sdk/v2"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { DialogFork } from "@/components/dialog-fork"
import { useMutation } from "@tanstack/solid-query"
import {
  batch,
  onCleanup,
  Show,
  Match,
  Switch,
  createMemo,
  createSignal,
  createEffect,
  createComputed,
  on,
  onMount,
  untrack,
} from "solid-js"
import { createMediaQuery } from "@solid-primitives/media"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { useLocal } from "@/context/local"
import { useSessionTabs } from "@/context/session-tabs"
import { selectionFromLines, useFile, type FileSelection, type SelectedLineRange } from "@/context/file"
import { createStore } from "solid-js/store"
import { ResizeHandle } from "@opencode-ai/ui/resize-handle"
import { Select } from "@opencode-ai/ui/select"
import { Tabs } from "@opencode-ai/ui/tabs"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Icon } from "@opencode-ai/ui/icon"
import { previewSelectedLines } from "@opencode-ai/ui/pierre/selection-bridge"
import { Button } from "@opencode-ai/ui/button"
import { taskSessionSiblings } from "@opencode-ai/ui/message-task-session"
import { Spinner } from "@opencode-ai/ui/spinner"
import { showToast } from "@opencode-ai/ui/toast"
import { base64Encode, checksum } from "@opencode-ai/core/util/encode"
import { useLocation, useNavigate, useSearchParams } from "@solidjs/router"
import { setCursorPosition } from "@/components/prompt-input/editor-dom"
import { promptLength } from "@/components/prompt-input/history"
import { appendSelectionToPrompt } from "@/utils/selection-prompt"
import { NewSessionView } from "@/components/session"
import { StatusPopover } from "@/components/status-popover"
import { PendingSessionBanner } from "@/components/session/pending-session-view"
import { pendingSessionSubmissions } from "@/components/prompt-input/pending-session"
import { useComments } from "@/context/comments"
import { getSessionPrefetch, SESSION_PREFETCH_TTL } from "@/context/global-sync/session-prefetch"
import { ensureSessionProfile, markSessionProfile, startSessionProfile } from "@/utils/session-profile"
import { initialTimelineLayoutReady } from "./session/initial-timeline-layout"
import { resolveFileLinkPath } from "./session/file-link-base"
import { useComponentMountProfile } from "@/utils/component-mount-profile"
import {
  resolveSessionRevertBoundary,
  visibleBeforeRevert,
  type SessionRevertBoundary,
} from "./session/session-revert-visibility"
import {
  sessionBackgroundDelay,
  shouldFinishInitialScroll,
  shouldRefreshStaleSession,
} from "@/pages/session/session-switch-performance"
import {
  initialSessionRenderState,
  reduceSessionRenderState,
  sessionContentVisible,
  type SessionRenderEvent,
} from "@/pages/session/session-render-state"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { workspaceKey as directoryKey } from "@/pages/layout/helpers"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { usePrompt } from "@/context/prompt"
import { useComposerAttachments } from "@/components/prompt-input/use-composer-attachments"
import { useSDK } from "@/context/sdk"
import { useSessionHistory } from "@/context/session-history"
import { useSettings } from "@/context/settings"
import { useSync } from "@/context/sync"
import { useTerminal } from "@/context/terminal"
import {
  type FollowupDraft,
  type SubmitOptions,
  sendFollowupDraft,
} from "@/components/prompt-input/submit"
import { createSessionComposerState, SessionComposerRegion, SessionStatusFloat } from "@/pages/session/composer"
import { SessionMathFloat, type SessionMathWorkerEntry } from "@/pages/session/session-math-float"
import { SessionMathInitializeDialog } from "@/pages/session/composer/session-math-initialize-dialog"
import { buildMathInitializationPrompt, type MathInitializationConfig } from "@/pages/session/math-initialize"
import { MATH_ORCHESTRATOR_AGENT, mathModeIsInitializing, mathModeLocksAgent } from "@/pages/session/math-mode-agent"
import {
  clipMessages,
  createOpenReviewFile,
  createSessionTabs,
  createSizing,
  focusTerminalById,
  shouldFocusTerminalOnKeyDown,
} from "@/pages/session/helpers"
import { MessageTimeline, type MessageTimelineViewport } from "@/pages/session/timeline/message-timeline"
import { SessionFrame, TimelineOutlet, useSessionViews } from "@/pages/session/timeline/keepalive"
import { PRESENTATION_SOURCE_EVENT, type PresentationSourceRequest } from "@/pages/session/presentation-source"
import { markdownHeadingLine } from "@/pages/session/markdown-heading-line"
import { type DiffStyle, SessionReviewTab, type SessionReviewTabProps } from "@/pages/session/review-tab"
import { useSessionLayout } from "@/pages/session/session-layout"
import { isExtraAgentDirectory } from "@/pages/layout/extra-agents"
import { syncSessionModel } from "@/pages/session/session-model-helpers"
import { createReviewDataService } from "@/pages/session/review-data-service"
import { DraftWorkspaceReview } from "@/pages/session/draft-workspace-review"
import { SessionSidePanel } from "@/pages/session/session-side-panel"
import { SessionUserMessageRail, type SessionUserMessageEntry } from "@/pages/session/session-user-message-rail"
import { EmptyForkNotice } from "@/components/session-graph/empty-fork-notice"
import { ForkMap } from "@/components/session-graph/fork-map"
import { timelineBranch } from "@/components/session-graph/fork-data"
import { supportsForkMap, supportsNativeHistoryFork } from "@/components/session-graph/fork-state"
import { userMessageRailPad, userMessageRailPreview } from "@/pages/session/session-user-message-rail-model"
import { working } from "@opencode-ai/ui/session-activity"
import { TerminalPanel } from "@/pages/session/terminal-panel"
import { useSessionCommands } from "@/pages/session/use-session-commands"
import { useSessionHashScroll } from "@/pages/session/use-session-hash-scroll"
import { createHistoryEdgeController, type HistoryInput } from "@/pages/session/history-edge"
import type { FindNavigationTarget, MessageNavigationTarget } from "@/pages/session/message-navigation"
import { historyPageResult } from "@/pages/session/session-history-pagination"
import { SESSION_SCROLL_BOTTOM_THRESHOLD, atPhysicalBottom } from "@/pages/session/use-session-scroll-utils"
import { useServer } from "@/context/server"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { setBackgroundShell } from "@/pages/session/background-shell-api"
import { backgroundSessionTasks } from "@/pages/session/background-task-api"
import {
  collectSessionLayoutMetrics,
  logSessionLayout,
  type SessionLayoutMetrics,
} from "@/pages/session/session-layout-debug"
import { collectSessionChildAgentEntries, type SessionChildAgentEntry } from "@/pages/session/session-child-agents"
import { collectSessionActiveSkills } from "@/pages/session/session-active-skills"
import {
  mathWorkerIsRunning,
  ensureMathWorker as ensureMathWorkerApi,
  getMathFactGraph,
  getMathWorkerTask,
  listMathDetails,
  listMathWorkers,
  stopMathWorker as stopMathWorkerApi,
  updateMathWorkerTask,
  type MathWorkerStatus,
} from "@/pages/session/math-worker-api"
import { SessionMathTaskDialog } from "@/pages/session/session-math-task-dialog"
import { Identifier } from "@/utils/id"
import { compareMessages, resolveMessage, sortMessages } from "@/utils/message-order"
import { commandInvocationFromParts, extractPromptFromParts, injectionPreviewFromParts } from "@/utils/prompt"
import { same } from "@/utils/same"
import { formatServerError } from "@/utils/server-errors"
import type { Session } from "@opencode-ai/sdk/v2/client"

const emptyUserMessages: UserMessage[] = []
const scrollBottomThreshold = SESSION_SCROLL_BOTTOM_THRESHOLD
// Includes Markdown's 8s parse fallback; normal loads reveal after three stable frames.
const settleMs = 8_500
// Once content exists, a layout that still cannot settle after this long is
// pathological — revealing the imperfect frame beats holding a blank overlay.
const contentSettleMs = 1_500
// Keep the layout-ready gate, then uncover the measured timeline in about two frames.
const overlayFadeMs = 32
const sessionBackgroundDelayMs = typeof navigator === "undefined" ? 250 : sessionBackgroundDelay(navigator.userAgent)
const sessionTodoDelayMs = typeof navigator === "undefined" ? 500 : sessionBackgroundDelay(navigator.userAgent, 500)
// Background-prefetch delay for review data: after the children/todo prefetches
// so first-paint requests are never competing with review warm-up.
const sessionReviewDelayMs = typeof navigator === "undefined" ? 750 : sessionBackgroundDelay(navigator.userAgent, 750)
// Opening the review panel force-refreshes the session diff to catch external
// changes, but re-fetching on every open is waste when the data was just
// loaded; within this window the store copy is trusted (session.diff events
// also refresh it live while a turn runs).
const reviewDiffFreshMs = 15_000
const emptyFollowups: (FollowupDraft & { id: string })[] = []

type ChangeMode = "git" | "branch" | "session" | "turn"
type VcsMode = "git" | "branch"
function mergeKnownSessions(current: Session[], incoming: readonly Session[]): Session[] {
  if (incoming.length === 0) return current

  const byID = new Map(current.map((session) => [session.id, session] as const))
  let changed = false
  for (const session of incoming) {
    const previous = byID.get(session.id)
    if (previous === session) continue
    byID.set(session.id, session)
    changed = true
  }
  if (!changed) return current
  return [...byID.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function list(value: unknown): FileDiff[] {
  // Older/local session records have previously persisted malformed `summary.diffs`
  // values. Treat anything non-array as "no diffs" so a bad record can't crash
  // the entire session view while opening review.
  return Array.isArray(value) ? value : []
}

function absoluteFileLinkPath(root: string, path: string, windows: boolean) {
  if (path.startsWith("/") || (windows && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path))) return path
  return `${root.replace(windows ? /[\\/]+$/ : /\/+$/, "")}/${path}`
}

function parentDirectory(input: string, windows: boolean) {
  const index = windows ? Math.max(input.lastIndexOf("/"), input.lastIndexOf("\\")) : input.lastIndexOf("/")
  if (index === 0 || (windows && /^[A-Za-z]:[\\/]$/.test(input.slice(0, index + 1)))) return input.slice(0, index + 1)
  return index > 0 ? input.slice(0, index) : input
}

export default function Page() {
  const globalSync = useGlobalSync()
  const layout = useLayout()
  const local = useLocal()
  const file = useFile()
  const sync = useSync()
  const dialog = useDialog()
  const language = useLanguage()
  const navigate = useNavigate()
  const location = useLocation()
  const sdk = useSDK()
  const server = useServer()
  const settings = useSettings()
  const sessionHistory = useSessionHistory()
  const prompt = usePrompt()
  const attachments = useComposerAttachments()
  const platform = usePlatform()
  const comments = useComments()
  const terminal = useTerminal()
  const [searchParams, setSearchParams] = useSearchParams<{ prompt?: string }>()
  const { params, sessionKey, tabs, view } = useSessionLayout()
  const sessionTabs = useSessionTabs()
  useComponentMountProfile(() => ({
    name: "SessionPage",
    session: params.id,
    workspace: sdk.directory,
    surface: "session",
  }))

  // Deep-link `?prompt=` fills the draft once its persisted prompt has hydrated.
  createEffect(() => {
    if (!prompt.ready()) return
    untrack(() => {
      if (params.id) return
      const text = searchParams.prompt
      if (!text) return
      prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
      setSearchParams({ ...searchParams, prompt: undefined })
    })
  })

  createEffect(
    on(
      sessionKey,
      (key, previous) => {
        console.debug(
          `[session] session-key from=${previous ?? "none"} to=${key} ready=${String(sync.data.message[params.id ?? ""] !== undefined)}`,
        )
        if (previous !== undefined && previous !== key) {
          console.debug(`[session] close session-bound dialog from=${previous} to=${key}`)
          dialog.closeOwnerBound()
        }
      },
      { defer: true },
    ),
  )

  const [ui, setUi] = createStore({
    scroll: {
      overflow: false,
      bottom: true,
    },
  })

  const composer = createSessionComposerState()

  const isDesktop = createMediaQuery(platform.platform === "web" ? "(min-width: 1024px)" : "(min-width: 768px)")
  const size = createSizing()
  const desktopReviewOpen = createMemo(() => isDesktop() && view().reviewPanel.opened())
  const desktopFileTreeOpen = createMemo(() => isDesktop() && layout.fileTree.opened())
  const desktopWidePanelOpen = createMemo(() => isDesktop() && layout.rightPanel.wide())
  // Use the same geometry as the sidebar so a newly added panel cannot overflow the workspace.
  const sessionPanelWidth = createMemo(() => (isDesktop() ? layout.rightPanel.sessionWidth() : "100%"))
  const centered = createMemo(() => isDesktop() && !desktopWidePanelOpen())
  // Gap between the panel edges and the centered content column, measured off
  // the rendered timeline rows. Drives the rail mark lengths, the content's
  // reserved side padding, and the status pill's compact fallback.
  const views = useSessionViews()
  const contentGap = views.contentGap
  const [statusWidth, setStatusWidth] = createStore({ expanded: 172, compact: 56 })
  const [statusCompact, setStatusCompact] = createSignal(false)
  createEffect(() => {
    const gap = contentGap().right
    const width = statusWidth.expanded
    setStatusCompact((was) => (was ? gap < width + 4 : gap < width - 2))
  })
  createEffect(() => {
    console.debug(
      `[session-status] compact=${String(statusCompact())} gap=${String(Math.round(contentGap().right))} width=${String(Math.round(statusWidth.expanded))}`,
    )
  })
  const statusPadRight = createMemo(() =>
    platform.platform === "desktop" && statusCompact() ? Math.max(0, statusWidth.compact - 2 - contentGap().right) : 0,
  )
  const pendingSubmission = createMemo(() => pendingSessionSubmissions.get(sdk.url, sdk.directory, params))

  function normalizeTab(tab: string) {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }

  const openReviewPanel = () => {
    if (!view().reviewPanel.opened()) view().reviewPanel.open()
  }

  const openSessionChangesReview = () => {
    setStore("changes", "session")
    openReviewPanel()
  }

  const info = createMemo(() => (params.id ? sync.session.get(params.id) : undefined))
  // The first message's session is client-minted; until the server creates it
  // the page renders only the optimistic message and requests nothing for it.
  const sessionCreating = () => {
    const entry = pendingSubmission()
    return !!params.id && entry?.sessionID === params.id && !entry.created
  }

  // Track visited opencode sessions in a global history list so the
  // extra-agent (GenericAgent / Hermes / OpenClaw) prompt-input picker can
  // surface them later. Skip extra-agent directories — only real opencode
  // sessions belong in this list.
  createEffect(() => {
    const id = params.id
    if (!id) return
    const directory = info()?.directory
    if (!directory || sessionCreating()) return
    if (isExtraAgentDirectory(directory)) return
    const title = info()?.title ?? ""
    sessionHistory.record({ id, title, directory })
  })

  const diffs = createMemo(() => (params.id ? (globalSync.session.diff.get(sdk.directory, params.id) ?? []) : []))
  const sessionCount = createMemo(() => Math.max(info()?.summary?.files ?? 0, diffs().length))
  const hasSessionReview = createMemo(() => sessionCount() > 0)
  const canReview = createMemo(() => !!params.id)
  const tabState = createSessionTabs({
    tabs,
    pathFromTab: file.pathFromTab,
    normalizeTab,
    review: isDesktop,
    hasReview: canReview,
  })
  const contextOpen = tabState.contextOpen
  const openedTabs = tabState.openedTabs
  const activeTab = tabState.activeTab
  const activeFileTab = tabState.activeFileTab
  const revertMessageID = createMemo(() => info()?.revert?.messageID)
  const explicitMessageLimit = createMemo(() => {
    const id = params.id
    if (!id) return
    return sync.session.history.limit(id)
  })
  const messages = createMemo(() => {
    const id = params.id
    if (!id) return []
    const all = sync.data.message[id] ?? []
    const ordered = sortMessages(all)
    if (ordered.length > 1 && all[0] && ordered[0] && all[0].id !== ordered[0].id) {
      const first = ordered[0]
      const last = ordered[ordered.length - 1]
      console.debug(
        `[session] message-order corrected sid=${id} n=${String(ordered.length)} first=${first.id}:${String(first.time.created)} last=${last.id}:${String(last.time.created)}`,
      )
    }
    const limit = explicitMessageLimit()
    return clipMessages(ordered, limit)
  })
  const [apiChildSessions, setApiChildSessions] = createSignal<Session[]>([])
  createEffect(
    on(
      [() => params.id, sessionCreating] as const,
      ([id, provisional], previous) => {
        setApiChildSessions([])
        if (!id || provisional || (previous?.[0] === id && previous[1] && !info())) return

        let cancelled = false
        const timer = window.setTimeout(() => {
          markSessionProfile(id, "children-request-start")
          const request = globalSync.session.overview
            .current(sdk.directory, id)
            ?.then((overview) => ({ data: overview.children }))
          void (request ?? sdk.client.session.children({ sessionID: id })).then(
            (result) => {
              if (cancelled) return
              const children = result.data ?? []
              setApiChildSessions(children)
              if (children.length > 0) {
                sync.set("session", (current) => mergeKnownSessions(current, children))
              }
              markSessionProfile(id, "children-request-end", `count=${String(children.length)}`)
            },
            () => {
              if (cancelled) return
              setApiChildSessions([])
              markSessionProfile(id, "children-request-error")
            },
          )
        }, sessionBackgroundDelayMs)
        onCleanup(() => {
          cancelled = true
          window.clearTimeout(timer)
        })
      },
    ),
  )
  const currentApiChildSessions = createMemo(() => {
    const id = params.id
    if (!id) return []
    return apiChildSessions().filter((session) => session.parentID === id)
  })
  const [apiSiblingSessions, setApiSiblingSessions] = createSignal<Session[]>([])
  let loadedSiblingParentID: string | undefined
  createEffect(
    on(
      () => info()?.parentID,
      (parentID) => {
        if (!parentID) return
        if (loadedSiblingParentID === parentID && apiSiblingSessions().length > 0) return
        setApiSiblingSessions([])

        let cancelled = false
        const id = params.id
        const timer = window.setTimeout(() => {
          if (id) markSessionProfile(id, "siblings-request-start")
          const request = globalSync.session.overview
            .current(sdk.directory, parentID)
            ?.then((overview) => ({ data: overview.children }))
          void (request ?? sdk.client.session.children({ sessionID: parentID })).then(
            (result) => {
              if (cancelled) return
              const siblings = result.data ?? []
              setApiSiblingSessions(siblings)
              loadedSiblingParentID = parentID
              if (id) markSessionProfile(id, "siblings-request-end", `count=${String(siblings.length)}`)
            },
            () => {
              if (cancelled) return
              setApiSiblingSessions([])
              if (id) markSessionProfile(id, "siblings-request-error")
            },
          )
        }, sessionBackgroundDelayMs)
        onCleanup(() => {
          cancelled = true
          window.clearTimeout(timer)
        })
      },
    ),
  )
  const subagentNavigation = createMemo(() => {
    const sessionID = params.id
    const parentSessionID = info()?.parentID
    if (!sessionID || !parentSessionID) return undefined

    const byID = new Map<string, Session>()
    for (const session of sync.data.session) {
      if (session.parentID !== parentSessionID) continue
      byID.set(session.id, session)
    }
    for (const session of apiSiblingSessions()) {
      byID.set(session.id, session)
    }

    const siblings = taskSessionSiblings({
      parentSessionId: parentSessionID,
      sessions: [...byID.values()],
    })
    const index = siblings.findIndex((session) => session.id === sessionID)
    if (index < 0) return undefined
    return {
      parentID: parentSessionID,
      previous: siblings[index - 1]?.id,
      next: siblings[index + 1]?.id,
      earlierCount: index,
      laterCount: Math.max(0, siblings.length - index - 1),
      onNavigate: openSubagentSession,
    }
  })
  const subagentPromptTitle = createMemo(() => {
    const session = info()
    if (!session?.parentID) return undefined
    const raw = (session.title ?? "").trim()
    if (!raw) return undefined
    const cleaned = raw
      .replace(/^\[im:[^\]]*\]\s*/, "")
      .replace(/^\[scheduled\]\s*/, "")
      .replace(/\s+\(@[^)]*\s+subagent\)$/i, "")
      .trim()
    return cleaned || raw
  })
  const mathDisabled = createMemo(() => globalSync.data.config.math?.disabled === true)
  const mathModeAvailable = createMemo(
    () => !mathDisabled() && !subagentPromptTitle() && local.agent.available(MATH_ORCHESTRATOR_AGENT),
  )
  const childAgentSessions = createMemo(() => {
    const id = params.id
    if (!id) return []

    const byID = new Map<string, Session>()
    for (const session of sync.data.session) {
      if (session.parentID !== id) continue
      byID.set(session.id, session)
    }
    for (const session of currentApiChildSessions()) {
      byID.set(session.id, session)
    }
    return [...byID.values()]
  })
  const [mathMode, setMathMode] = createStore({
    prepared: false,
    initializingSessionID: undefined as string | undefined,
    initializationConfig: undefined as MathInitializationConfig | undefined,
  })
  createEffect(
    on(
      () => params.id,
      (sessionID) => {
        const pendingSessionID = untrack(() => mathMode.initializingSessionID)
        console.debug(
          `[math-initialize] session changed session=${sessionID ?? "draft"} pending=${pendingSessionID ?? "none"}`,
        )
        if (pendingSessionID !== sessionID) {
          setMathMode({ prepared: false, initializationConfig: undefined })
          if (pendingSessionID) {
            console.debug(`[math-initialize] clear pending session=${pendingSessionID} reason=session-changed`)
            setMathMode("initializingSessionID", undefined)
          }
        }
      },
      { defer: true },
    ),
  )
  const mathModeInitializationRequested = createMemo(() => !!params.id && mathMode.initializingSessionID === params.id)
  const mathModeAgentLocked = createMemo(() =>
    mathModeLocksAgent({
      prepared: mathMode.prepared,
      sessionAgent: info()?.agent,
      childAgents: childAgentSessions().map((session) => session.agent),
      subagent: !!subagentPromptTitle(),
    }),
  )
  createEffect(() => {
    if (!mathModeAgentLocked()) return
    console.debug(
      `[math-mode] agent lock enabled session=${params.id ?? "draft"} reason=${mathMode.prepared ? "prepared" : info()?.agent === MATH_ORCHESTRATOR_AGENT ? "session-agent" : "durable-worker"}`,
    )
    local.agent.lock(MATH_ORCHESTRATOR_AGENT)
    onCleanup(() => {
      local.agent.lock(undefined)
      console.debug(`[math-mode] agent lock released session=${params.id ?? "draft"}`)
    })
  })
  const childAgentEntries = createMemo(() =>
    collectSessionChildAgentEntries({
      sessionID: params.id,
      // Status lookup must not depend on the visible history window.
      messages: params.id ? sortMessages(sync.data.message[params.id] ?? []) : [],
      parts: sync.data.part,
      sessions: childAgentSessions(),
      messagesBySession: sync.data.message,
      statuses: sync.session.status.all(),
    }).filter((entry) => entry.agent !== "math-worker"),
  )
  createEffect(
    on(
      () =>
        childAgentEntries()
          .map((entry) => `${entry.id}:${entry.status ?? "unknown"}`)
          .join(","),
      (states) => {
        if (!states || !params.id) return
        console.debug(
          `[child-agent-status] session=${params.id} loadedParentMessages=${sync.data.message[params.id]?.length ?? 0} visibleParentMessages=${messages().length} states=${states} live=${childAgentEntries()
            .map((entry) => {
              const last = sync.data.message[entry.sessionID]?.at(-1)
              const finish = last?.role === "assistant" ? (last.finish ?? "-") : (last?.role ?? "none")
              return `${entry.sessionID}:${sync.session.status.all()[entry.sessionID]?.type ?? "none"}/${finish}`
            })
            .join(",")}`,
        )
      },
    ),
  )
  const [mathSwarm, setMathSwarm] = createStore({
    workers: [] as MathWorkerStatus[],
    busy: {} as Record<string, boolean>,
  })
  let mathSwarmRequest = 0
  const mathSwarmEnabled = createMemo(
    () =>
      info()?.agent === "math-orchestrator" ||
      childAgentSessions().some((session) => session.agent === "math-worker") ||
      mathSwarm.workers.length > 0 ||
      mathModeInitializationRequested(),
  )
  const refreshMathSwarm = async (parentSessionID: string) => {
    const request = ++mathSwarmRequest
    console.debug(
      `[math-swarm] refresh start parent=${parentSessionID} request=${request} initializing=${String(mathModeInitializationRequested())}`,
    )
    try {
      const workers = await listMathWorkers({
        sdk,
        platform,
        auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
        parentSessionID,
      })
      if (request !== mathSwarmRequest) {
        console.debug(`[math-swarm] refresh stale parent=${parentSessionID} request=${request}`)
        return
      }
      setMathSwarm("workers", workers)
      const workerByID = new Map(workers.map((worker) => [worker.sessionID, worker] as const))
      for (const child of childAgentSessions().filter(
        (session) => session.agent === "math-worker" && session.parentID === parentSessionID,
      )) {
        const worker = workerByID.get(child.id)
        const running = mathWorkerIsRunning(worker)
        const current = globalSync.session.status.get(sdk.directory, child.id)?.type ?? "idle"
        const next = running ? "busy" : "idle"
        console.debug(
          `[math-swarm] parent reconcile parent=${parentSessionID} worker=${child.id} generation=${worker?.generation ?? "unknown"} alive=${String(worker?.alive ?? false)} state=${worker?.state ?? "missing"} previous=${current} next=${next}`,
        )
        globalSync.session.status.set(sdk.directory, child.id, { type: next })
      }
      console.debug(
        `[math-swarm] refresh finish parent=${parentSessionID} request=${request} workers=${workers.length}`,
      )
    } catch (error) {
      if (request !== mathSwarmRequest) return
      console.warn(
        `[math-swarm] refresh failed parent=${parentSessionID} request=${request} error=${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  createEffect(
    on(
      () => {
        const current = info()
        if (current?.agent !== "math-worker" || !current.parentID) return
        return { parentSessionID: current.parentID, workerSessionID: current.id }
      },
      (target) => {
        if (!target) return
        let cancelled = false
        const reconcileChild = async () => {
          console.debug(
            `[math-swarm] child reconcile start parent=${target.parentSessionID} worker=${target.workerSessionID}`,
          )
          try {
            const workers = await listMathWorkers({
              sdk,
              platform,
              auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
              parentSessionID: target.parentSessionID,
            })
            if (cancelled) return
            const worker = workers.find((entry) => entry.sessionID === target.workerSessionID)
            const running = mathWorkerIsRunning(worker)
            globalSync.session.status.set(sdk.directory, target.workerSessionID, {
              type: running ? "busy" : "idle",
            })
            console.debug(
              `[math-swarm] child reconcile finish parent=${target.parentSessionID} worker=${target.workerSessionID} found=${String(!!worker)} alive=${String(worker?.alive ?? false)} state=${worker?.state ?? "missing"} ui=${running ? "busy" : "idle"}`,
            )
          } catch (error) {
            console.warn(
              `[math-swarm] child reconcile failed parent=${target.parentSessionID} worker=${target.workerSessionID} error=${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
        void reconcileChild()
        const timer = window.setInterval(() => void reconcileChild(), 10_000)
        onCleanup(() => {
          cancelled = true
          window.clearInterval(timer)
        })
      },
    ),
  )
  createEffect(() => {
    const parentSessionID = params.id
    if (!parentSessionID || !mathSwarmEnabled()) {
      mathSwarmRequest += 1
      setMathSwarm("workers", [])
      return
    }
    void refreshMathSwarm(parentSessionID)
    const timer = window.setInterval(() => void refreshMathSwarm(parentSessionID), 10_000)
    onCleanup(() => {
      mathSwarmRequest += 1
      window.clearInterval(timer)
    })
  })
  const mathWorkerEntries = createMemo<SessionMathWorkerEntry[]>(() => {
    const titles = new Map(childAgentSessions().map((session) => [session.id, session.title] as const))
    return mathSwarm.workers.map((worker) => ({
      ...worker,
      title: titles.get(worker.sessionID)?.trim() || `math-worker ${worker.sessionID.slice(-6)}`,
    }))
  })
  const mathModeInitializing = createMemo(() =>
    mathModeIsInitializing({
      sessionID: params.id,
      requestedSessionID: mathMode.initializingSessionID,
      workerCount: mathSwarm.workers.length,
      sessionAgent: info()?.agent,
      sessionWorking: params.id ? working(sync.session.status.get(params.id), sync.data.message[params.id]) : false,
    }),
  )
  createEffect(() => {
    const requestedSessionID = mathMode.initializingSessionID
    if (!requestedSessionID || requestedSessionID !== params.id || mathSwarm.workers.length === 0) return
    console.debug(
      `[math-initialize] worker assignment complete session=${requestedSessionID} workers=${mathSwarm.workers.length}`,
    )
    setMathMode({ initializingSessionID: undefined, initializationConfig: undefined })
  })
  let lastMathInitializationState = ""
  createEffect(() => {
    const state = `${params.id ?? "draft"}:${mathMode.initializingSessionID ?? "none"}:${String(mathSwarm.workers.length)}:${String(mathModeInitializing())}`
    if (state === lastMathInitializationState) return
    lastMathInitializationState = state
    console.debug(
      `[math-initialize] state session=${params.id ?? "draft"} requested=${mathMode.initializingSessionID ?? "none"} workers=${mathSwarm.workers.length} initializing=${String(mathModeInitializing())}`,
    )
  })
  const mathWorkersBusy = createMemo(() => Object.keys(mathSwarm.busy).filter((id) => mathSwarm.busy[id]))
  const activeSkills = createMemo(() =>
    collectSessionActiveSkills({
      messages: messages(),
      parts: sync.data.part,
    }),
  )
  const messagesReady = createMemo(() => {
    const id = params.id
    if (!id) return true
    return sync.data.message[id] !== undefined
  })
  // Draft readiness is not permission to mount a timeline during a route transition.
  const timelineKey = createMemo(() => (params.id && messagesReady() ? sessionKey() : undefined))
  const [sessionRenderState, setSessionRenderState] = createSignal(initialSessionRenderState)
  // The session whose first submission is still in flight renders its optimistic message, not a loading overlay.
  // A failed entry has no optimistic message left, so it must not suppress loading states.
  const optimisticSessionEntry = () => {
    const phase = pendingSubmission()?.phase
    return !!params.id && (phase === "creating" || phase === "sending")
  }
  const dispatchSessionRender = (event: SessionRenderEvent, reason?: string) => {
    const previous = sessionRenderState()
    const next = reduceSessionRenderState(previous, event)
    if (next === previous) return
    setSessionRenderState(next)
    if (!next.sessionID) return
    if (event.type === "session-change") startSessionProfile(next.sessionID, "session-change")
    else ensureSessionProfile(next.sessionID, "session-render")
    markSessionProfile(
      next.sessionID,
      "render-state",
      `from=${previous.phase}/${previous.overlay} to=${next.phase}/${next.overlay} generation=${String(next.generation)} event=${event.type}${reason ? ` reason=${reason}` : ""}`,
    )
  }
  createComputed(() => {
    const id = params.id
    const ready = messagesReady()
    const key = sessionKey()
    const current = sessionRenderState()
    if (current.sessionID !== id || (id && current.sessionKey !== key)) {
      const optimistic = optimisticSessionEntry()
      const status = id && ready ? views.status(sdk.directory, id) : "cold"
      dispatchSessionRender(
        { type: "session-change", sessionID: id, sessionKey: key, cached: ready, optimistic, view: status },
        `dataCached=${ready} optimistic=${optimistic} view=${status}`,
      )
      return
    }
    if (id && !ready && current.hasContent && !optimisticSessionEntry()) {
      viewportState.resumedKey = undefined
      dispatchSessionRender({ type: "messages-invalidated", sessionID: id }, "data-cache-cleared")
      return
    }
    if (id && ready && !current.hasContent) dispatchSessionRender({ type: "messages-ready", sessionID: id })
  })
  let renderOverlayTimer: number | undefined
  createEffect(
    on(
      () => [sessionRenderState().sessionID, sessionRenderState().overlay, sessionRenderState().generation] as const,
      ([id, overlay, generation]) => {
        if (renderOverlayTimer !== undefined) window.clearTimeout(renderOverlayTimer)
        renderOverlayTimer = undefined
        if (!id) return
        if (overlay !== "hiding") return
        renderOverlayTimer = window.setTimeout(() => {
          renderOverlayTimer = undefined
          dispatchSessionRender({ type: "overlay-hidden", sessionID: id, generation }, "fade-deadline")
        }, overlayFadeMs + 20)
      },
    ),
  )
  onCleanup(() => {
    if (renderOverlayTimer !== undefined) window.clearTimeout(renderOverlayTimer)
  })
  onMount(() => {
    const restore = (event: Event) => {
      if (event.type === "visibilitychange" && document.visibilityState !== "visible") return
      const state = sessionRenderState()
      if (!state.sessionID || !state.hasContent || state.overlay === "hidden") return
      markSessionProfile(state.sessionID, "visibility-restored", `source=${event.type}`)
      // Focus must not expose a cold layout whose Markdown is still parsing.
      if (state.phase !== "interactive") return
      dispatchSessionRender({ type: "deadline", sessionID: state.sessionID }, event.type)
    }
    document.addEventListener("visibilitychange", restore)
    window.addEventListener("focus", restore)
    onCleanup(() => {
      document.removeEventListener("visibilitychange", restore)
      window.removeEventListener("focus", restore)
    })
  })
  let userMessageIndexTimer: number | undefined
  let userMessageIndexIdle: number | undefined
  let userMessageIndexGeneration = 0
  let userMessageIndexScheduledFor: string | undefined
  const cancelUserMessageIndex = () => {
    userMessageIndexGeneration += 1
    if (userMessageIndexTimer !== undefined) window.clearTimeout(userMessageIndexTimer)
    const cancelIdle = Reflect.get(window, "cancelIdleCallback") as typeof window.cancelIdleCallback | undefined
    if (userMessageIndexIdle !== undefined) cancelIdle?.call(window, userMessageIndexIdle)
    userMessageIndexTimer = undefined
    userMessageIndexIdle = undefined
  }
  const scheduleUserMessageIndex = () => {
    const state = sessionRenderState()
    const id = state.sessionID
    if (!id || sessionCreating() || !sessionContentVisible(state) || document.visibilityState === "hidden") return
    if (userMessageIndexScheduledFor === id) return
    cancelUserMessageIndex()
    userMessageIndexScheduledFor = id
    const generation = userMessageIndexGeneration
    const run = () => {
      userMessageIndexTimer = undefined
      userMessageIndexIdle = undefined
      if (generation !== userMessageIndexGeneration || params.id !== id || !sessionContentVisible(sessionRenderState()))
        return
      markSessionProfile(id, "user-message-index-start", "priority=P3")
      void sync.session.userMessageIndex.ensure(id).then(
        () => markSessionProfile(id, "user-message-index-end"),
        (error) => {
          if (generation !== userMessageIndexGeneration || params.id !== id) return
          console.debug(
            `[user-message-rail] index-error sid=${id} error=${error instanceof Error ? error.message : String(error)}`,
          )
          markSessionProfile(id, "user-message-index-error")
        },
      )
    }
    markSessionProfile(id, "user-message-index-scheduled", "priority=P3")
    const requestIdle = Reflect.get(window, "requestIdleCallback") as typeof window.requestIdleCallback | undefined
    if (requestIdle) {
      userMessageIndexIdle = requestIdle.call(window, run, { timeout: 1_000 })
      return
    }
    userMessageIndexTimer = window.setTimeout(run, 250)
  }
  createEffect(() => {
    const id = params.id
    const state = sessionRenderState()
    if (!id || state.sessionID !== id || !sessionContentVisible(state)) {
      if (userMessageIndexScheduledFor !== id) {
        cancelUserMessageIndex()
        userMessageIndexScheduledFor = undefined
      }
      return
    }
    scheduleUserMessageIndex()
  })
  onMount(() => {
    const resume = () => {
      if (document.visibilityState === "visible") {
        scheduleUserMessageIndex()
        return
      }
      if (!userMessageIndexScheduledFor || (userMessageIndexTimer === undefined && userMessageIndexIdle === undefined))
        return
      markSessionProfile(userMessageIndexScheduledFor, "user-message-index-cancelled", "reason=hidden")
      cancelUserMessageIndex()
      userMessageIndexScheduledFor = undefined
    }
    document.addEventListener("visibilitychange", resume)
    onCleanup(() => document.removeEventListener("visibilitychange", resume))
  })
  onCleanup(cancelUserMessageIndex)
  // A tab click highlights its target and paints one frame before the router commits. A cold target then mounts
  // its timeline in the same synchronous task as the overlay, so show the overlay in that pre-commit frame instead.
  const pendingSwitchOverlay = createMemo(() => {
    const target = sessionTabs.pendingTarget()
    if (target?.type !== "session" || target.id === params.id) return false
    const resumable = views.status(target.directory, target.id) !== "cold"
    console.debug(
      `[session-render] pending-switch target=${target.id} from=${params.id ?? "none"} resumable=${String(resumable)}`,
    )
    if (!resumable && params.id) markSessionProfile(params.id, "pending-switch-overlay", `target=${target.id}`)
    return !resumable
  })
  const sessionRenderOverlayStatus = () => (pendingSwitchOverlay() ? "showing" : sessionRenderState().overlay)
  const historyMore = createMemo(() => {
    const id = params.id
    if (!id) return false
    return sync.session.history.more(id)
  })
  const historyLoading = createMemo(() => {
    const id = params.id
    if (!id) return false
    return sync.session.history.loading(id)
  })
  const diffsReady = createMemo(() => {
    const id = params.id
    if (!id) return true
    if (!hasSessionReview()) return true
    return globalSync.session.diff.get(sdk.directory, id) !== undefined
  })

  const userMessages = createMemo(
    () => messages().filter((m) => m.role === "user") as UserMessage[],
    emptyUserMessages,
    { equals: same },
  )
  const revertBoundary = createMemo((previous: SessionRevertBoundary | undefined) => {
    const id = params.id
    return resolveSessionRevertBoundary({
      sessionKey: sessionKey(),
      messageID: revertMessageID(),
      messages: id ? (sync.data.message[id] ?? []) : [],
      indexed: id ? sync.session.userMessageIndex.get(id) : undefined,
      previous,
    })
  })
  createEffect(() => {
    const boundary = revertBoundary()
    console.debug(
      `[session-revert] boundary sid=${params.id ?? "none"} id=${boundary?.message.id ?? "none"} created=${boundary?.message.time?.created ?? "none"}`,
    )
  })
  const isPendingSend = (messageID: string) =>
    !!params.id && globalSync.session.messages.optimistic.has(sdk.directory, params.id, messageID)
  const visibleUserMessages = createMemo(
    () => visibleBeforeRevert(userMessages(), revertBoundary(), isPendingSend),
    emptyUserMessages,
    {
      equals: same,
    },
  )
  const lastUserMessage = createMemo(() => visibleUserMessages().at(-1))
  createEffect(() => {
    const boundary = revertBoundary()
    if (!boundary) return
    const visible = visibleUserMessages()
    console.debug(
      `[session-revert] visible sid=${params.id ?? "none"} boundary=${boundary.message.id} users=${visible.length} pending=${visible.filter((message) => isPendingSend(message.id)).length} last=${visible.at(-1)?.id ?? "none"}`,
    )
  })

  createEffect(() => {
    const tab = activeFileTab()
    if (!tab) return

    const path = file.pathFromTab(tab)
    if (path) file.preparePreview(path)
  })

  createEffect(
    on(
      () => lastUserMessage()?.id,
      () => {
        const msg = lastUserMessage()
        if (!msg) return
        syncSessionModel(local, msg)
      },
    ),
  )

  createEffect(
    on(
      () => ({ dir: params.dir, id: params.id }),
      (next, prev) => {
        if (!prev) return
        if (next.dir === prev.dir && next.id === prev.id) return
        if (prev.id && !next.id) local.session.reset()
      },
      { defer: true },
    ),
  )

  const [store, setStore] = createStore({
    messageId: undefined as string | undefined,
    mobileTab: "session" as "session" | "changes",
    changes: "git" as ChangeMode,
    reviewTurnMessageID: undefined as string | undefined,
    newSessionWorktree: "main",
    newSessionPicked: false,
    fileLinkMenu: {
      open: false,
      raw: "",
      path: "",
      line: undefined as number | undefined,
      endLine: undefined as number | undefined,
      heading: undefined as string | undefined,
      x: 0,
      y: 0,
    },
  })

  // Review data (git/branch VCS lists) lives in a service bound to the
  // connection+workspace, not to the review DOM: file events coalesce into a
  // single serial refresh, refreshes reconcile by file so untouched records
  // keep identity, and responses only land for the epoch they requested.
  const reviewData = createReviewDataService({
    directory: () => sdk.directory,
    enabled: () => sync.project?.vcs === "git",
    visible: () => wantsReview(),
    active: () => vcsMode(),
    fetch: (mode, signal) => sdk.client.vcs.diff({ mode }, { signal }).then((result) => result.data ?? []),
  })
  onCleanup(() => reviewData.dispose())

  const [followup, setFollowup] = createStore({
    items: {} as Record<string, (FollowupDraft & { id: string })[] | undefined>,
    failed: {} as Record<string, string | undefined>,
    paused: {} as Record<string, boolean | undefined>,
    edit: {} as Record<
      string,
      { id: string; prompt: FollowupDraft["prompt"]; context: FollowupDraft["context"] } | undefined
    >,
  })

  let refreshFrame: number | undefined
  let refreshTimer: number | undefined
  let refreshRun = 0
  let diffFrame: number | undefined
  let diffTimer: number | undefined

  // Warm the review data in the background shortly after a session opens so
  // the review panel renders its list instantly on first open instead of
  // showing a loading state while the request round-trips. The git diff covers
  // the default uncommitted-changes mode; the session diff covers the
  // session/turn modes (and the file tree change count). Turn-in-progress
  // sessions don't need this: the backend pushes session.diff events when a
  // turn summarizes, which already populate the store.
  createEffect(
    on(
      () => params.id,
      (id) => {
        if (!id) return
        const timer = window.setTimeout(() => {
          if (params.id !== id) return
          if (sync.status === "loading") return
          // Avoid triggering heavy full-repo `git diff` and session diff fetches
          // while the review panel is closed; opening the panel fetches on demand.
          if (!wantsReview()) return
          if ((info()?.summary?.files ?? 0) > 0 && globalSync.session.diff.get(sdk.directory, id) === undefined) {
            void sync.session.diff(id)
          }
          if (sync.project?.vcs === "git") reviewData.ensure("git", "warmup")
        }, sessionReviewDelayMs)
        onCleanup(() => window.clearTimeout(timer))
      },
    ),
  )

  const reviewTurnMessage = createMemo(() => {
    const id = store.reviewTurnMessageID
    if (!id) return lastUserMessage()
    return visibleUserMessages().find((message) => message.id === id) ?? lastUserMessage()
  })
  const turnDiffs = createMemo(() => list(reviewTurnMessage()?.summary?.diffs))
  const changesOptions = createMemo<ChangeMode[]>(() => {
    const list: ChangeMode[] = []
    if (sync.project?.vcs === "git") list.push("git")
    if (
      sync.project?.vcs === "git" &&
      sync.data.vcs?.branch &&
      sync.data.vcs?.default_branch &&
      sync.data.vcs.branch !== sync.data.vcs.default_branch
    ) {
      list.push("branch")
    }
    list.push("session", "turn")
    return list
  })
  const vcsMode = createMemo<VcsMode | undefined>(() => {
    if (store.changes === "git" || store.changes === "branch") return store.changes
  })
  const reviewDiffs = createMemo(() => {
    if (store.changes === "git") return reviewData.state.git.data
    if (store.changes === "branch") return reviewData.state.branch.data
    if (store.changes === "session") return diffs()
    return turnDiffs()
  })
  const reviewCount = createMemo(() => {
    if (store.changes === "git") return reviewData.state.git.data.length
    if (store.changes === "branch") return reviewData.state.branch.data.length
    if (store.changes === "session") return sessionCount()
    return turnDiffs().length
  })
  const hasReview = createMemo(() => reviewCount() > 0)
  const reviewReady = createMemo(() => {
    if (store.changes === "git") return !reviewData.state.git.initialLoading
    if (store.changes === "branch") return !reviewData.state.branch.initialLoading
    if (store.changes === "session") return !hasSessionReview() || diffsReady()
    return true
  })

  const newSessionWorktree = createMemo(() => {
    if (store.newSessionWorktree === "create") return "create"
    if (store.newSessionPicked) return store.newSessionWorktree
    const project = sync.project
    const directory = sdk.directory
    if (project && directory && directory.trim() !== "" && directory !== project.worktree) {
      return directory
    }
    return "main"
  })

  const setActiveMessage = (message: UserMessage | undefined) => {
    messageMark = scrollMark
    setStore("messageId", message?.id)
  }

  const anchor = (id: string) => `message-${id}`

  const cursor = () => {
    const root = scroller()
    if (!root) return store.messageId

    const box = root.getBoundingClientRect()
    const line = box.top + 100
    const list = [...root.querySelectorAll<HTMLElement>("[data-message-id]")]
      .map((el) => {
        const id = el.dataset.messageId
        if (!id) return

        const rect = el.getBoundingClientRect()
        return { id, top: rect.top, bottom: rect.bottom }
      })
      .filter((item): item is { id: string; top: number; bottom: number } => !!item)

    const shown = list.filter((item) => item.bottom > box.top && item.top < box.bottom)
    const hit = shown.find((item) => item.top <= line && item.bottom >= line)
    if (hit) return hit.id

    const near = [...shown].sort((a, b) => {
      const da = Math.abs(a.top - line)
      const db = Math.abs(b.top - line)
      if (da !== db) return da - db
      return a.top - b.top
    })[0]
    if (near) return near.id

    return list.filter((item) => item.top <= line).at(-1)?.id ?? list[0]?.id ?? store.messageId
  }

  function navigateMessageByOffset(offset: number) {
    const msgs = visibleUserMessages()
    if (msgs.length === 0) return

    const current = store.messageId && messageMark === scrollMark ? store.messageId : cursor()
    const base = current ? msgs.findIndex((m) => m.id === current) : msgs.length
    const currentIndex = base === -1 ? msgs.length : base
    const targetIndex = currentIndex + offset
    console.debug(
      `[session] message offset navigation: offset=${offset} current=${current || "none"} currentIndex=${currentIndex} targetIndex=${targetIndex} total=${msgs.length}`,
    )
    if (targetIndex < 0 || targetIndex > msgs.length) return

    if (targetIndex === msgs.length) {
      resumeScroll()
      return
    }

    scrollToMessage(msgs[targetIndex], "auto")
  }

  const sessionEmptyKey = createMemo(() => {
    const project = sync.project
    if (project && !project.vcs) return "session.review.noVcs"
    if (sync.data.config.snapshot === false) return "session.review.noSnapshot"
    return "session.review.empty"
  })

  function upsert(next: Project) {
    const list = globalSync.data.project
    sync.set("project", next.id)
    const idx = list.findIndex((item) => item.id === next.id)
    if (idx >= 0) {
      globalSync.set(
        "project",
        list.map((item, i) => (i === idx ? { ...item, ...next } : item)),
      )
      return
    }
    const at = list.findIndex((item) => item.id > next.id)
    if (at >= 0) {
      globalSync.set("project", [...list.slice(0, at), next, ...list.slice(at)])
      return
    }
    globalSync.set("project", [...list, next])
  }

  const gitMutation = useMutation(() => ({
    mutationFn: () => sdk.client.project.initGit(),
    onSuccess: (x) => {
      if (!x.data) return
      upsert(x.data)
    },
    onError: (err) => {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: formatServerError(err, language.t),
      })
    },
  }))

  function initGit() {
    if (gitMutation.isPending) return
    gitMutation.mutate()
  }

  let inputRef!: HTMLDivElement
  let promptDock: HTMLDivElement | undefined
  let dockHeight = 0
  const [scroller, setScroller] = createSignal<HTMLDivElement | undefined>()
  const viewportState = {
    viewport: undefined as MessageTimelineViewport | undefined,
    ownerKey: undefined as string | undefined,
    resumedKey: undefined as string | undefined,
    content: undefined as HTMLDivElement | undefined,
    initialKey: undefined as string | undefined,
    initialFrame: undefined as number | undefined,
    deadlineTimer: undefined as number | undefined,
    stableFrames: 0,
    height: undefined as number | undefined,
    contentReady: undefined as boolean | undefined,
    generation: 0,
    until: 0,
    clearDeadline() {
      if (this.deadlineTimer !== undefined) window.clearTimeout(this.deadlineTimer)
      this.deadlineTimer = undefined
    },
    cancelInitial() {
      if (this.initialFrame !== undefined) cancelAnimationFrame(this.initialFrame)
      this.initialFrame = undefined
      this.initialKey = undefined
      this.clearDeadline()
    },
  }
  // Virtualized rows can mount repeatedly; only a submitted message may consume this marker once.
  const userMessagesToAnimate = new Set<string>()
  const markUserMessageForAnimation = (messageID: string) => {
    userMessagesToAnimate.add(messageID)
  }
  const consumeUserMessageAnimation = (messageID: string) => {
    if (!userMessagesToAnimate.has(messageID)) return false
    userMessagesToAnimate.delete(messageID)
    return true
  }
  let prepareMessageNavigation = (_target: MessageNavigationTarget) => {}
  let scrollMark = 0
  let messageMark = 0
  let viewportIntent: () => MessageNavigationTarget | undefined = () => undefined
  let userInput: (input: { direction: "up" | "down" | "other"; atBottom: boolean }) => void = () => {}
  const live = () => viewportIntent()?.kind === "live"

  const markScrollGesture = (root: HTMLDivElement, input: HistoryInput) => {
    if (!root.isConnected) return
    const currentScroller = scroller()
    if (root !== currentScroller) {
      console.warn(
        `[session] scroll-root-mismatch sid=${params.id ?? "none"} registeredConnected=${String(currentScroller?.isConnected ?? false)} inputTop=${root.scrollTop} inputHeight=${root.scrollHeight} inputClient=${root.clientHeight}`,
      )
      return
    }
    const atBottom = atPhysicalBottom(root)
    const direction = input.delta === undefined ? "other" : input.delta < 0 ? "up" : input.delta > 0 ? "down" : "other"
    userInput({ direction, atBottom })
    noteHistoryInput(root, input)
  }

  // Match ScrollView and MessageTimeline: sample once, outside the wheel/scroll path.
  const lagDebug = typeof window !== "undefined" && window.localStorage.getItem("opencode.session.lag.debug") === "1"
  const lagging = () => lagDebug

  const lag = (kind: string, fields: Record<string, string | number | boolean>) => {
    if (!lagging()) return
    const line = Object.entries(fields)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(" ")
    console.debug(`[lag] ${kind} ${line}`)
  }

  const sampleDom = () => {
    const root = scroller()
    if (!root) return
    const list = viewportState.content?.querySelector<HTMLElement>('[data-slot="session-turn-list"]')
    return {
      nodes: root.querySelectorAll("*").length,
      markdown: root.querySelectorAll('[data-component="markdown"]').length,
      full: root.querySelectorAll('[data-component="markdown"][data-markdown-stage="full"]').length,
      structure: root.querySelectorAll('[data-component="markdown"][data-markdown-stage="structure"]').length,
      lite: root.querySelectorAll('[data-component="markdown"][data-markdown-stage="lite"]').length,
      katex: root.querySelectorAll(".katex,.katex-display,.katex-html,.katex-mathml").length,
      buttons: root.querySelectorAll("button,[role='button']").length,
      listHeight: list ? Math.round(list.getBoundingClientRect().height) : "none",
      scrollTop: Math.round(root.scrollTop),
      scrollHeight: Math.round(root.scrollHeight),
      clientHeight: Math.round(root.clientHeight),
    }
  }

  const watchLag = (kind: string, target: EventTarget | null) => {
    if (!lagging()) return
    const now = performance.now()
    const el = target instanceof HTMLElement ? target : undefined
    const tag = el?.tagName.toLowerCase() || "unknown"
    const cls = el?.className && typeof el.className === "string" ? el.className.slice(0, 80) : "none"
    requestAnimationFrame(() => {
      const first = performance.now()
      requestAnimationFrame(() => {
        const second = performance.now()
        const total = Math.round(second - now)
        if (total < 50) return
        const dom = sampleDom()
        lag(kind, {
          sid: params.id || "none",
          total,
          first: Math.round(first - now),
          second: Math.round(second - now),
          tag,
          cls,
          ...dom,
        })
      })
    })
  }

  const debug = (src: string, el = scroller(), extra: SessionLayoutMetrics = {}) => {
    if (!lagging()) return
    const metrics = collectSessionLayoutMetrics({
      root: el,
      content: viewportState.content,
      sessionId: params.id,
      directory: sdk.directory,
      renderedCount: visibleUserMessages().length,
      visibleCount: visibleUserMessages().length,
      currentId: store.messageId,
      seekingId:
        navigationState?.target?.kind === "message" && navigationState.phase === "seeking"
          ? navigationState.target.id
          : undefined,
      live: live(),
    })
    logSessionLayout(`page:${src}`, metrics, extra)
  }

  createEffect(
    on([() => sdk.directory, () => params.id, sessionCreating] as const, ([directory, id, provisional], previous) => {
      const run = ++refreshRun
      if (refreshFrame !== undefined) cancelAnimationFrame(refreshFrame)
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      refreshFrame = undefined
      refreshTimer = undefined
      if (!id || provisional || (previous?.[0] === directory && previous[1] === id && previous[2] && !info())) return

      const cached = untrack(() => sync.data.message[id] !== undefined)
      const sharedHistory = untrack(() => globalSync.child(directory, { bootstrap: false })[0].session_history?.[id])
      const stale = !cached
        ? false
        : (() => {
            const info = getSessionPrefetch(directory, id)
            if (!info) {
              if (!sharedHistory?.at) return false
              return Date.now() - sharedHistory.at > SESSION_PREFETCH_TTL
            }
            return Date.now() - info.at > SESSION_PREFETCH_TTL
          })()
      const todos = untrack(() => globalSync.session.todo.get(directory, id) !== undefined)
      markSessionProfile(id, "route-effect", `cached=${String(cached)} stale=${String(stale)}`)

      const initialSync = untrack(() => sync.session.sync(id))
      markSessionProfile(id, "todo-request-scheduled", `delayMs=${String(sessionTodoDelayMs)} force=${String(todos)}`)

      refreshFrame = requestAnimationFrame(() => {
        refreshFrame = undefined
        refreshTimer = window.setTimeout(() => {
          refreshTimer = undefined
          if (run !== refreshRun || params.id !== id || sdk.directory !== directory) return
          untrack(() => {
            markSessionProfile(id, "todo-request-start", `force=${String(todos)}`)
            void sync.session.todo(id, todos ? { force: true } : undefined).then(
              () => {
                if (run !== refreshRun || params.id !== id || sdk.directory !== directory) return
                markSessionProfile(id, "todo-request-end")
              },
              (error) => {
                if (run !== refreshRun || params.id !== id || sdk.directory !== directory) return
                markSessionProfile(
                  id,
                  "todo-request-error",
                  `error=${error instanceof Error ? error.message : String(error)}`,
                )
              },
            )
          })
          const refresh = () => {
            if (run !== refreshRun || params.id !== id || sdk.directory !== directory) return
            untrack(() => {
              const current = getSessionPrefetch(directory, id)
              const stillStale = shouldRefreshStaleSession({
                wasStale: stale,
                refreshedAt: current?.at,
                now: Date.now(),
                ttl: SESSION_PREFETCH_TTL,
              })
              if (stillStale) {
                markSessionProfile(id, "stale-refresh-scheduled")
                void sync.session.sync(id, { force: true })
              } else if (stale) {
                markSessionProfile(id, "stale-refresh-skipped", "reason=initial-sync")
              }
            })
          }
          void initialSync.then(refresh, refresh)
        }, sessionTodoDelayMs)
      })
    }),
  )

  // Scheduled tasks (and other external writers) don't go through optimistic UI.
  // When a run targets the open session, force a message refresh so the timeline
  // updates without leaving and re-entering the page.
  const globalSDK = useGlobalSDK()
  createEffect(() => {
    const id = params.id
    const dir = sdk.directory
    if (!id || !dir) return
    const dirKey = directoryKey(dir)
    let timer: number | undefined
    const refresh = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = undefined
        if (params.id !== id) return
        void sync.session.sync(id, { force: true })
      }, 150)
    }
    const stop = globalSDK.listenAll((e) => {
      const type = e.details.type as string
      if (type === "scheduled-task.run-updated") {
        const run = (e.details as { properties?: { sessionID?: string } }).properties
        if (run?.sessionID === id) refresh()
        return
      }
      if (directoryKey(e.name) !== dirKey) return
      if (
        type === "message.updated" ||
        type === "message.part.updated" ||
        type === "message.part.delta" ||
        type === "session.status"
      ) {
        const props = (e.details as { properties?: Record<string, unknown> }).properties ?? {}
        const info = props.info as { id?: string; sessionID?: string } | undefined
        const part = props.part as { sessionID?: string } | undefined
        const sessionID = (props.sessionID as string | undefined) ?? info?.sessionID ?? part?.sessionID
        if (sessionID !== id) return
        // Events should already apply via global-sync; if a message.updated was
        // missed (path alias / race), force a sync so the open view catches up.
        if (type === "message.updated" && info?.id) {
          const messages = untrack(() => sync.data.message[id])
          if (!messages?.some((m) => m.id === info.id)) refresh()
        }
      }
    })
    onCleanup(() => {
      stop()
      if (timer !== undefined) window.clearTimeout(timer)
    })
  })

  createEffect(() => {
    const el = views.root
    const over = (e: PointerEvent) => watchLag("hover", e.target)
    const down = (e: PointerEvent) => watchLag("down", e.target)
    const click = (e: MouseEvent) => watchLag("click", e.target)
    const wheel = (e: WheelEvent) => watchLag("wheel", e.target)
    el.addEventListener("pointerover", over, true)
    el.addEventListener("pointerdown", down, true)
    el.addEventListener("click", click, true)
    el.addEventListener("wheel", wheel, true)
    onCleanup(() => {
      el.removeEventListener("pointerover", over, true)
      el.removeEventListener("pointerdown", down, true)
      el.removeEventListener("click", click, true)
      el.removeEventListener("wheel", wheel, true)
    })
  })

  createEffect(
    on(
      () => visibleUserMessages().at(-1)?.id,
      (lastId, prevLastId) => {
        if (lastId && prevLastId && lastId > prevLastId) {
          setStore("messageId", undefined)
        }
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      sessionKey,
      () => {
        setStore("messageId", undefined)
        setStore("changes", "git")
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => sdk.directory,
      () => {
        reviewData.reset("workspace")
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [sync.data.vcs?.branch, sync.data.vcs?.default_branch] as const,
      (next, prev) => {
        if (prev === undefined || same(next, prev)) return
        reviewData.refresh(undefined, "branch")
      },
      { defer: true },
    ),
  )

  const stopVcs = sdk.event.listen((evt) => {
    if (evt.details.type !== "file.watcher.updated") return
    const props =
      typeof evt.details.properties === "object" && evt.details.properties
        ? (evt.details.properties as Record<string, unknown>)
        : undefined
    const file = typeof props?.file === "string" ? props.file : undefined
    if (!file || file.startsWith(".git/")) return
    // Events only mark the workspace dirty; the service coalesces them into a
    // single serial refresh instead of resetting the whole list per event.
    reviewData.notifyEvents()
  })
  onCleanup(stopVcs)

  createEffect(
    on(
      sessionKey,
      (key) => {
        if (!key) return
        setStore("newSessionWorktree", "main")
        setStore("newSessionPicked", false)
      },
      { defer: true },
    ),
  )

  const selectionPreview = (path: string, selection: FileSelection) => {
    const content = file.get(path)?.content?.content
    if (!content) return undefined
    return previewSelectedLines(content, { start: selection.startLine, end: selection.endLine })
  }

  const addCommentToContext = (input: {
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
    origin?: "review" | "file"
  }) => {
    const selection = selectionFromLines(input.selection)
    const preview = input.preview ?? selectionPreview(input.file, selection)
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
      { source: "review-comment" },
    )
  }

  const updateCommentInContext = (input: {
    id: string
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
  }) => {
    comments.update(input.file, input.id, input.comment)
    attachments.updateComment(input.file, input.id, {
      comment: input.comment,
      ...(input.preview ? { preview: input.preview } : {}),
    })
  }

  const removeCommentFromContext = (input: { id: string; file: string }) => {
    comments.remove(input.file, input.id)
    attachments.removeComment(input.file, input.id)
  }

  const reviewCommentActions = createMemo(() => ({
    moreLabel: language.t("common.moreOptions"),
    editLabel: language.t("common.edit"),
    deleteLabel: language.t("common.delete"),
    saveLabel: language.t("common.save"),
  }))

  const isEditableTarget = (target: EventTarget | null | undefined) => {
    if (!(target instanceof HTMLElement)) return false
    return /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName) || target.isContentEditable
  }

  const deepActiveElement = () => {
    let current: Element | null = document.activeElement
    while (current instanceof HTMLElement && current.shadowRoot?.activeElement) {
      current = current.shadowRoot.activeElement
    }
    return current instanceof HTMLElement ? current : undefined
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    const path = event.composedPath()
    const target = path.find((item): item is HTMLElement => item instanceof HTMLElement)
    const activeElement = deepActiveElement()

    const protectedTarget = path.some(
      (item) => item instanceof HTMLElement && item.closest("[data-prevent-autofocus]") !== null,
    )
    if (protectedTarget || isEditableTarget(target)) return

    if (activeElement) {
      const isProtected = activeElement.closest("[data-prevent-autofocus]")
      const isInput = isEditableTarget(activeElement)
      if (isProtected || isInput) return
    }
    if (dialog.active) return

    if (activeElement === inputRef) {
      if (event.key === "Escape") inputRef?.blur()
      return
    }

    // Prefer the open terminal over the composer when it can take focus
    if (view().terminal.opened()) {
      const id = terminal.active()
      if (id && shouldFocusTerminalOnKeyDown(event) && focusTerminalById(id)) return
    }

    // Only treat explicit scroll keys as potential "user scroll" gestures.
    if (
      !(event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) &&
      (event.key === "PageUp" || event.key === "PageDown" || event.key === "Home" || event.key === "End")
    ) {
      const root = scroller()
      const nested = target?.closest("[data-scrollable]")
      if (!root || (nested && nested !== root)) return
      markScrollGesture(root, {
        delta: event.key === "PageUp" || event.key === "Home" ? -1 : 1,
        kind: "keyboard",
      })
      return
    }

    if (event.key.length === 1 && event.key !== "Unidentified" && !(event.ctrlKey || event.metaKey)) {
      if (composer.blocked()) return
      inputRef?.focus()
    }
  }

  const mobileChanges = createMemo(() => !isDesktop() && store.mobileTab === "changes")
  const timelineTarget = createMemo(() => {
    const sessionID = params.id
    const key = timelineKey()
    if (!sessionID || !key || key !== `${params.dir}/${sessionID}`) return
    return { key, sessionID, directory: sdk.directory }
  })
  // On desktop, SessionSidePanel forces the review view whenever reviewPanel
  // is opened (regardless of activeTab), so wantsReview must track
  // desktopReviewOpen() directly; otherwise opening review while a file tab is
  // active leaves the review panel stuck on "Loading changes...".
  const wantsReview = createMemo(() =>
    isDesktop() ? desktopFileTreeOpen() || desktopReviewOpen() : store.mobileTab === "changes",
  )

  createEffect(() => {
    const list = changesOptions()
    if (list.includes(store.changes)) return
    const next = list[0]
    if (!next) return
    setStore("changes", next)
  })

  createEffect(() => {
    const mode = vcsMode()
    if (!mode) return
    if (!wantsReview()) return
    // Read the vcs capability so the effect re-runs once the project (and its
    // vcs flag) finishes loading after the panel is already open; otherwise an
    // ensure() that ran before project data arrived would never be retried.
    sync.project?.vcs
    reviewData.ensure(mode, "open")
  })

  createEffect(
    on(
      () => sync.session.status.get(params.id ?? "")?.type,
      (next, prev) => {
        const mode = vcsMode()
        if (!mode) return
        if (!wantsReview()) return
        if (next !== "idle" || prev === undefined || prev === "idle") return
        reviewData.refresh(mode, "turn-idle")
      },
      { defer: true },
    ),
  )

  const fileTreeTab = () => layout.fileTree.tab()
  const setFileTreeTab = (value: "changes" | "all") => layout.fileTree.setTab(value)

  const [tree, setTree] = createStore({
    reviewScroll: undefined as HTMLDivElement | undefined,
    pendingDiff: undefined as string | undefined,
    activeDiff: undefined as string | undefined,
  })

  createEffect(
    on(
      sessionKey,
      () => {
        setStore({ reviewTurnMessageID: undefined, mobileTab: "session" })
        setTree({
          pendingDiff: undefined,
          activeDiff: undefined,
        })
      },
      { defer: true },
    ),
  )

  const showAllFiles = () => {
    if (fileTreeTab() !== "changes") return
    setFileTreeTab("all")
  }

  const focusInput = () => {
    const input = inputRef
    if (!input) return
    requestAnimationFrame(() => {
      if (!input.isConnected) return
      if (document.activeElement?.closest('[data-prompt-kind="quick"]')) {
        console.debug("[prompt-isolation] main focus command skipped quick composer")
        return
      }
      input.focus()
      setCursorPosition(input, promptLength(prompt.current()))
    })
  }
  const appendSelectionToPromptInput = (text: string) => {
    console.debug(`[session-selection] append prompt start length=${text.length}`)
    const next = appendSelectionToPrompt(prompt.current(), text)
    prompt.set(next.prompt, next.cursor)
    requestAnimationFrame(() => {
      if (!inputRef?.isConnected) return
      inputRef.focus()
      setCursorPosition(inputRef, next.cursor)
      console.debug(`[session-selection] append prompt focused cursor=${next.cursor}`)
    })
  }
  const openChildAgent = (entry: SessionChildAgentEntry): void => {
    const dir = params.dir
    if (!dir) return
    navigate(`/${dir}/session/${entry.sessionID}`)
  }
  const openMathWorkerSession = (sessionID: string): void => {
    const dir = params.dir
    if (!dir) return
    navigate(`/${dir}/session/${sessionID}`)
  }
  const openMathWorker = (entry: SessionMathWorkerEntry): void => openMathWorkerSession(entry.sessionID)
  const openMathInitialize = () => {
    const current = local.model.current()
    const defaultModel = current ? `${current.provider.id}/${current.id}` : ""
    console.debug(`[math-initialize] open session=${params.id ?? "draft"}`)
    dialog.showForOwner(() => (
      <SessionMathInitializeDialog
        defaultModel={defaultModel}
        defaultVerifierModel={mathSwarm.workers[0]?.verifierModel ?? defaultModel}
        onConfirm={(config) => {
          const text = config.problem.trim()
          console.debug(
            `[math-initialize] confirmed project=${config.project} high=${config.highWorkers} xhigh=${config.xhighWorkers} problemLength=${text.length}`,
          )
          setMathMode({ prepared: true, initializingSessionID: undefined, initializationConfig: config })
          local.agent.lock(MATH_ORCHESTRATOR_AGENT)
          prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
          requestAnimationFrame(() => inputRef?.focus())
        }}
      />
    ))
  }
  const ensureMathWorker = async (entry: SessionMathWorkerEntry, reEnable = false) => {
    const parentSessionID = params.id
    if (!parentSessionID || mathSwarm.busy[entry.sessionID]) return
    setMathSwarm("busy", entry.sessionID, true)
    try {
      await ensureMathWorkerApi({
        sdk,
        platform,
        auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
        parentSessionID,
        workerSessionID: entry.sessionID,
        project: entry.project,
        reEnable,
      })
      await refreshMathSwarm(parentSessionID)
      showToast({
        variant: "success",
        title: language.t(reEnable ? "session.mathSwarm.reEnabled" : "session.mathSwarm.ensured"),
        description: entry.title,
      })
    } catch (error) {
      fail(error)
    } finally {
      setMathSwarm("busy", entry.sessionID, false)
    }
  }
  const updateVerifierModel = async (entry: SessionMathWorkerEntry, verifierModel: string) => {
    const parentSessionID = params.id
    if (!parentSessionID || mathSwarm.busy[entry.sessionID]) return
    setMathSwarm("busy", entry.sessionID, true)
    console.debug(
      `[math-swarm] verifier model update start parent=${parentSessionID} project=${entry.project ?? "default"} model=${verifierModel}`,
    )
    try {
      await ensureMathWorkerApi({
        sdk,
        platform,
        auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
        parentSessionID,
        workerSessionID: entry.sessionID,
        project: entry.project,
        verifierModel,
      })
      await refreshMathSwarm(parentSessionID)
      console.debug(
        `[math-swarm] verifier model update complete parent=${parentSessionID} project=${entry.project ?? "default"} model=${verifierModel}`,
      )
      showToast({
        variant: "success",
        title: language.t("session.mathSwarm.verifierModel.saved"),
        description: verifierModel,
      })
    } catch (error) {
      console.error(
        `[math-swarm] verifier model update failed parent=${parentSessionID} project=${entry.project ?? "default"} model=${verifierModel} error=${error instanceof Error ? error.message : String(error)}`,
      )
      fail(error)
      throw error
    } finally {
      setMathSwarm("busy", entry.sessionID, false)
    }
  }
  const stopMathWorker = async (entry: SessionMathWorkerEntry) => {
    const parentSessionID = params.id
    if (!parentSessionID || mathSwarm.busy[entry.sessionID]) return
    setMathSwarm("busy", entry.sessionID, true)
    console.debug(
      `[math-swarm] stop start parent=${parentSessionID} worker=${entry.sessionID} project=${entry.project ?? "default"} pid=${entry.pid ?? "unknown"} state=${entry.state}`,
    )
    try {
      const result = await stopMathWorkerApi({
        sdk,
        platform,
        auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
        parentSessionID,
        workerSessionID: entry.sessionID,
        project: entry.project,
      })
      console.debug(
        `[math-swarm] stop response worker=${entry.sessionID} pid=${result.pid ?? "unknown"} alive=${result.alive} state=${result.state} stopRequested=${result.stopRequested ?? true}`,
      )
      await refreshMathSwarm(parentSessionID)
      console.debug(`[math-swarm] stop refresh complete parent=${parentSessionID} worker=${entry.sessionID}`)
      showToast({ variant: "success", title: language.t("session.mathSwarm.stopped"), description: entry.title })
    } catch (error) {
      console.error(
        `[math-swarm] stop failed worker=${entry.sessionID} error=${error instanceof Error ? error.message : String(error)}`,
      )
      fail(error)
    } finally {
      setMathSwarm("busy", entry.sessionID, false)
    }
  }
  const stopCurrentMathWorkerOnAbort = async () => {
    const current = info()
    if (current?.agent !== "math-worker" || !current.parentID) return
    const worker = mathSwarm.workers.find((entry) => entry.sessionID === current.id)
    console.debug(
      `[math-swarm] composer stop start parent=${current.parentID} worker=${current.id} project=${worker?.project ?? "default"}`,
    )
    const result = await stopMathWorkerApi({
      sdk,
      platform,
      auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
      parentSessionID: current.parentID,
      workerSessionID: current.id,
      project: worker?.project,
    })
    console.debug(
      `[math-swarm] composer stop finish parent=${current.parentID} worker=${current.id} alive=${result.alive} state=${result.state}`,
    )
  }
  const editMathWorkerTask = async (entry: SessionMathWorkerEntry) => {
    const parentSessionID = params.id
    if (!parentSessionID || mathSwarm.busy[entry.sessionID]) return
    setMathSwarm("busy", entry.sessionID, true)
    try {
      const auth = server.currentFor(domainFromDirectory(sdk.directory))?.http
      const info = await getMathWorkerTask({
        sdk,
        platform,
        auth,
        parentSessionID,
        workerSessionID: entry.sessionID,
        project: entry.project,
      })
      dialog.show(() => (
        <SessionMathTaskDialog
          worker={entry}
          task={info.task}
          onSave={async (task) => {
            await updateMathWorkerTask({
              sdk,
              platform,
              auth,
              parentSessionID,
              workerSessionID: entry.sessionID,
              project: entry.project,
              task,
            })
            await refreshMathSwarm(parentSessionID)
            showToast({ variant: "success", title: language.t("session.mathTask.updated"), description: entry.title })
          }}
        />
      ))
    } catch (error) {
      fail(error)
    } finally {
      setMathSwarm("busy", entry.sessionID, false)
    }
  }
  function openSubagentSession(sessionID: string): void {
    const dir = params.dir
    if (!dir) return
    navigate(`/${dir}/session/${sessionID}`)
  }

  const openForkMap = () => {
    const sessionID = params.id
    if (!sessionID) return
    const directory = sdk.directory
    const activeId = railActiveMessageId()
    const current = info()
    const cached = sync.data.message[sessionID]
    const initial =
      current?.id === sessionID && cached?.length
        ? timelineBranch(
            current,
            sortMessages(cached),
            (id) => sync.data.part[id],
            historyLoading() ? undefined : sync.data.session_history?.[sessionID],
          )
        : undefined
    console.debug(`[fork-map] open owner-bound session=${sessionID}`)
    dialog.showForOwner(() => (
      <ForkMap
        panel={views.panel}
        directory={directory}
        sessionID={sessionID}
        activeId={activeId}
        initial={initial}
      />
    ))
  }

  useSessionCommands({
    navigateMessageByOffset,
    setActiveMessage,
    focusInput,
    explicitMessages: messages,
    visibleUserMessages,
    review: isDesktop,
    openForkMap,
  })

  const openReviewFile = createOpenReviewFile({
    showAllFiles,
    openPanel: () => {
      if (!view().filePreview.opened()) view().filePreview.open()
    },
    tabForPath: file.tab,
    openTab: tabs().open,
    setActive: tabs().setActive,
    loadFile: file.preparePreview,
  })

  let fileLinkRequest = 0
  onCleanup(() => fileLinkRequest++)
  const openFileLinkPreview = (raw: string, path: string, line?: number, endLine?: number, heading?: string) => {
    const request = ++fileLinkRequest
    const session = params.id
    const directory = sdk.directory
    const tab = file.tab(path)
    console.debug(
      `[file-link] preview start session=${session ?? "none"} root=${directory} raw=${raw} path=${path} line=${line ?? "none"} endLine=${endLine ?? "none"} heading=${heading ?? "none"} tab=${tab}`,
    )
    tabs().open(tab)
    void file.preparePreview(path).then(() => {
      const state = file.get(path)
      console.debug(
        `[file-link] load session=${params.id ?? "none"} root=${sdk.directory} path=${path} loaded=${String(!!state?.loaded)} error=${state?.error ?? "none"}`,
      )
      if (!heading || line || request !== fileLinkRequest || session !== params.id || directory !== sdk.directory) return
      if (tabs().active() !== tab || state?.content?.type !== "text") return
      const target = markdownHeadingLine(state.content.content, heading)
      console.debug(`[file-link] heading resolved session=${session ?? "none"} path=${path} heading=${heading} line=${target ?? "none"}`)
      if (target !== undefined) file.requestSelection(path, { start: target, end: target })
    })
    if (line && line > 0) {
      // requestSelection bumps the file's selectionSeq even when the range is
      // unchanged, so repeating a click re-triggers the pending selection jump
      // in the preview (see file-tabs scroll arbitration).
      const range = { start: line, end: endLine && endLine >= line ? endLine : line }
      file.requestSelection(path, range)
    }
    if (!view().filePreview.opened()) view().filePreview.open()
    tabs().setActive(tab)
    console.debug(`[file-link] opened session=${params.id ?? "none"} root=${sdk.directory} path=${path} tab=${tab}`)
  }

  onMount(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<PresentationSourceRequest>).detail
      if (!detail || detail.sessionID !== params.id || typeof detail.path !== "string") return
      const normalized = file.normalize(detail.path)
      if (!normalized || /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(normalized)) {
        console.warn(`[presentation] source unavailable session=${detail.sessionID} reason=outside-workspace`)
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: language.t("session.presentation.sourceOutsideWorkspace"),
        })
        return
      }
      console.debug(`[presentation] source open session=${detail.sessionID} file=${normalized}`)
      openFileLinkPreview(detail.path, normalized)
    }
    window.addEventListener(PRESENTATION_SOURCE_EVENT, open)
    onCleanup(() => window.removeEventListener(PRESENTATION_SOURCE_EVENT, open))
  })

  const fileLinkFromTarget = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return
    const link = target.closest("a[data-file-link]")
    if (!(link instanceof HTMLAnchorElement)) return

    const raw = link.dataset.path ?? ""
    // Links inside a file preview resolve against the previewed file's directory.
    const base = link.closest("[data-file-link-base]")?.getAttribute("data-file-link-base") || undefined
    const resolved = resolveFileLinkPath(raw, base, sdk.pathContext.platform === "win32")
    if (base) {
      console.debug(
        `[file-link] resolve session=${params.id ?? "none"} base=${base} raw=${raw} resolved=${resolved ?? "outside-workspace"}`,
      )
    }
    if (resolved === undefined) return { link, raw, outside: true as const }
    const path = file.normalize(resolved)
    const parsedLine = Number.parseInt(link.dataset.line ?? "", 10)
    const line = Number.isFinite(parsedLine) && parsedLine > 0 ? parsedLine : undefined
    const parsedEndLine = Number.parseInt(link.dataset.endLine ?? "", 10)
    const endLine = Number.isFinite(parsedEndLine) && parsedEndLine > 0 ? parsedEndLine : undefined
    if (!path) return
    return { link, raw, path, line, endLine, heading: link.dataset.heading }
  }

  const handleFileLinkHover = (event: MouseEvent) => {
    const entry = fileLinkFromTarget(event.target)
    if (!entry || "outside" in entry) return
    const absolute = absoluteFileLinkPath(sdk.directory, entry.path, sdk.pathContext.platform === "win32")
    if (entry.link.title === absolute) return
    entry.link.title = absolute
    console.debug(
      `[file-link] tooltip session=${params.id ?? "none"} root=${sdk.directory} raw=${entry.raw} absolute=${absolute}`,
    )
  }

  const handleFileLinkContextMenu = (event: MouseEvent) => {
    const entry = fileLinkFromTarget(event.target)
    if (!entry || "outside" in entry) {
      if (store.fileLinkMenu.open) setStore("fileLinkMenu", "open", false)
      return
    }
    event.preventDefault()
    event.stopPropagation()
    const absolute = absoluteFileLinkPath(sdk.directory, entry.path, sdk.pathContext.platform === "win32")
    entry.link.title = absolute
    setStore("fileLinkMenu", {
      open: true,
      raw: entry.raw,
      path: entry.path,
      line: entry.line,
      endLine: entry.endLine,
      heading: entry.heading,
      x: event.clientX,
      y: event.clientY,
    })
    console.debug(
      `[file-link] context-menu session=${params.id ?? "none"} root=${sdk.directory} raw=${entry.raw} path=${entry.path} x=${event.clientX} y=${event.clientY}`,
    )
  }

  const fileLinkMenuAbsolutePath = () =>
    absoluteFileLinkPath(sdk.directory, store.fileLinkMenu.path, sdk.pathContext.platform === "win32")

  const copyFileLinkPath = () => {
    const target = fileLinkMenuAbsolutePath()
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    if (!target || !clipboard?.writeText) return
    console.debug(`[file-link] context copy start session=${params.id ?? "none"} target=${target}`)
    void clipboard.writeText(target).then(
      () => console.debug(`[file-link] context copy done session=${params.id ?? "none"} target=${target}`),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        console.warn(`[file-link] context copy failed session=${params.id ?? "none"} target=${target} err=${message}`)
        showToast({ variant: "error", title: language.t("common.requestFailed"), description: message })
      },
    )
  }

  const revealFileLocation = (path: string) => {
    if (platform.platform !== "desktop" || !server.isLocal() || (!platform.openInFinder && !platform.openPath)) {
      console.warn(
        `[file-link] reveal unavailable session=${params.id ?? "none"} platform=${platform.platform} local=${String(server.isLocal())}`,
      )
      return
    }
    const windows = sdk.pathContext.platform === "win32"
    const target = absoluteFileLinkPath(sdk.directory, path, windows)
    console.debug(`[file-link] reveal session=${params.id ?? "none"} target=${target}`)
    void Promise.resolve()
      .then(() => (platform.openInFinder ? platform.openInFinder(target) : platform.openPath?.(parentDirectory(target, windows))))
      .then(() => console.debug(`[file-link] revealed session=${params.id ?? "none"} target=${target}`))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        console.warn(`[file-link] reveal failed session=${params.id ?? "none"} target=${target} err=${message}`)
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: message,
        })
      })
  }

  const handleFileLinkClick = (event: MouseEvent) => {
    const entry = fileLinkFromTarget(event.target)
    if (!entry) return

    event.preventDefault()
    if ("outside" in entry) {
      console.warn(`[file-link] click blocked session=${params.id ?? "none"} raw=${entry.raw} reason=outside-workspace`)
      return
    }
    const mod = event.metaKey ? "cmd" : event.ctrlKey ? "ctrl" : "none"
    console.debug(
      `[file-link] click session=${params.id ?? "none"} root=${sdk.directory} raw=${entry.raw} path=${entry.path} line=${entry.line ?? "none"} mod=${mod}`,
    )

    if (event.metaKey || event.ctrlKey) {
      // Cmd+click / Ctrl+click: open the file's folder in the OS file manager.
      revealFileLocation(entry.path)
      return
    }
    openFileLinkPreview(entry.raw, entry.path, entry.line, entry.endLine, entry.heading)
  }

  const changesTitle = () => {
    if (!canReview()) {
      return null
    }

    const label = (option: ChangeMode) => {
      if (option === "git") return language.t("ui.sessionReview.title.git")
      if (option === "branch") return language.t("ui.sessionReview.title.branch")
      if (option === "session") return language.t("ui.sessionReview.title")
      return language.t("ui.sessionReview.title.lastTurn")
    }

    const select = (option: ChangeMode | undefined) => {
      if (!option) return
      setStore("changes", option)
    }

    return (
      <Select
        options={changesOptions()}
        current={store.changes}
        label={label}
        onSelect={select}
        variant="ghost"
        size="small"
        valueClass="text-14-medium"
      />
    )
  }

  const empty = (text: string) => (
    <div class="h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6">
      <div class="text-14-regular text-text-weak max-w-56">{text}</div>
    </div>
  )

  const reviewEmptyText = createMemo(() => {
    if (store.changes === "git") return language.t("session.review.noUncommittedChanges")
    if (store.changes === "branch") return language.t("session.review.noBranchChanges")
    if (store.changes === "turn") return language.t("session.review.noChanges")
    return language.t(sessionEmptyKey())
  })

  const reviewEmpty = (input: { loadingClass: string; emptyClass: string }) => {
    if (store.changes === "git" || store.changes === "branch") {
      if (!reviewReady()) return <div class={input.loadingClass}>{language.t("session.review.loadingChanges")}</div>
      return empty(reviewEmptyText())
    }

    if (store.changes === "turn") {
      return empty(reviewEmptyText())
    }

    if (hasSessionReview() && !diffsReady()) {
      return <div class={input.loadingClass}>{language.t("session.review.loadingChanges")}</div>
    }

    if (sessionEmptyKey() === "session.review.noVcs") {
      return (
        <div class={input.emptyClass}>
          <div class="flex flex-col gap-3">
            <div class="text-14-medium text-text-strong">{language.t("session.review.noVcs.createGit.title")}</div>
            <div class="text-14-regular text-text-base max-w-md" style={{ "line-height": "var(--line-height-normal)" }}>
              {language.t("session.review.noVcs.createGit.description")}
            </div>
          </div>
          <Button size="large" disabled={gitMutation.isPending} onClick={initGit}>
            {gitMutation.isPending
              ? language.t("session.review.noVcs.createGit.actionLoading")
              : language.t("session.review.noVcs.createGit.action")}
          </Button>
        </div>
      )
    }

    return (
      <div class={input.emptyClass}>
        <div class="text-14-regular text-text-weak max-w-56">{reviewEmptyText()}</div>
      </div>
    )
  }

  const reviewContent = (input: {
    diffStyle: DiffStyle
    onDiffStyleChange?: (style: DiffStyle) => void
    classes?: SessionReviewTabProps["classes"]
    loadingClass: string
    emptyClass: string
  }) => (
    <Show when={true}>
      <SessionReviewTab
        title={changesTitle()}
        empty={reviewEmpty(input)}
        diffs={reviewDiffs}
        view={view}
        diffStyle={input.diffStyle}
        onDiffStyleChange={input.onDiffStyleChange}
        onScrollRef={(el) => {
          setTree("reviewScroll", el)
          onCleanup(() => setTree("reviewScroll", (current) => (current === el ? undefined : current)))
        }}
        focusedFile={tree.activeDiff}
        onLineComment={(comment) => addCommentToContext({ ...comment, origin: "review" })}
        onLineCommentUpdate={updateCommentInContext}
        onLineCommentDelete={removeCommentFromContext}
        lineCommentActions={reviewCommentActions()}
        comments={comments.all()}
        focusedComment={comments.focus()}
        onFocusedCommentChange={comments.setFocus}
        onViewFile={openReviewFile}
        classes={input.classes}
      />
    </Show>
  )

  const reviewPanel = () => (
    <div class="flex flex-col h-full overflow-hidden bg-background-stronger contain-strict">
      <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
        {reviewContent({
          diffStyle: layout.review.diffStyle(),
          onDiffStyleChange: layout.review.setDiffStyle,
          loadingClass: "px-6 py-4 text-text-weak",
          emptyClass: "h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6",
        })}
      </div>
    </div>
  )

  createEffect(
    on(
      activeFileTab,
      (active) => {
        if (!active) return
        if (fileTreeTab() !== "changes") return
        showAllFiles()
      },
      { defer: true },
    ),
  )

  const reviewDiffId = (path: string) => {
    const sum = checksum(path)
    if (!sum) return
    return `session-review-diff-${sum}`
  }

  const reviewDiffTop = (root: HTMLDivElement, path: string) => {
    const id = reviewDiffId(path)
    if (!id) return

    const el = document.getElementById(id)
    if (!(el instanceof HTMLElement)) return
    if (!root.contains(el)) return

    const a = el.getBoundingClientRect()
    const b = root.getBoundingClientRect()
    return a.top - b.top + root.scrollTop
  }

  const focusReviewDiff = (path: string) => {
    openReviewPanel()
    view().review.openPath(path)
    setTree({ activeDiff: path, pendingDiff: path })
  }

  const openTurnReview = (input: { userMessageID: string; file?: string }) => {
    const target = visibleUserMessages().find((message) => message.id === input.userMessageID)
    console.debug(
      `[turn-review] open session=${params.id ?? "none"} turn=${input.userMessageID} file=${input.file ?? "all"} desktop=${String(isDesktop())} found=${String(!!target)} diffs=${String(target?.summary?.diffs?.length ?? 0)}`,
    )
    batch(() => {
      setStore("changes", "turn")
      setStore("reviewTurnMessageID", input.userMessageID)
      if (!isDesktop()) setStore("mobileTab", "changes")
      view().review.setOpen(input.file ? [input.file] : [])
      setTree({ activeDiff: input.file, pendingDiff: input.file })
    })
    if (isDesktop()) openReviewPanel()
    console.debug(
      `[turn-review] queued session=${params.id ?? "none"} turn=${input.userMessageID} file=${input.file ?? "all"} open=${input.file ? "exclusive" : "collapsed"} mode=${store.changes} selected=${store.reviewTurnMessageID ?? "none"} reviewDiffs=${String(turnDiffs().length)}`,
    )
  }

  const openTurnReviewDiff = (input: { userMessageID: string; file: string; event: MouseEvent }) => {
    const mod = input.event.metaKey ? "cmd" : input.event.ctrlKey ? "ctrl" : "none"
    console.debug(
      `[turn-review] card click session=${params.id ?? "none"} turn=${input.userMessageID} file=${input.file} mod=${mod}`,
    )
    if (input.event.metaKey || input.event.ctrlKey) {
      input.event.preventDefault()
      input.event.stopPropagation()
      revealFileLocation(file.normalize(input.file))
      return
    }
    openTurnReview(input)
  }
  const openTurnReviewAll = (userMessageID: string) => openTurnReview({ userMessageID })

  // Diff-card context menu: preview the real file (not the diff), reveal it in
  // the OS file manager, or copy its absolute path.
  const previewTurnDiffFile = (path: string) => {
    console.debug(`[turn-review] card preview file session=${params.id ?? "none"} file=${path}`)
    openFileLinkPreview(path, file.normalize(path))
  }

  const revealTurnDiffFile = (path: string) => {
    console.debug(`[turn-review] card reveal file session=${params.id ?? "none"} file=${path}`)
    revealFileLocation(file.normalize(path))
  }

  const copyTurnDiffFilePath = (path: string) => {
    const target = absoluteFileLinkPath(sdk.directory, file.normalize(path), sdk.pathContext.platform === "win32")
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    console.debug(`[turn-review] card copy path session=${params.id ?? "none"} file=${path} target=${target}`)
    if (!clipboard?.writeText) {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: "Clipboard unavailable",
      })
      return
    }
    void clipboard.writeText(target).then(
      () => {
        console.debug(`[turn-review] card copy done session=${params.id ?? "none"} target=${target}`)
        showToast({
          variant: "success",
          icon: "circle-check",
          title: language.t("session.selection.copied"),
          description: target,
        })
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        console.warn(`[turn-review] card copy failed session=${params.id ?? "none"} target=${target} err=${message}`)
        showToast({ variant: "error", title: language.t("common.requestFailed"), description: message })
      },
    )
  }

  const canRevealTurnDiffFile = () =>
    platform.platform === "desktop" && server.isLocal() === true && !!platform.openInFinder

  createEffect(() => {
    const pending = tree.pendingDiff
    const root = tree.reviewScroll
    if (!pending || !root || !reviewReady()) return

    let count = 0
    const attempt = () => {
      if (count++ > 60) {
        console.debug("[turn-review] scroll target unavailable after layout retries")
        setTree("pendingDiff", undefined)
        return
      }
      const top = reviewDiffTop(root, pending)
      if (top !== undefined) {
        view().setScroll("review", { x: root.scrollLeft, y: top })
        root.scrollTo({ top, behavior: "auto" })
        if (Math.abs(root.scrollTop - top) <= 1) {
          setTree("pendingDiff", undefined)
          return
        }
      }
      frame = requestAnimationFrame(attempt)
    }
    let frame = requestAnimationFrame(attempt)
    onCleanup(() => cancelAnimationFrame(frame))
  })

  createEffect(() => {
    const id = params.id
    if (!id) return

    if (!info() || sessionCreating() || !wantsReview()) return
    if (globalSync.session.diff.get(sdk.directory, id) !== undefined) return
    if (sync.status === "loading") return

    void sync.session.diff(id)
  })

  createEffect(
    on(
      () => [sessionKey(), wantsReview()] as const,
      ([key, wants]) => {
        if (diffFrame !== undefined) cancelAnimationFrame(diffFrame)
        if (diffTimer !== undefined) window.clearTimeout(diffTimer)
        diffFrame = undefined
        diffTimer = undefined
        if (!wants) return

        const id = params.id
        if (!id) return
        if (!untrack(() => globalSync.session.diff.get(sdk.directory, id) !== undefined)) return
        const loadedAt = untrack(() => globalSync.session.diff.loadedAt(sdk.directory, id))
        if (loadedAt !== undefined && Date.now() - loadedAt < reviewDiffFreshMs) return

        diffFrame = requestAnimationFrame(() => {
          diffFrame = undefined
          diffTimer = window.setTimeout(() => {
            diffTimer = undefined
            if (sessionKey() !== key) return
            void sync.session.diff(id, { force: true })
          }, 0)
        })
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    const dir = sdk.directory
    const visible = isDesktop() && layout.fileTree.opened()
    if (!visible) return
    const releaseDemand = file.tree.acquireDemand()
    onCleanup(releaseDemand)
    if (sync.status === "loading") return

    fileTreeTab()
    void untrack(() => file.tree.list(""))
  })

  createEffect(
    on(
      () => sdk.directory,
      () => {
        const tab = activeFileTab()
        if (!tab) return
        const path = file.pathFromTab(tab)
        if (!path) return
        void file.preparePreview(path, { force: true })
      },
      { defer: true },
    ),
  )

  const running = () => {
    const id = params.id
    if (!id) return false
    return working(sync.session.status.get(id), sync.data.message[id])
  }
  let scrollStateFrame: number | undefined
  let scrollStateTarget: HTMLDivElement | undefined
  let scrollStateGeometry: { scrollTop: number; scrollHeight: number; clientHeight: number } | undefined
  let contentResizeFrame: number | undefined
  let contentResizeTarget: HTMLDivElement | undefined
  let fillFrame: number | undefined
  const viewportWantsBottom = () => {
    const intent = viewportIntent()
    return !intent || intent.kind === "live"
  }
  const settling = () => !!viewportState.initialKey && performance.now() < viewportState.until && viewportWantsBottom()

  const armInitialScrollDeadline = (key: string) => {
    viewportState.clearDeadline()
    viewportState.contentReady = undefined
    viewportState.generation = sessionRenderState().generation
    const generation = viewportState.generation
    const deadlineMs = sessionRenderState().hasContent ? contentSettleMs : settleMs
    viewportState.until = performance.now() + deadlineMs
    viewportState.deadlineTimer = window.setTimeout(() => {
      if (viewportState.generation !== generation) return
      viewportState.deadlineTimer = undefined
      if (viewportState.initialKey !== key || sessionKey() !== key) return
      const id = params.id
      if (!id) return
      markSessionProfile(id, "initial-scroll-deadline", "source=wall-clock")
      // The wall-clock deadline prevents a broken renderer trapping the UI. Keep the
      // settling loop alive so late row measurements can still pin the
      // viewport to the bottom until it stabilizes or reaches `until`.
      dispatchSessionRender({ type: "deadline", sessionID: id, generation }, "initial-scroll")
    }, deadlineMs)
  }

  const settle = (key: string, generation: number) => {
    if (viewportState.generation !== generation) return
    if (sessionRenderState().generation !== generation) {
      console.debug(`[session] settle-stale key=${key} generation=${generation}`)
      viewportState.initialFrame = undefined
      if (viewportState.initialKey === key) viewportState.initialKey = undefined
      viewportState.clearDeadline()
      return
    }
    viewportState.initialFrame = undefined
    if (viewportState.initialKey !== key) return
    if (sessionKey() !== key) {
      viewportState.initialKey = undefined
      viewportState.clearDeadline()
      return
    }
    const root = scroller()
    if (!root || viewportState.ownerKey !== key) {
      viewportState.initialKey = undefined
      viewportState.clearDeadline()
      return
    }

    scheduleScrollState(root)

    const height = root.scrollHeight
    const gapAfter = Math.round(root.scrollHeight - root.clientHeight - root.scrollTop)
    const contentReady = initialTimelineLayoutReady(root)
    if (contentReady !== viewportState.contentReady) {
      viewportState.contentReady = contentReady
      const id = params.id
      if (id)
        markSessionProfile(id, "initial-layout-ready", `ready=${String(contentReady)} height=${height} gap=${gapAfter}`)
    }
    const positioned = viewportWantsBottom()
      ? Math.abs(gapAfter) <= 1
      : !["waiting", "loading", "seeking"].includes(navigationState.phase)
    if (contentReady && positioned && height === viewportState.height) {
      viewportState.stableFrames += 1
    } else {
      viewportState.stableFrames = 0
    }
    viewportState.height = height

    if (
      shouldFinishInitialScroll({
        stableFrames: viewportState.stableFrames,
        now: performance.now(),
        deadline: viewportState.until,
        contentReady,
      })
    ) {
      viewportState.initialKey = undefined
      viewportState.clearDeadline()
      const id = params.id
      if (id) {
        markSessionProfile(
          id,
          "initial-scroll-settled",
          `frames=${String(viewportState.stableFrames)} gap=${String(gapAfter)} height=${String(height)}`,
        )
        dispatchSessionRender({ type: "settled", sessionID: id, generation }, "initial-scroll")
      }
      return
    }

    viewportState.initialFrame = requestAnimationFrame(() => settle(key, generation))
  }

  const reconcileContentResize = (root: HTMLDivElement) => {
    if (!root.isConnected || root !== scroller()) return
    debug("content-resize:before", root)
    debug("content-resize:after", root)
    scheduleScrollState(root)
  }

  createResizeObserver(
    () => viewportState.content,
    () => {
      const root = scroller()
      if (!root) return
      contentResizeTarget = root
      if (contentResizeFrame !== undefined) return
      contentResizeFrame = requestAnimationFrame(() => {
        contentResizeFrame = undefined
        const target = contentResizeTarget
        contentResizeTarget = undefined
        if (target) reconcileContentResize(target)
      })
    },
  )

  const updateScrollState = (
    el: HTMLDivElement,
    geometry?: { scrollTop: number; scrollHeight: number; clientHeight: number },
    _userDelta?: number,
  ) => {
    if (el !== scroller() || viewportState.ownerKey !== sessionKey() || !el.isConnected) return
    const clientHeight = geometry?.clientHeight ?? el.clientHeight
    const scrollHeight = geometry?.scrollHeight ?? el.scrollHeight
    if (clientHeight <= 0 || scrollHeight <= 0) return
    debug("state:before", el)
    const max = scrollHeight - clientHeight
    const top = geometry?.scrollTop ?? el.scrollTop
    const id = params.id
    if (id && navigationState.sessionKey === sessionKey()) {
      views.remember(id, live() ? undefined : { top, anchor: viewportState.viewport?.capture(top) })
    }
    const overflow = max > 1
    const gap = max - top
    const bottom = !overflow || gap <= scrollBottomThreshold

    if (ui.scroll.overflow === overflow && ui.scroll.bottom === bottom) {
      debug("state:same", el, { nextOverflow: overflow, nextBottom: bottom })
      return
    }
    setUi("scroll", { overflow, bottom })
    console.debug(
      `[session] scroll-state update sid=${params.id ?? "none"} overflow=${String(overflow)} bottom=${String(bottom)} gap=${String(Math.round(gap))} following=${String(viewportIntent()?.kind === "live")}`,
    )
    debug("state:update", el, { nextOverflow: overflow, nextBottom: bottom })
  }

  const scheduleScrollState = (
    el: HTMLDivElement,
    geometry?: { scrollTop: number; scrollHeight: number; clientHeight: number },
  ) => {
    if (el !== scroller()) return
    scrollStateTarget = el
    scrollStateGeometry = geometry
    if (scrollStateFrame !== undefined) return

    scrollStateFrame = requestAnimationFrame(() => {
      scrollStateFrame = undefined

      const target = scrollStateTarget
      const geometry = scrollStateGeometry
      scrollStateTarget = undefined
      scrollStateGeometry = undefined
      if (!target) return

      updateScrollState(target, geometry)
    })
  }

  const fill = () => {
    if (fillFrame !== undefined) return

    fillFrame = requestAnimationFrame(() => {
      fillFrame = undefined

      if (!params.id || !messagesReady()) return
      if (viewportIntent()?.kind !== "live" || historyLoading()) return

      const el = scroller()
      if (!el) return
      if (el.clientHeight <= 0 || el.scrollHeight <= 0) return
      if (el.scrollHeight > el.clientHeight + 1) return
      if (!historyMore()) return

      console.debug(
        `[session] fill-trigger sid=${params.id} scrollHeight=${String(Math.round(el.scrollHeight))} clientHeight=${String(Math.round(el.clientHeight))} loaded=${String(messages().length)} visible=${String(visibleUserMessages().length)}`,
      )
      void loadEarlier()
    })
  }

  const resumeScroll = () => {
    setStore("messageId", undefined)
    resumeLive()
    console.debug(`[session] resume-scroll following=${String(viewportIntent()?.kind === "live")}`)
  }

  const resumeScrollIfFollowing = (source: string) => {
    const intent = viewportIntent()?.kind ?? "none"
    if (intent !== "live") {
      console.debug(`[session] keep-viewport-on-action source=${source} intent=${intent}`)
      return
    }
    console.debug(`[session] resume-scroll-on-action source=${source} intent=${intent}`)
    resumeScroll()
  }

  // "Send and keep view" is an explicit reading intent, independent of overflow.
  const holdViewportForSend = (source: string) => {
    console.debug(`[session] hold-viewport source=${source} following=${String(viewportIntent()?.kind === "live")}`)
    keepView()
  }

  // When the user returns to the bottom, treat the active message as "latest".
  createEffect(
    on(
      () => [sessionKey(), messagesReady(), !!scroller()] as const,
      ([key, ready, mounted]) => {
        if (!ready) return
        if (!mounted || viewportState.ownerKey !== key) return
        if (viewportState.resumedKey === key) return
        if (viewportState.initialKey === key) return
        viewportState.initialKey = key
        viewportState.stableFrames = 0
        viewportState.height = undefined
        armInitialScrollDeadline(key)
        const generation = viewportState.generation
        const id = params.id
        if (id) markSessionProfile(id, "messages-ready")
        if (viewportState.initialFrame !== undefined) cancelAnimationFrame(viewportState.initialFrame)

        // Keep cold content covered until async Markdown and virtual measurements settle.
        viewportState.initialFrame = requestAnimationFrame(() => {
          if (viewportState.initialKey !== key || viewportState.generation !== generation) return
          viewportState.initialFrame = requestAnimationFrame(() => {
            viewportState.initialFrame = undefined
            if (viewportState.initialKey !== key || viewportState.generation !== generation) return
            if (sessionKey() !== key) {
              viewportState.initialKey = undefined
              viewportState.clearDeadline()
              return
            }
            if (!viewportWantsBottom()) {
              console.debug(`[session] initial bottom skipped: key=${key} intent=${viewportIntent()?.kind ?? "none"}`)
              viewportState.initialFrame = requestAnimationFrame(() => settle(key, generation))
              return
            }
            const el = scroller()
            if (!el || viewportState.ownerKey !== key) {
              viewportState.initialKey = undefined
              viewportState.clearDeadline()
              return
            }
            debug("initial:before", el, { key })
            setStore("messageId", undefined)
            scheduleScrollState(el)
            debug("initial:after", el, { key })
            viewportState.initialFrame = requestAnimationFrame(() => settle(key, generation))
          })
        })
      },
      { defer: true },
    ),
  )

  const bindViewport = (viewport: MessageTimelineViewport, { resumed }: { resumed: boolean }) => {
    const el = viewport.root
    const key = sessionKey()
    const id = params.id
    if (viewport.sessionKey !== key) {
      console.debug(`[session] scroll-root-reject owner=${viewport.sessionKey} current=${key}`)
      return () => {}
    }
    const prevScroller = scroller()
    console.debug(
      `[session] scroll-root-bind sid=${params.id ?? "none"} previousConnected=${String(prevScroller?.isConnected ?? false)} nextConnected=${String(el.isConnected)} same=${String(prevScroller === el)}`,
    )
    if (!el.isConnected) return () => {}
    if (id && !resumed)
      dispatchSessionRender(
        { type: "viewport-bound", sessionID: id, optimistic: optimisticSessionEntry() },
        "viewport-remount",
      )
    viewportState.ownerKey = key
    viewportState.viewport = viewport
    viewportState.resumedKey = resumed && id ? key : undefined
    viewportState.content = viewport.content
    prepareMessageNavigation = viewport.prepareNavigation
    setScroller(el)
    const saved = id && views.position(id)
    if (saved && restoreViewport(key, "reading")) {
      viewport.restore(saved)
      console.debug(`[session] viewport-reading-restore key=${key} top=${Math.round(saved.top)} resumed=${resumed}`)
    }
    if (resumed && id) {
      viewportState.cancelInitial()
      viewportState.until = 0
      // Restore intent now. The timeline applies the offset after measurement.
      const kind = saved ? "reading" : "live"
      if (!saved) restoreViewport(key, kind)
      dispatchSessionRender({ type: "keepalive-resume", sessionID: id, sessionKey: key })
      markSessionProfile(id, "keepalive-resume", `intent=${kind}`)
      console.debug(`[timeline-keepalive] resume key=${key} intent=${kind}`)
    }
    debug("scroll-ref", el)
    if (historyMore()) fill()

    if (key && messagesReady() && !resumed) {
      viewportState.initialKey = key
      viewportState.stableFrames = 0
      viewportState.height = undefined
      armInitialScrollDeadline(key)
      const generation = viewportState.generation
      if (viewportState.initialFrame !== undefined) cancelAnimationFrame(viewportState.initialFrame)
      viewportState.initialFrame = requestAnimationFrame(() => settle(key, generation))
    }
    return () => {
      const current = scroller() === el
      console.debug(`[session] scroll-root-release sid=${params.id ?? "none"} current=${String(current)}`)
      if (!current) return
      if (scrollStateFrame !== undefined) cancelAnimationFrame(scrollStateFrame)
      scrollStateFrame = undefined
      scrollStateTarget = undefined
      scrollStateGeometry = undefined
      if (contentResizeFrame !== undefined) cancelAnimationFrame(contentResizeFrame)
      contentResizeFrame = undefined
      contentResizeTarget = undefined
      viewportState.cancelInitial()
      viewportState.resumedKey = undefined
      viewportState.ownerKey = undefined
      viewportState.viewport = undefined
      viewportState.content = undefined
      setScroller(undefined)
      prepareMessageNavigation = () => {}
    }
  }

  const markUserScroll = () => {
    scrollMark += 1
    debug("user-scroll", scroller(), { mark: scrollMark })
  }

  const historyEdgePx = 200
  // Reactive so navigation-driven loaders (pending message jump) observe the full
  // loadEarlier window — the underlying fetch flag clears at commit, before the
  // anchor restore/finally finishes, and a non-reactive flag would silently
  // swallow the retry that keeps the jump alive.
  const [historyInFlight, setHistoryInFlight] = createSignal(false)
  let historyRequestSequence = 0
  let activeHistoryRequest: number | undefined
  const historyCursor = () => {
    const id = params.id
    if (!id || !historyMore()) return null
    return `${messages()[0]?.id ?? "empty"}:${sync.session.history.limit(id) ?? 0}`
  }
  const historyEdge = createHistoryEdgeController({
    topThreshold: historyEdgePx,
    debug: (stage, details) => {
      // Keep load decisions in normal logs without sending every wheel tick to Electron.
      if (!lagDebug && (stage === "user-input" || stage.startsWith("position-"))) return
      console.debug(
        `[history-edge] sid=${params.id ?? "none"} stage=${stage} ${Object.entries(details)
          .map(([key, value]) => `${key}=${String(value).replaceAll("\u0000", ":")}`)
          .join(" ")}`,
      )
    },
  })
  const prepareHistoryNavigation = () => historyEdge.reset({ navigation: true, cursor: historyCursor() })
  const noteHistoryInput = (root: HTMLDivElement, input: HistoryInput) => {
    const decision = historyEdge.noteUserInput({ ...input, top: input.top ?? root.scrollTop, cursor: historyCursor() })
    if (decision.shouldRequest && !historyInFlight() && !historyLoading() && historyMore()) {
      void loadEarlier().catch(fail)
    }
  }

  createEffect(
    on(sessionKey, () => {
      activeHistoryRequest = undefined
      setHistoryInFlight(false)
      historyEdge.reset({ cursor: historyCursor() })
    }),
  )

  const loadEarlier = async () => {
    const id = params.id
    if (!id) return
    if (historyInFlight() || !historyMore() || historyLoading()) {
      console.debug(
        `[session] history-skip sid=${id} inFlight=${String(historyInFlight())} more=${String(historyMore())} loading=${String(historyLoading())}`,
      )
      return
    }

    const key = sessionKey()
    const request = ++historyRequestSequence
    activeHistoryRequest = request
    const current = () => sessionKey() === key && activeHistoryRequest === request
    setHistoryInFlight(true)
    historyEdge.beginLoad()
    console.debug(
      `[session] history-start sid=${id} loaded=${String(messages().length)} visible=${String(visibleUserMessages().length)} more=${String(historyMore())}`,
    )
    const visibleBefore = visibleUserMessages().length
    try {
      while (true) {
        const loaded = messages().length
        await sync.session.history.loadMore(id)
        if (!current()) {
          console.debug(`[session] history-superseded sid=${id} request=${request} key=${key}`)
          return
        }
        const nextLoaded = messages().length
        const visibleAfter = visibleUserMessages().length
        const result = historyPageResult({
          loaded,
          nextLoaded,
          visibleBefore,
          visibleAfter,
          more: historyMore(),
        })
        console.debug(
          `[session] history-page sid=${id} loaded=${String(loaded)} nextLoaded=${String(nextLoaded)} visible=${String(visibleBefore)}->${String(visibleAfter)} more=${String(historyMore())} result=${result}`,
        )
        const finished = result !== "continue"
        if (!current()) return
        if (finished) {
          historyEdge.endLoad({
            result: result === "stalled" ? "stalled" : historyMore() ? "success" : "complete",
            cursor: historyCursor(),
          })
          console.debug(`[session] history-end sid=${id} finished=true loaded=${String(nextLoaded)}`)
          return
        }
      }
    } catch (error) {
      console.debug(`[session] history-error sid=${id} error=${error instanceof Error ? error.message : String(error)}`)
      if (current()) {
        if (!current()) throw error
        historyEdge.endLoad({ result: "failed", cursor: historyCursor() })
      }
      throw error
    } finally {
      if (current()) {
        activeHistoryRequest = undefined
        setHistoryInFlight(false)
        console.debug(
          `[session] history-finally sid=${id} request=${request} inFlight=false loaded=${String(messages().length)}`,
        )
      }
    }
  }

  createEffect(
    on(
      () => [params.id, messagesReady(), historyMore(), historyLoading(), viewportIntent()?.kind] as const,
      ([id, ready, more, loading, intent]) => {
        if (!id || !ready || loading || intent !== "live") return
        if (!more) return
        fill()
      },
      { defer: true },
    ),
  )

  const draftParts = (parts: Part[]) =>
    extractPromptFromParts(parts, {
      directory: sdk.directory,
      attachmentName: language.t("common.attachment"),
    })
  const draft = (id: string) => {
    const parts = sync.data.part[id] ?? []
    console.debug(
      `[prompt-restore] extract message=${id} parts=${parts.length} command=${!!commandInvocationFromParts(parts)}`,
    )
    const value = draftParts(parts)
    console.debug(
      `[prompt-restore] extracted message=${id} parts=${value.length} chars=${value.reduce((length, part) => length + (part.type === "image" ? 0 : part.content.length), 0)}`,
    )
    return value
  }

  const line = (id: string, input?: Part[]) => {
    const parts = input ?? sync.data.part[id] ?? []
    const command = commandInvocationFromParts(parts)
    if (command) {
      console.debug("[session] user message menu command", {
        messageID: id,
        command,
        partTypes: parts.map((part) => part.type),
      })
      return command
    }

    const text = draftParts(parts)
      .map((part) => (part.type === "image" ? `[image:${part.filename}]` : part.content))
      .join("")
      .replace(/\s+/g, " ")
      .trim()
    if (text) return text

    // Synthetic injections (scheduled task / hook / slash command) are hidden from
    // extractPromptFromParts; surface their text so the menu does not fall back to "attachment".
    const injection = injectionPreviewFromParts(parts)
    if (injection) return injection

    return `[${language.t("common.attachment")}]`
  }
  const indexedUserMessages = createMemo(() => {
    const id = params.id
    if (!id) return undefined
    return sync.session.userMessageIndex.get(id)
  })
  const userMessageMeta = (input: {
    agent?: string
    model?: { providerID: string; modelID: string; variant?: string }
  }) => {
    const provider = input.model
      ? globalSync.data.provider.all.find((item) => item.id === input.model?.providerID)
      : undefined
    const model = input.model ? provider?.models[input.model.modelID] : undefined
    const agent = input.agent ? input.agent[0]?.toUpperCase() + input.agent.slice(1) : undefined
    return [
      agent,
      input.model ? (provider?.name ?? input.model.providerID) : undefined,
      input.model ? (model?.name ?? input.model.modelID) : undefined,
      input.model?.variant,
    ].filter((item): item is string => !!item)
  }
  const userMessageEntries = createMemo(() => {
    const indexed = indexedUserMessages()
    if (indexed) {
      const entries = visibleBeforeRevert(indexed, revertBoundary(), isPendingSend).map((entry) => ({
        id: entry.id,
        text: userMessageRailPreview(entry.preview),
        created: entry.time.created,
        meta: userMessageMeta(entry),
      }))
      const known = new Set(entries.map((entry) => entry.id))
      for (const message of visibleUserMessages()) {
        if (known.has(message.id)) continue
        entries.push({
          id: message.id,
          text: userMessageRailPreview(line(message.id)),
          created: message.time.created,
          meta: userMessageMeta(message),
        })
      }
      return entries.sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    }
    return visibleUserMessages().map((message) => ({
      id: message.id,
      text: userMessageRailPreview(line(message.id)),
      created: message.time.created,
      meta: userMessageMeta(message),
    }))
  })

  const openUserMessage = (entry: SessionUserMessageEntry) => {
    const loaded = visibleUserMessages().find((item) => item.id === entry.id)
    const indexed = indexedUserMessages()?.find((item) => item.id === entry.id)
    console.debug(
      `[user-message-rail] open sid=${params.id ?? "none"} id=${entry.id} found=${String(!!loaded || !!indexed)} loaded=${String(!!loaded)} shown=${String(messages().length)} users=${String(visibleUserMessages().length)}`,
    )
    if (!loaded && !indexed) return
    prepareHistoryNavigation()
    scrollToMessageId(entry.id)
  }

  // Extra left padding the timeline adds so message text stays clear of the
  // rail marks; only reserved while the rail is actually shown.
  const railPadLeft = createMemo(() =>
    isDesktop() && userMessageEntries().length > 0 ? userMessageRailPad(contentGap().left) : 0,
  )

  // User-message turn the current viewport belongs to; reported by the timeline
  // as the reader scrolls so the rail can keep that mark highlighted.
  const [railActiveMessageId, setRailActiveMessageId] = createSignal<string | undefined>(undefined)

  const fail = (err: unknown) => {
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: formatServerError(err, language.t),
    })
  }

  const backgroundShell = async (input: {
    sessionID: string
    messageID?: string
    callID?: string
    jobId?: string
    command: string
    cwd?: string
    description?: string
  }) => {
    if (platform.remoteMode) {
      console.info("[background-shell] action rejected reason=remote-mode")
      const error = new Error("Background shells are unavailable in remote sessions")
      fail(error)
      throw error
    }
    const currentSessionID = params.id
    console.info("[background-shell] request", {
      currentSessionID,
      sessionID: input.sessionID,
      messageID: input.messageID,
      callID: input.callID,
      jobId: input.jobId,
      command: input.command,
    })

    if (!currentSessionID || input.sessionID !== currentSessionID) {
      const error = new Error("Background shell belongs to a different session")
      console.warn("[background-shell] rejected session mismatch", {
        currentSessionID,
        sessionID: input.sessionID,
        jobId: input.jobId,
      })
      fail(error)
      throw error
    }
    if (!input.jobId) {
      const error = new Error("Background shell job is not available")
      console.warn("[background-shell] rejected missing job", {
        sessionID: input.sessionID,
        messageID: input.messageID,
        callID: input.callID,
      })
      fail(error)
      throw error
    }

    try {
      const info = await setBackgroundShell({
        sdk,
        platform,
        auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
        id: input.jobId,
      })
      console.info("[background-shell] upgraded", {
        sessionID: input.sessionID,
        jobId: info.id,
        status: info.status,
        background: info.background,
      })
      showToast({
        variant: "success",
        title: "已设为背景 shell",
        description: input.description ?? input.command,
      })
    } catch (err) {
      console.error("[background-shell] upgrade failed", {
        sessionID: input.sessionID,
        jobId: input.jobId,
        error: err instanceof Error ? err.message : String(err),
      })
      fail(err)
      throw err
    }
  }

  const backgroundTask = async (input: {
    sessionID: string
    messageID?: string
    callID?: string
    childSessionID?: string
    description?: string
  }) => {
    const currentSessionID = params.id
    console.info("[background-task] request", {
      currentSessionID,
      sessionID: input.sessionID,
      messageID: input.messageID,
      callID: input.callID,
      childSessionID: input.childSessionID,
    })

    if (!currentSessionID || input.sessionID !== currentSessionID) {
      const error = new Error("Background task belongs to a different session")
      console.warn("[background-task] rejected session mismatch", {
        currentSessionID,
        sessionID: input.sessionID,
      })
      fail(error)
      throw error
    }

    try {
      const promoted = await backgroundSessionTasks({
        sdk,
        platform,
        auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
        sessionID: input.sessionID,
      })
      console.info("[background-task] result", {
        sessionID: input.sessionID,
        childSessionID: input.childSessionID,
        promoted,
      })
      if (!promoted) {
        // Server returns false when the experimental flag is off, or when the
        // running task was not registered as a BackgroundJob (e.g. started
        // before the flag was enabled). Surface a clear, non-OpenClaw message.
        const error = new Error(
          "没有可转为背景的前台子智能体。请重启桌面端（需开启 OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS），并在任务仍在前台运行时再试。",
        )
        fail(error)
        throw error
      }
      showToast({
        variant: "success",
        title: "已转为背景运行",
        description: input.description ?? input.childSessionID,
      })
    } catch (err) {
      console.error("[background-task] failed", {
        sessionID: input.sessionID,
        childSessionID: input.childSessionID,
        error: err instanceof Error ? err.message : String(err),
      })
      fail(err)
      throw err
    }
  }

  const queuedFollowups = createMemo(() => {
    const id = params.id
    if (!id) return emptyFollowups
    return followup.items[id] ?? emptyFollowups
  })

  const editingFollowup = createMemo(() => {
    const id = params.id
    if (!id) return
    return followup.edit[id]
  })

  const followupMutation = useMutation(() => ({
    mutationFn: async (input: { sessionID: string; id: string; manual?: boolean }) => {
      const item = (followup.items[input.sessionID] ?? []).find((entry) => entry.id === input.id)
      if (!item) return

      if (input.manual) setFollowup("paused", input.sessionID, undefined)
      setFollowup("failed", input.sessionID, undefined)

      const ok = await sendFollowupDraft({
        client: sdk.client,
        sync,
        globalSync,
        draft: item,
        optimisticBusy: item.sessionDirectory === sdk.directory,
      }).catch((err) => {
        setFollowup("failed", input.sessionID, input.id)
        fail(err)
        return false
      })
      if (!ok) return

      setFollowup("items", input.sessionID, (items) => (items ?? []).filter((entry) => entry.id !== input.id))
      if (input.manual) resumeScrollIfFollowing("followup")
    },
  }))

  const followupBusy = (sessionID: string) =>
    sync.session.revert.pending(sessionID) ||
    (followupMutation.isPending && followupMutation.variables?.sessionID === sessionID)

  const sendingFollowup = createMemo(() => {
    const id = params.id
    if (!id) return
    if (!followupBusy(id)) return
    return followupMutation.variables?.id
  })

  const queueEnabled = createMemo(() => settings.general.followup() === "queue" && composer.busy() && !composer.blocked())

  const followupText = (item: FollowupDraft) => {
    const text = item.prompt
      .map((part) => {
        if (part.type === "image") return `[image:${part.filename}]`
        if (part.type === "file") return `[file:${part.path}]`
        if (part.type === "agent") return `@${part.name}`
        return part.content
      })
      .join("")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => !!line)

    if (text) return text
    return `[${language.t("common.attachment")}]`
  }

  const queueFollowup = (draft: FollowupDraft, options?: { paused?: boolean }) => {
    setFollowup("items", draft.sessionID, (items) => [
      ...(items ?? []),
      { id: Identifier.ascending("message"), ...draft },
    ])
    setFollowup("failed", draft.sessionID, undefined)
    setFollowup("paused", draft.sessionID, options?.paused)
  }

  const followupDock = createMemo(() => queuedFollowups().map((item) => ({ id: item.id, text: followupText(item) })))

  const sendFollowup = (sessionID: string, id: string, opts?: { manual?: boolean }) => {
    const item = (followup.items[sessionID] ?? []).find((entry) => entry.id === id)
    if (!item) return Promise.resolve()
    if (followupBusy(sessionID)) return Promise.resolve()

    return followupMutation.mutateAsync({ sessionID, id, manual: opts?.manual })
  }

  const editFollowup = (id: string) => {
    const sessionID = params.id
    if (!sessionID) return
    if (followupBusy(sessionID)) return

    const item = queuedFollowups().find((entry) => entry.id === id)
    if (!item) return

    setFollowup("items", sessionID, (items) => (items ?? []).filter((entry) => entry.id !== id))
    setFollowup("failed", sessionID, (value) => (value === id ? undefined : value))
    setFollowup("edit", sessionID, {
      id: item.id,
      prompt: item.prompt,
      context: item.context,
    })
  }

  const clearFollowupEdit = () => {
    const id = params.id
    if (!id) return
    setFollowup("edit", id, undefined)
  }

  // Queued timeline messages are server-side prompts not yet started. Editing
  // removes them and restores the draft into the composer; cancelling removes
  // them and forgets the local optimistic copy.
  const queuedMessageRemove = async (messageID: string) => {
    const sessionID = params.id
    if (!sessionID) return false
    console.debug(`[queue-edit] remove message sid=${sessionID} message=${messageID}`)
    try {
      await sdk.client.session.deleteMessage({ sessionID, messageID })
    } catch (err) {
      console.warn(
        `[queue-edit] remove failed sid=${sessionID} message=${messageID} err=${err instanceof Error ? err.message : String(err)}`,
      )
      fail(err)
      return false
    }
    globalSync.session.messages.optimistic.remove(sdk.directory, { sessionID, messageID })
    return true
  }

  const editQueuedMessage = async (messageID: string) => {
    const sessionID = params.id
    if (!sessionID || composer.blocked()) return
    const parts = draft(messageID)
    if (!(await queuedMessageRemove(messageID))) return
    prompt.set(parts)
    console.debug(`[queue-edit] restored draft sid=${sessionID} message=${messageID} parts=${parts.length}`)
  }

  const cancelQueuedMessage = (messageID: string) => {
    if (composer.blocked()) return
    if (!params.id) return
    void queuedMessageRemove(messageID).then((ok) => {
      if (!ok) return
      console.debug(`[queue-edit] cancelled sid=${params.id} message=${messageID}`)
    })
  }

  // Queue jump: interrupt the in-flight step and make the server consume the
  // queued prompts immediately (POST /session/:id/flush) instead of waiting for
  // the current model call or tool run to finish.
  const flushQueued = () => {
    const sessionID = params.id
    if (!sessionID) return
    if (composer.blocked()) return

    void stopCurrentMathWorkerOnAbort().catch(() => {})

    sdk.client.session
      .flush({ sessionID })
      .then(() => {
        console.debug(`[queue-flush] queued prompts flushed session=${sessionID}`)
      })
      .catch((err) => {
        console.warn(
          `[queue-flush] flush failed session=${sessionID} err=${err instanceof Error ? err.message : String(err)}`,
        )
      })
  }

  const revertMutation = useMutation(() => ({
    mutationFn: async (input: { sessionID: string; messageID: string }) => {
      const key = sessionKey()
      const prev = JSON.stringify(prompt.current())
      const value = draft(input.messageID)
      console.debug(
        `[session-revert] start sid=${input.sessionID} message=${input.messageID} draftParts=${value.length}`,
      )
      await sync.session.revert
        .change(input)
        .then(() => {
          if (sessionKey() === key && JSON.stringify(prompt.current()) === prev) prompt.set(value)
          console.debug(`[session-revert] persisted sid=${input.sessionID} message=${input.messageID}`)
        })
        .catch((err) => {
          console.warn(
            `[session-revert] failed sid=${input.sessionID} message=${input.messageID} error=${err instanceof Error ? err.message : String(err)}`,
          )
          fail(err)
        })
    },
  }))

  const restoreMutation = useMutation(() => ({
    mutationFn: async (id: string) => {
      const sessionID = params.id
      if (!sessionID) return

      const current = resolveMessage(userMessages(), id)
      const next = current
        ? userMessages().find((item) => compareMessages(item, current) > 0)
        : userMessages().find((item) => item.id > id)
      const key = sessionKey()
      const prev = JSON.stringify(prompt.current())
      const value = next ? draft(next.id) : undefined
      await sync.session.revert
        .change({ sessionID, messageID: next?.id })
        .then(() => {
          if (sessionKey() !== key || JSON.stringify(prompt.current()) !== prev) return
          if (value) prompt.set(value)
          else prompt.reset()
        })
        .catch((err) => {
          fail(err)
        })
    },
  }))

  const reverting = createMemo(() => !!params.id && sync.session.revert.pending(params.id))
  const restoring = createMemo(() => (restoreMutation.isPending ? restoreMutation.variables : undefined))

  const forkMessage = async (input: { sessionID: string; messageID: string }, side: "before" | "after") => {
    if (dialog.active || params.id !== input.sessionID) return
    dialog.showForOwner(() => (
      <DialogFork automatic anchor={{ kind: "message", store: "legacy", messageID: input.messageID, side }} />
    ))
  }

  const revert = (input: { sessionID: string; messageID: string }) => {
    if (reverting()) return
    return revertMutation.mutateAsync(input)
  }

  const restore = (id: string) => {
    if (!params.id || reverting()) return
    return restoreMutation.mutateAsync(id)
  }

  const rolled = createMemo(() => {
    const boundary = revertBoundary()
    if (!boundary) return []
    return userMessages()
      .filter((item) => {
        if (compareMessages(item, boundary.message) < 0) return false
        const pending = isPendingSend(item.id)
        if (pending) {
          console.debug(
            `[session-revert] exclude pending send sid=${item.sessionID} message=${item.id} boundary=${boundary.message.id}`,
          )
        }
        return !pending
      })
      .map((item) => ({ id: item.id, text: line(item.id) }))
  })

  const canNativeFork = createMemo(() => supportsNativeHistoryFork(info()))
  const canForkMap = createMemo(() => supportsForkMap(info()))

  const actions = createMemo(() => ({
    fork: canNativeFork()
      ? (input: { sessionID: string; messageID: string }) => forkMessage(input, "before")
      : undefined,
    // Undo needs a server-side session; the first message's session may not exist yet.
    revert: info() ? revert : undefined,
    forkAfter: canNativeFork()
      ? (input: { sessionID: string; messageID: string }) => forkMessage(input, "after")
      : undefined,
  }))

  createEffect(() => {
    const sessionID = params.id
    if (!sessionID) return

    const item = queuedFollowups()[0]
    if (!item) return
    const connection = server.current
    if (connection?.type === "sidecar" && connection.variant === "base") {
      const backend = platform.localBackendState?.()
      if (backend && backend !== "ready") {
        if (!followup.paused[sessionID]) {
          console.info(`[local-backend] paused queued follow-ups session=${sessionID} backend=${backend}`)
          setFollowup("paused", sessionID, true)
        }
        return
      }
    }
    if (followupBusy(sessionID)) return
    if (followup.failed[sessionID] === item.id) return
    if (followup.paused[sessionID]) return
    if (composer.blocked()) return
    if (composer.busy()) return

    void sendFollowup(sessionID, item.id)
  })

  createResizeObserver(
    () => promptDock,
    ({ height }) => {
      const next = Math.ceil(height)

      if (next === dockHeight) return

      const el = scroller()

      dockHeight = next

      if (el) scheduleScrollState(el)
      fill()
    },
  )

  const {
    navigationState,
    restoreViewport,
    finishNavigation,
    failNavigation,
    viewportIntent: readViewportIntent,
    userInput: navigateUserInput,
    observeUserMotion,
    keepView,
    takeoverReading,
    scrollToFind,
    resumeLive,
    scrollToMessageId,
    scrollToMessage,
  } = useSessionHashScroll({
    sessionKey,
    sessionID: () => params.id,
    directory: () => sdk.directory,
    messagesReady,
    visibleUserMessages,
    assistantParent: (id) => {
      const message = messages().find((m) => m.id === id)
      if (message?.role === "assistant") return message.parentID
    },
    messagePartsReady: (id) => (sync.data.part[id]?.length ?? 0) > 0,
    historyMore,
    historyBusy: () => historyLoading() || historyInFlight(),
    loadMore: () => loadEarlier(),
    currentMessageId: () => store.messageId,
    setActiveMessage,
    prepareNavigation: (target) => {
      prepareHistoryNavigation()
      prepareMessageNavigation(target)
    },
    anchor,
    consumePendingMessage: layout.pendingMessage.consume,
    onNavigationError: fail,
  })
  viewportIntent = readViewportIntent
  userInput = navigateUserInput

  onMount(() => {
    document.addEventListener("keydown", handleKeyDown)
  })

  onCleanup(() => {
    refreshRun += 1
    document.removeEventListener("keydown", handleKeyDown)
    if (refreshFrame !== undefined) cancelAnimationFrame(refreshFrame)
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
    if (diffFrame !== undefined) cancelAnimationFrame(diffFrame)
    if (diffTimer !== undefined) window.clearTimeout(diffTimer)
    if (scrollStateFrame !== undefined) cancelAnimationFrame(scrollStateFrame)
    if (contentResizeFrame !== undefined) cancelAnimationFrame(contentResizeFrame)
    if (fillFrame !== undefined) cancelAnimationFrame(fillFrame)
    viewportState.cancelInitial()
  })

  const emptySession = createMemo(() => {
    const id = params.id
    if (!id) return false
    if (pendingSubmission() || historyLoading() || historyMore()) return false
    if (sessionRenderOverlayStatus() === "showing") return false
    const loaded = sync.data.message[id]
    if (!loaded || loaded.length > 0) return false
    return visibleUserMessages().length === 0
  })

  return (
    <SessionFrame
      mobileTab={store.mobileTab}
      sessionID={params.id}
      historyPhase={params.id ? (sync.session.revert.operation(params.id)?.phase ?? "idle") : "idle"}
      renderPhase={sessionRenderState().phase}
      onClick={handleFileLinkClick}
      onHover={handleFileLinkHover}
      onContextMenu={handleFileLinkContextMenu}
      panelWidth={sessionPanelWidth()}
      resizing={size.active()}
      left={railPadLeft()}
      right={statusPadRight()}
      header={<StatusPopover />}
      activeTerminal={terminal.active}
      mobile={
        <Show when={!isDesktop() && !!params.id}>
          <Tabs value={store.mobileTab} class="h-auto" data-slot="session-mobile-tabs">
            <Tabs.List>
              <Tabs.Trigger
                value="session"
                class="!w-1/2 !max-w-none"
                classes={{ button: "w-full" }}
                onClick={() => setStore("mobileTab", "session")}
              >
                {language.t("session.tab.session")}
              </Tabs.Trigger>
              <Tabs.Trigger
                value="changes"
                class="!w-1/2 !max-w-none !border-r-0"
                classes={{ button: "w-full" }}
                onClick={() => setStore("mobileTab", "changes")}
              >
                {hasReview()
                  ? language.t("session.review.filesChanged", { count: reviewCount() })
                  : language.t("session.review.change.other")}
              </Tabs.Trigger>
            </Tabs.List>
          </Tabs>
        </Show>

      }
      overlay={
        <>
              <TimelineOutlet
                component={MessageTimeline}
                target={timelineTarget()}
                suspended={mobileChanges()}
                actions={actions()}
                onSendQueued={composer.blocked() ? undefined : flushQueued}
                onEditQueued={composer.blocked() ? undefined : (id) => void editQueuedMessage(id)}
                onCancelQueued={composer.blocked() ? undefined : cancelQueuedMessage}
                onBackgroundShell={platform.remoteMode ? undefined : backgroundShell}
                onBackgroundTask={backgroundTask}
                bindViewport={bindViewport}
                onScheduleScrollState={scheduleScrollState}
                onMarkScrollGesture={markScrollGesture}
                onUserScroll={markUserScroll}
                onReadingTakeover={takeoverReading}
                onSelectionToPrompt={appendSelectionToPromptInput}
                onUserMotion={observeUserMotion}
                onFindNavigate={scrollToFind}
                onFindRelease={(reason) => {
                  if (reason === "open" || reason === "query" || viewportIntent()?.kind === "find") {
                    takeoverReading()
                  }
                }}
                onHistoryScroll={(scrollTop) => {
                  if (!scroller() || viewportIntent()?.kind !== "reading") return
                  const decision = historyEdge.observePosition({ top: scrollTop, cursor: historyCursor() })
                  if (decision.shouldRequest && !historyInFlight() && historyMore()) {
                    void loadEarlier().catch(fail)
                  }
                }}
                navigationState={() => ({ ...navigationState })}
                onNavigationSettled={finishNavigation}
                onNavigationFailed={failNavigation}
                centered={centered()}
                shouldAnimateMessage={consumeUserMessageAnimation}
                userMessages={visibleUserMessages()}
                onReviewTurnDiff={openTurnReviewDiff}
                onReviewTurnAll={openTurnReviewAll}
                onPreviewDiffFile={previewTurnDiffFile}
                onRevealDiffFile={revealTurnDiffFile}
                onCopyDiffFilePath={copyTurnDiffFilePath}
                canRevealDiffFile={canRevealTurnDiffFile}
                onContentReady={(detail) => {
                  if (detail.sessionKey !== sessionKey()) return
                  const id = params.id
                  if (!id) return
                  markSessionProfile(
                    id,
                    "timeline-content-ready",
                    `rows=${String(detail.rows)} cached=${String(detail.cached)}`,
                  )
                  dispatchSessionRender({ type: "content-ready", sessionID: id })
                }}
                onWarmReady={(key) => {
                  const id = params.id
                  if (!id || key !== sessionKey() || viewportState.ownerKey !== key) return
                  viewportState.cancelInitial()
                  markSessionProfile(id, "warm-layout-restored", "source=validated-viewport-cache")
                  dispatchSessionRender({ type: "warm-ready", sessionID: id, sessionKey: key }, "viewport-cache")
                  const el = scroller()
                  if (el) scheduleScrollState(el)
                }}
                onViewportTurnChange={(id) => setRailActiveMessageId(() => id)}
              />
              <Switch>
                <Match when={params.id}>
                  <Show when={timelineKey()}>
                    <Show when={mobileChanges()}>
                      <div class="relative h-full overflow-hidden">
                        {reviewContent({
                          diffStyle: "unified",
                          classes: { root: "pb-8", header: "px-4", container: "px-4" },
                          loadingClass: "px-4 py-4 text-text-weak",
                          emptyClass: "h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6",
                        })}
                      </div>
                    </Show>
                    <Show when={emptySession() && !mobileChanges() && params.id}>
                      {(id) => (
                        <EmptyForkNotice
                          sessionID={id()}
                          directory={info()?.directory ?? sdk.directory}
                          projectID={info()?.projectID}
                          workspaceID={info()?.workspaceID}
                          onRestorePrompt={(parts) => {
                            prompt.set(parts)
                            focusInput()
                          }}
                          onOpenSource={({ directory, sessionID, title }) => {
                            layout.sessionBar.open(directory, sessionID, title)
                            navigate(`/${base64Encode(directory)}/session/${sessionID}`)
                          }}
                        />
                      )}
                    </Show>
                    <Show when={isDesktop() && userMessageEntries().length > 0}>
                      <SessionUserMessageRail
                        entries={userMessageEntries()}
                        space={contentGap().left}
                        activeId={railActiveMessageId()}
                        loading={params.id ? sync.session.userMessageIndex.loading(params.id) : false}
                        complete={
                          indexedUserMessages() !== undefined ||
                          !!(params.id && sync.session.userMessageIndex.failed(params.id))
                        }
                        onOpen={openUserMessage}
                        onFork={canForkMap() ? openForkMap : undefined}
                        forkable={canNativeFork()}
                      />
                    </Show>
                  </Show>
                </Match>
                <Match when={true}>
                  {/* Stays up while the first message is warmed and its session created;
                      the session route replaces it in place once the message is shown. */}
                  <NewSessionView
                    worktree={newSessionWorktree()}
                    onWorktreeChange={(value) => {
                      setStore("newSessionWorktree", value)
                      setStore("newSessionPicked", true)
                    }}
                  />
                </Match>
              </Switch>
              <Show when={pendingSubmission()}>
                {(entry) => <PendingSessionBanner submission={entry()} />}
              </Show>
              {/* Covers only the timeline: the composer stays mounted and visible across session switches. */}
              <Show when={sessionRenderOverlayStatus() === "showing" || sessionRenderOverlayStatus() === "hiding"}>
                <div
                  data-slot="session-render-overlay"
                  data-state={sessionRenderOverlayStatus()}
                  data-session-id={params.id}
                  aria-live="polite"
                  aria-busy={sessionRenderOverlayStatus() === "showing" ? "true" : "false"}
                  class="absolute inset-0 z-[70] flex items-center justify-center"
                  classList={{
                    "opacity-100 pointer-events-auto": sessionRenderOverlayStatus() === "showing",
                    "opacity-0 pointer-events-none transition-opacity ease-out":
                      sessionRenderOverlayStatus() === "hiding",
                  }}
                  style={{
                    "transition-duration": `${overlayFadeMs}ms`,
                    background: "var(--background-stronger)",
                  }}
                >
                  <div class="flex items-center gap-2 rounded-full border border-border-weak-base bg-background-stronger px-3 py-2 text-12-medium text-text-weak shadow-sm">
                    <Spinner class="size-4" />
                    <span>{language.t("session.messages.loading")}</span>
                  </div>
                </div>
              </Show>
        </>
      }
      floats={
        <>
            {/* New sessions also need the task picker before their first message. */}
            <Show when={platform.platform === "desktop"}>
              <SessionStatusFloat
                sessionID={params.id}
                compact={statusCompact()}
                skills={activeSkills()}
                diffs={diffs()}
                childSessionIDs={currentApiChildSessions().map((session) => session.id)}
                onViewAllChanges={openSessionChangesReview}
                onWidth={(width) => setStatusWidth(statusCompact() ? "compact" : "expanded", width)}
              />
            </Show>
            <Show when={platform.platform === "desktop"}>
              <SessionMathFloat
                available={mathModeAvailable()}
                initializing={mathModeInitializing()}
                workers={mathWorkerEntries()}
                busy={mathWorkersBusy()}
                onInitialize={openMathInitialize}
                onOpen={openMathWorker}
                onOpenWorkerSession={openMathWorkerSession}
                onDetails={(kind, offset) => {
                  const parentSessionID = params.id
                  const project = mathSwarm.workers[0]?.project
                  if (!parentSessionID || !project) return Promise.reject(new Error("Math Mode project is unavailable"))
                  return listMathDetails({
                    sdk,
                    platform,
                    auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
                    parentSessionID,
                    project,
                    kind,
                    offset,
                    limit: 20,
                  })
                }}
                onFactGraph={() => {
                  const parentSessionID = params.id
                  const project = mathSwarm.workers[0]?.project
                  if (!parentSessionID || !project) return Promise.reject(new Error("Math Mode project is unavailable"))
                  return getMathFactGraph({
                    sdk,
                    platform,
                    auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
                    parentSessionID,
                    project,
                  })
                }}
                onEnsure={(entry) => void ensureMathWorker(entry)}
                onReEnable={(entry) => void ensureMathWorker(entry, true)}
                onStop={(entry) => void stopMathWorker(entry)}
                onTask={(entry) => void editMathWorkerTask(entry)}
                defaultVerifierModel={
                  local.model.current() ? `${local.model.current()!.provider.id}/${local.model.current()!.id}` : ""
                }
                onVerifierModelChange={updateVerifierModel}
              />
            </Show>
        </>
      }
      composer={
        <>
          <SessionComposerRegion
            backgroundShellHost={views.panel}
            state={composer}
            ready={messagesReady()}
            centered={centered()}
            inputRef={(el) => {
              inputRef = el
            }}
            newSessionWorktree={newSessionWorktree()}
            onNewSessionWorktreeReset={() => {
              setStore("newSessionWorktree", "main")
              setStore("newSessionPicked", false)
            }}
            onSubmit={(sessionID, options) => {
              if (mathMode.prepared) {
                console.debug(`[math-initialize] submit dispatched session=${sessionID}`)
                setMathMode("initializingSessionID", sessionID)
              }
              comments.clear()
              if (options?.keepViewport) {
                holdViewportForSend("submit")
                return
              }
              resumeScrollIfFollowing("submit")
            }}
            onSubmitFailed={(sessionID) => {
              if (mathMode.initializingSessionID !== sessionID) return
              console.debug(`[math-initialize] clear pending session=${sessionID} reason=send-failed`)
              setMathMode({ prepared: false, initializingSessionID: undefined })
            }}
            onUserMessageCreated={markUserMessageForAnimation}
            onSubmitted={(options) => {
              if (options?.keepViewport) return
              resumeScrollIfFollowing("submitted")
            }}
            onAbort={stopCurrentMathWorkerOnAbort}
            transformPromptText={(problem) => {
              const config =
                mathMode.prepared && !mathMode.initializingSessionID ? mathMode.initializationConfig : undefined
              return config ? buildMathInitializationPrompt({ ...config, problem }) : problem
            }}
            onResponseSubmit={() => resumeScrollIfFollowing("response")}
            onScrollToBottom={resumeScroll}
            showJumpToLatest={ui.scroll.overflow && !navigationState.following}
            followup={
              params.id
                ? {
                    queue: queueEnabled,
                    items: followupDock(),
                    sending: sendingFollowup(),
                    edit: editingFollowup(),
                    onQueue: queueFollowup,
                    onAbort: () => {
                      const id = params.id
                      if (!id) return
                      setFollowup("paused", id, true)
                    },
                    onSend: (id) => {
                      void sendFollowup(params.id!, id, { manual: true })
                    },
                    onEdit: editFollowup,
                    onEditLoaded: clearFollowupEdit,
                  }
                : undefined
            }
            revert={
              rolled().length > 0
                ? {
                    items: rolled(),
                    restoring: restoring(),
                    disabled: reverting(),
                    onRestore: restore,
                  }
                : undefined
            }
            childAgents={childAgentEntries()}
            onOpenChildAgent={openChildAgent}
            subagentNavigation={subagentNavigation()}
            subagentTitle={subagentPromptTitle()}
            externalSession={info()?.external ? info() : undefined}
            mathModeActive={mathModeAgentLocked() && !mathDisabled()}
            setPromptDockRef={(el) => {
              promptDock = el
            }}
          />


          <Show when={desktopWidePanelOpen()}>
            <div onPointerDown={() => size.start()}>
              <ResizeHandle
                direction="horizontal"
                size={layout.session.width()}
                min={450}
                max={typeof window === "undefined" ? 1000 : Math.max(450, window.innerWidth - 400)}
                onResize={(width) => {
                  size.touch()
                  layout.session.resize(width)
                }}
              />
            </div>
          </Show>
        </>
      }
      side={
        <SessionSidePanel
          isDesktop={isDesktop}
          canReview={canReview}
          draftReviewPanel={() => (
            <DraftWorkspaceReview
              worktree={newSessionWorktree()}
              root={sync.project?.worktree || sdk.directory}
              git={sync.project?.vcs === "git"}
              loading={sync.status === "loading"}
              view={view}
              onViewFile={openReviewFile}
            />
          )}
          diffs={reviewDiffs}
          diffsReady={reviewReady}
          empty={reviewEmptyText}
          hasReview={hasReview}
          reviewCount={reviewCount}
          reviewPanel={reviewPanel}
          activeDiff={tree.activeDiff}
          focusReviewDiff={focusReviewDiff}
          size={size}
        />
      }
      footer={
        <>
      <Show when={!platform.remoteMode}>
        <TerminalPanel />
      </Show>

      <DropdownMenu
        modal={false}
        open={store.fileLinkMenu.open}
        onOpenChange={(open) => {
          console.debug(
            `[file-link] context state session=${params.id ?? "none"} open=${String(open)} path=${store.fileLinkMenu.path || "none"}`,
          )
          setStore("fileLinkMenu", "open", open)
        }}
        getAnchorRect={() => ({ x: store.fileLinkMenu.x, y: store.fileLinkMenu.y, width: 0, height: 0 })}
        placement="bottom-start"
        gutter={0}
      >
        <DropdownMenu.Trigger
          aria-label={language.t("session.fileLink.menu")}
          class="fixed size-px opacity-0 pointer-events-none"
          style={{ left: `${store.fileLinkMenu.x}px`, top: `${store.fileLinkMenu.y}px` }}
        />
        <DropdownMenu.Portal>
          <DropdownMenu.Content>
            <DropdownMenu.Item
              onSelect={() =>
                openFileLinkPreview(
                  store.fileLinkMenu.raw,
                  store.fileLinkMenu.path,
                  store.fileLinkMenu.line,
                  store.fileLinkMenu.endLine,
                  store.fileLinkMenu.heading,
                )
              }
            >
              <DropdownMenu.Icon>
                <Icon name="read" size="small" />
              </DropdownMenu.Icon>
              <DropdownMenu.ItemLabel>{language.t("session.fileLink.preview")}</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              disabled={
                platform.platform !== "desktop" || !server.isLocal() || (!platform.openInFinder && !platform.openPath)
              }
              onSelect={() => revealFileLocation(store.fileLinkMenu.path)}
            >
              <DropdownMenu.Icon>
                <Icon name="folder" size="small" />
              </DropdownMenu.Icon>
              <DropdownMenu.ItemLabel>{language.t("session.fileLink.openFolder")}</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={copyFileLinkPath}>
              <DropdownMenu.Icon>
                <Icon name="copy" size="small" />
              </DropdownMenu.Icon>
              <DropdownMenu.ItemLabel>{language.t("session.fileLink.copyPath")}</DropdownMenu.ItemLabel>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
        </>
      }
    />
  )
}
