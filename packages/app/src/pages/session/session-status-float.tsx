import { Collapsible } from "@opencode-ai/ui/collapsible"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import type { SnapshotFileDiff } from "@opencode-ai/sdk/v2"
import type { Part } from "@opencode-ai/sdk/v2/client"
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { SessionContextUsage } from "@/components/session-context-usage"
import { useFile } from "@/context/file"
import { useLanguage } from "@/context/language"
import { useGlobalSync } from "@/context/global-sync"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { createOpenSessionFileTab } from "./helpers"
import { useSessionLayout } from "./session-layout"
import {
  collectSessionDiffStats,
  collectSessionFileChanges,
  collectSessionReportedFileChanges,
  type SessionFileChange,
  type SessionFileChanges,
  type SessionFileDiffStat,
} from "./session-file-changes"
import { sessionStatusHistoryKey } from "./session-status-history"
import { useComponentMountProfile } from "@/utils/component-mount-profile"

const historyPageSize = 100
// Cap rendered rows per file-change list; sessions touching thousands of files
// otherwise flood the panel with tooltips and freeze the UI.
const fileChangeDisplayLimit = 10

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1) || file

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function SessionStatusFloat(props: {
  sessionID?: string
  // Shrinks the trigger to a floating icon when the margin next to the
  // content column is too narrow for the full pill.
  compact?: boolean
  skills: string[]
  diffs: SnapshotFileDiff[]
  childSessionIDs: string[]
  onViewAllChanges: () => void
  // Reports the trigger's rendered width so the parent can decide when the
  // pill would reach the content column.
  onWidth?: (width: number) => void
}) {
  const language = useLanguage()
  const globalSync = useGlobalSync()
  const sync = useSync()
  const sdk = useSDK()
  const file = useFile()
  const { tabs, view } = useSessionLayout()
  useComponentMountProfile(() => ({
    name: "SessionStatusFloat",
    session: props.sessionID,
    workspace: sdk.directory,
    surface: "session",
  }))
  const [shown, setShown] = createSignal(false)
  const [reviewOpen, setReviewOpen] = createSignal(false)
  const [childDiffs, setChildDiffs] = createSignal<SnapshotFileDiff[]>([])
  const [reportedFileChanges, setReportedFileChanges] = createSignal<SessionFileChange[]>([])
  const historyLoads = new Map<
    string,
    Promise<{ sessionID: string; diffs: SnapshotFileDiff[]; reported: SessionFileChange[] }>
  >()
  let rootEl: HTMLDivElement | undefined
  let triggerEl: HTMLButtonElement | undefined
  let panelEl: HTMLDivElement | undefined
  let reviewContentEl: HTMLDivElement | undefined
  let triggerSize: { width: number; height: number } | undefined
  let panelAnimation: Animation | undefined
  let closing = false
  let historyOwnerSessionID: string | undefined

  const panelScale = (el: HTMLElement) => {
    const w = el.offsetWidth
    const h = el.offsetHeight
    if (!triggerSize || !w || !h) return { sx: 0.9, sy: 0.9 }
    return {
      sx: clamp(triggerSize.width / w, 0.78, 0.96),
      sy: clamp(triggerSize.height / h, 0.72, 0.96),
    }
  }

  const openPanel = () => {
    if (shown() && !closing) return
    closing = false
    panelAnimation?.cancel()
    panelAnimation = undefined
    if (triggerEl) {
      const rect = triggerEl.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        triggerSize = { width: rect.width, height: rect.height }
      }
    }
    console.debug("[session-status] expand capsule into panel")
    setShown(true)
  }

  const closePanel = (immediate = false) => {
    if (!shown()) return
    if (immediate || !panelEl || typeof panelEl.animate !== "function") {
      closing = false
      panelAnimation?.cancel()
      panelAnimation = undefined
      setShown(false)
      return
    }
    if (closing) return
    closing = true
    panelAnimation?.cancel()
    const { sx, sy } = panelScale(panelEl)
    const anim = panelEl.animate(
      [
        { opacity: 1, transform: "scale(1, 1)" },
        { opacity: 0, transform: `scale(${sx}, ${sy})` },
      ],
      {
        duration: 130,
        easing: "cubic-bezier(0.4, 0, 1, 1)",
        fill: "forwards",
      },
    )
    panelAnimation = anim
    void anim.finished
      .catch(() => undefined)
      .finally(() => {
        if (panelAnimation === anim) panelAnimation = undefined
        if (!closing) return
        closing = false
        setShown(false)
      })
  }

  const bindPanelRef = (el: HTMLDivElement) => {
    panelEl = el
  }

  // Run the compositor-only enter animation after Solid inserts panelEl into the
  // DOM (same frame before paint), so offsetWidth/offsetHeight are real without
  // any flash or idle GPU layer promotion.
  createEffect(
    on(shown, (open) => {
      if (!open || !panelEl || typeof panelEl.animate !== "function") return
      panelAnimation?.cancel()
      const { sx, sy } = panelScale(panelEl)
      const anim = panelEl.animate(
        [
          { opacity: 0, transform: `scale(${sx}, ${sy})` },
          { opacity: 1, transform: "scale(1, 1)" },
        ],
        {
          duration: 180,
          easing: "cubic-bezier(0.16, 1, 0.3, 1)",
          fill: "none",
        },
      )
      panelAnimation = anim
      void anim.finished
        .catch(() => undefined)
        .finally(() => {
          if (panelAnimation === anim) panelAnimation = undefined
        })
    }),
  )

  onCleanup(() => {
    panelAnimation?.cancel()
    panelAnimation = undefined
  })

  // Git projects trust the snapshot diff (authoritative git state) and only
  // fall back to tool-reported changes for snapshot blind spots (e.g. files
  // exceeding the snapshot limit). Non-git projects have no snapshot, so tool
  // metadata (real executed writes) is the only trustworthy source.
  const isGit = createMemo(() => sync.project?.vcs === "git")
  const allDiffs = createMemo(() => (isGit() ? [...props.diffs, ...childDiffs()] : []))
  const fileChanges = createMemo(() => collectSessionFileChanges(allDiffs(), reportedFileChanges(), sdk.directory))
  const diffStats = createMemo(() => collectSessionDiffStats(allDiffs(), sdk.directory))
  const totalChangedFiles = createMemo(
    () => fileChanges().added.length + fileChanges().modified.length + fileChanges().deleted.length,
  )
  const hasFileChanges = createMemo(() => totalChangedFiles() > 0)
  const hasTruncatedFiles = createMemo(
    () =>
      fileChanges().added.length > fileChangeDisplayLimit ||
      fileChanges().modified.length > fileChangeDisplayLimit ||
      fileChanges().deleted.length > fileChangeDisplayLimit,
  )
  const hasDiffLines = createMemo(() => diffStats().additions > 0 || diffStats().deletions > 0)

  const openFilePreview = () => {
    if (!view().filePreview.opened()) view().filePreview.open()
  }
  const openFileTab = createOpenSessionFileTab({
    normalizeTab: (tab) => (tab.startsWith("file://") ? file.tab(tab) : tab),
    openTab: tabs().open,
    pathFromTab: file.pathFromTab,
    loadFile: file.preparePreview,
    openReviewPanel: openFilePreview,
    setActive: tabs().setActive,
  })
  const openChangedFile = (path: string) => {
    closePanel(true)
    openFileTab(file.tab(path))
  }

  createEffect(
    on(
      () => props.sessionID,
      () => {
        setReviewOpen(false)
      },
    ),
  )

  createEffect(
    on(reviewOpen, (open) => {
      if (!open) return
      requestAnimationFrame(() => {
        if (!reviewOpen() || !reviewContentEl?.isConnected || typeof reviewContentEl.animate !== "function") return
        reviewContentEl.animate(
          [
            { opacity: 0, transform: "translateY(-4px)" },
            { opacity: 1, transform: "translateY(0)" },
          ],
          { duration: 150, easing: "cubic-bezier(0.16, 1, 0.3, 1)", fill: "none" },
        )
      })
    }),
  )

  const loadHistory = (sessionID: string, includeDiff: boolean) => {
    const key = `${sdk.directory}\n${sessionID}\n${String(includeDiff)}`
    const pending = historyLoads.get(key)
    if (pending) return pending
    const promise = Promise.all([
      includeDiff ? globalSync.session.diff.ensure(sdk.directory, sessionID) : Promise.resolve([]),
      loadAllMessageParts(globalSync, sdk.directory, sessionID),
    ])
      .then(([diff, parts]) => {
        console.info("[session-status] loaded file change history", {
          sessionID,
          diffs: diff?.length ?? 0,
          reported: parts.length,
        })
        return { sessionID, diffs: diff ?? [], reported: collectSessionReportedFileChanges(parts) }
      })
      .catch((error) => {
        if (historyLoads.get(key) === promise) historyLoads.delete(key)
        throw error
      })
    historyLoads.set(key, promise)
    return promise
  }

  createEffect(
    on(
      () => [shown(), sdk.directory, sessionStatusHistoryKey(props.sessionID, props.childSessionIDs)] as const,
      ([open]) => {
        if (!open) {
          historyLoads.clear()
          historyOwnerSessionID = undefined
          return
        }
        const currentSessionID = props.sessionID
        if (!currentSessionID) return
        if (historyOwnerSessionID !== currentSessionID) {
          historyLoads.clear()
          historyOwnerSessionID = currentSessionID
        }
        const sessionIDs = [...new Set([currentSessionID, ...props.childSessionIDs])]
        let cancelled = false
        setChildDiffs([])
        setReportedFileChanges([])
        console.info("[session-status] loading file change history", { sessionIDs })

        void Promise.all(sessionIDs.map((sessionID) => loadHistory(sessionID, sessionID !== currentSessionID)))
          .then((results) => {
            if (cancelled) return
            setChildDiffs(
              results.filter((result) => result.sessionID !== currentSessionID).flatMap((result) => result.diffs),
            )
            setReportedFileChanges(results.flatMap((result) => result.reported))
            const resolved = fileChanges()
            console.info("[session-status] merged file change history", {
              sessionIDs,
              isGit: isGit(),
              diffs: results.reduce((count, result) => count + result.diffs.length, 0),
              reported: results.reduce((count, result) => count + result.reported.length, 0),
              added: resolved.added.length,
              modified: resolved.modified.length,
              deleted: resolved.deleted.length,
            })
          })
          .catch((error) => {
            if (cancelled) return
            console.warn("[session-status] failed to load file change history", { sessionIDs, error })
          })

        onCleanup(() => {
          cancelled = true
        })
      },
    ),
  )

  // Collapse when clicking outside the expanded card or pressing Escape.
  createEffect(() => {
    if (!shown()) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (rootEl?.contains(target)) return
      if (target instanceof Element && target.closest('[data-component="tooltip"]')) return
      console.debug("[session-status] collapse via outside pointerdown")
      closePanel()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.stopPropagation()
      console.debug("[session-status] collapse via Escape")
      closePanel()
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown, true)
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown, true)
    })
  })

  // Publishing the trigger width changes the parent panel's inset and resizes
  // sibling observers. Only observe the collapsed capsule button so expanding
  // into the floating panel never skews the compact-mode threshold.
  let widthFrame: number | undefined
  const widthObserver = new ResizeObserver((entries) => {
    if (shown()) return
    const width = entries[0]?.contentRect.width
    if (!width) return
    const compact = props.compact
    if (widthFrame !== undefined) cancelAnimationFrame(widthFrame)
    widthFrame = requestAnimationFrame(() => {
      widthFrame = undefined
      if (shown() || compact !== props.compact) return
      console.debug(`[session-status] measured compact=${compact} width=${width}`)
      props.onWidth?.(width)
    })
  })
  onCleanup(() => {
    widthObserver.disconnect()
    if (widthFrame !== undefined) cancelAnimationFrame(widthFrame)
  })

  const bindTriggerRef = (el: HTMLButtonElement) => {
    if (triggerEl && triggerEl !== el) widthObserver.unobserve(triggerEl)
    triggerEl = el
    widthObserver.observe(el)
  }

  return (
    <div
      ref={rootEl}
      data-component="session-status-float"
      data-action="session-status-toggle-button"
      data-expanded={shown() ? "true" : "false"}
      data-compact={props.compact ? "true" : "false"}
      class="absolute top-3 right-3 pointer-events-auto"
      classList={{
        "z-30": shown(),
        "z-20": !shown(),
      }}
    >
      <Show
        when={shown()}
        fallback={
          <button
            ref={bindTriggerRef}
            type="button"
            aria-expanded="false"
            aria-label={language.t("session.status.expand")}
            class={
              props.compact
                ? "inline-flex h-9 items-center justify-center gap-1.5 rounded-full border border-border-weak-base bg-surface-raised-base px-2.5 shadow-sm text-text-strong hover:bg-surface-raised-base-hover transition-colors"
                : "inline-flex items-center gap-1.5 rounded-full border border-border-weak-base bg-surface-raised-base px-4 py-2 shadow-sm text-13-medium text-text-strong hover:bg-surface-raised-base-hover transition-colors"
            }
            onClick={openPanel}
          >
            {props.compact ? (
              <Show when={props.sessionID} fallback={<Icon name="status" size="small" class="text-icon-weak" />}>
                <SessionContextUsage variant="indicator" />
              </Show>
            ) : (
              <>
                <Icon name="status" size="small" class="text-icon-weak" />
                <span>{language.t("session.status.button")}</span>
                <Show when={props.sessionID}>
                  <span class="mx-0.5 inline-block size-0.5 rounded-full bg-border-weak-base" />
                  <SessionContextUsage variant="capsule" />
                </Show>
              </>
            )}
          </button>
        }
      >
        <div
          ref={bindPanelRef}
          data-slot="session-status-float-panel"
          class="flex w-[360px] max-w-[calc(100vw-24px)] max-h-[min(680px,calc(100dvh-24px))] flex-col overflow-hidden rounded-2xl border border-border-weak-base bg-surface-raised-stronger shadow-[var(--shadow-lg)] origin-top-right"
        >
          <div class="flex items-center justify-between px-3.5 pt-3 pb-1.5">
            <span class="text-[14px] font-medium leading-5 text-text-weak">{language.t("session.status.title")}</span>
            <IconButton
              data-action="session-status-float-close"
              icon="close-small"
              size="small"
              variant="ghost"
              class="text-icon-weak hover:text-icon-strong"
              aria-label={language.t("session.status.collapse")}
              onClick={() => {
                console.debug("[session-status] collapse via close button")
                closePanel()
              }}
            />
          </div>

          <div class="min-h-0 overflow-y-auto no-scrollbar">
            <div class="flex flex-col gap-0.5 px-1.5 pb-2.5">
              <Show when={props.sessionID}>
                <SessionContextUsage variant="panel" />
              </Show>

              <Collapsible
                data-slot="session-status-review"
                variant="ghost"
                open={reviewOpen()}
                onOpenChange={(open) => {
                  if (!hasFileChanges()) return
                  console.debug(`[session-status] review details open=${open}`)
                  setReviewOpen(open)
                }}
              >
                <Collapsible.Trigger
                  data-action="session-status-review-toggle"
                  class="w-full rounded-lg px-2 py-2 transition-colors hover:bg-surface-raised-base-hover"
                >
                  <div class="flex w-full items-center justify-between gap-2.5">
                    <div class="flex shrink-0 items-center gap-2.5">
                      <Icon name="review" size="small" class="shrink-0 text-icon-weak" />
                      <span class="shrink-0 text-[15px] font-medium leading-5 text-text-strong">
                        {language.t("session.tab.review")}
                      </span>
                    </div>
                    <Show
                      when={hasDiffLines()}
                      fallback={
                        <Show
                          when={hasFileChanges()}
                          fallback={<span class="text-right text-[14px] leading-5 text-text-weaker">0</span>}
                        >
                          <span class="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-surface-raised-base-hover px-1.5 text-[13px] font-medium leading-4 text-text-weak tabular-nums">
                            {totalChangedFiles()}
                          </span>
                        </Show>
                      }
                    >
                      <div class="flex shrink-0 items-center gap-1.5 font-mono text-[15px] leading-5 tabular-nums">
                        <span data-slot="session-status-diff-additions" class="text-text-diff-add-base">
                          +{diffStats().additions}
                        </span>
                        <span data-slot="session-status-diff-deletions" class="text-text-diff-delete-base">
                          -{diffStats().deletions}
                        </span>
                      </div>
                    </Show>
                  </div>
                </Collapsible.Trigger>
                <Show when={hasFileChanges()}>
                  <Collapsible.Content>
                    <div
                      ref={reviewContentEl}
                      data-slot="session-status-file-changes"
                      class="flex flex-col px-2 pt-1 pb-1"
                    >
                      <Show when={hasTruncatedFiles()}>
                        <div class="mb-1.5 border-b border-border-weaker-base pb-1.5">
                          <button
                            type="button"
                            data-action="session-status-view-all-changes"
                            class="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[14px] font-medium leading-5 text-text-weak transition-colors hover:bg-surface-raised-base-hover hover:text-text-strong"
                            onClick={() => {
                              console.info("[session-status] opening session changes review", {
                                sessionID: props.sessionID,
                                directory: sdk.directory,
                                added: fileChanges().added.length,
                                modified: fileChanges().modified.length,
                                deleted: fileChanges().deleted.length,
                              })
                              closePanel(true)
                              props.onViewAllChanges()
                            }}
                          >
                            <span>
                              {language.t("session.status.files.viewAll")}
                              <span class="ml-1 text-text-weaker tabular-nums">({totalChangedFiles()})</span>
                            </span>
                            <Icon name="chevron-right" size="small" class="text-icon-weak" />
                          </button>
                        </div>
                      </Show>
                      <div class="flex max-h-[340px] flex-col gap-2 overflow-y-auto no-scrollbar">
                        <FileChangeList
                          title={language.t("session.status.files.added")}
                          files={fileChanges().added}
                          status="added"
                          stats={diffStats().byFile}
                          limit={fileChangeDisplayLimit}
                          onOpen={openChangedFile}
                        />
                        <FileChangeList
                          title={language.t("session.status.files.modified")}
                          files={fileChanges().modified}
                          status="modified"
                          stats={diffStats().byFile}
                          limit={fileChangeDisplayLimit}
                          onOpen={openChangedFile}
                        />
                        <FileChangeList
                          title={language.t("session.status.files.deleted")}
                          files={fileChanges().deleted}
                          status="deleted"
                          stats={diffStats().byFile}
                          limit={fileChangeDisplayLimit}
                          onOpen={openChangedFile}
                        />
                      </div>
                    </div>
                  </Collapsible.Content>
                </Show>
              </Collapsible>
            </div>

            <div class="border-t border-border-weaker-base px-3.5 py-3">
              <div class="flex items-center gap-2">
                <span class="text-[14px] font-medium leading-5 text-text-weak">{language.t("session.status.skills")}</span>
                <span class="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-surface-raised-base-hover px-1.5 text-[13px] font-medium leading-4 text-text-weak tabular-nums">
                  {props.skills.length}
                </span>
              </div>
              <Show
                when={props.skills.length > 0}
                fallback={
                  <p class="mt-2 text-[14px] leading-5 text-text-weaker">{language.t("session.status.empty")}</p>
                }
              >
                <ul class="mt-2 flex flex-wrap gap-1.5">
                  <For each={props.skills}>
                    {(skill) => (
                      <li class="inline-flex items-center rounded-md border border-border-weaker-base bg-surface-base/70 px-2 py-0.5 text-[14px] leading-5 text-text-strong">
                        <code class="font-mono">{skill}</code>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          </div>
        </div>
      </Show>
    </div>
  )
}

async function loadAllMessageParts(globalSync: ReturnType<typeof useGlobalSync>, directory: string, sessionID: string) {
  // Pages are fetched newest-first; keep each page's internal order but reverse
  // the page order so the result is chronological across the whole session.
  const pages: Part[][] = []
  let before: string | undefined
  do {
    const page = await globalSync.session.messages.page({ directory, sessionID, limit: historyPageSize, before })
    const assistant = new Set(
      page.session.filter((message) => message.role === "assistant").map((message) => message.id),
    )
    pages.push(page.part.filter((item) => assistant.has(item.id)).flatMap((item) => item.part))
    before = page.cursor
  } while (before)
  return pages.reverse().flat()
}

function FileChangeList(props: {
  title: string
  files: string[]
  status: keyof SessionFileChanges
  stats: Record<string, SessionFileDiffStat>
  limit: number
  onOpen: (file: string) => void
}) {
  const visible = () => props.files.slice(0, props.limit)
  const truncated = () => props.files.length > props.limit
  const badge = () => (props.status === "added" ? "A" : props.status === "deleted" ? "D" : "M")
  const badgeClass = () =>
    props.status === "added"
      ? "text-text-diff-add-base"
      : props.status === "deleted"
        ? "text-text-diff-delete-base"
        : "text-text-warning-base"

  return (
    <Show when={props.files.length > 0}>
      <div data-slot="session-status-file-change-list" class="flex flex-col gap-0.5">
        <div class="flex items-center gap-1.5 px-2 py-0.5 text-[13px] font-medium leading-4 text-text-weak">
          <span>{props.title}</span>
          <span class="text-text-weaker tabular-nums">
            {truncated() ? `${visible().length} / ${props.files.length}` : props.files.length}
          </span>
        </div>
        <ul class="space-y-0.5">
          <For each={visible()}>
            {(file) => {
              const stat = () => props.stats[file]
              const rowContent = () => (
                <div class="flex w-full min-w-0 items-center gap-2">
                  <span class={`w-3.5 shrink-0 text-center font-mono text-[13px] font-medium leading-4 ${badgeClass()}`}>
                    {badge()}
                  </span>
                  <code class="min-w-0 flex-1 truncate font-mono text-[14px] leading-5">{baseName(file)}</code>
                  <Show when={stat() && (stat()!.additions > 0 || stat()!.deletions > 0)}>
                    <span class="shrink-0 flex items-center gap-1 font-mono text-[13px] leading-4 tabular-nums">
                      <Show when={stat()!.additions > 0}>
                        <span class="text-text-diff-add-base">+{stat()!.additions}</span>
                      </Show>
                      <Show when={stat()!.deletions > 0}>
                        <span class="text-text-diff-delete-base">-{stat()!.deletions}</span>
                      </Show>
                    </span>
                  </Show>
                </div>
              )
              return (
                <li>
                  <Tooltip
                    value={<span class="block max-w-full truncate font-mono text-12-regular">{file}</span>}
                    contentStyle={{ "max-width": "none", "white-space": "nowrap" }}
                    placement="left"
                  >
                    <Show
                      when={props.status !== "deleted"}
                      fallback={
                        // Deleted files no longer exist, so there is nothing to preview.
                        <div
                          data-action="session-status-file-deleted"
                          data-file={file}
                          class="block w-full px-2 py-1 text-left text-text-weak"
                        >
                          {rowContent()}
                        </div>
                      }
                    >
                      <button
                        type="button"
                        data-action="session-status-open-file"
                        data-file={file}
                        class="block w-full rounded-md px-2 py-1 text-left text-text-strong transition-colors hover:bg-surface-raised-base-hover"
                        onClick={() => props.onOpen(file)}
                      >
                        {rowContent()}
                      </button>
                    </Show>
                  </Tooltip>
                </li>
              )
            }}
          </For>
        </ul>
      </div>
    </Show>
  )
}
