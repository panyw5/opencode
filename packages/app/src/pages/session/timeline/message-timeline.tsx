import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  type Accessor,
  type JSX,
} from "solid-js"
import { createStore } from "solid-js/store"
import { createVirtualizer, type VirtualItem, type Virtualizer } from "@tanstack/solid-virtual"
import { Button } from "@opencode-ai/ui/button"
import { Card } from "@opencode-ai/ui/card"
import { Collapsible } from "@opencode-ai/ui/collapsible"
import { ContextMenu } from "@opencode-ai/ui/context-menu"
import { DiffChanges } from "@opencode-ai/ui/diff-changes"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { MarkdownActive } from "@opencode-ai/ui/markdown"
import {
  Message,
  MessageDivider,
  getToolInfo,
  isExternalConsultTool,
  normalizeTool,
  type MessageProps,
  type UserActions,
} from "@opencode-ai/ui/message-part"
import {
  hydrateCachedViewportTools,
  markToolHydrationScrollActivity,
  markToolPartHydrated,
  releaseToolPartHydration,
  toolHydrationKey,
} from "./deferred-tool-helpers"
import { DeferredMessagePart } from "./deferred-tool-part"
import { OrderedRows } from "./ordered-rows"
import { decideRowVisibility } from "./row-visibility"
import { createGeometryTrace, type GeometryTraceTarget } from "./geometry-trace"
import { SessionRetry } from "@opencode-ai/ui/session-retry"
import { ScrollView } from "@opencode-ai/ui/scroll-view"
import { TextReveal } from "@opencode-ai/ui/text-reveal"
import { TextShimmer } from "@opencode-ai/ui/text-shimmer"
import { useTheme } from "@opencode-ai/ui/theme"
import type {
  AssistantMessage,
  Message as MessageType,
  Part as PartType,
  ToolPart,
  UserMessage,
} from "@opencode-ai/sdk/v2"
import { getFilename } from "@opencode-ai/core/util/path"
import { normalizeWheelDelta, shouldMarkBoundaryGesture } from "@/pages/session/message-gesture"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { useGlobalSync } from "@/context/global-sync"
import { markSessionProfile } from "@/utils/session-profile"
import { useComponentMountProfile } from "@/utils/component-mount-profile"
import { SessionSelectionToolbar } from "@/components/session-selection-toolbar"
import { SessionQuickQA } from "@/components/session-quick-qa"
import { timelineMessageScrollTop } from "./scroll-owner"
import {
  captureVirtualViewportAnchor,
  captureVisibleSuccessorAnchor,
  heightFromResizeObserverEntry,
  markdownMeasurementPending,
  partMeasurementKey,
  READING_LINE_RATIO,
  restoreTabPosition,
  type TabReadingPosition,
  virtualViewportAnchorCorrection,
  rowContentVersion,
  resolveObserverMeasurement,
  sameVirtualItemGeometry,
  shouldCommitVirtualRowHeight,
  snapshotVirtualItems,
  timelineMeasurementsMatchWidth,
  timelinePartIsLive,
  virtualRowOverflow,
  type ViewportAnchor,
} from "./measure"
import {
  estimateRowHeight,
  expandOverscanRange,
  rowRenderCost,
  timelineEstimateWidth,
  timelineTextMetrics,
  trimRangeToBudget,
} from "./estimate"
import { assistantCopySummary, createDisplayPartIndex, selectTimelineMessages } from "./model"
import { same } from "@/utils/same"
import { createTimelineProjection } from "./projection"
import { sortMessages } from "@/utils/message-order"
import { MessageComment, type SummaryDiff, TimelineRow, TimelineRowMap, type UserTurnStatus } from "./rows"
import { pendingSessionSubmissions } from "@/components/prompt-input/pending-session"
import { CHANNEL_LABELS } from "@/components/session-channel-picker"
import { rowLayoutVersion, timelineRowCache } from "./row-cache"
import { DEFAULT_TIMELINE_OVERSCAN, timelineOverscan } from "./windows-performance"
import { createSessionFind } from "./session-find"
import {
  SESSION_SEARCH_JUMP_EVENT,
  consumePendingSearchJump,
  peekPendingSearchJump,
} from "@/utils/notification-click"
import { createViewportCoordinator } from "./viewport-coordinator"
import { createBottomElasticity } from "./bottom-elasticity"
import { isLongMathText, pickIdlePrewarmRow } from "./idle-prewarm"
import { FileSearchBar } from "@opencode-ai/ui/file-search"
import { isInjectionTextPart, splitMathInitializationPrompt } from "@opencode-ai/ui/injected-prompt-model"
import { atPhysicalBottom, physicalScrollGap } from "../use-session-scroll-utils"
import type {
  FindNavigationTarget,
  MessageNavigationSnapshot,
  MessageNavigationToken,
  MessageNavigationTarget,
} from "../message-navigation"
import { createScrollLedger, type ScrollOrigin, type ScrollRuntime } from "./scroll-ledger"
import type { HistoryInput } from "../history-edge"
import { inspectCachedTimelineLayout } from "../initial-timeline-layout"

const emptyMessages: MessageType[] = []
const emptyParts: PartType[] = []
const emptyAssistantMessages: AssistantMessage[] = []

export const TIMELINE_CACHED_BOTTOM_GUARD = 96

export function shouldCheckPhysicalBottomImmediately(input: {
  cachedGap: number
  geometry: { scrollTop: number; scrollHeight: number; clientHeight: number }
  contentHeightStyle?: string
}) {
  if (input.geometry.clientHeight <= 0 || input.geometry.scrollHeight <= 0) return true
  if (input.cachedGap <= TIMELINE_CACHED_BOTTOM_GUARD) return true
  if (input.contentHeightStyle !== undefined && input.contentHeightStyle !== `${input.geometry.scrollHeight}px`) {
    return true
  }
  return false
}

export function createTimelineBottomDetector(options: {
  canCheck: () => boolean
  atBottom: (root: HTMLElement) => boolean
  onReturnBottom: (root: HTMLElement, cachedGap: number) => void
  request?: (cb: FrameRequestCallback) => number
  cancel?: (id: number) => void
}) {
  const scheduleFrame = options.request ?? ((cb) => requestAnimationFrame(cb))
  const cancelFrame = options.cancel ?? ((id) => cancelAnimationFrame(id))
  let frame: number | undefined
  let pending: { root: HTMLElement; cachedGap: number } | undefined

  const cancel = () => {
    if (frame !== undefined) {
      cancelFrame(frame)
      frame = undefined
    }
    pending = undefined
  }

  const flush = (root?: HTMLElement) => {
    const current = pending
    cancel()
    if (!current || !options.canCheck()) return false
    const target = root ?? current.root
    if (target !== current.root) return false
    if (!options.atBottom(target)) return false
    options.onReturnBottom(target, current.cachedGap)
    return true
  }

  const observe = (input: {
    root: HTMLElement
    direction: "up" | "down" | "other" | undefined
    userDisplacement: number
    geometry: { scrollTop: number; scrollHeight: number; clientHeight: number }
    contentHeightStyle?: string
  }) => {
    if (input.direction !== "down" || input.userDisplacement <= 0) {
      if (input.direction === "up" || input.userDisplacement < 0) cancel()
      return false
    }
    const cachedGap = input.geometry.scrollHeight - input.geometry.clientHeight - input.geometry.scrollTop
    if (
      shouldCheckPhysicalBottomImmediately({
        cachedGap,
        geometry: input.geometry,
        contentHeightStyle: input.contentHeightStyle,
      })
    ) {
      cancel()
      if (!options.atBottom(input.root)) return false
      options.onReturnBottom(input.root, cachedGap)
      return true
    }
    // Cached scrollHeight/clientHeight can briefly overestimate the real gap
    // (e.g. after external viewport growth or virtual height shrinkage before
    // ResizeObserver settles). Verify once after layout settles without forcing
    // a synchronous reflow during mid-timeline scroll events.
    pending = { root: input.root, cachedGap }
    if (frame === undefined) {
      frame = scheduleFrame(() => {
        frame = undefined
        flush()
      })
    }
    return false
  }

  return { observe, flush, cancel }
}
const idle = { type: "idle" as const }
const unknownRow = { _tag: "unknown" }
const overscanExpansionDelayMs = 750
/** Rows past the visible range (each side) that stay un-skipped. */
const ROW_VISIBILITY_MARGIN = 2
/** Overscan budget: visible-row cost × multiplier (+ base so small viewports still prefetch). */
const OVERSCAN_COST_MULTIPLIER = 2
const OVERSCAN_COST_BASE = 8
/** Fast scrolling drops prefetch to a couple of cheap rows to protect frame time,
 * while keeping a pixel floor per side so stacks of short rows (TurnGap, inbox
 * notifications, compact diffs) never evict an adjacent tall row right before
 * it enters the viewport. */
const FAST_SCROLL_OVERSCAN = 2
const FAST_SCROLL_MAX_OVERSCAN = 12
const FAST_SCROLL_MIN_OVERSCAN_PX = 480
const NORMAL_MIN_OVERSCAN_PX = 600
const FAST_SCROLL_BUDGET_SHARE = 0.4
const FAST_SCROLL_SPEED = 1.5 // px per ms
const FAST_SCROLL_WINDOW_MS = 140
const WAITING_FOR_MODEL_DELAY_MS = 500
const normalTimelineOverscan =
  typeof navigator === "undefined" ? DEFAULT_TIMELINE_OVERSCAN : timelineOverscan(navigator.userAgent)

type FramedTimelineRow = Exclude<TimelineRow.TimelineRow, { _tag: "TurnGap" }>
type TimelineRowByTag<T extends TimelineRow.TimelineRow["_tag"]> = Extract<TimelineRow.TimelineRow, { _tag: T }>

const boundaryTarget = (root: HTMLElement, target: EventTarget | null) => {
  const current = target instanceof Element ? target : undefined
  const nested = current?.closest("[data-scrollable]")
  if (!nested || nested === root || !(nested instanceof HTMLElement)) return root
  return nested
}

function TimelineThinkingRow(props: {
  phase: "sending" | "thinking"
  reasoningHeading?: string
  showReasoningSummaries: boolean
}) {
  const language = useLanguage()
  const label = () =>
    language.t(props.phase === "sending" ? "ui.sessionTurn.status.sending" : "ui.sessionTurn.status.thinking")
  return (
    <div data-slot="session-turn-thinking">
      <Icon name="lightbulb" size="small" />
      <TextShimmer text={label()} active={props.phase === "thinking"} />
      <Show when={!props.showReasoningSummaries && props.phase === "thinking"}>
        <TextReveal text={props.reasoningHeading} class="session-turn-thinking-heading" travel={25} duration={700} />
      </Show>
    </div>
  )
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// Cache stat results across row re-mounts. Keyed by absolute path so two
// workspaces with the same relative filename don't collide.
const localFileSizes = new Map<string, number>()

function TimelineDiffSummaryRow(props: {
  active: boolean
  diffs: SummaryDiff[]
  onReviewDiff?: (file: string, event: MouseEvent) => void
  onReviewAll?: () => void
  onPreviewFile?: (file: string) => void
  onRevealFile?: (file: string) => void
  onCopyFilePath?: (file: string) => void
  canRevealFile?: () => boolean
}) {
  const language = useLanguage()
  const sync = useSync()
  const platform = usePlatform()
  const [columns, setColumns] = createSignal(4)
  const capacity = createMemo(() => columns() * 2)
  const overflow = createMemo(() => props.diffs.length > capacity())
  const visible = createMemo(() => props.diffs.slice(0, overflow() ? capacity() - 1 : capacity()))
  const [statSizes, setStatSizes] = createStore<Record<string, number>>({})
  let grid: HTMLDivElement | undefined

  // Diffs created before the server started recording `size` have no size
  // stored. On desktop, stat the file directly so those cards still show one
  // (current size on disk). Web/remote sessions have no local channel and
  // simply omit the size.
  createEffect(() => {
    const root = sync.data.path.directory
    if (!root || !platform.statLocalFile) return
    for (const diff of visible()) {
      if (typeof diff.size === "number" || statSizes[diff.file] !== undefined) continue
      const key = `${root.replace(/\/+$/, "")}/${diff.file}`
      const cached = localFileSizes.get(key)
      if (cached !== undefined) {
        setStatSizes(diff.file, cached)
        continue
      }
      platform
        .statLocalFile(key)
        .then((result) => {
          if (!result) return
          localFileSizes.set(key, result.size)
          setStatSizes(diff.file, result.size)
        })
        .catch(() => {})
    }
  })

  const resolvedSize = (diff: SummaryDiff) => (typeof diff.size === "number" ? diff.size : statSizes[diff.file])

  onMount(() => {
    if (!grid) return
    const update = () => {
      if (props.active) setColumns(Math.max(2, Math.floor((grid!.clientWidth + 6) / 180)))
    }
    const observer = new ResizeObserver(update)
    observer.observe(grid)
    update()
    onCleanup(() => observer.disconnect())
  })

  return (
    <div data-slot="session-turn-diffs" data-component="session-turn-diffs-group">
      <div data-slot="session-turn-diffs-header">
        <span data-slot="session-turn-diffs-label" title={language.t("ui.sessionReview.incomplete")}>
          {language.t("ui.sessionTurn.diffs.summary", { count: String(props.diffs.length) })}
        </span>
        <div data-slot="session-turn-diffs-summary">
          <DiffChanges changes={props.diffs} />
        </div>
      </div>
      <div ref={grid} data-component="session-turn-diffs-content">
        <For each={visible()}>
          {(diff) => (
            <ContextMenu modal>
              <ContextMenu.Trigger
                as="div"
                data-slot="session-turn-diff-card-trigger"
                data-file={diff.file}
                class="flex min-w-0"
              >
                <button
                  type="button"
                  data-slot="session-turn-diff-card"
                  aria-label={diff.file}
                  title={diff.file}
                  onClick={(event) => props.onReviewDiff?.(diff.file, event)}
                >
                  <FileIcon node={{ path: diff.file, type: "file" }} class="size-8 shrink-0" />
                  <span data-slot="session-turn-diff-details">
                    <span data-slot="session-turn-diff-filename">{getFilename(diff.file)}</span>
                    <span data-slot="session-turn-diff-meta">
                      <Show when={diff.status === "added"}>
                        <span data-slot="session-turn-diff-status" data-status="added">
                          {language.t("ui.sessionReview.change.added")} +{diff.additions}
                        </span>
                      </Show>
                      <Show when={diff.status === "deleted"}>
                        <span data-slot="session-turn-diff-status" data-status="deleted">
                          {language.t("ui.sessionReview.change.removed")}
                        </span>
                      </Show>
                      <Show when={diff.status !== "added" && diff.status !== "deleted"}>
                        <DiffChanges changes={diff} />
                      </Show>
                      <Show when={resolvedSize(diff) !== undefined}>
                        <span data-slot="session-turn-diff-size">{formatFileSize(resolvedSize(diff)!)}</span>
                      </Show>
                    </span>
                  </span>
                  <Icon name="chevron-right" size="normal" />
                </button>
              </ContextMenu.Trigger>
              <ContextMenu.Portal>
                <ContextMenu.Content>
                  <ContextMenu.Item
                    data-action="session-turn-diff-preview-file"
                    data-file={diff.file}
                    // Deleted files no longer exist, so there is nothing to preview.
                    disabled={diff.status === "deleted" || !props.onPreviewFile}
                    onSelect={() => props.onPreviewFile?.(diff.file)}
                  >
                    <ContextMenu.Icon>
                      <span class="flex shrink-0 text-icon-base">
                        <Icon name="read" size="small" />
                      </span>
                    </ContextMenu.Icon>
                    <ContextMenu.ItemLabel>{language.t("session.fileLink.preview")}</ContextMenu.ItemLabel>
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    data-action="session-turn-diff-reveal-file"
                    data-file={diff.file}
                    disabled={!props.onRevealFile || !(props.canRevealFile?.() ?? false)}
                    onSelect={() => props.onRevealFile?.(diff.file)}
                  >
                    <ContextMenu.Icon>
                      <span class="flex shrink-0 text-icon-base">
                        <Icon name="folder" size="small" />
                      </span>
                    </ContextMenu.Icon>
                    <ContextMenu.ItemLabel>{language.t("session.fileLink.openFolder")}</ContextMenu.ItemLabel>
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    data-action="session-turn-diff-copy-file-path"
                    data-file={diff.file}
                    disabled={!props.onCopyFilePath}
                    onSelect={() => props.onCopyFilePath?.(diff.file)}
                  >
                    <ContextMenu.Icon>
                      <span class="flex shrink-0 text-icon-base">
                        <Icon name="copy" size="small" />
                      </span>
                    </ContextMenu.Icon>
                    <ContextMenu.ItemLabel>{language.t("session.fileLink.copyPath")}</ContextMenu.ItemLabel>
                  </ContextMenu.Item>
                </ContextMenu.Content>
              </ContextMenu.Portal>
            </ContextMenu>
          )}
        </For>
        <Show when={overflow()}>
          <button type="button" data-slot="session-turn-diffs-more" onClick={() => props.onReviewAll?.()}>
            {language.t("ui.sessionTurn.diffs.showAll")}
            <Icon name="chevron-right" size="small" />
          </button>
        </Show>
      </div>
    </div>
  )
}

export type MessageTimelineViewport = {
  sessionKey: string
  capture: (top: number) => TabReadingPosition["anchor"]
  restore: (position: TabReadingPosition) => void
  root: HTMLDivElement
  content: HTMLDivElement
  prepareNavigation: (target: MessageNavigationTarget) => void
}

export function MessageTimeline(props: {
  sessionID: string
  sessionKey: string
  active: boolean
  actions?: UserActions
  onSendQueued?: () => void
  onEditQueued?: (messageID: string) => void
  onCancelQueued?: (messageID: string) => void
  onBackgroundShell?: MessageProps["onBackgroundShell"]
  onBackgroundTask?: MessageProps["onBackgroundTask"]
  bindViewport: (viewport: MessageTimelineViewport, options: { resumed: boolean }) => () => void
  onScheduleScrollState: (
    el: HTMLDivElement,
    geometry?: { scrollTop: number; scrollHeight: number; clientHeight: number },
  ) => void
  onMarkScrollGesture: (root: HTMLDivElement, input: HistoryInput) => void
  onUserScroll: () => void
  onReadingTakeover?: () => void
  onUserMotion?: (input: { direction: "up" | "down" | "other"; atBottom: boolean }) => void
  onFindNavigate: (target: FindNavigationTarget) => void
  onFindRelease?: (reason: "open" | "query" | "close" | "empty") => void
  onFindOpenChange?: (open: boolean) => void
  onHistoryScroll: (scrollTop: number) => void
  navigationState: () => MessageNavigationSnapshot
  onNavigationSettled?: (token: MessageNavigationToken, success: boolean) => void
  onNavigationFailed?: (token: MessageNavigationToken) => void
  centered: boolean
  userMessages: UserMessage[]
  shouldAnimateMessage?: (id: string) => boolean
  anchor: (id: string) => string
  onContentReady?: (detail: { sessionKey: string; rows: number; cached: boolean }) => void
  onWarmReady?: (sessionKey: string) => void
  onViewportTurnChange?: (userMessageID: string | undefined) => void
  onReviewTurnDiff?: (input: { userMessageID: string; file: string; event: MouseEvent }) => void
  onReviewTurnAll?: (userMessageID: string) => void
  onPreviewDiffFile?: (file: string) => void
  onRevealDiffFile?: (file: string) => void
  onCopyDiffFilePath?: (file: string) => void
  canRevealDiffFile?: () => boolean
  onSelectionToPrompt: (text: string) => void
  onFirstLayout?: () => void
  revisited?: boolean
}) {
  const sync = useSync()
  const settings = useSettings()
  const sdk = useSDK()
  const globalSync = useGlobalSync()
  const theme = useTheme()
  const language = useLanguage()
  // A mounted timeline belongs to one slot for its entire lifetime.
  const id = props.sessionID
  const sessionID = () => id
  const ownerSessionKey = props.sessionKey
  const [listRoot, setListRoot] = createSignal<HTMLDivElement>()
  const [contentRoot, setContentRoot] = createSignal<HTMLDivElement>()
  const latestUserMeta = createMemo(() => {
    for (let i = props.userMessages.length - 1; i >= 0; i--) {
      const m = props.userMessages[i]
      if (m?.model) return { model: m.model, agent: m.agent }
    }
    return undefined
  })
  const [viewportReady, setViewportReady] = createSignal(false)
  // Idle math prewarm is a row-visibility input; rows decide through
  // `decideRowVisibility` only.
  const [prewarm, setPrewarm] = createStore<{ key?: string }>({})
  let mounted = true
  let activation: object | undefined
  const active = () => mounted && props.active
  const canLayout = () => active() && viewportReady()

  useComponentMountProfile(() => ({
    name: "MessageTimeline",
    session: sessionID(),
    workspace: sync.data.path.directory,
    surface: "session",
  }))
  // Debug profiling is intentionally sampled once per timeline mount. Reading
  // localStorage in resize/scroll hot paths caused hundreds of synchronous IPC
  // reads during a short wheel gesture. Set the flag and reload to profile.
  const lagDebug = typeof window !== "undefined" && window.localStorage.getItem("opencode.session.lag.debug") === "1"
  const lagging = () => lagDebug
  type TimelineDebugWindow = Window & {
    __opencodeTimelineDebug?: string[]
    __opencodeTimelineStates?: Record<
      string,
      {
        sessionID?: string
        ownerSessionKey: string
        rowCount: number
        messageCount: number
        initialMeasurementCount: number
        mountedKeys: string[]
        scrollTop: number
        scrollHeight: number
        clientHeight: number
      }
    >
  }
  const debugWindow = typeof window === "undefined" ? undefined : (window as TimelineDebugWindow)
  const recordTimelineDebug = (line: string) => {
    if (!lagDebug || !debugWindow) return
    const entries = (debugWindow.__opencodeTimelineDebug ??= [])
    entries.push(`${Math.round(performance.now())} ${line}`)
    if (entries.length > 4000) entries.splice(0, entries.length - 4000)
  }
  const timelineLag = (kind: string, fields: string) => {
    if (!lagging()) return
    const line = `[lag] timeline-${kind} sid=${sessionID() ?? "none"} ${fields}`
    recordTimelineDebug(line)
    console.debug(line)
  }
  // Dev-only CDP pairing trace; inert unless `window.__ocGeometry = []`.
  const geometryTrace = createGeometryTrace({
    enabled: import.meta.env.DEV,
    target: () => debugWindow as (TimelineDebugWindow & GeometryTraceTarget) | undefined,
    context: () => ({ sid: id, gen: untrack(() => props.navigationState().generation) }),
  })
  const sessionStatus = createMemo(() => sync.session.status.get(id))
  const sessionMessages = createMemo(
    () => {
      // Hidden reverted turns must not own the active row or repeatedly rebuild
      // visible geometry as the server deletes their messages one at a time.
      const all = selectTimelineMessages(sync.data.message[id] ?? emptyMessages, props.userMessages)
      if (all.length < 2) return all
      const ordered = sortMessages(all)
      if (all[0] && ordered[0] && all[0].id !== ordered[0].id) {
        const first = ordered[0]
        const last = ordered[ordered.length - 1]
        if (lagging()) {
          console.debug(
            `[timeline] message-order corrected sid=${id} n=${String(ordered.length)} first=${first.id}:${String(first.time.created)} last=${last.id}:${String(last.time.created)}`,
          )
        }
      }
      return ordered
    },
    emptyMessages,
    { equals: same },
  )
  const displayPartIndex = createDisplayPartIndex(sessionMessages, (id) => sync.data.part[id] ?? emptyParts)
  const getMessageParts = displayPartIndex.parts
  const getMessagePart = displayPartIndex.part
  const userMessageText = (messageID: string) => {
    const texts = getMessageParts(messageID).flatMap((part) => {
      if (part.type !== "text" || !part.text) return []
      const mathInitialization = splitMathInitializationPrompt(part.text)
      if (mathInitialization) return [mathInitialization.problem]
      return !part.synthetic ? [part.text] : []
    })
    // UserMessageDisplay initially collapses long prompts to its first 1000
    // characters. The estimator must describe that first DOM state rather than
    // the full text that is only mounted after explicit user expansion.
    return texts.length > 0 ? texts.join("\n").slice(0, 1000) : undefined
  }
  const userMessageHasInjectedPrompt = (messageID: string) =>
    getMessageParts(messageID).some(
      (part) =>
        (part.type === "text" && !!part.synthetic && !!part.text && part.metadata?.kind === "skill-template") ||
        isInjectionTextPart(part),
    )
  const commentStripTexts = (messageID: string) =>
    getMessageParts(messageID).flatMap((part) => MessageComment.fromPart(part)?.comment ?? [])

  // Row-size inputs tracked outside estimateSize so the virtualizer's reactive
  // update re-estimates uncached rows without forcing layout (no clientWidth
  // read inside the estimate path).
  const [listSize, setListSize] = createSignal({ width: 0, height: 0 })
  const [viewportWidth, setViewportWidth] = createSignal(typeof window === "undefined" ? 0 : window.innerWidth)
  onMount(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth)
    window.addEventListener("resize", updateViewportWidth)
    updateViewportWidth()
    onCleanup(() => window.removeEventListener("resize", updateViewportWidth))
  })
  const textMetrics = createMemo(() => {
    // Markdown metrics scale with the user's base font size setting.
    settings.appearance.fontSize()
    theme.themeId()
    return timelineTextMetrics(listRoot())
  })
  const layoutVersion = createMemo(() =>
    rowLayoutVersion({
      fontSize: settings.appearance.fontSize(),
      font: settings.appearance.font(),
      theme: theme.themeId(),
      scope: JSON.stringify([
        sdk.url,
        sdk.directory,
        globalSync.version,
        settings.general.shellToolPartsExpanded(),
        settings.general.editToolPartsExpanded(),
      ]),
    }),
  )
  const measurementVersion = (row: TimelineRow.TimelineRow) => {
    const prompt =
      row._tag === "UserMessage" || row._tag === "CommentStrip"
        ? getMessageParts(row.userMessageID)
            .map((part) => partMeasurementKey(part, true))
            .join(",")
        : ""
    return `${layoutVersion()}:${rowContentVersion(row, getMessagePart)}:${prompt}`
  }
  createEffect(() => {
    const version = layoutVersion()
    console.debug(`[timeline] measurement-layout sid=${sessionID() ?? "none"} version=${version}`)
  })
  const defaultOpen = (part: PartType) => {
    if (part.type !== "tool") return
    const tool = normalizeTool(part.tool)
    if (tool === "todowrite") return true
    if (tool === "bash") return settings.general.shellToolPartsExpanded()
    if (["edit", "write", "apply_patch"].includes(tool)) return settings.general.editToolPartsExpanded()
  }
  // One row observer per activation. Re-observing retained rows on return
  // delivers fresh heights even if a pending sample was discarded on hide.
  const rowHeightHandlers = new Map<string, (raw: number) => number>()
  const rowElements = new Map<string, HTMLElement>()
  const elementRowKey = new WeakMap<HTMLElement, string>()
  let rowObserver: ResizeObserver | undefined
  const observerMeasurements = new Map<
    string,
    { element: HTMLElement; size: number; width: number; contentVersion: string | undefined }
  >()
  let observerMeasurementFrame: number | undefined
  const scheduleObserverMeasurement = (key: string, element: HTMLElement, size: number) => {
    if (!canLayout()) return
    const row = timelineRowByKey().get(key)
    observerMeasurements.set(key, {
      element,
      size,
      width: estimatorWidth(),
      contentVersion: row ? measurementVersion(row) : undefined,
    })
    if (observerMeasurementFrame !== undefined) return
    observerMeasurementFrame = requestAnimationFrame(() => {
      observerMeasurementFrame = undefined
      if (!canLayout()) return
      const pending = [...observerMeasurements.entries()]
      observerMeasurements.clear()
      if (lagging()) timelineLag("observer-frame", `rows=${String(pending.length)}`)
      const resolved: {
        rowKey: string
        element: HTMLElement
        index: number
        size: number
        width: number
        contentVersion: string | undefined
      }[] = []
      for (const [rowKey, measurement] of pending) {
        if (!measurement.element.isConnected || elementRowKey.get(measurement.element) !== rowKey) continue
        const currentRow = timelineRowByKey().get(rowKey)
        const index = timelineIndexByKey().get(rowKey)
        if (index === undefined) continue
        const width = estimatorWidth()
        const contentVersion = currentRow ? measurementVersion(currentRow) : undefined
        const item = virtualizer.measurementsCache[index]
        const previousSize =
          item && String(item.key) === rowKey ? (virtualizer.itemSizeCache.get(item.key) ?? item.size) : undefined
        const resolution = resolveObserverMeasurement({
          sampleSize: measurement.size,
          readCurrentSize: () => measurement.element.offsetHeight,
          sampleWidth: measurement.width,
          currentWidth: width,
          sampleVersion: measurement.contentVersion,
          currentVersion: contentVersion,
          previousSize,
        })
        if (!resolution) continue
        resolved.push({ rowKey, element: measurement.element, index, size: resolution.size, width, contentVersion })
      }
      for (const measurement of resolved) {
        if (
          !canLayout() ||
          !measurement.element.isConnected ||
          elementRowKey.get(measurement.element) !== measurement.rowKey
        )
          continue
        const currentRow = timelineRowByKey().get(measurement.rowKey)
        if (
          measurement.width !== estimatorWidth() ||
          measurement.contentVersion !== (currentRow ? measurementVersion(currentRow) : undefined)
        )
          continue
        const item = virtualizer.measurementsCache[measurement.index]
        if (!item || String(item.key) !== measurement.rowKey) continue
        const handler = rowHeightHandlers.get(measurement.rowKey)
        const next = handler ? handler(measurement.size) : measurement.size
        const current = virtualizer.itemSizeCache.get(item.key) ?? item.size
        if (Math.abs(next - current) < 0.5) continue
        virtualizer.resizeItem(measurement.index, next)
      }
      // The first observer frame committed the measured positions — estimated
      // offsets are gone, so the virtual content may be painted.
      settleFirstLayout()
    })
  }

  const activeNavigation = () => {
    const target = props.navigationState().target
    if (!target || target.kind === "reading" || target.kind === "live") return undefined
    return props.navigationState().viewportTarget ?? target
  }
  const activeFindRowKey = () => {
    const target = activeNavigation()
    return target?.kind === "find" ? target.rowKey : undefined
  }
  const bottomMotion = typeof window === "undefined" ? undefined : window.matchMedia("(prefers-reduced-motion: reduce)")
  const bottomElasticity = createBottomElasticity({
    root: listRoot,
    enabled: () => canLayout() && !bottomMotion?.matches && !activeNavigation(),
    write: (root, offset, phase) => {
      // Move the viewport and its rows together so relative reading anchors stay unchanged.
      if (phase) {
        root.dataset.bottomElasticity = phase
        root.style.setProperty("--timeline-bottom-offset", `${offset}px`)
      } else {
        delete root.dataset.bottomElasticity
        root.style.removeProperty("--timeline-bottom-offset")
      }
    },
  })
  onMount(() => {
    const cancel = () => bottomElasticity.cancel()
    bottomMotion?.addEventListener("change", cancel)
    onCleanup(() => bottomMotion?.removeEventListener("change", cancel))
  })
  createEffect(
    on(
      () => [sessionID(), props.navigationState().generation] as const,
      () => bottomElasticity.cancel(),
    ),
  )
  onCleanup(() => bottomElasticity.cancel())
  const scrollLedger = createScrollLedger({
    initialTop: 0,
    fastSpeed: FAST_SCROLL_SPEED,
    fastWindowMs: FAST_SCROLL_WINDOW_MS,
  })
  let programmaticScrollDelta = 0
  let reportVirtualOffset: ((top: number, scrolling: boolean) => void) | undefined
  let reportVirtualRect: ((rect: { width: number; height: number }) => void) | undefined
  let offsetResetTimer: number | undefined
  const clearOffsetReset = () => {
    if (offsetResetTimer !== undefined) window.clearTimeout(offsetResetTimer)
    offsetResetTimer = undefined
  }
  const applyPosition = (
    root: HTMLDivElement,
    top: number,
    origin: ScrollOrigin,
    token: MessageNavigationToken,
    source: string = origin,
  ) => {
    if (!canLayout()) return 0
    const state = props.navigationState()
    const targetKind = state.target?.kind
    const originAllowed =
      origin === "bottom" || origin === "initial"
        ? targetKind === "live"
        : origin === "navigation"
          ? !!state.viewportTarget
          : origin === "layout"
            ? targetKind === "reading"
            : true
    if (
      root !== listRoot() ||
      !root.isConnected ||
      state.sessionKey !== ownerSessionKey ||
      token.sessionKey !== state.sessionKey ||
      token.generation !== state.generation ||
      !originAllowed
    ) {
      if (lagging())
        timelineLag(
          "scroll-write-rejected",
          `origin=${origin} top=${Math.round(top)} session=${sessionID() ?? "none"} token=${token.sessionKey}:${String(token.generation)} current=${state.sessionKey}:${String(state.generation)} target=${targetKind ?? "none"}`,
        )
      geometryTrace.record({ type: "write-rejected", origin, source, requested: top })
      return 0
    }
    const before = root.scrollTop
    const max = Math.max(0, root.scrollHeight - root.clientHeight)
    root.scrollTop = Math.max(0, Math.min(top, max))
    const after = root.scrollTop
    scrollLedger.recordWrite(before, after, origin)
    programmaticScrollDelta = scrollLedger.snapshot().systemCompensation
    reportVirtualOffset?.(after, false)
    geometryTrace.record({ type: "write", origin, source, before, requested: top, after, applied: after - before })
    if (lagging() && Math.abs(after - before) > 0.5) {
      timelineLag(
        "scroll-write",
        `source=${origin} before=${Math.round(before)} requested=${Math.round(top)} after=${Math.round(after)} actual=${Math.round(after - before)}`,
      )
    }
    return after - before
  }
  const currentNavigationToken = (): MessageNavigationToken => {
    const state = props.navigationState()
    return { sessionKey: state.sessionKey, generation: state.generation }
  }
  const viewport = createViewportCoordinator({
    root: () => (canLayout() && props.navigationState().sessionKey === ownerSessionKey ? listRoot() : undefined),
    token: currentNavigationToken,
    following: () => props.navigationState().following && !activeNavigation(),
    settled: () => firstLayoutSettled(),
    commit: (root, token) => afterMeasurementBatch(root, token),
    write: (root, top, token) => applyPosition(root, top, "bottom", token),
    log: (message) => {
      if (lagging()) timelineLag("tail-follow", message)
    },
  })
  let navigationDeadline: number | undefined
  createEffect(
    on(
      () =>
        [
          canLayout(),
          props.navigationState().sessionKey,
          props.navigationState().generation,
          props.navigationState().target?.kind,
        ] as const,
      () => {
        viewport.activate()
      },
    ),
  )
  createEffect(
    on(
      () =>
        [
          canLayout(),
          props.navigationState().generation,
          props.navigationState().target?.kind,
          props.navigationState().phase,
          props.navigationState().historyPending,
        ] as const,
      ([ready, , kind, phase, historyPending]) => {
        if (navigationDeadline !== undefined) window.clearTimeout(navigationDeadline)
        navigationDeadline = undefined
        if (!ready || !kind || kind === "live" || kind === "reading" || phase !== "seeking" || historyPending) return
        const token = currentNavigationToken()
        const scope = activation
        navigationDeadline = window.setTimeout(() => {
          navigationDeadline = undefined
          if (!canLayout() || scope !== activation) return
          const state = props.navigationState()
          if (
            state.generation !== token.generation ||
            state.sessionKey !== token.sessionKey ||
            state.phase !== "seeking"
          )
            return
          if (lagging()) timelineLag("navigation-deadline", `generation=${String(token.generation)} kind=${kind}`)
          props.onNavigationFailed?.(token)
        }, 2_000)
      },
    ),
  )
  onCleanup(() => {
    viewport.reset()
    if (navigationDeadline !== undefined) window.clearTimeout(navigationDeadline)
  })
  const scrollRuntime: ScrollRuntime = {
    apply: applyPosition,
    rebase: (top) => scrollLedger.rebase(top),
  }

  // Scroll velocity (px/ms, exponentially smoothed) drives overscan: fast
  // flings shrink the prefetch window so mounting rows cannot overrun frames,
  // and a settle timer restores normal overscan once motion stops even if no
  // further scroll events arrive.
  const [fastScrollActive, setFastScrollActive] = createSignal(false)
  let fastScrollResetTimer: number | undefined
  const clearFastScrollReset = () => {
    if (fastScrollResetTimer === undefined) return
    clearTimeout(fastScrollResetTimer)
    fastScrollResetTimer = undefined
  }
  const syncFastScroll = (fast: boolean) => {
    clearFastScrollReset()
    if (!fast) {
      if (fastScrollActive()) {
        setFastScrollActive(false)
        if (lagging()) timelineLag("fast-scroll", "active=false reason=slow-or-reset")
      }
      return
    }
    if (!fastScrollActive()) {
      setFastScrollActive(true)
      if (lagging()) timelineLag("fast-scroll", "active=true")
    }
    fastScrollResetTimer = window.setTimeout(() => {
      fastScrollResetTimer = undefined
      if (!scrollLedger.isFast() && fastScrollActive()) {
        setFastScrollActive(false)
        if (lagging()) timelineLag("fast-scroll", "active=false reason=settle")
      }
    }, FAST_SCROLL_WINDOW_MS + 16)
  }
  onCleanup(clearFastScrollReset)
  const fastScrolling = () => fastScrollActive() || scrollLedger.isFast()

  // Anchors captured after the previous measurement batch; restored right
  // after the next one (synchronously inside the ResizeObserver callback,
  // before paint) so height commits never show a frame of displaced content.
  // The top anchor keeps the viewport-top row steady (TanStack only adjusts
  // rows fully above the viewport); the reading anchor keeps the mid-viewport
  // row steady against in-view growth between the two — markdown parse
  // landing, deferred hydration, content-visibility un-skip.
  let viewportAnchor: ViewportAnchor | undefined
  let readingAnchor: ViewportAnchor | undefined
  // A user-toggled disclosure (injected prompt, tool card, tool group,
  // reasoning) pins its own row on screen for a short window: expanding pushes
  // following content down, collapsing pulls it back up, so expand → collapse
  // returns to the original viewport. Overrides the top/reading/successor
  // anchors, which otherwise pick different rows and move content above.
  // Any real user scroll or message/find navigation cancels it.
  let disclosureAnchor: { key: string; offset: number; until: number } | undefined
  // Long enough to cover collapse animations and lazy markdown/tool hydration.
  const DISCLOSURE_ANCHOR_MS = 1500
  let navigationResetAt = 0
  // Rows first paint at their estimated offsets; the initial measurement batch
  // corrects them a frame later (visible as a one-frame jump, e.g. the
  // "sending" status row snapping upward on a fresh session). Keep the virtual
  // content hidden until that first correction has committed.
  const [firstLayoutSettled, setFirstLayoutSettled] = createSignal(false)
  const settleFirstLayout = () => {
    if (!canLayout() || firstLayoutSettled()) return
    setFirstLayoutSettled(true)
  }
  createEffect(() => {
    if (!canLayout()) return
    if (firstLayoutSettled()) {
      untrack(() => props.onFirstLayout?.())
      return
    }
    // Safety for paths which bypass the row ResizeObserver pipeline.
    const timeout = window.setTimeout(settleFirstLayout, 500)
    onCleanup(() => window.clearTimeout(timeout))
  })
  const afterMeasurementBatch = (root: HTMLDivElement, ownerToken: MessageNavigationToken) => {
    const height = `${virtualizer.getTotalSize()}px`
    if (virtualContent && virtualContent.style.height !== height) virtualContent.style.height = height
    const owner = activeNavigation() ? "navigation" : props.navigationState().following ? "bottom" : "reading"
    if (lagging()) timelineLag("batch-dispatch", `owner=${owner} height=${height} top=${root.scrollTop}`)
    if (owner === "navigation") {
      viewportAnchor = undefined
      readingAnchor = undefined
      const target = activeNavigation()
      if (target?.kind === "find") {
        const result = sessionFind.positionMatch(target)
        if (result.top !== undefined && Math.abs(result.top - root.scrollTop) > 2)
          scrollRuntime.apply(root, result.top, "navigation", ownerToken, "find")
        if (
          result.available &&
          result.top !== undefined &&
          Math.abs(result.top - root.scrollTop) <= 2 &&
          props.navigationState().phase === "seeking"
        )
          props.onNavigationSettled?.(ownerToken, true)
        if (lagging())
          timelineLag("find-position", `available=${String(result.available)} aligned=${String(result.aligned)}`)
      } else if (target?.kind === "message" || target?.kind === "anchor") {
        positionMessage(target.id, "measure")
      }
      return
    }
    if (owner === "bottom") {
      viewportAnchor = undefined
      readingAnchor = undefined
      return
    }
    const items = virtualizer.measurementsCache
    if (disclosureAnchor && performance.now() > disclosureAnchor.until) {
      console.debug(`[timeline] disclosure-anchor expire key=${disclosureAnchor.key}`)
      disclosureAnchor = undefined
    }
    if (disclosureAnchor) {
      const item = anchorItem(disclosureAnchor.key)
      if (item) {
        const correction = item.start - root.scrollTop - disclosureAnchor.offset
        const delta =
          Math.abs(correction) > 0.5
            ? scrollRuntime.apply(root, root.scrollTop + correction, "layout", ownerToken, "disclosure")
            : 0
        geometryTrace.record({
          type: "anchor",
          kind: "disclosure",
          key: disclosureAnchor.key,
          readingKey: undefined,
          correction,
          readingCorrection: 0,
          user: 0,
          applied: delta,
        })
        console.debug(
          `[timeline] disclosure-anchor restore key=${disclosureAnchor.key} offset=${Math.round(disclosureAnchor.offset)} start=${Math.round(item.start)} size=${Math.round(item.size)} correction=${Math.round(correction)} applied=${Math.round(delta)} top=${Math.round(root.scrollTop)}`,
        )
      }
    } else if (viewportAnchor) {
      // Split the raw scrollTop change into the user's own scrolling and
      // programmatic writes; only height-commit displacement gets corrected.
      const userDelta =
        root.scrollTop - viewportAnchor.scrollTop - (programmaticScrollDelta - viewportAnchor.programmaticDelta)
      const correction = virtualViewportAnchorCorrection({
        root,
        anchor: viewportAnchor!,
        itemByKey: (key) => anchorItem(key),
        userScrollDelta: userDelta,
      })
      let totalCorrection = correction
      let readingUserDeltaForLog = 0
      let readingCorrection = 0
      if (readingAnchor) {
        const simulatedTop = root.scrollTop + correction
        const readingUserDelta =
          root.scrollTop - readingAnchor.scrollTop - (programmaticScrollDelta - readingAnchor.programmaticDelta)
        readingUserDeltaForLog = readingUserDelta
        readingCorrection = virtualViewportAnchorCorrection({
          root: { scrollTop: simulatedTop },
          anchor: readingAnchor,
          itemByKey: (key) => anchorItem(key),
          userScrollDelta: readingUserDelta,
        })
        totalCorrection += readingCorrection
      }
      const delta = scrollRuntime.apply(root, root.scrollTop + totalCorrection, "layout", ownerToken, "anchor")
      geometryTrace.record({
        type: "anchor",
        kind: "viewport",
        key: viewportAnchor.key,
        readingKey: readingAnchor?.key,
        correction,
        readingCorrection,
        user: userDelta,
        applied: delta,
      })
      if (lagging()) {
        timelineLag(
          "virtual-anchor",
          `phase=restore key=${viewportAnchor.key} offset=${Math.round(viewportAnchor.offset)} user=${Math.round(userDelta)} delta=${Math.round(delta)} top=${Math.round(root.scrollTop)} item=${(() => {
            const item = anchorItem(viewportAnchor.key)
            return item ? `${Math.round(item.start)}/${Math.round(item.size)}` : "missing"
          })()}`,
        )
      }
      if (navigationResetAt && performance.now() - navigationResetAt < 2_000 && Math.abs(delta) > 0.5) {
        console.debug(
          `[timeline] navigation-anchor-restore sid=${sessionID() ?? "none"} source=viewport key=${viewportAnchor.key} delta=${Math.round(delta)} top=${Math.round(root.scrollTop)}`,
        )
      }
      if (lagging() && Math.abs(delta) > 0.5) {
        timelineLag(
          "anchor-restore",
          `key=${viewportAnchor.key} delta=${Math.round(delta)} user=${Math.round(userDelta)}`,
        )
      }
      if (readingAnchor) {
        // Residual displacement of the reading row after the top restore: the
        // two anchors only disagree when a row between them changed size, and
        // then the reading line wins — that is the content being read.
        const readingDelta = readingCorrection
        if (lagging()) {
          timelineLag(
            "virtual-anchor",
            `phase=reading-restore key=${readingAnchor.key} offset=${Math.round(readingAnchor.offset)} user=${Math.round(readingUserDeltaForLog)} delta=${Math.round(readingDelta)} top=${Math.round(root.scrollTop)} item=${(() => {
              const item = anchorItem(readingAnchor.key)
              return item ? `${Math.round(item.start)}/${Math.round(item.size)}` : "missing"
            })()}`,
          )
        }
        if (navigationResetAt && performance.now() - navigationResetAt < 2_000 && Math.abs(readingDelta) > 0.5) {
          console.debug(
            `[timeline] navigation-anchor-restore sid=${sessionID() ?? "none"} source=reading key=${readingAnchor.key} delta=${Math.round(readingDelta)} top=${Math.round(root.scrollTop)}`,
          )
        }
        if (lagging() && Math.abs(readingDelta) > 0.5) {
          timelineLag(
            "reading-restore",
            `key=${readingAnchor.key} delta=${Math.round(readingDelta)} user=${Math.round(readingUserDeltaForLog)}`,
          )
        }
      }
    }
    const geometry = { scrollTop: root.scrollTop, clientHeight: root.clientHeight }
    viewportAnchor = captureVirtualViewportAnchor(geometry, items, programmaticScrollDelta)
    readingAnchor = captureVirtualViewportAnchor(geometry, items, programmaticScrollDelta, READING_LINE_RATIO)
    if (lagging()) {
      timelineLag(
        "virtual-anchor",
        `phase=capture top=${Math.round(root.scrollTop)} viewport=${viewportAnchor?.key ?? "none"}/${Math.round(viewportAnchor?.offset ?? 0)} reading=${readingAnchor?.key ?? "none"}/${Math.round(readingAnchor?.offset ?? 0)}`,
      )
    }
  }

  const [expandedToolGroups, setExpandedToolGroups] = createStore<Record<string, boolean>>({})
  const projection = createTimelineProjection({
    messages: sessionMessages,
    userMessages: () => props.userMessages,
    parts: getMessageParts,
    status: sessionStatus,
    showReasoningSummaries: settings.general.showReasoningSummaries,
    showCustomHookParts: settings.general.showCustomHookParts,
    toolGroupExpanded: (key) => expandedToolGroups[key] === true,
    pendingPhase: (messageID) => pendingSessionSubmissions.phaseOf(sdk.url, id, messageID),
  })
  const userStatusText = (status: UserTurnStatus | undefined) => {
    if (!status) return undefined
    if (status === "creating-worktree") return language.t("prompt.session.status.creatingWorktree")
    if (status === "creating") return language.t("prompt.session.status.creating")
    if (status === "sending") return language.t("prompt.session.status.sending")
    if (status === "waiting") return language.t("prompt.session.status.waiting")
    const channel = sync.session.get(id)?.channel
    const agent = channel ? (CHANNEL_LABELS[channel.advisor] ?? channel.advisor) : ""
    return language.t("prompt.session.status.starting", { agent })
  }
  const timelineRows = projection.rows
  createEffect(
    on(
      () =>
        timelineRows()
          .filter((row): row is TimelineRow.UserMessage => row._tag === "UserMessage" && !!row.status)
          .map((row) => `${row.userMessageID}:${row.status}`)
          .join(","),
      (value, previous) => {
        if (value === previous || (!value && !previous)) return
        console.debug(`[timeline-status] session=${id} status=${value || "none"} previous=${previous || "none"}`)
      },
    ),
  )
  const timelineIndexByKey = createMemo(
    () => new Map(timelineRows().map((row, index) => [TimelineRow.key(row), index])),
  )
  const timelineRowByKey = projection.rowByKey
  const messageRowIndex = projection.messageRowIndex
  const messageByID = projection.messageByID
  const assistantMessagesByParent = projection.assistantMessagesByParent
  const activeMessageID = projection.activeMessageID
  if (lagDebug) {
    createEffect(() => {
      const status = sessionStatus()
      const latest = sessionMessages().findLast((message) => message.role === "assistant")
      timelineLag(
        "active-turn",
        `status=${status?.type ?? "missing"} revision=${status?.execution?.revision ?? "legacy"} executionAssistant=${status?.execution?.activeAssistantMessageID} queued=${status?.execution?.queuedUserMessageIDs.length ?? "legacy"} assistant=${latest?.id} parent=${latest?.parentID} completed=${latest?.time.completed} error=${latest?.error?.name} active=${activeMessageID()}`,
      )
    })
  }
  const queuedMessageIDs = projection.queuedMessageIDs
  const activeAssistantRowIndex = projection.activeAssistantRowIndex
  const estimatorWidth = createMemo(() =>
    timelineEstimateWidth({
      viewportWidth: listSize().width,
      centered: props.centered,
      contentWidth: settings.appearance.contentWidth(),
    }),
  )
  const textPartMetaIDs = createMemo(
    (prev: Set<string> | undefined) => {
      if (!canLayout() && prev) return prev
      const result = new Set<string>()
      for (const user of props.userMessages) {
        const partID = assistantCopySummary(
          assistantMessagesByParent().get(user.id) ?? emptyAssistantMessages,
          getMessageParts,
        ).partID
        if (partID) result.add(partID)
      }
      return result
    },
    undefined,
    {
      equals: (a, b) => {
        if (!a || !b) return a === b
        if (a.size !== b.size) return false
        for (const id of a) {
          if (!b.has(id)) return false
        }
        return true
      },
    },
  )
  const estimatorOptions = () => {
    const metrics = textMetrics()
    return {
      parts: getMessagePart,
      toolDefaultOpen: (part: ToolPart) => defaultOpen(part) ?? false,
      userMessageText,
      commentStripTexts,
      userMessageHasInjectedPrompt,
      textPartHasMeta: (_messageID: string, partID: string) => textPartMetaIDs().has(partID),
      reasoningStreaming: (messageID: string, part: PartType) => {
        if (part.type !== "reasoning") return false
        const message = messageByID().get(messageID)
        if (message?.role !== "assistant") return false
        return typeof part.time?.end !== "number" && typeof message.time.completed !== "number"
      },
      diffSummaryHorizontalInset:
        typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches ? 40 : 32,
      charWidth: metrics.charWidth,
    }
  }

  // Build the virtualizer's initial measurement cache from the row-level
  // measurement cache. Each row is validated independently against its own
  // contentVersion, so a new message elsewhere does not invalidate rows
  // whose content is unchanged (C2). Width is taken from the cached row
  // entry itself; rows whose stored width is incompatible with 0 (unknown)
  // are still accepted because rowWidthCompatible treats 0 as always valid.
  const initialMeasurements: VirtualItem[] = []
  {
    const rowsNow = timelineRows()
    let start = 0
    for (let index = 0; index < rowsNow.length; index++) {
      const row = rowsNow[index]
      const key = TimelineRow.key(row)
      const version = measurementVersion(row)
      // Use width=0 so any cached width is accepted on initial mount.
      const height = timelineRowCache.getHeight(key, version, 0)
      if (height !== undefined && height > 0) {
        initialMeasurements.push({
          key,
          index,
          start,
          end: start + height,
          size: height,
          lane: 0,
        } as VirtualItem)
      }
      start += height ?? 0
    }
  }
  const hasCachedMeasurements = initialMeasurements.length > 0
  const coldBottomMount = !hasCachedMeasurements && props.navigationState().following
  const [renderOverscan, setRenderOverscan] = createSignal(
    hasCachedMeasurements || coldBottomMount ? 6 : normalTimelineOverscan,
  )

  let virtualContent: HTMLDivElement | undefined
  let resizePinFrame: number | undefined
  let resizePinnedIndexes: number[] = []
  const [visibleRange, setVisibleRange] = createStore({ start: -1, end: -1 })
  let virtualizerRef: Virtualizer<HTMLDivElement, HTMLDivElement> | undefined
  const rowSizeAt = (index: number) => {
    const cached = virtualizerRef?.measurementsCache[index]?.size
    if (cached !== undefined && cached > 0) return cached
    const row = timelineRows()[index]
    if (!row) return 0
    return (
      timelineRowCache.getHeight(TimelineRow.key(row), measurementVersion(row), 0) ??
      estimateRowHeight(row, estimatorWidth(), {
        ...estimatorOptions(),
        viewportHeight: listSize().height,
        viewportWidth: viewportWidth(),
        textLineHeight: textMetrics().lineHeight,
      })
    )
  }
  const virtualizer: Virtualizer<HTMLDivElement, HTMLDivElement> = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return timelineRows().length
    },
    // Keep the scroll element and item-size cache attached while hidden. The
    // activation-scoped viewport observer below publishes only visible sizes.
    getScrollElement: () => listRoot() ?? null,
    observeElementRect: (_instance, callback) => {
      reportVirtualRect = callback
      return () => {
        if (reportVirtualRect === callback) reportVirtualRect = undefined
      }
    },
    // Guard before reading scrollTop, not just before reporting the offset.
    // TanStack's default listener reads it even if its callback is a no-op.
    observeElementOffset: (instance, callback) => {
      const root = instance.scrollElement
      if (!root) return
      reportVirtualOffset = callback
      const scroll = () => {
        if (!canLayout() || !root.isConnected) return
        const top = root.scrollTop
        clearOffsetReset()
        offsetResetTimer = window.setTimeout(() => {
          offsetResetTimer = undefined
          if (canLayout() && root.isConnected) callback(root.scrollTop, false)
        }, instance.options.isScrollingResetDelay)
        callback(top, true)
      }
      root.addEventListener("scroll", scroll, { passive: true })
      return () => {
        if (reportVirtualOffset === callback) reportVirtualOffset = undefined
        clearOffsetReset()
        root.removeEventListener("scroll", scroll)
      }
    },
    initialMeasurementsCache: initialMeasurements,
    estimateSize: (index: number) => {
      const size = listSize()
      const metrics = textMetrics()
      return estimateRowHeight(timelineRows()[index] ?? unknownRow, estimatorWidth(), {
        ...estimatorOptions(),
        viewportHeight: size.height,
        viewportWidth: viewportWidth(),
        textLineHeight: metrics.lineHeight,
      })
    },
    scrollToFn: (offset, options) => {
      if (Math.abs(offset) > 0.5 && lagging()) {
        timelineLag(
          "virtualizer-scroll-request",
          `rejected=${String(true)} offset=${Math.round(offset)} adjustments=${String(options.adjustments !== undefined)}`,
        )
      }
    },
    get getItemKey() {
      const rows = timelineRows()
      return (index: number) =>
        TimelineRow.key(rows[index] ?? new TimelineRow.TurnGap({ userMessageID: `removed:${index}` }))
    },
    get overscan() {
      return fastScrollActive() ? Math.min(FAST_SCROLL_OVERSCAN, renderOverscan()) : renderOverscan()
    },
    paddingEnd: 64,
    rangeExtractor: (range) => {
      const rows = timelineRows()
      const fast = fastScrolling()
      const viewportHeight = listSize().height
      const overscan = fast ? Math.min(FAST_SCROLL_OVERSCAN, renderOverscan()) : renderOverscan()
      const maxRows = fast ? Math.min(FAST_SCROLL_MAX_OVERSCAN, renderOverscan()) : renderOverscan()
      const minPixels = fast
        ? Math.max(FAST_SCROLL_MIN_OVERSCAN_PX, Math.round(viewportHeight * 0.6))
        : Math.max(NORMAL_MIN_OVERSCAN_PX, Math.round(viewportHeight * 0.75))
      const indexes = expandOverscanRange({
        startIndex: range.startIndex,
        endIndex: range.endIndex,
        count: range.count,
        minRows: overscan,
        maxRows,
        minPixels,
        sizeOf: rowSizeAt,
      })
      const options = estimatorOptions()
      const costOf = (index: number) => rowRenderCost(rows[index] ?? unknownRow, options)
      let visibleCost = 0
      for (let index = range.startIndex; index <= range.endIndex; index++) visibleCost += costOf(index)
      const budget = visibleCost * (fast ? FAST_SCROLL_BUDGET_SHARE : OVERSCAN_COST_MULTIPLIER) + OVERSCAN_COST_BASE
      const trimmed = trimRangeToBudget({
        indexes,
        startIndex: range.startIndex,
        endIndex: range.endIndex,
        costOf,
        budget,
        // Row and pixel floors per side guard against budget-starved windows or
        // stacks of tiny rows evicting an adjacent tall row before it enters view.
        minPerSide: fast ? 1 : 3,
        minPixelsPerSide: minPixels,
        sizeOf: rowSizeAt,
      })
      const active = activeAssistantRowIndex()
      const findKey = activeFindRowKey()
      const findIndex = findKey ? timelineIndexByKey().get(findKey) : undefined
      const lastIndex = rows.length - 1
      return [
        ...new Set([
          ...resizePinnedIndexes,
          ...trimmed,
          ...(active === undefined ? [] : [active]),
          // Keep the active find target row mounted while positioning a match so
          // scrolling deep into a tall row before its measured height commits
          // cannot evict the row and trigger a mount/unmount oscillation loop.
          ...(findIndex === undefined ? [] : [findIndex]),
          // While pinned to the bottom the tail row must stay mounted so the
          // follow scroll and its live measurement never unmount.
          ...(lastIndex >= 0 && props.navigationState().following ? [lastIndex] : []),
        ]),
      ].sort((a, b) => a - b)
    },
    onChange: (instance) => {
      if (!canLayout()) return
      const start = instance.range?.startIndex ?? -1
      const end = instance.range?.endIndex ?? -1
      if (visibleRange.start === start && visibleRange.end === end) return
      setVisibleRange({ start, end })
      // Wheel-driven range changes only mount rows; their ResizeObserver will
      // request a batch if a measured height actually changes. Avoid reading
      // scrollTop against a freshly dirtied long Markdown subtree here.
      if (instance.isScrolling) return
      viewport.schedule("range")
    },
  })
  virtualizerRef = virtualizer
  let prewarmTimer: number | undefined
  let cancelPrewarmIdle: (() => void) | undefined
  let lastWheelAt = -Infinity
  let prewarmRetry = 0
  const schedulePrewarm = () => {
    if (!canLayout() || prewarmTimer !== undefined || cancelPrewarmIdle) return
    prewarmTimer = window.setTimeout(() => {
      prewarmTimer = undefined
      const run = () => {
        cancelPrewarmIdle = undefined
        if (!canLayout()) return
        if (performance.now() - lastWheelAt < 300) return schedulePrewarm()
        const root = listRoot()
        if (!root?.isConnected || activeNavigation()) return
        const top = root.scrollTop
        const limit = listSize().height * 5
        let pending = false
        const candidate = pickIdlePrewarmRow(virtualizer.getVirtualItems(), top, limit, (item) => {
          const row = timelineRows()[item.index]
          if (row?._tag !== "AssistantPart" || row.group.type !== "part") return false
          const part = getMessagePart(row.group.ref.messageID, row.group.ref.partID)
          if (part?.type !== "text" || timelinePartIsLive(part) || !isLongMathText(part.text)) return false
          const element = root.querySelector<HTMLElement>(`[data-index="${item.index}"]`)
          if (!element) return false
          if (!element.querySelector('[data-markdown-rendered-stage="full"]')) {
            pending = true
            return false
          }
          return true
        })
        if (!candidate) {
          if (pending && prewarmRetry++ < 3) schedulePrewarm()
          return
        }
        prewarmRetry = 0
        const key = String(candidate.key)
        if (prewarm.key === key) return
        if (lagging()) timelineLag("prewarm", `index=${candidate.index} key=${key}`)
        setPrewarm("key", key)
      }
      if (typeof window.requestIdleCallback === "function") {
        const id = window.requestIdleCallback(run, { timeout: 1_000 })
        cancelPrewarmIdle = () => window.cancelIdleCallback(id)
      } else {
        const id = window.setTimeout(run, 0)
        cancelPrewarmIdle = () => window.clearTimeout(id)
      }
    }, 400)
  }
  const resizeItem = virtualizer.resizeItem
  // The turn owning the topmost visible row: every timeline row is tagged with
  // its turn's userMessageID, so the visible range start names the turn the
  // reader is currently in (the user-message rail highlights it).
  const viewportTurnId = createMemo(() => {
    const rows = timelineRows()
    const start = visibleRange.start
    if (start < 0 || rows.length === 0) return undefined
    return rows[Math.min(start, rows.length - 1)].userMessageID
  })
  createEffect(() => {
    if (!canLayout()) return
    const turn = viewportTurnId()
    untrack(() => props.onViewportTurnChange?.(turn))
  })
  const cacheCommittedRowHeight = (rowKey: string, size: number) => {
    const currentRow = timelineRowByKey().get(rowKey)
    if (!currentRow) return
    timelineRowCache.setMeasured(rowKey, size, measurementVersion(currentRow), estimatorWidth())
  }
  virtualizer.resizeItem = (index, size) => {
    if (!canLayout()) return
    const profiling = lagging()
    const started = profiling ? performance.now() : 0
    const item = virtualizer.measurementsCache[index]
    const previous = item ? (virtualizer.itemSizeCache.get(item.key) ?? item.size) : undefined
    const root = listRoot()
    const beforeScroll = profiling ? (root?.scrollTop ?? 0) : 0
    const rowElement = profiling ? root?.querySelector<HTMLElement>(`[data-index="${index}"]`) : undefined
    const rowTop =
      profiling && root && rowElement ? rowElement.getBoundingClientRect().top - root.getBoundingClientRect().top : 0
    const stages = profiling
      ? [...(rowElement?.querySelectorAll<HTMLElement>('[data-component="markdown"]') ?? [])]
          .map((node) => `${node.dataset.markdownStage ?? "none"}/${node.dataset.markdownRenderedStage ?? "none"}`)
          .join(",") || "none"
      : "none"
    const visibility = profiling && rowElement ? getComputedStyle(rowElement).contentVisibility : "none"
    let pinned = 0
    if (root && previous !== undefined && Math.abs(size - previous) > listSize().height) {
      const view = root.getBoundingClientRect()
      resizePinnedIndexes = [...root.querySelectorAll<HTMLElement>("[data-index]")]
        .filter((element) => {
          const rect = element.getBoundingClientRect()
          return rect.bottom > view.top && rect.top < view.bottom
        })
        .map((element) => Number(element.dataset.index))
      pinned = resizePinnedIndexes.length
      if (resizePinFrame !== undefined) cancelAnimationFrame(resizePinFrame)
      resizePinFrame = requestAnimationFrame(() => {
        resizePinFrame = requestAnimationFrame(() => {
          resizePinFrame = undefined
          resizePinnedIndexes = []
        })
      })
    }
    const row = timelineRows()[index]
    const live =
      row?._tag === "AssistantPart" && row.userMessageID === activeMessageID() && row.group.type === "part"
        ? getMessagePart(row.group.ref.messageID, row.group.ref.partID)
        : undefined
    const streaming = live?.type === "text" || live?.type === "reasoning"
    geometryTrace.record({ type: "measure", index, key: String(item?.key ?? ""), previous, next: size, streaming })
    viewport.measure(previous, size, streaming)
    resizeItem(index, size)
    const afterScroll = profiling ? (root?.scrollTop ?? 0) : 0
    const duration = profiling ? performance.now() - started : 0
    if (profiling && (duration >= 4 || pinned > 0 || Math.abs(size - (previous ?? size)) >= 1)) {
      timelineLag(
        "resize",
        `index=${index} key=${String(item?.key ?? "none")} previous=${Math.round(previous ?? 0)} next=${Math.round(size)} delta=${Math.round(size - (previous ?? size))} rowTop=${Math.round(rowTop)} stages=${stages} visibility=${visibility} scrollBefore=${Math.round(beforeScroll)} scrollAfter=${Math.round(afterScroll)} scrollDelta=${Math.round(afterScroll - beforeScroll)} pinned=${pinned} rendered=${virtualizer.getVirtualItems().length} duration=${Math.round(duration)}`,
      )
      const scope = activation
      requestAnimationFrame(() => {
        if (!canLayout() || scope !== activation) return
        timelineLag(
          "resize-frame",
          `index=${index} key=${String(item?.key ?? "none")} scrollBefore=${Math.round(beforeScroll)} scrollFrame=${Math.round(root?.scrollTop ?? 0)} scrollDelta=${Math.round((root?.scrollTop ?? 0) - beforeScroll)}`,
        )
      })
    }
  }
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false
  // The Solid adapter reconciles items in place (by index), so freeze copies,
  // not its live store proxies. Keep the scroll extent frozen too: changes
  // while hidden must not clamp the browser's preserved scrollTop on return.
  const virtualSnapshot = createMemo<ReturnType<typeof snapshotVirtualItems<VirtualItem>>>((previous) => {
    if (!canLayout()) return previous
    return snapshotVirtualItems(virtualizer.getVirtualItems().map((item) => ({ ...item })))
  }, snapshotVirtualItems([]))
  const virtualHeight = createMemo<number>(
    (previous) => (canLayout() ? virtualizer.getTotalSize() : previous),
    untrack(() => virtualizer.getTotalSize()),
  )
  const rowCount = createMemo(() => timelineRows().length)
  createEffect(on(rowCount, () => viewport.schedule("layout")))
  const anchorItem = (key: string) => {
    const index = timelineIndexByKey().get(key)
    if (index === undefined) return undefined
    // Sparse lazy caches materialize a row only when its numeric index is read.
    const item = virtualizer.measurementsCache[index]
    return item && String(item.key) === key ? item : undefined
  }
  const virtualItemByKey = createMemo(() => virtualSnapshot().byKey)
  const virtualRowKeys = createMemo(() => virtualSnapshot().keys)
  const positionMessage = (id: string, source: "reveal" | "measure" | "layout", behavior: ScrollBehavior = "auto") => {
    if (!canLayout()) return
    const token = currentNavigationToken()
    const root = listRoot()
    const index = messageRowIndex().get(id)
    if (!root) return
    const totalSize = virtualizer.getTotalSize()
    const item = index === undefined ? undefined : virtualizer.measurementsCache[index]
    const anchor = item ? undefined : root.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
    if (!item && !anchor) {
      if (source === "layout")
        console.debug(
          `[timeline] message-position-wait sid=${sessionID() ?? "none"} id=${id} index=${index ?? "none"} phase=${props.navigationState().phase} historyPending=${props.navigationState().historyPending}`,
        )
      return
    }
    const inset = Number.parseFloat(getComputedStyle(root).getPropertyValue("--session-title-inset")) || 0
    if (virtualContent) virtualContent.style.height = `${totalSize}px`
    const top = timelineMessageScrollTop({
      rowStart: item?.start ?? anchor!.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop,
      totalSize,
      viewportHeight: listSize().height,
      inset,
    })
    // Publish the new extent before scrolling so Chromium cannot clamp to the
    // previous batch's maximum. This runs inside the height-commit transaction.
    if (Math.abs(top - root.scrollTop) > 0.5) {
      console.debug(
        `[timeline] message-position sid=${sessionID() ?? "none"} id=${id} source=${source} index=${index} targetTop=${Math.round(top)} delta=${Math.round(top - root.scrollTop)} total=${Math.round(totalSize)}`,
      )
      applyPosition(root, top, "navigation", token, "message")
    }
    if (Math.abs(top - root.scrollTop) <= 2 && props.navigationState().phase === "seeking")
      props.onNavigationSettled?.(token, true)
  }
  createEffect(
    on(
      // A loaded row can align before the seek begins or its fetch releases.
      // Retry completion on that handoff even when no geometry changes follow.
      () =>
        [
          canLayout(),
          props.navigationState().positionTarget,
          props.navigationState().phase,
          props.navigationState().historyPending,
          messageRowIndex(),
          listRoot(),
        ] as const,
      ([ready, id]) => {
        if (ready && id) positionMessage(id, "layout")
      },
    ),
  )
  const refreshUserScrollAnchors = (root: HTMLDivElement, scrollTop: number) => {
    const items = virtualizer.measurementsCache
    const geometry = { scrollTop, clientHeight: listSize().height }
    viewportAnchor = captureVirtualViewportAnchor(geometry, items, programmaticScrollDelta)
    readingAnchor = captureVirtualViewportAnchor(geometry, items, programmaticScrollDelta, READING_LINE_RATIO)
  }

  const clearNavigationAnchors = (source: MessageNavigationTarget["kind"]) => {
    if (!canLayout()) return
    inputProvenance = undefined
    navigationResetAt = performance.now()
    console.debug(
      `[timeline] navigation-reset sid=${sessionID() ?? "none"} source=${source} top=${String(Math.round(listRoot()?.scrollTop ?? 0))} viewport=${viewportAnchor?.key ?? "none"} reading=${readingAnchor?.key ?? "none"} bottom=${String(props.navigationState().following)}`,
    )
    // Message/find navigation supersedes any viewport/bottom anchor. Keeping an
    // anchor captured at the old window would restore that window when the
    // target row is measured, immediately undoing scrollToIndex.
    viewportAnchor = undefined
    readingAnchor = undefined
    // A disclosure toggle itself requests reading mode; only real navigation cancels it.
    if (source !== "reading" && disclosureAnchor) {
      console.debug(`[timeline] disclosure-anchor cancel reason=navigation-${source} key=${disclosureAnchor.key}`)
      disclosureAnchor = undefined
    }
    const root = listRoot()
    if (root) scrollRuntime.rebase(root.scrollTop)
    if (source === "reading" && root) refreshUserScrollAnchors(root, root.scrollTop)
  }

  // --- Session find ---
  const prepareFindNavigation = (target: FindNavigationTarget) => {
    if (canLayout()) props.onFindNavigate(target)
  }
  const prepareMessageNavigation = (target: MessageNavigationTarget) => clearNavigationAnchors(target.kind)
  const sessionFind = createSessionFind({
    virtualizer,
    listRoot,
    active: canLayout,
    timelineRows,
    rowByKey: timelineRowByKey,
    getMessageParts,
    sessionID,
    onNavigate: prepareFindNavigation,
    onRelease: (reason) => {
      if (canLayout()) props.onFindRelease?.(reason)
    },
  })

  // Trigger exact text-level find + center-scroll + highlight when arriving from global content search.
  const [searchJumpTick, setSearchJumpTick] = createSignal(0)
  if (typeof window !== "undefined") {
    const onSearchJump = () => setSearchJumpTick((tick) => tick + 1)
    window.addEventListener(SESSION_SEARCH_JUMP_EVENT, onSearchJump)
    onCleanup(() => window.removeEventListener(SESSION_SEARCH_JUMP_EVENT, onSearchJump))
  }
  createEffect(() => {
    searchJumpTick()
    if (!canLayout()) return
    const sid = sessionID()
    const jump = peekPendingSearchJump(sid)
    if (!jump) return
    const rows = timelineRows()
    if (rows.length === 0) return
    const hasTarget = rows.some((row) => {
      if (row._tag === "UserMessage") {
        if (jump.messageID && row.userMessageID === jump.messageID) return true
        if (jump.partID) return getMessageParts(row.userMessageID).some((p) => p.id === jump.partID)
        return false
      }
      if (row._tag === "AssistantPart") {
        const refs = row.group.type === "part" ? [row.group.ref] : row.group.refs
        return refs.some(
          (ref) => (jump.partID && ref.partID === jump.partID) || (jump.messageID && ref.messageID === jump.messageID),
        )
      }
      return false
    })
    if (!hasTarget) return
    const consumed = consumePendingSearchJump(sid)
    if (!consumed) return
    requestAnimationFrame(() => {
      sessionFind.openFind(consumed.query, { messageID: consumed.messageID, partID: consumed.partID })
    })
  })
  createEffect(() => {
    virtualRowKeys()
    sessionFind.refreshHighlights()
  })
  createEffect(() => {
    if (!canLayout()) return
    const open = sessionFind.open()
    untrack(() => props.onFindOpenChange?.(open))
  })

  if (lagDebug) {
    let lastRenderTrace = ""
    createEffect(() => {
      if (!canLayout()) return
      const rows = timelineRows()
      const snapshot = virtualSnapshot()
      const messageCount = sessionMessages().length
      const trace = `${sessionID() ?? "none"}:${messageCount}:${rows.length}:${snapshot.keys.length}:${snapshot.keys[0] ?? "none"}:${snapshot.keys.at(-1) ?? "none"}`
      if (trace === lastRenderTrace) return
      lastRenderTrace = trace
      if (debugWindow) {
        const root = listRoot()
        const states = (debugWindow.__opencodeTimelineStates ??= {})
        states[ownerSessionKey] = {
          sessionID: sessionID(),
          ownerSessionKey,
          rowCount: rows.length,
          messageCount,
          initialMeasurementCount: initialMeasurements.length,
          mountedKeys: [...snapshot.keys],
          scrollTop: root?.scrollTop ?? 0,
          scrollHeight: root?.scrollHeight ?? 0,
          clientHeight: root?.clientHeight ?? 0,
        }
      }
      console.debug(
        `[timeline] render-state sid=${sessionID() ?? "none"} messages=${String(messageCount)} rows=${String(rows.length)} virtual=${String(snapshot.keys.length)} first=${snapshot.keys[0] ?? "none"} last=${snapshot.keys.at(-1) ?? "none"}`,
      )
    })
  }

  let overscanTimer: number | undefined
  let contentReady = false
  createEffect(() => {
    if (!canLayout() || contentReady) return
    const rows = timelineRows().length
    const messages = sessionMessages().length
    if (messages > 0 && rows === 0) return
    contentReady = true
    markSessionProfile(
      id,
      "timeline-rows-ready",
      `rows=${String(rows)} messages=${String(messages)} cachedMeasurements=${String(hasCachedMeasurements)}`,
    )
    untrack(() => props.onContentReady?.({ sessionKey: ownerSessionKey, rows, cached: hasCachedMeasurements }))
  })
  onMount(() => {
    const id = sessionID()
    console.debug(
      `[timeline] mount session=${id ?? "none"} owner=${ownerSessionKey} cached=${String(hasCachedMeasurements)} rows=${String(timelineRows().length)}`,
    )
    if (id) markSessionProfile(id, "timeline-mounted", `cachedMeasurements=${String(hasCachedMeasurements)}`)
  })

  onCleanup(() => {
    mounted = false
    console.debug(`[timeline] unmount session=${id} owner=${ownerSessionKey}`)
    if (debugWindow?.__opencodeTimelineStates) delete debugWindow.__opencodeTimelineStates[ownerSessionKey]
    restoreScrollTopDebug?.()
  })

  let restoreScrollTopDebug: (() => void) | undefined
  const bindListRoot = (root: HTMLDivElement) => {
    if (root === listRoot()) return
    restoreScrollTopDebug?.()
    setListRoot(root)
    if (lagDebug) {
      const prototypeDescriptor = (() => {
        let current: object | null = root
        while (current) {
          const descriptor = Object.getOwnPropertyDescriptor(current, "scrollTop")
          if (descriptor)
            return descriptor as PropertyDescriptor & {
              get?: () => number
              set?: (value: number) => void
            }
          current = Object.getPrototypeOf(current)
        }
        return undefined
      })()
      if (prototypeDescriptor?.set && prototypeDescriptor.get) {
        const originalScrollTo = root.scrollTo.bind(root)
        const originalScrollBy = root.scrollBy.bind(root)
        Object.defineProperty(root, "scrollTop", {
          configurable: true,
          get: () => prototypeDescriptor.get!.call(root),
          set: (value: number) => {
            const before = prototypeDescriptor.get!.call(root)
            prototypeDescriptor.set!.call(root, value)
            const after = prototypeDescriptor.get!.call(root)
            recordTimelineDebug(
              `[lag] scrollTop-set before=${Math.round(before)} requested=${Math.round(value)} after=${Math.round(after)} stack=${new Error().stack?.split("\\n").slice(2, 6).join("|") ?? "none"}`,
            )
          },
        })
        root.scrollTo = ((...args: Parameters<HTMLDivElement["scrollTo"]>) => {
          recordTimelineDebug(
            `[lag] scrollTo-call args=${args.map((value) => (typeof value === "object" ? JSON.stringify(value) : String(value))).join(",")} before=${Math.round(root.scrollTop)} stack=${new Error().stack?.split("\\n").slice(2, 6).join("|") ?? "none"}`,
          )
          originalScrollTo(...args)
        }) as HTMLDivElement["scrollTo"]
        root.scrollBy = ((...args: Parameters<HTMLDivElement["scrollBy"]>) => {
          recordTimelineDebug(
            `[lag] scrollBy-call args=${args.map((value) => (typeof value === "object" ? JSON.stringify(value) : String(value))).join(",")} before=${Math.round(root.scrollTop)} stack=${new Error().stack?.split("\\n").slice(2, 6).join("|") ?? "none"}`,
          )
          originalScrollBy(...args)
        }) as HTMLDivElement["scrollBy"]
        restoreScrollTopDebug = () => {
          Reflect.deleteProperty(root, "scrollTop")
          root.scrollTo = originalScrollTo
          root.scrollBy = originalScrollBy
          restoreScrollTopDebug = undefined
        }
      }
    }
  }

  let hasBound = false
  let wasDeactivated = false
  const activateViewport = (root: HTMLDivElement, content: HTMLDivElement) => {
    const scope = (activation = {})
    const isCurrent = () => activation === scope && active() && root.isConnected
    // A quick switch away from a cold mount can happen before its rows have
    // ever been laid out. Keep that viewport on the normal settle path.
    const resumed = wasDeactivated && firstLayoutSettled()
    wasDeactivated = false
    console.debug(`[timeline] viewport-bind sid=${id} resumed=${resumed}`)

    let viewportInitialized = false
    let pendingRestore: TabReadingPosition | undefined
    let frame: number | undefined
    let fallbackFrame: number | undefined

    // The host restores scroll intent against the preserved DOM before fresh
    // estimates change the extent. Bind only once per activation.
    const release = props.bindViewport(
      {
        sessionKey: ownerSessionKey,
        root,
        content,
        capture: (top) => {
          const item = virtualizer.getVirtualItemForOffset(top)
          if (item) return { key: String(item.key), offset: item.start - top }
        },
        restore: (position) => {
          pendingRestore = position
        },
        prepareNavigation: (target) => {
          if (isCurrent()) prepareMessageNavigation(target)
        },
      },
      { resumed },
    )
    hasBound = true

    const updateViewportSize = (width: number, height: number) => {
      if (width <= 0 || height <= 0) return
      const previous = listSize()
      if (width === previous.width && height === previous.height) return
      batch(() => {
        setListSize({ width, height })
        reportVirtualRect?.({ width: Math.round(width), height: Math.round(height) })
      })
      viewport.schedule("layout")
    }

    const runInitialWarmRestore = () => {
      // Initial setup does not know the viewport width and accepts cached rows
      // provisionally. Preserve compatible itemSizeCache entries; a full
      // measure() would otherwise discard every valid cached height on each
      // mount and defeat the row cache. Rebuild only when at least one restored
      // measurement came from a meaningfully different width.
      const incompatibleWidths = initialMeasurements.filter((item) => {
        const cached = timelineRowCache.get(String(item.key))
        return cached && !timelineMeasurementsMatchWidth(cached.width, estimatorWidth())
      })
      const cachedWidthCompatible = incompatibleWidths.length === 0
      if (!cachedWidthCompatible) {
        // Leaving stale offscreen widths in the shared cache would invalidate
        // every later warm return, even after visible rows have been repaired.
        for (const item of incompatibleWidths) timelineRowCache.evict(String(item.key))
        virtualizer.measure()
        console.debug(`[timeline] cache-invalidate sid=${sessionID()} reason=width rows=${incompatibleWidths.length}`)
      }
      // Cache hits resolve in microtasks, before the browser's first paint. Keep
      // cold/prefetched data covered, but do not animate a spinner over a fully
      // restored viewport just to wait for three otherwise identical frames.
      queueMicrotask(() => {
        if (!isCurrent()) return
        const id = sessionID()
        const empty = () =>
          !!id &&
          timelineRows().length === 0 &&
          sessionMessages().length === 0 &&
          sync.data.session_history?.[id]?.complete === true
        if ((!hasCachedMeasurements && !empty()) || !cachedWidthCompatible) {
          console.debug(`[timeline] warm-restore miss sid=${sessionID()} reason=measurements`)
          return
        }
        const state = props.navigationState()
        if (state.sessionKey !== ownerSessionKey) return
        const token = currentNavigationToken()
        if (state.following) {
          if (virtualContent) {
            const nextHeight = `${virtualizer.getTotalSize()}px`
            if (virtualContent.style.height !== nextHeight) virtualContent.style.height = nextHeight
          }
          applyPosition(root, root.scrollHeight - root.clientHeight, "initial", token)
        } else if (state.target?.kind === "message" || state.target?.kind === "anchor") {
          positionMessage(state.target.id, "layout")
        } else if (state.target?.kind !== "reading") {
          return
        }
        queueMicrotask(() => {
          if (!isCurrent()) return
          const current = props.navigationState()
          if (current.sessionKey !== token.sessionKey || current.generation !== token.generation) return
          const hydrated = hydrateCachedViewportTools(root)
          if (hydrated) console.debug(`[timeline] warm-tools sid=${id} hydrated=${hydrated}`)
          const heights = new Map(initialMeasurements.map((item) => [String(item.key), item.size]))
          const inspection = empty()
            ? { ready: true, reason: "empty-session", repairs: [] }
            : inspectCachedTimelineLayout(root, (key) => heights.get(key))
          const ready = inspection.ready
          const bottom =
            !props.navigationState().following || Math.abs(root.scrollHeight - root.clientHeight - root.scrollTop) <= 1
          const positioned =
            current.target?.kind === "live" || current.target?.kind === "reading" || current.phase === "settled"
          console.debug(
            `[timeline] warm-restore ${ready && bottom && positioned ? "hit" : "miss"} sid=${sessionID()} ready=${ready} bottom=${bottom} positioned=${positioned} reason=${inspection.reason}`,
          )
          if (inspection.repairs.length) {
            // Finish every DOM read above before invalidating geometry and writing repairs.
            for (const repair of inspection.repairs) {
              const index = timelineIndexByKey().get(repair.key)
              if (index === undefined) continue
              timelineRowCache.evict(repair.key)
              virtualizer.itemSizeCache.delete(repair.key)
              const measured = rowHeightHandlers.get(repair.key)?.(repair.height) ?? repair.height
              virtualizer.resizeItem(index, measured)
              console.debug(`[timeline] cache-repair sid=${id} key=${repair.key} height=${measured}`)
            }
          }
          if (ready && bottom && positioned) props.onWarmReady?.(ownerSessionKey)
        })
      })
    }

    const initializeViewport = (width: number, height: number) => {
      if (viewportInitialized || !isCurrent()) return
      viewportInitialized = true
      if (fallbackFrame !== undefined) {
        cancelAnimationFrame(fallbackFrame)
        fallbackFrame = undefined
      }

      const state = props.navigationState()
      const navigating = !!activeNavigation()
      const restore = navigating ? undefined : pendingRestore
      pendingRestore = undefined
      if (navigating) viewportAnchor = undefined

      // Read all viewport geometry once while layout is clean, then perform at
      // most one scrollTop write before flipping viewportReady.
      const clientHeight = root.clientHeight || height
      let scrollHeight = root.scrollHeight
      let top = root.scrollTop
      const maxTop = Math.max(0, scrollHeight - clientHeight)

      if (restore) {
        const size = virtualizer.getTotalSize()
        if (content.style.height !== `${size}px`) {
          content.style.height = `${size}px`
          scrollHeight = Math.max(clientHeight, size)
        }
        const result = restoreTabPosition(restore, anchorItem, scrollHeight - clientHeight)
        viewportAnchor = result.anchor
        top = result.top
      } else if (resumed && state.sessionKey === ownerSessionKey && state.following && !navigating) {
        // Content may have grown while the view was inactive.
        top = maxTop
      }

      if (Math.abs(root.scrollTop - top) > 0.5) {
        geometryTrace.record({ type: "restore", before: root.scrollTop, requested: top })
        root.scrollTop = top
      }
      scrollLedger.reset(top)
      syncFastScroll(false)
      programmaticScrollDelta = 0
      batch(() => {
        updateViewportSize(width, height)
        reportVirtualOffset?.(top, false)
        const range = virtualizer.range
        setVisibleRange({ start: range?.startIndex ?? -1, end: range?.endIndex ?? -1 })
        setViewportReady(true)
      })
      props.onScheduleScrollState(root, { scrollTop: top, scrollHeight, clientHeight })

      schedulePrewarm()
      if (!resumed) runInitialWarmRestore()
    }

    let observer: ResizeObserver | undefined
    let rows: ResizeObserver | undefined
    let handleSectionResize: ((event: Event) => void) | undefined
    let handleDisclosureClick: ((event: MouseEvent) => void) | undefined
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        if (!isCurrent()) return
        const entry = entries[0]
        if (!entry) return
        const border = entry.borderBoxSize?.[0]
        const width = border?.inlineSize ?? entry.contentRect.width
        const height = border?.blockSize ?? entry.contentRect.height
        if (!viewportInitialized) {
          if (width <= 0 || height <= 0) return
          initializeViewport(width, height)
          return
        }
        updateViewportSize(width, height)
      })
      observer.observe(root, { box: "border-box" })
      handleSectionResize = (event: Event) => {
        if (!isCurrent()) return
        const custom = event as CustomEvent<{ delta?: number }>
        const delta = custom.detail?.delta
        event.preventDefault()
        if (typeof delta !== "number" || !Number.isFinite(delta) || Math.abs(delta) < 0.5) return
        const target = event.target instanceof HTMLElement ? event.target : undefined
        const rowEl = target?.closest<HTMLElement>("[data-timeline-key]")
        const rowKey = rowEl?.dataset.timelineKey
        const skip = (result: "navigation" | "following" | "disclosure" | "no-row" | "off-line") =>
          geometryTrace.record({ type: "section", key: rowKey, delta, applied: 0, result })
        if (activeNavigation()) return skip("navigation")
        if (props.navigationState().following) return skip("following")
        // The disclosure anchor already pins the toggled row exactly.
        if (disclosureAnchor && performance.now() <= disclosureAnchor.until) return skip("disclosure")
        if (!rowKey || !rowEl) return skip("no-row")
        const coversReadingLine = readingAnchor
          ? readingAnchor.key === rowKey
          : (() => {
              const vr = root.getBoundingClientRect()
              const rr = rowEl.getBoundingClientRect()
              const line = vr.top + vr.height * READING_LINE_RATIO
              return rr.top <= line && rr.bottom >= line
            })()
        if (!coversReadingLine) return skip("off-line")
        const applied = scrollRuntime.apply(root, root.scrollTop + delta, "layout", currentNavigationToken(), "section")
        geometryTrace.record({ type: "section", key: rowKey, delta, applied, result: "applied" })
        if (Math.abs(applied) >= 0.5) {
          if (viewportAnchor) viewportAnchor = { ...viewportAnchor, offset: viewportAnchor.offset - applied }
          if (readingAnchor) readingAnchor = { ...readingAnchor, offset: readingAnchor.offset - applied }
        }
        if (lagging()) {
          timelineLag(
            "section-anchor",
            `key=${rowKey} delta=${Math.round(delta)} applied=${Math.round(applied)} top=${Math.round(root.scrollTop)}`,
          )
        }
      }
      root.addEventListener("opencode:markdown-section-resize", handleSectionResize)
      // Capture phase: runs before the trigger's own (delegated) click handler
      // flips the state, so the row offset is the pre-toggle position.
      handleDisclosureClick = (event: MouseEvent) => {
        if (!isCurrent() || activeNavigation()) return
        const target = event.target instanceof Element ? event.target : undefined
        const trigger = target?.closest<HTMLElement>("[aria-expanded]:not([aria-haspopup]), [data-slot=injected-prompt-trigger]")
        if (!trigger || !root.contains(trigger)) return
        const key = trigger.closest<HTMLElement>("[data-timeline-key]")?.dataset.timelineKey
        const item = key ? anchorItem(key) : undefined
        if (!key || !item) return
        disclosureAnchor = { key, offset: item.start - root.scrollTop, until: performance.now() + DISCLOSURE_ANCHOR_MS }
        console.debug(
          `[timeline] disclosure-anchor capture key=${key} slot=${trigger.dataset.slot ?? trigger.tagName} expanded=${trigger.getAttribute("aria-expanded") ?? "none"} offset=${Math.round(disclosureAnchor.offset)} start=${Math.round(item.start)} top=${Math.round(root.scrollTop)} following=${String(props.navigationState().following)}`,
        )
        // Layout writes are owned by reading mode; leave live-bottom follow so
        // the toggled row stays put instead of being snapped to the bottom.
        if (props.navigationState().target?.kind !== "reading") props.onReadingTakeover?.()
      }
      root.addEventListener("click", handleDisclosureClick, true)
      rows = rowObserver = new ResizeObserver((entries) => {
        if (!isCurrent()) return
        for (const entry of entries) {
          const element = entry.target as HTMLElement
          const key = elementRowKey.get(element)
          const size = heightFromResizeObserverEntry(entry)
          if (key && size !== undefined) scheduleObserverMeasurement(key, element, size)
        }
      })
      for (const element of rowElements.values()) rows.observe(element, { box: "border-box" })
      // Initial parent positioning may write without delivering a scroll event;
      // defer fallback measurement past the first frame's ResizeObserver pass.
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (!isCurrent()) return
        if (!viewportInitialized) {
          fallbackFrame = requestAnimationFrame(() => {
            fallbackFrame = undefined
            if (!isCurrent() || viewportInitialized) return
            initializeViewport(root.clientWidth, root.clientHeight)
          })
          return
        }
        if (!virtualizer.isScrolling) reportVirtualOffset?.(root.scrollTop, false)
      })
    } else {
      initializeViewport(root.clientWidth, root.clientHeight)
    }

    if (renderOverscan() < normalTimelineOverscan) {
      overscanTimer = window.setTimeout(() => {
        overscanTimer = undefined
        if (isCurrent()) setRenderOverscan(normalTimelineOverscan)
      }, overscanExpansionDelayMs)
    }

    onCleanup(() => {
      activation = undefined
      pendingRestore = undefined
      setViewportReady(false)
      release()
      console.debug(`[timeline] viewport-release sid=${id}`)
      observer?.disconnect()
      if (handleSectionResize) root.removeEventListener("opencode:markdown-section-resize", handleSectionResize)
      if (handleDisclosureClick) root.removeEventListener("click", handleDisclosureClick, true)
      disclosureAnchor = undefined
      rows?.disconnect()
      rowObserver = undefined
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (fallbackFrame !== undefined) cancelAnimationFrame(fallbackFrame)
      clearOffsetReset()
      viewport.reset()
      bottomElasticity.cancel()
      bottomDetector.cancel()
      viewportAnchor = undefined
      readingAnchor = undefined
      navigationResetAt = 0
      inputProvenance = undefined
      touchGesture = undefined
      touchOrigin = undefined
      observerMeasurements.clear()
      if (observerMeasurementFrame !== undefined) cancelAnimationFrame(observerMeasurementFrame)
      observerMeasurementFrame = undefined
      if (resizePinFrame !== undefined) cancelAnimationFrame(resizePinFrame)
      resizePinFrame = undefined
      resizePinnedIndexes = []
      if (overscanTimer !== undefined) window.clearTimeout(overscanTimer)
      overscanTimer = undefined
      if (prewarmTimer !== undefined) window.clearTimeout(prewarmTimer)
      prewarmTimer = undefined
      cancelPrewarmIdle?.()
      cancelPrewarmIdle = undefined
    })
  }
  createEffect(
    on(
      () => [active(), listRoot()] as const,
      ([enabled, root]) => {
        if (!enabled) {
          wasDeactivated = hasBound
          return
        }
        if (root?.isConnected && virtualContent) activateViewport(root, virtualContent)
      },
    ),
  )
  let touchSequence = 0
  const markBoundaryGesture = (
    root: HTMLDivElement,
    target: EventTarget | null,
    delta: number,
    kind: "wheel" | "touch" = "wheel",
  ): boolean => {
    const nested = boundaryTarget(root, target)
    if (
      nested === root ||
      shouldMarkBoundaryGesture({
        delta,
        scrollTop: nested.scrollTop,
        scrollHeight: nested.scrollHeight,
        clientHeight: nested.clientHeight,
      })
    ) {
      props.onMarkScrollGesture(root, {
        delta,
        top: root.scrollTop,
        kind,
        gestureId: kind === "touch" ? `touch-${touchSequence}` : undefined,
      })
      return true
    }
    return false
  }
  const canPullBottom = (root: HTMLElement, target: EventTarget | null) => {
    const nested = boundaryTarget(root, target)
    return (
      nested === root ||
      atPhysicalBottom({
        scrollTop: nested.scrollTop,
        scrollHeight: nested.scrollHeight,
        clientHeight: nested.clientHeight,
        threshold: 1,
      })
    )
  }
  let touchGesture: number | undefined
  let touchOrigin: number | undefined
  let inputProvenance: { kind: "wheel" | "touch" | "controlled"; direction: "up" | "down" | "other" } | undefined
  const bottomDetector = createTimelineBottomDetector({
    canCheck: () => {
      const root = listRoot()
      return !!root && root.isConnected && canLayout() && !activeNavigation()
    },
    atBottom: (root) => atPhysicalBottom(root),
    onReturnBottom: (root, cachedGap) => {
      if (lagging())
        timelineLag(
          "return-bottom",
          `cachedGap=${Math.round(cachedGap)} physicalGap=${Math.round(physicalScrollGap(root))}`,
        )
      props.onUserMotion?.({ direction: "down", atBottom: true })
    },
  })
  onCleanup(() => bottomDetector.cancel())
  const handleScroll = (
    geometry: { scrollTop: number; scrollHeight: number; clientHeight: number },
    event: Event & { currentTarget: HTMLDivElement },
  ) => {
    const root = event.currentTarget
    if (!canLayout() || root !== listRoot() || !root.isConnected) return
    const user = inputProvenance !== undefined
    const motion = scrollLedger.observe(geometry.scrollTop, { user: user && !activeNavigation() })
    syncFastScroll(motion.fast)
    geometryTrace.record({
      type: "scroll",
      top: geometry.scrollTop,
      displacement: motion.displacement,
      system: motion.compensationDelta,
      user: motion.userDisplacement,
      gesture: user,
      navigation: !!activeNavigation(),
    })
    if (lagging()) {
      timelineLag(
        "scroll",
        `trusted=${String(event.isTrusted)} top=${Math.round(geometry.scrollTop)} height=${Math.round(geometry.scrollHeight)} client=${Math.round(geometry.clientHeight)} userDelta=${Math.round(motion.userDisplacement)} systemDelta=${Math.round(motion.compensationDelta)} velocity=${motion.velocity.toFixed(3)} gesture=${String(user)}`,
      )
    }
    props.onScheduleScrollState(root, geometry)
    if (!canLayout()) return
    if (activeNavigation() || !user || Math.abs(motion.userDisplacement) < 0.01) {
      if (activeNavigation()) bottomDetector.cancel()
      sessionFind.refreshHighlights()
      return
    }
    if (disclosureAnchor) {
      console.debug(`[timeline] disclosure-anchor cancel reason=user-scroll key=${disclosureAnchor.key}`)
      disclosureAnchor = undefined
    }
    refreshUserScrollAnchors(root, geometry.scrollTop)
    props.onUserScroll()
    if (!canLayout()) return
    bottomDetector.observe({
      root,
      direction: inputProvenance?.direction,
      userDisplacement: motion.userDisplacement,
      geometry,
      contentHeightStyle: virtualContent?.style.height,
    })
    if (canLayout()) props.onHistoryScroll(geometry.scrollTop)
    // Refresh find highlights after scroll (mounted rows change)
    sessionFind.refreshHighlights()
  }

  // activeMessageID is sticky (debounced exit) so brief status blips do not flash the turn.
  const workingTurn = (userMessageID: string) => activeMessageID() === userMessageID
  const turnDurationMs = (userMessageID: string) => {
    const user = messageByID().get(userMessageID)
    if (!user || user.role !== "user") return
    const end = (assistantMessagesByParent().get(userMessageID) ?? emptyAssistantMessages).reduce<number | undefined>(
      (latest, message) =>
        typeof message.time.completed === "number" ? Math.max(latest ?? 0, message.time.completed) : latest,
      undefined,
    )
    return typeof end === "number" && end >= user.time.created ? end - user.time.created : undefined
  }

  function TimelineRowFrame(input: { row: Accessor<FramedTimelineRow>; children: JSX.Element }) {
    const row = input.row
    const anchor = () => {
      const value = row()
      if (!value) return false
      return value._tag === "CommentStrip" || (value._tag === "UserMessage" && value.anchor)
    }
    const topSpacing = () => {
      const value = row()
      if (!value) return false
      return (
        (value._tag === "AssistantPart" || value._tag === "ToolGroup") &&
        (value.topSpacing ?? value.previousAssistantPart)
      )
    }
    return (
      <div
        id={anchor() ? props.anchor(row().userMessageID) : undefined}
        data-message-id={row().userMessageID}
        data-timeline-row={row()._tag}
        data-session-content-column
        classList={{
          "min-w-0 w-full max-w-full": true,
          "md:max-w-[var(--session-content-width)] md:mx-auto": props.centered,
          "pl-[var(--session-inset-left,0px)] pr-[var(--session-inset-right,0px)]": true,
          "pt-3": topSpacing(),
        }}
      >
        <div data-component="session-turn" class="min-w-0 w-full relative" style={{ height: "auto" }}>
          {input.children}
        </div>
      </div>
    )
  }

  function TimelineToolGroupRow(input: { item: Accessor<TimelineRowByTag<"ToolGroup">> }) {
    const open = () => expandedToolGroups[TimelineRow.key(input.item())] === true
    const refs = createMemo(() =>
      input.item().groups.flatMap((group) => (group.type === "part" ? [group.ref] : group.refs)),
    )
    const toolPart = (ref: { messageID: string; partID: string }) => {
      const part = getMessagePart(ref.messageID, ref.partID)
      return part?.type === "tool" ? part : undefined
    }
    const groupParts = createMemo(() => refs().flatMap((ref) => toolPart(ref) ?? []))
    const partsLoaded = createMemo(() => refs().length > 0 && groupParts().length === refs().length)
    const activeTool = createMemo(() =>
      groupParts().findLast((part) => part.state.status === "pending" || part.state.status === "running"),
    )
    const current = createMemo(() => activeTool() ?? groupParts().at(-1))
    const running = createMemo(() => input.item().continuing === true || activeTool() !== undefined)
    const awaitingModel = createMemo(
      () => input.item().continuing === true && partsLoaded() && activeTool() === undefined,
    )
    const currentInfo = createMemo(() => {
      const part = current()
      if (!part) return
      const state = part.state
      const metadata = state.status === "pending" ? {} : (state.metadata ?? {})
      return getToolInfo(normalizeTool(part.tool), state.input ?? {}, metadata)
    })
    const title = createMemo(() => currentInfo()?.title ?? "")
    // Advisor/ACP subtitles can be a whole multi-line reply; keep only the first line for the one-line row.
    // The full text stays reachable through the title tooltip.
    const fullDescription = createMemo(() => currentInfo()?.subtitle?.trim() ?? "")
    const description = createMemo(() => {
      const line = fullDescription()
        .split("\n")
        .find((item) => item.trim())
        ?.trim()
      if (!line) return ""
      return line.length > 200 ? line.slice(0, 200) + "…" : line
    })
    const latestCompletedTool = createMemo(() => {
      let latest: { id: string; tool: string; end?: number } | undefined
      for (const part of groupParts()) {
        if (part.state.status === "pending" || part.state.status === "running") continue
        const end = typeof part.state.time.end === "number" && part.state.time.end > 0 ? part.state.time.end : undefined
        if (!latest) {
          latest = { id: part.id, tool: part.tool, end }
          continue
        }
        if (end !== undefined && (latest.end === undefined || end >= latest.end)) {
          latest = { id: part.id, tool: part.tool, end }
        } else if (end === undefined && latest.end === undefined) {
          latest = { id: part.id, tool: part.tool, end }
        }
      }
      return latest
    })
    const [now, setNow] = createSignal(Date.now())
    const [waitingAnchor, setWaitingAnchor] = createSignal<{ partID?: string; since: number }>()
    const waitingSince = () => waitingAnchor()?.since
    createEffect(() => {
      if (!awaitingModel()) {
        const previous = untrack(() => waitingAnchor())
        if (previous !== undefined) {
          const active = activeTool()
          console.debug(
            `[tool-group] awaiting-model-exit sid=${sessionID()} continuing=${input.item().continuing === true} partsLoaded=${partsLoaded()} activePart=${active?.id ?? "none"} activeTool=${active?.tool ?? "none"} activeStatus=${active?.state.status ?? "none"} waitedMs=${Math.max(0, Date.now() - previous.since)}`,
          )
        }
        setWaitingAnchor(undefined)
        return
      }
      const latest = latestCompletedTool()
      const part = current()
      const targetID = latest?.id ?? part?.id
      const ended = latest?.end
      const previous = untrack(() => waitingAnchor())
      if (previous !== undefined && previous.partID === targetID && (ended === undefined || previous.since === ended)) {
        return
      }
      const nowMs = Date.now()
      const since = typeof ended === "number" && ended > 0 && ended <= nowMs ? ended : nowMs
      setWaitingAnchor({ partID: targetID, since })
      console.debug(
        `[tool-group] awaiting-model sid=${sessionID()} part=${targetID} tool=${latest?.tool ?? part?.tool} since=${since} ended=${ended ?? "none"} replacedPart=${previous?.partID ?? "none"}`,
      )
    })
    const formatElapsed = (seconds: number) => {
      if (seconds < 60) return language.t("ui.message.duration.seconds", { count: seconds.toFixed(1) })
      return language.t("ui.message.duration.minutesSeconds", {
        minutes: Math.floor(seconds / 60),
        seconds: (seconds % 60).toFixed(1),
      })
    }
    const waitingElapsedMs = createMemo(() => {
      const since = waitingSince()
      if (!awaitingModel() || since === undefined) return 0
      return Math.max(0, now() - since)
    })
    const waitingForModel = createMemo(() => awaitingModel() && waitingElapsedMs() >= WAITING_FOR_MODEL_DELAY_MS)
    createEffect(
      on(waitingForModel, (shown, previous) => {
        if (previous === undefined && !shown) return
        const part = current()
        console.debug(
          `[tool-group] waiting-for-model-ui sid=${sessionID()} shown=${shown} continuing=${input.item().continuing === true} part=${part?.id ?? "none"} tool=${part?.tool ?? "none"} status=${part?.state.status ?? "none"} elapsedMs=${waitingElapsedMs()}`,
        )
      }),
    )
    const statusLabel = createMemo(() => {
      if (waitingForModel()) {
        return language.t("ui.sessionTurn.tools.waitingForModel", {
          duration: formatElapsed(waitingElapsedMs() / 1000),
        })
      }
      return language.t(running() ? "ui.sessionTurn.tools.running" : "ui.sessionTurn.tools.completed", {
        title: title(),
      })
    })
    createEffect(
      on(
        () => {
          const part = current()
          return `${part?.id ?? "empty"}:${part?.state.status ?? "empty"}:${running()}:${active()}`
        },
        () => {
          if (lagging() || running()) {
            const part = current()
            console.debug(
              `[tool-group] activity sid=${sessionID()} part=${part?.id} tool=${part?.tool} status=${part?.state.status} count=${refs().length} continuing=${input.item().continuing === true} end=${input.item().end ?? "none"} timer=${running() ? "start" : "stop"}`,
            )
          }
          setNow(Date.now())
          if (!active() || !running()) return
          const tick = () => {
            if (typeof document !== "undefined" && document.hidden) return
            setNow(Date.now())
          }
          const timer = setInterval(tick, 100)
          const onVisibility = () => {
            if (!document.hidden) setNow(Date.now())
          }
          document.addEventListener("visibilitychange", onVisibility)
          onCleanup(() => {
            clearInterval(timer)
            document.removeEventListener("visibilitychange", onVisibility)
          })
        },
      ),
    )
    // The pending (preparation) phase carries no server timestamp, so capture a
    // client-side start as soon as the group becomes active. The countdown then
    // runs continuously until the group closes, including model gaps.
    const [clientStart, setClientStart] = createSignal<number>()
    createEffect(() => {
      if (!running()) return
      const started = groupParts().some(
        (part) => part.state.status !== "pending" && typeof part.state.time.start === "number",
      )
      if (started || clientStart() !== undefined) return
      setClientStart(Date.now())
    })
    const groupStart = createMemo(() => {
      let start: number | undefined
      for (const part of groupParts()) {
        const state = part.state
        const value = state.status === "pending" ? undefined : state.time.start
        if (typeof value === "number" && value > 0 && (start === undefined || value < start)) start = value
      }
      const fallback = clientStart()
      if (typeof fallback === "number" && (start === undefined || fallback < start)) return fallback
      return start
    })
    const groupEnd = createMemo(() => {
      if (running()) return undefined
      let end = input.item().end
      for (const part of groupParts()) {
        const state = part.state
        const value = state.status === "pending" || state.status === "running" ? undefined : state.time.end
        if (typeof value === "number" && (end === undefined || value > end)) end = value
      }
      return end
    })
    const elapsedLabel = createMemo(() => {
      const start = groupStart()
      if (typeof start !== "number") return ""
      const end = running() ? now() : groupEnd()
      if (typeof end !== "number") return ""
      return formatElapsed(Math.max(0, (end - start) / 1000))
    })
    const onOpenChange = (value: boolean) => {
      if (!canLayout()) return
      props.onReadingTakeover?.()
      console.debug(
        `[tool-group] toggle sid=${sessionID()} key=${TimelineRow.key(input.item())} open=${value} virtualDetails=${refs().length}`,
      )
      // An explicit expand already says "show these cards": mark the detail
      // parts before their rows mount so they render as real cards instead of
      // skeletons waiting for IntersectionObserver + per-frame hydration.
      const hydrationSessionID = sessionID() ?? input.item().userMessageID
      for (const ref of refs()) {
        const key = toolHydrationKey(hydrationSessionID, ref.partID)
        if (value) markToolPartHydrated(key, "group")
        else releaseToolPartHydration(key, "group")
      }
      setExpandedToolGroups(TimelineRow.key(input.item()), value)
    }

    return (
      <div data-component="collapsible" data-variant="ghost" class="tool-activity-group">
        <button
          type="button"
          data-slot="collapsible-trigger"
          aria-expanded={open()}
          onClick={() => onOpenChange(!open())}
        >
          <div
            data-component="tool-activity-group-trigger"
            data-waiting-for-model={waitingForModel() ? "true" : undefined}
          >
            <Show
              when={!waitingForModel()}
              fallback={<Icon name="lightbulb" size="small" />}
            >
              <Show when={currentInfo()}>{(info) => <Icon name={info().icon} size="small" />}</Show>
            </Show>
            <TextShimmer text={statusLabel()} active={running()} />
            <Show when={!waitingForModel() && description()}>
              {(value) => (
                <span data-slot="tool-activity-description" title={fullDescription().slice(0, 2000)}>
                  {value()}
                </span>
              )}
            </Show>
            <Show when={elapsedLabel()}>{(value) => <span data-slot="tool-activity-time">{value()}</span>}</Show>
            <Collapsible.Arrow />
          </div>
        </button>
      </div>
    )
  }
  const renderTimelineRow = (row: Accessor<TimelineRow.TimelineRow>) => {
    switch (row()._tag) {
      case "TurnGap":
        return <div data-timeline-row="TurnGap" aria-hidden="true" class="h-6" />
      case "CommentStrip": {
        const item = row as Accessor<TimelineRowByTag<"CommentStrip">>
        const comments = createMemo(() =>
          getMessageParts(item().userMessageID).flatMap((part) => MessageComment.fromPart(part) ?? []),
        )
        return (
          <TimelineRowFrame row={item}>
            <div class="w-full px-4 md:px-5 pb-2">
              <div class="ml-auto max-w-[82%] overflow-x-auto no-scrollbar">
                <div class="flex w-max min-w-full justify-end gap-2">
                  <For each={comments()}>
                    {(comment) => (
                      <div class="shrink-0 max-w-[260px] rounded-[6px] border border-border-weak-base bg-background-stronger px-2.5 py-2">
                        <div class="flex items-center gap-1.5 min-w-0 text-11-medium text-text-strong">
                          <FileIcon node={{ path: comment.path, type: "file" }} class="size-3.5 shrink-0" />
                          <span class="truncate">{getFilename(comment.path)}</span>
                        </div>
                        <div class="pt-1 text-12-regular text-text-strong whitespace-pre-wrap break-words">
                          {comment.comment}
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "UserMessage": {
        const item = row as Accessor<TimelineRowByTag<"UserMessage">>
        const message = createMemo(() => messageByID().get(item().userMessageID))
        return (
          <TimelineRowFrame row={item}>
            <Show when={message()}>
              {(value) => (
                <div class="w-full px-4 md:px-5">
                  <Message
                    message={value()}
                    parts={getMessageParts(value().id)}
                    animate={props.shouldAnimateMessage?.(value().id)}
                    queued={queuedMessageIDs().has(value().id)}
                    status={userStatusText(item().status)}
                    onSendQueued={props.onSendQueued}
                    onEditQueued={props.onEditQueued ? () => props.onEditQueued?.(value().id) : undefined}
                    onCancelQueued={props.onCancelQueued ? () => props.onCancelQueued?.(value().id) : undefined}
                    actions={props.actions}
                    onBackgroundShell={props.onBackgroundShell}
                    onBackgroundTask={props.onBackgroundTask}
                    showCustomHookParts={settings.general.showCustomHookParts()}
                    markdownViewport={listRoot()}
                    markdownHighlight="defer"
                    markdownMath="full"
                  />
                </div>
              )}
            </Show>
          </TimelineRowFrame>
        )
      }
      case "TurnDivider": {
        const item = row as Accessor<TimelineRowByTag<"TurnDivider">>
        return (
          <TimelineRowFrame row={item}>
            <div class="w-full px-4 md:px-5">
              <MessageDivider
                label={language.t(
                  item().label === "compaction" ? "ui.messagePart.compaction" : "ui.message.interrupted",
                )}
              />
            </div>
          </TimelineRowFrame>
        )
      }
      case "AssistantPart": {
        const item = row as Accessor<TimelineRowByTag<"AssistantPart">>
        const message = createMemo(() => {
          const group = item().group
          return group.type === "part" ? messageByID().get(group.ref.messageID) : undefined
        })
        const part = createMemo(() => {
          const group = item().group
          return group.type === "part" ? getMessagePart(group.ref.messageID, group.ref.partID) : undefined
        })
        const assistantCopy = createMemo(() => {
          const userMessageID = item().userMessageID
          if (part()?.type !== "text" || workingTurn(userMessageID)) return { partID: null, text: "" }
          return assistantCopySummary(
            assistantMessagesByParent().get(userMessageID) ?? emptyAssistantMessages,
            getMessageParts,
          )
        })
        const forkResponse = createMemo(() => {
          const response = message()
          const value = part()
          if (!response || response.role !== "assistant" || !response.time.completed) return
          if (workingTurn(item().userMessageID) || value?.type !== "text" || assistantCopy().partID !== value.id) return
          return response
        })
        const contextPartRefs = createMemo(() => {
          const group = item().group
          return group.type === "context" ? group.refs : []
        })
        // Solid's For keys by item identity. Temporary { part, message }
        // objects remounted every existing card whenever this group changed;
        // stable ref keys preserve card instances while their props update.
        const contextPartKey = (ref: { messageID: string; partID: string }): string => `${ref.messageID}\n${ref.partID}`
        const contextPartKeys = createMemo(() => contextPartRefs().map(contextPartKey))
        const contextPartRefByKey = createMemo(
          () => new Map(contextPartRefs().map((ref) => [contextPartKey(ref), ref] as const)),
        )
        const contextMessage = (key: string) => {
          const ref = contextPartRefByKey().get(key)
          if (!ref) return
          const message = messageByID().get(ref.messageID)
          return message?.role === "assistant" ? message : undefined
        }
        const contextPart = (key: string) => {
          const ref = contextPartRefByKey().get(key)
          if (!ref) return
          const part = getMessagePart(ref.messageID, ref.partID)
          return part?.type === "tool" ? part : undefined
        }
        const hideAssistantContent = () => {
          const current = part()
          return (
            workingTurn(item().userMessageID) &&
            !(current?.type === "tool" && isExternalConsultTool(normalizeTool(current.tool)))
          )
        }
        return (
          <TimelineRowFrame row={item}>
            <div
              class="w-full px-4 md:px-5"
              data-slot="session-turn-assistant-content"
              aria-hidden={hideAssistantContent()}
            >
              <Show
                when={item().group.type === "context"}
                fallback={
                  <Show when={message()}>
                    {(message) => (
                      <Show when={part()}>
                        {(part) => (
                          <>
                            <DeferredMessagePart
                              active={canLayout()}
                              sessionID={sessionID() ?? item().userMessageID}
                              part={part()}
                              message={message()}
                              defaultOpen={defaultOpen(part())}
                              onBackgroundShell={props.onBackgroundShell}
                              onBackgroundTask={props.onBackgroundTask}
                              showAssistantCopyPartID={assistantCopy().partID}
                              assistantCopyText={assistantCopy().text}
                              turnDurationMs={turnDurationMs(item().userMessageID)}
                              markdownViewport={listRoot()}
                              markdownHighlight="defer"
                              markdownMath="full"
                            />
                            <Show when={props.actions?.forkAfter && forkResponse()}>
                              {(response) => (
                                <Button
                                  variant="ghost"
                                  size="small"
                                  icon="fork"
                                  aria-label={language.t("ui.message.forkAfterResponse")}
                                  onClick={() =>
                                    void props.actions?.forkAfter?.({
                                      sessionID: response().sessionID,
                                      messageID: response().id,
                                    })
                                  }
                                >
                                  {language.t("ui.message.forkAfterResponse")}
                                </Button>
                              )}
                            </Show>
                          </>
                        )}
                      </Show>
                    )}
                  </Show>
                }
              >
                <For each={contextPartKeys()}>
                  {(key) => (
                    <Show when={contextMessage(key)}>
                      {(message) => (
                        <Show when={contextPart(key)}>
                          {(part) => (
                            <DeferredMessagePart
                              active={canLayout()}
                              sessionID={sessionID() ?? item().userMessageID}
                              part={part()}
                              message={message()}
                              defaultOpen={defaultOpen(part())}
                              onBackgroundShell={props.onBackgroundShell}
                              onBackgroundTask={props.onBackgroundTask}
                              markdownViewport={listRoot()}
                              markdownHighlight="defer"
                              markdownMath="full"
                            />
                          )}
                        </Show>
                      )}
                    </Show>
                  )}
                </For>
              </Show>
            </div>
          </TimelineRowFrame>
        )
      }
      case "ToolGroup": {
        const item = row as Accessor<TimelineRowByTag<"ToolGroup">>
        return (
          <TimelineRowFrame row={item}>
            <div class="w-full px-4 md:px-5" data-slot="session-turn-assistant-content">
              <TimelineToolGroupRow item={item} />
            </div>
          </TimelineRowFrame>
        )
      }
      case "Thinking": {
        const item = row as Accessor<TimelineRowByTag<"Thinking">>
        return (
          <TimelineRowFrame row={item}>
            <div class="w-full px-4 md:px-5">
              <TimelineThinkingRow
                phase={item().phase}
                reasoningHeading={item().reasoningHeading}
                showReasoningSummaries={settings.general.showReasoningSummaries()}
              />
            </div>
          </TimelineRowFrame>
        )
      }
      case "Retry": {
        const item = row as Accessor<TimelineRowByTag<"Retry">>
        return (
          <TimelineRowFrame row={item}>
            <div class="w-full px-4 md:px-5">
              <SessionRetry status={sessionStatus() ?? idle} show={activeMessageID() === item().userMessageID} />
            </div>
          </TimelineRowFrame>
        )
      }
      case "DiffSummary":
        const item = row as Accessor<TimelineRowByTag<"DiffSummary">>
        return (
          <TimelineRowFrame row={item}>
            <div class="w-full px-4 md:px-5">
              <TimelineDiffSummaryRow
                active={canLayout()}
                diffs={item().diffs}
                onReviewDiff={(file, event) =>
                  props.onReviewTurnDiff?.({ userMessageID: item().userMessageID, file, event })
                }
                onReviewAll={() => props.onReviewTurnAll?.(item().userMessageID)}
                onPreviewFile={props.onPreviewDiffFile}
                onRevealFile={props.onRevealDiffFile}
                onCopyFilePath={props.onCopyDiffFilePath}
                canRevealFile={props.canRevealDiffFile}
              />
            </div>
          </TimelineRowFrame>
        )
      case "Error": {
        const item = row as Accessor<TimelineRowByTag<"Error">>
        return (
          <TimelineRowFrame row={item}>
            <div class="w-full px-4 md:px-5">
              <Card variant="error" class="error-card">
                {item().text}
              </Card>
            </div>
          </TimelineRowFrame>
        )
      }
    }
  }
  function VirtualTimelineRow(input: { rowKey: string }) {
    const liveItem = createMemo(() => virtualItemByKey().get(input.rowKey))
    if (!untrack(() => liveItem())) {
      console.warn(
        `[timeline] VirtualTimelineRow missing item key=${input.rowKey} session=${sessionID() ?? "none"} snapshot=${String(virtualSnapshot().keys.length)}`,
      )
    }
    return <Show when={liveItem()}>{(item) => <MountedVirtualTimelineRow rowKey={input.rowKey} item={item} />}</Show>
  }
  function MountedVirtualTimelineRow(input: { rowKey: string; item: Accessor<VirtualItem> }) {
    let element: HTMLDivElement | undefined
    let markdownObserver: MutationObserver | undefined
    let liveToolDetailsMounted = false
    let reasoningFullMounted = false
    const initialItem = input.item()
    const initialRow = timelineRowByKey().get(input.rowKey)
    const [contentHeight, setContentHeight] = createSignal(initialItem.size)
    const item = createMemo(() => virtualItemByKey().get(input.rowKey) ?? input.item(), initialItem, {
      equals: sameVirtualItemGeometry,
    })
    const row = createMemo(() => timelineRowByKey().get(input.rowKey) ?? initialRow)
    // Streaming rows (active group + last row) and rows inside the virtualizer's
    // visible range must stay fully rendered. Chromium can retain a stale
    // `content-visibility:auto` skip state after the initial programmatic
    // scroll, leaving a visible long Markdown row blank until the user
    // scrolls. Only offscreen overscan rows may skip subtree layout/paint.
    const rowVisibility = createMemo(
      () =>
        decideRowVisibility({
          index: item().index,
          activeIndex: activeAssistantRowIndex(),
          lastIndex: timelineRows().length - 1,
          visibleStartIndex: visibleRange.start,
          visibleEndIndex: visibleRange.end,
          margin: ROW_VISIBILITY_MARGIN,
          prewarmed: prewarm.key === input.rowKey,
          pinned: activeFindRowKey() === input.rowKey,
        }).value,
    )
    // Visibility and streaming state are separate concerns. The last row stays
    // visible so completed Markdown can paint immediately, but that must not
    // make a completed text row use the live-growth-only shrink guard.
    const liveMeasured = () => {
      const currentRow = row()
      if (!currentRow) return false
      if (currentRow._tag === "ToolGroup") {
        return currentRow.groups.some((group) => {
          const refs = group.type === "part" ? [group.ref] : group.refs
          return refs.some((ref) => timelinePartIsLive(getMessagePart(ref.messageID, ref.partID)))
        })
      }
      if (currentRow._tag !== "AssistantPart") return false
      const group = currentRow.group
      if (group.type !== "part" || !group.ref) return false
      return timelinePartIsLive(getMessagePart(group.ref.messageID, group.ref.partID))
    }
    // Completed assistant text parts mount their markdown asynchronously
    // (non-streaming Markdown starts with empty HTML until the parse lands),
    // so the row's first ResizeObserver reports are the empty-box transient
    // (~36px), not the real content height. Adopting that shrink poisons the
    // row cache and collapses contain-intrinsic-size into a state
    // content-visibility never recovers from by itself (observed: row stuck at
    // 36px with 1451px of rendered DOM, un-skipping only when scrolled back
    // into view — then jumping). Until the markdown has actually rendered
    // content (`data-markdown-rendered-stage` present), shrinks are refused.
    const markdownPending = () => {
      const currentRow = row()
      if (!currentRow || currentRow._tag !== "AssistantPart") return false
      const group = currentRow.group
      if (!group || group.type !== "part" || !group.ref) return false
      const part = getMessagePart(group.ref.messageID, group.ref.partID)
      // Streaming text/reasoning renders with `instant` markdown (no empty
      // window), and live rows are already covered by the live-shrink guard.
      // Completed reasoning uses the same deferred Markdown renderer as text;
      // before hydration it also reports only its 52px chrome, so it needs the
      // same rendered-stage guard or that transient height poisons the cache.
      return markdownMeasurementPending(part, {
        rendered: !!element?.querySelector("[data-markdown-rendered-stage]"),
        detailsMounted:
          part?.type !== "reasoning" || !!element?.querySelector('[data-component="reasoning-part"][data-mode="full"]'),
      })
    }
    // The shared row observer's border-box entry needs
    // no layout read, and this handler applies the live-shrink guard, keeps
    // the overflow signal fresh, persists into the row cache (C2), and
    // schedules the post-batch anchor/bottom pass. The returned number is the
    // size the virtualizer should adopt.
    const handleRowHeight = (raw: number) => {
      const virtual = item().size
      if (!canLayout()) return virtual
      const live = liveMeasured()
      const pending = markdownPending()
      const toolDetailsMounted = (() => {
        const currentRow = row()
        if (!currentRow || currentRow._tag !== "AssistantPart" || currentRow.group.type !== "part") return false
        const currentPart = getMessagePart(currentRow.group.ref.messageID, currentRow.group.ref.partID)
        if (currentPart?.type !== "tool") return false
        return !!element?.querySelector('[data-component="collapsible"][data-detail-mounted="true"]')
      })()
      const reasoningDetailsMounted = (() => {
        const currentRow = row()
        if (!currentRow || currentRow._tag !== "AssistantPart" || currentRow.group.type !== "part") return false
        const currentPart = getMessagePart(currentRow.group.ref.messageID, currentRow.group.ref.partID)
        return (
          currentPart?.type === "reasoning" &&
          !!element?.querySelector('[data-component="reasoning-part"][data-mode="full"]')
        )
      })()
      const intentionalCollapse =
        (live && liveToolDetailsMounted && !toolDetailsMounted) || (reasoningFullMounted && !reasoningDetailsMounted)
      liveToolDetailsMounted = toolDetailsMounted
      reasoningFullMounted = reasoningDetailsMounted
      const measured = virtualizer.itemSizeCache.has(item().key)
      const root = listRoot()
      if (lagging() && Math.abs(raw - virtual) >= 1_000) {
        const markdown = element?.querySelector<HTMLElement>('[data-component="markdown"]')
        timelineLag(
          "measure-large-probe",
          `index=${item().index} key=${input.rowKey} previous=${Math.round(virtual)} next=${Math.round(raw)} visibility=${rowVisibility()} markdownPending=${String(pending)} elementOffset=${Math.round(element?.offsetHeight ?? 0)} elementRect=${Math.round(element?.getBoundingClientRect().height ?? 0)} markdownOffset=${Math.round(markdown?.offsetHeight ?? 0)} markdownScroll=${Math.round(markdown?.scrollHeight ?? 0)} markdownRect=${Math.round(markdown?.getBoundingClientRect().height ?? 0)} markdownText=${String(markdown?.textContent?.length ?? 0)} markdownHtml=${String(markdown?.innerHTML.length ?? 0)} stage=${markdown?.dataset.markdownStage ?? "none"}/${markdown?.dataset.markdownRenderedStage ?? "none"} top=${Math.round(root?.scrollTop ?? 0)}`,
        )
      }
      // Reject transient/live shrink measurements before considering the
      // near-bottom clamp queue. A deferred value is eventually committed
      // directly by handleScroll, so enqueuing an invalid empty-Markdown size
      // here would bypass this guard on the later pass.
      if (
        !shouldCommitVirtualRowHeight({
          next: raw,
          previous: virtual,
          live,
          measured,
          markdownPending: pending,
          intentionalCollapse,
        })
      ) {
        setContentHeight(pending ? raw : Math.max(raw, contentHeight()))
        if (lagging()) {
          timelineLag(
            "measure-rejected",
            `index=${item().index} key=${input.rowKey} previous=${Math.round(virtual)} next=${Math.round(raw)} live=${String(live)} measured=${String(measured)} markdownPending=${String(pending)} intentionalCollapse=${String(intentionalCollapse)} visibility=${rowVisibility()} top=${Math.round(root?.scrollTop ?? 0)}`,
          )
        }
        if (lagging()) {
          console.debug(
            `[timeline] row-measure:skip-shrink key=${input.rowKey} index=${String(item().index)} height=${String(Math.round(raw))} virtual=${String(Math.round(virtual))} delta=${String(Math.round(raw - virtual))} live=${String(live)} pending=${String(pending)}`,
          )
        }
        return virtual
      }
      const growthAnchor =
        root && !activeNavigation() && !disclosureAnchor && raw > virtual + 0.5
          ? captureVisibleSuccessorAnchor(
              root,
              virtualizer.measurementsCache,
              input.rowKey,
              programmaticScrollDelta,
              timelineIndexByKey().get(input.rowKey),
            )
          : undefined
      if (growthAnchor) {
        readingAnchor = growthAnchor
        geometryTrace.record({
          type: "growth-anchor",
          row: input.rowKey,
          key: growthAnchor.key,
          offset: growthAnchor.offset,
        })
        if (lagging()) {
          timelineLag(
            "growth-anchor",
            `index=${item().index} row=${input.rowKey} key=${growthAnchor.key} offset=${Math.round(growthAnchor.offset)} top=${Math.round(root?.scrollTop ?? 0)}`,
          )
        }
      }
      setContentHeight(raw)
      // The virtualizer's resizeItem boundary schedules the committed delta.
      cacheCommittedRowHeight(input.rowKey, raw)
      const delta = raw - virtual
      if (lagging() && Math.abs(delta) > 1) {
        console.debug(
          `[timeline] row-measure key=${input.rowKey} index=${String(item().index)} height=${String(Math.round(raw))} virtual=${String(Math.round(virtual))} delta=${String(Math.round(delta))} live=${String(live)} pending=${String(pending)}`,
        )
      }
      return raw
    }

    onMount(() => {
      if (!element) return
      const mountedElement = element
      elementRowKey.set(mountedElement, input.rowKey)
      rowHeightHandlers.set(input.rowKey, handleRowHeight)
      rowElements.set(input.rowKey, mountedElement)
      rowObserver?.observe(mountedElement, { box: "border-box" })
      if (lagging()) {
        markdownObserver = new MutationObserver((records) => {
          if (!canLayout()) return
          for (const record of records) {
            const target = record.target
            if (!(target instanceof HTMLElement)) continue
            timelineLag(
              "markdown-stage",
              `index=${item().index} key=${input.rowKey} attr=${record.attributeName ?? "none"} old=${record.oldValue ?? "none"} stage=${target.dataset.markdownStage ?? "none"} rendered=${target.dataset.markdownRenderedStage ?? "none"} rowSize=${Math.round(item().size)} contentHeight=${Math.round(contentHeight())} scrollTop=${Math.round(listRoot()?.scrollTop ?? 0)} visibility=${getComputedStyle(mountedElement).contentVisibility}`,
            )
          }
        })
        markdownObserver.observe(mountedElement, {
          subtree: true,
          attributes: true,
          attributeOldValue: true,
          attributeFilter: [
            "data-markdown-stage",
            "data-markdown-rendered-stage",
            "data-expanded",
            "data-detail-mounted",
          ],
        })
      }
    })
    onCleanup(() => {
      rowHeightHandlers.delete(input.rowKey)
      rowElements.delete(input.rowKey)
      if (element) {
        rowObserver?.unobserve(element)
        elementRowKey.delete(element)
      }
      markdownObserver?.disconnect()
    })
    return (
      <div
        data-timeline-key={input.rowKey}
        style={{
          position: "absolute",
          top: `${item().start}px`,
          left: "0",
          width: "100%",
          height: `${item().size}px`,
          // Do not hide newly rendered streaming content while the virtualizer
          // catches up with its ResizeObserver measurement.
          // Only streaming output may paint beyond its current virtual size.
          // Completed tool hydration can grow before ResizeObserver commits;
          // letting it overflow overlaps the following virtual row.
          overflow: virtualRowOverflow(contentHeight(), item().size, item().index === activeAssistantRowIndex()),
        }}
      >
        <div
          ref={(value) => (element = value)}
          data-index={item().index}
          style={{
            // Applied to the measured element (not the sized outer box): the
            // outer row keeps its explicit virtual height regardless, while a
            // skipped measured element reports the intrinsic size below to the
            // virtualizer's ResizeObserver — no height churn while offscreen.
            "content-visibility": rowVisibility(),
            // Intrinsic = current virtual size (row cache or estimator), never
            // a fixed 60px; the `auto` keyword remembers the last real height
            // once the row has rendered.
            "contain-intrinsic-size": `auto ${item().size}px`,
          }}
        >
          <Show when={row()} fallback={null}>
            {(value) => renderTimelineRow(value)}
          </Show>
        </div>
      </div>
    )
  }
  return (
    <div
      data-component="message-timeline"
      data-session-id={sessionID()}
      data-owner-session-key={ownerSessionKey}
      data-timeline-active={props.active}
      data-viewport-intent={props.navigationState().target?.kind ?? "none"}
      data-viewport-generation={String(props.navigationState().generation)}
      class="relative w-full h-full min-w-0"
    >
      <ScrollView
        viewportRef={bindListRoot}
        active={canLayout()}
        scrollContentHeight={virtualHeight()}
        scrollViewportHeight={listSize().height}
        onWheel={(event) => {
          if (!canLayout()) return
          // Real user input immediately revokes the programmatic-scroll marker.
          markToolHydrationScrollActivity()
          const delta = normalizeWheelDelta({
            deltaY: event.deltaY,
            deltaMode: event.deltaMode,
            rootHeight: listSize().height,
          })
          const marked = delta !== 0 && markBoundaryGesture(event.currentTarget, event.target, delta)
          if (
            marked &&
            delta > 0 &&
            !event.defaultPrevented &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey &&
            Math.abs(event.deltaY) > Math.abs(event.deltaX) &&
            canPullBottom(event.currentTarget, event.target)
          ) {
            bottomElasticity.pull(delta)
          } else {
            bottomElasticity.cancel()
          }
          if (marked) {
            inputProvenance = { kind: "wheel", direction: delta < 0 ? "up" : "down" }
            lastWheelAt = performance.now()
            prewarmRetry = 0
            schedulePrewarm()
          }
          if (lagging()) {
            timelineLag(
              "wheel-input",
              `trusted=${String(event.isTrusted)} delta=${Math.round(delta)} prevented=${String(event.defaultPrevented)} top=${Math.round(event.currentTarget.scrollTop)} height=${Math.round(event.currentTarget.scrollHeight)} client=${Math.round(event.currentTarget.clientHeight)}`,
            )
          }
        }}
        onTouchStart={(event) => {
          if (!canLayout()) return
          bottomElasticity.cancel()
          touchSequence += 1
          touchGesture = event.touches.length === 1 ? event.touches[0]?.clientY : undefined
          touchOrigin = event.touches.length === 1 ? event.touches[0]?.clientX : undefined
          markBoundaryGesture(event.currentTarget, event.target, 0, "touch")
        }}
        onTouchMove={(event) => {
          if (!canLayout()) return
          const next = event.touches[0]?.clientY
          if (event.touches.length !== 1 || touchGesture === undefined || next === undefined) {
            touchGesture = undefined
            touchOrigin = undefined
            bottomElasticity.cancel()
            return
          }
          markToolHydrationScrollActivity()
          const delta = touchGesture - next
          const marked = markBoundaryGesture(event.currentTarget, event.target, delta, "touch")
          if (marked) inputProvenance = { kind: "touch", direction: delta < 0 ? "up" : "down" }
          if (
            marked &&
            !event.defaultPrevented &&
            delta > 0 &&
            Math.abs(delta) > Math.abs((touchOrigin ?? event.touches[0].clientX) - event.touches[0].clientX) &&
            canPullBottom(event.currentTarget, event.target)
          ) {
            bottomElasticity.pull(delta, "touch")
          } else {
            bottomElasticity.cancel()
          }
          touchGesture = next
          touchOrigin = event.touches[0].clientX
        }}
        onTouchEnd={() => {
          if (!canLayout()) return
          touchGesture = undefined
          touchOrigin = undefined
          bottomElasticity.release()
        }}
        onTouchCancel={() => {
          if (!canLayout()) return
          touchGesture = undefined
          touchOrigin = undefined
          inputProvenance = undefined
          bottomElasticity.cancel()
        }}
        onPointerDown={(event) => {
          if (!canLayout()) return
          bottomElasticity.cancel()
          if (event.target === event.currentTarget)
            props.onMarkScrollGesture(event.currentTarget, { kind: "other", top: event.currentTarget.scrollTop })
        }}
        onMouseUp={(event) => {
          if (!canLayout()) return
          const selection = window.getSelection()
          if (!selection || selection.isCollapsed || !selection.anchorNode) return
          if (event.currentTarget.contains(selection.anchorNode)) props.onReadingTakeover?.()
        }}
        onKeyDown={() => canLayout() && bottomElasticity.cancel()}
        onScrollInput={(root, input) => {
          if (!canLayout()) return
          bottomElasticity.cancel()
          props.onMarkScrollGesture(root, input ?? { kind: "other", top: root.scrollTop })
          inputProvenance = {
            kind: "controlled",
            direction: (input?.delta ?? 0) < 0 ? "up" : (input?.delta ?? 0) > 0 ? "down" : "other",
          }
        }}
        onScrollEnd={(event) => {
          if (event.target !== event.currentTarget) return
          bottomDetector.flush(event.currentTarget)
          inputProvenance = undefined
        }}
        onScrollPosition={(root, top) => {
          scrollRuntime.apply(root, top, "user", currentNavigationToken(), "scroll-position")
        }}
        onScrollGeometry={handleScroll}
        class="relative min-w-0 w-full h-full"
      >
        <div
          ref={(element) => {
            virtualContent = element
            setContentRoot(element)
          }}
          data-timeline-virtual-content
          style={{
            height: `${virtualHeight()}px`,
            position: "relative",
            width: "100%",
            visibility: props.revisited || firstLayoutSettled() ? undefined : "hidden",
          }}
        >
          <MarkdownActive.Provider value={canLayout}>
            <OrderedRows
              keys={virtualRowKeys}
              onPlace={(placement, count) => {
                if (placement.moved > 0 || lagging())
                  console.debug(
                    `[timeline] rows-place sid=${sessionID()} count=${count} inserted=${placement.inserted} moved=${placement.moved} removed=${placement.removed}`,
                  )
              }}
            >
              {(rowKey) => <VirtualTimelineRow rowKey={rowKey} />}
            </OrderedRows>
          </MarkdownActive.Provider>
          <Show when={virtualHeight() > 64}>
            <div
              aria-hidden="true"
              class="h-16 absolute top-0 left-0 w-full"
              style={{ transform: `translateY(${virtualHeight() - 64}px)` }}
            />
          </Show>
        </div>
      </ScrollView>
      <Show when={canLayout()}>
        <SessionSelectionToolbar root={listRoot} onPrompt={props.onSelectionToPrompt} />
        <SessionQuickQA
          root={listRoot}
          contentRoot={contentRoot}
          sessionID={props.sessionID}
          directory={sdk.directory}
          sessionModel={() => latestUserMeta()?.model}
          sessionAgent={() => latestUserMeta()?.agent}
          onPrompt={props.onSelectionToPrompt}
        />
      </Show>
      <Show when={canLayout() && sessionFind.open()}>
        <FileSearchBar
          pos={sessionFind.pos}
          query={sessionFind.query}
          index={sessionFind.index}
          count={sessionFind.count}
          setInput={sessionFind.setInput}
          onInput={(value: string) => sessionFind.setQuery(value)}
          onKeyDown={sessionFind.onInputKeyDown}
          onClose={sessionFind.close}
          onPrev={() => sessionFind.next(-1)}
          onNext={() => sessionFind.next(1)}
        />
      </Show>
    </div>
  )
}
