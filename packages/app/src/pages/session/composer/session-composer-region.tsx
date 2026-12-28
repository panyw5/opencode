import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Markdown } from "@opencode-ai/ui/markdown"
import { useSpring } from "@opencode-ai/ui/motion-spring"
import { TextShimmer } from "@opencode-ai/ui/text-shimmer"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { PromptInput } from "@/components/prompt-input"
import { useSessionViews } from "../timeline/keepalive"
import { AgentBrandChip } from "@/components/agent-brand-chip"
import { permissionPerf } from "@/utils/permission-perf"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { ExternalSessionComposer } from "./external-session-composer"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { usePrompt } from "@/context/prompt"
import { useComposerAttachments } from "@/components/prompt-input/use-composer-attachments"
import { useSDK } from "@/context/sdk"
import { useServer } from "@/context/server"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { takeSessionContextHandoff } from "@/pages/session/handoff"
import { useSessionKey } from "@/pages/session/session-layout"
import {
  listBackgroundShells,
  stopBackgroundShell,
  type BackgroundShellInfo,
} from "@/pages/session/background-shell-api"
import {
  createBackgroundShellRefresh,
  sameBackgroundShellScope,
  watchBackgroundShellRefresh,
} from "./background-shell-refresh"
import { SessionPermissionDock } from "@/pages/session/composer/session-permission-dock"
import { SessionQuestionDock } from "@/pages/session/composer/session-question-dock"
import { questionKey } from "./session-question-draft"
import { useQuestionResponse } from "./session-question-response"
import { SessionSkippedQuestionsDialog } from "@/pages/session/composer/session-skipped-questions-dialog"
import { SessionFollowupDock } from "@/pages/session/composer/session-followup-dock"
import { sessionComposerPillClass } from "@/pages/session/composer/session-composer-pill"
import { SessionRevertDock } from "@/pages/session/composer/session-revert-dock"
import { SessionRevertProgress } from "@/pages/session/composer/session-revert-progress"
import type { SessionComposerState } from "@/pages/session/composer/session-composer-state"
import { SessionTodoDock } from "@/pages/session/composer/session-todo-dock"
import { SessionTodoHover } from "@/pages/session/composer/session-todo-hover"
import {
  createChildAgentMenuEntries,
  createChildAgentMenuGroups,
} from "@/pages/session/composer/session-child-agent-menu-state"
import type { FollowupDraft, SubmitOptions } from "@/components/prompt-input/submit"
import type { SessionChildAgentEntry } from "@/pages/session/session-child-agents"
import type { PermissionRequest, QuestionRequest, Session } from "@opencode-ai/sdk/v2"

const externalAdvisorIcons = {
  codex: "openai",
  claude: "anthropic",
  grok: "xai",
  dsh: "deepseek",
  pi: "synthetic",
  cline: "cline",
  droid: "droid",
  qoder: "qoder",
  antigravity: "antigravity",
  devin: "devin",
  kiro: "kiro",
  vibe: "mistral",
  codebuddy: "codebuddy",
  copilot: "github-copilot",
} satisfies Record<NonNullable<Session["external"]>["advisor"], string>

const externalAdvisorNames = {
  codex: "Codex",
  claude: "Claude",
  grok: "Grok",
  dsh: "DeepSeek",
  pi: "Pi",
  cline: "Cline",
  droid: "Droid",
  qoder: "Qoder",
  antigravity: "Antigravity",
  devin: "Devin",
  kiro: "Kiro",
  vibe: "Mistral Vibe",
  codebuddy: "CodeBuddy Code",
  copilot: "GitHub Copilot",
} satisfies Record<NonNullable<Session["external"]>["advisor"], string>

function ComposerDockExit(props: {
  active: boolean
  children: JSX.Element
  /** When false, snap open/closed without spring (e.g. first paint of prompt). Default true. */
  animate?: boolean
  /** Vertical alignment of the inner body during height transition. Default "end". */
  align?: "start" | "end"
  onVisibleChange?: (visible: boolean) => void
}) {
  // Fade + height motion with bottom-aligned content:
  // exit shrinks downward (top edge moves down); enter expands upward (top edge moves up).
  const [store, setStore] = createStore({
    height: 0,
    body: undefined as HTMLDivElement | undefined,
  })
  const progress = useSpring(() => (props.active ? 1 : 0), { visualDuration: 0.28, bounce: 0 })
  const animated = createMemo(() => props.animate !== false)
  const value = createMemo(() => {
    if (!animated()) return props.active ? 1 : 0
    return Math.max(0, Math.min(1, progress()))
  })
  const visible = createMemo(() => props.active || value() > 0.001)
  const settledOpen = createMemo(() => props.active && value() > 0.98)
  const maxHeight = createMemo(() => {
    // Settled open: let content grow freely (multiline prompt, toolbars, etc.)
    if (settledOpen()) return "none"
    if (store.height <= 0) return animated() ? "0px" : props.active ? "none" : "0px"
    return `${Math.max(0, store.height * value())}px`
  })

  createEffect(() => {
    props.onVisibleChange?.(visible())
  })

  createEffect(() => {
    const el = store.body
    if (!el) return
    // The inner body keeps its natural height while the outer dock animates.
    // Use the delivered size instead of forcing layout on mount and every resize.
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || store.body !== el) return
      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
      if (height > 0) setStore("height", height)
    })
    observer.observe(el, { box: "border-box" })
    onCleanup(() => observer.disconnect())
  })

  return (
    <Show when={visible()}>
      <div
        style={{
          display: "flex",
          "flex-direction": "column",
          "justify-content": props.align === "start" ? "flex-start" : "flex-end",
          overflow: settledOpen() ? "visible" : "hidden",
          "max-height": maxHeight(),
          opacity: `${value()}`,
          "pointer-events": props.active ? "auto" : "none",
        }}
      >
        <div
          class="relative shrink-0"
          ref={(el) => {
            setStore("body", el)
          }}
        >
          {props.children}
        </div>
      </div>
    </Show>
  )
}

function formatChildAgentTime(value: number, locale: string): string | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value))
}

type BackgroundShellEventName = "background.shell.created" | "background.shell.updated" | "background.shell.exited"
type BackgroundShellEvent = { properties: { info: BackgroundShellInfo } }

type BackgroundShellEventSource = {
  on(type: BackgroundShellEventName, handler: (event: BackgroundShellEvent) => void): VoidFunction
}

function isBackgroundShellEventSource(value: unknown): value is BackgroundShellEventSource {
  return typeof value === "object" && value !== null && "on" in value && typeof value.on === "function"
}

function backgroundShellStatusClass(value: string): string {
  if (value === "completed") return "text-icon-success-base"
  if (value === "running") return "text-icon-warning-base"
  if (value === "stopped") return "text-text-weak"
  return "text-icon-critical-base"
}

function SessionBackgroundShellMenu(props: {
  entries: BackgroundShellInfo[]
  count: number
  loading: boolean
  onRefresh: () => void
  onOpen: (entry: BackgroundShellInfo) => void
}) {
  const language = useLanguage()
  const [open, setOpen] = createSignal(false)
  const hasRunning = createMemo(() => props.entries.some((entry) => entry.status === "running"))

  createEffect(() => {
    if (open()) props.onRefresh()
  })

  return (
    <DropdownMenu open={open()} onOpenChange={setOpen} gutter={6} placement="top-start">
      <DropdownMenu.Trigger
        class={sessionComposerPillClass}
        aria-label="查看背景shell"
        data-testid="session-background-shell-menu-trigger"
      >
        <Icon name="console" size="small" class="text-icon-weak" />
        <TextShimmer text="查看背景shell" active={hasRunning()} />
        <Show when={props.count > 0}>
          <span class="tabular-nums">({props.count})</span>
        </Show>
        <Icon name="chevron-down" size="small" class="text-icon-weak" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          class="session-child-agent-scrollbar w-[420px] max-w-[calc(100vw-32px)]"
          style={{
            "max-height": "min(520px, calc(100dvh - 160px), var(--kb-popper-content-available-height, 520px))",
            "overflow-y": "auto",
            "overscroll-behavior": "contain",
            "touch-action": "pan-y",
            "scrollbar-gutter": "stable",
          }}
        >
          <DropdownMenu.Group>
            <DropdownMenu.GroupLabel class="text-11-medium uppercase tracking-[0.08em] text-text-weak">
              背景 shell
            </DropdownMenu.GroupLabel>
            <Show
              when={props.entries.length > 0}
              fallback={
                <DropdownMenu.Item disabled>
                  <DropdownMenu.ItemLabel class="text-13-regular text-text-weak">
                    {props.loading ? language.t("prompt.loading") : "本会话暂无背景 shell"}
                  </DropdownMenu.ItemLabel>
                </DropdownMenu.Item>
              }
            >
              <For each={props.entries}>
                {(entry) => {
                  const time = () => formatChildAgentTime(entry.endedAt ?? entry.startedAt, language.intl())
                  const status = () =>
                    entry.status === "error" && typeof entry.exitCode === "number"
                      ? `error ${entry.exitCode}`
                      : entry.status

                  return (
                    <DropdownMenu.Item
                      class="min-w-0"
                      onSelect={() => props.onOpen(entry)}
                      data-testid="session-background-shell-menu-item"
                    >
                      <div class="min-w-0 flex flex-col gap-1">
                        <DropdownMenu.ItemLabel class="truncate text-13-medium text-text-strong">
                          {entry.description || entry.command}
                        </DropdownMenu.ItemLabel>
                        <DropdownMenu.ItemDescription class="truncate text-11-regular text-text-weak">
                          <span class={`font-medium ${backgroundShellStatusClass(entry.status)}`}>{status()}</span>
                          <span> - </span>
                          <span>{time()}</span>
                          <span> - </span>
                          <span>{entry.id}</span>
                        </DropdownMenu.ItemDescription>
                        <div class="truncate font-mono text-11-regular text-text-weak">{entry.command}</div>
                      </div>
                    </DropdownMenu.Item>
                  )
                }}
              </For>
            </Show>
          </DropdownMenu.Group>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu>
  )
}

function shellOutputMarkdown(output: string) {
  const maxRun = (character: "`" | "~") => {
    const matches = output.match(new RegExp(`${character === "`" ? "`" : "~"}+`, "g")) ?? []
    return Math.max(0, ...matches.map((match) => match.length))
  }

  const character = maxRun("`") <= maxRun("~") ? "`" : "~"
  const fence = character.repeat(Math.max(3, maxRun(character) + 1))
  return `${fence}bash\n${output}\n${fence}`
}

function SessionBackgroundShellDialog(props: {
  entry: BackgroundShellInfo
  visible: () => boolean
  load: (signal: AbortSignal) => Promise<BackgroundShellInfo>
  stop: () => Promise<boolean>
}) {
  const dialog = useDialog()
  const [current, setCurrent] = createSignal(props.entry)
  const [state, setState] = createStore({
    loading: false,
    stopping: false,
    error: undefined as string | undefined,
  })
  let disposed = false

  const currentStatus = createMemo(() => current().status)
  const title = createMemo(() => current().description || current().command)
  const output = createMemo(() => current().outputTail || "(no output)")
  const status = createMemo(() => {
    const entry = current()
    if (entry.status === "error" && typeof entry.exitCode === "number") return `error ${entry.exitCode}`
    return entry.status
  })

  const request = createBackgroundShellRefresh({
    kind: "detail",
    load: (signal) => props.load(signal),
    apply: (next) => {
      setCurrent(next)
      setState("error", undefined)
    },
    onLoading: (loading) => setState("loading", loading),
    onError: (error) => setState("error", error instanceof Error ? error.message : String(error)),
  })
  const visible = () => !disposed && props.visible() && !document.hidden

  const stop = async () => {
    if (!visible() || current().observed || currentStatus() !== "running" || state.stopping) return
    request.cancel()
    setState({ stopping: true, error: undefined })
    console.debug("[background-shell] detail stop started")
    try {
      if (!(await props.stop())) throw new Error("背景 shell 未能停止")
      console.debug("[background-shell] detail stop succeeded")
      if (visible()) await request.refresh("stop", { quiet: true })
    } catch (e) {
      console.debug("[background-shell] detail stop failed")
      if (visible()) setState("error", e instanceof Error ? e.message : String(e))
    } finally {
      if (!disposed) setState("stopping", false)
    }
  }

  onCleanup(() => {
    disposed = true
    request.cancel()
  })

  createEffect(
    on(props.visible, (active) => {
      if (!active) return
      onCleanup(
        watchBackgroundShellRefresh({
          interval: 2_000,
          refresh: (reason) => {
            if (!visible() || state.stopping || (reason === "poll" && currentStatus() !== "running")) return
            void request.refresh(reason, { quiet: reason !== "visible" })
          },
          cancel: request.cancel,
        }),
      )
    }),
  )

  return (
    <Dialog
      title="背景 shell 输出"
      size="large"
      class="max-h-[min(720px,calc(100dvh-64px))]"
      action={<IconButton icon="close" size="large" variant="ghost" aria-label="关闭" onClick={() => dialog.close()} />}
    >
      <div class="flex min-h-0 flex-col gap-3 px-4 pb-4">
        <div class="rounded-lg border border-border-weak-base bg-surface-raised-base px-3 py-2">
          <div class="flex min-w-0 items-start justify-between gap-3">
            <div class="min-w-0">
              <div class="truncate text-13-medium text-text-strong">{title()}</div>
              <div class="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-11-regular text-text-weak">
                <span class={`font-medium ${backgroundShellStatusClass(currentStatus())}`}>{status()}</span>
                <span>{current().id}</span>
                <Show when={current().cwd}>{(cwd) => <span class="truncate">{cwd()}</span>}</Show>
              </div>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <Show when={!current().observed}>
                <Button
                  variant="ghost"
                  size="large"
                  icon="stop"
                  class="rounded-md text-icon-critical-base disabled:opacity-40"
                  disabled={currentStatus() !== "running" || state.loading || state.stopping}
                  onClick={() => void stop()}
                  data-testid="session-background-shell-stop"
                >
                  {state.stopping ? "停止中" : "停止"}
                </Button>
              </Show>
              <Button
                variant="ghost"
                size="large"
                icon="refresh"
                class="rounded-md"
                disabled={state.loading || state.stopping}
                onClick={() => {
                  if (visible()) void request.refresh("manual", { replace: true })
                }}
              >
                {state.loading ? "刷新中" : "刷新"}
              </Button>
            </div>
          </div>
          <div class="mt-2 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-11-regular text-text-weak">
            {current().command}
          </div>
        </div>

        <Show when={state.error}>
          {(message) => (
            <div class="rounded-md border border-border-critical-base bg-surface-critical-base px-3 py-2 text-12-regular text-text-strong">
              {message()}
            </div>
          )}
        </Show>

        <Markdown
          text={shellOutputMarkdown(output())}
          highlight="full"
          class="max-h-[52dvh] min-h-48 overflow-auto rounded-lg bg-background-base font-mono text-11-regular leading-5 [&_.shiki]:m-0 [&_.shiki]:max-w-none [&_.shiki]:overflow-x-auto [&_.shiki]:rounded-lg [&_.shiki]:border-border-weak-base [&_.shiki]:bg-background-base [&_.shiki]:p-3 [&_.shiki]:font-mono [&_.shiki]:!text-[calc(var(--font-size-base)*0.8)] [&_.shiki]:!leading-5"
          data-testid="session-background-shell-output"
        />
      </div>
    </Dialog>
  )
}

function SessionChildAgentMenu(props: {
  entries: SessionChildAgentEntry[]
  onOpen: (entry: SessionChildAgentEntry) => void
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const entries = createChildAgentMenuEntries(() => props.entries)
  const groups = createChildAgentMenuGroups(entries)
  const visibleGroups = createMemo(() => groups.filter((group) => group.entries().length > 0))
  let contentRef: HTMLDivElement | undefined
  let scrollTimer: number | undefined
  const [store, setStore] = createStore({ open: false, scrolling: false })
  onMount(() => console.debug(`[child-agent-menu] mounted entries=${props.entries.length}`))
  createEffect(() => {
    if (!store.open) return
    console.debug(
      `[child-agent-menu] entries-updated count=${props.entries.length} scrollTop=${contentRef?.scrollTop ?? 0} states=${props.entries.map((entry) => `${entry.id}:${entry.status ?? "unknown"}`).join(",")}`,
    )
  })
  const indexBadge = (entry: SessionChildAgentEntry): string | undefined => {
    if (entry.index === undefined) return undefined
    if (entry.resume) {
      return language.t("session.childAgents.indexResume", { index: entry.index })
    }
    return language.t("session.childAgents.index", { index: entry.index })
  }
  const title = (entry: SessionChildAgentEntry): string => {
    const cleaned = entry.title.replace(/\s+\(@[^)]*\s+subagent\)$/i, "").trim()
    return cleaned || entry.title
  }
  const agent = (entry: SessionChildAgentEntry): string | undefined => {
    const value = entry.agent
      ?.replace(/^@/, "")
      .split(/\s+-\s+/)[0]
      ?.trim()
    return value || undefined
  }
  const status = (entry: SessionChildAgentEntry) => entry.status ?? "unknown"
  const statusClass = (value: string): string => {
    if (value === "completed") return "text-icon-success-base"
    if (value === "running") return "text-icon-warning-base"
    if (value === "error") return "text-icon-critical-base"
    return "text-text-weak"
  }
  const backgroundLabel = (): string => language.t("session.childAgents.background")
  const revealScrollbar = (): void => {
    if (scrollTimer !== undefined) {
      window.clearTimeout(scrollTimer)
      scrollTimer = undefined
    }
    setStore("scrolling", true)
    scrollTimer = window.setTimeout(() => {
      setStore("scrolling", false)
      scrollTimer = undefined
    }, 900)
  }
  const scrollHighlightedIntoView = (): void => {
    const content = contentRef
    if (!content) return
    revealScrollbar()
    requestAnimationFrame(() => {
      const highlighted = content.querySelector<HTMLElement>('[data-slot="dropdown-menu-item"][data-highlighted]')
      highlighted?.scrollIntoView({ block: "nearest" })
    })
  }
  const handleKeyDown = (event: KeyboardEvent): void => {
    if (!["ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp"].includes(event.key)) return
    console.debug(`[child-agent-menu] keyboard-navigation key=${event.key} scrollTop=${contentRef?.scrollTop ?? 0}`)
    scrollHighlightedIntoView()
  }
  const handleScroll = (): void => {
    console.debug(`[child-agent-menu] scroll top=${contentRef?.scrollTop ?? 0}`)
    revealScrollbar()
  }

  onCleanup(() => {
    console.debug(`[child-agent-menu] unmounted open=${store.open}`)
    if (scrollTimer === undefined) return
    window.clearTimeout(scrollTimer)
  })

  return (
    <Show when={props.entries.length > 0}>
      <DropdownMenu
        open={store.open}
        onOpenChange={(open) => {
          console.debug(`[child-agent-menu] open-change open=${open} entries=${props.entries.length}`)
          setStore("open", open)
        }}
        gutter={6}
        placement="top-start"
      >
        <DropdownMenu.Trigger
          class={sessionComposerPillClass}
          aria-label={language.t("session.childAgents.open")}
          data-testid="session-child-agent-menu-trigger"
        >
          <Icon name="branch" size="small" class="text-icon-weak [&>svg]:-scale-y-100" />
          <span>{language.t("session.childAgents.button", { count: props.entries.length })}</span>
          <Icon name="chevron-down" size="small" class="text-icon-weak" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            ref={(el: HTMLDivElement) => {
              contentRef = el
            }}
            class="session-child-agent-scrollbar w-[340px] max-w-[calc(100vw-32px)]"
            data-scrolling={store.scrolling ? "true" : undefined}
            style={{
              "max-height": "min(520px, calc(100dvh - 160px), var(--kb-popper-content-available-height, 520px))",
              "overflow-y": "auto",
              "overscroll-behavior": "contain",
              "touch-action": "pan-y",
              "scrollbar-gutter": "stable",
            }}
            onKeyDown={handleKeyDown}
            onScroll={handleScroll}
          >
            <For each={visibleGroups()}>
              {(group, index) => (
                <>
                  <Show when={index() > 0}>
                    <DropdownMenu.Separator />
                  </Show>
                  <DropdownMenu.Group data-status={group.status}>
                    <DropdownMenu.GroupLabel class="text-11-medium uppercase tracking-[0.08em] text-text-weak">
                      {language.t(`session.childAgents.status.${group.status}`)}
                    </DropdownMenu.GroupLabel>
                    <For each={group.entries()}>
                      {(entry) => {
                        const itemIndexBadge = () => indexBadge(entry)
                        const itemAgent = () => agent(entry)
                        const itemStatus = () => status(entry)
                        const itemTime = () => formatChildAgentTime(entry.created, language.intl())
                        const itemBackground = () => entry.background === true

                        return (
                          <DropdownMenu.Item
                            class="min-w-0"
                            onSelect={() => props.onOpen(entry)}
                            data-testid="session-child-agent-menu-item"
                            data-background={itemBackground() ? "true" : undefined}
                          >
                            <div class="min-w-0 flex flex-col gap-0.5">
                              <DropdownMenu.ItemLabel class="flex min-w-0 items-center gap-1.5 text-13-medium text-text-strong">
                                <Show when={itemIndexBadge()}>
                                  {(mark) => (
                                    <span
                                      class={
                                        entry.resume
                                          ? "shrink-0 font-semibold text-text-warning-base"
                                          : "shrink-0 font-semibold text-text-info-base"
                                      }
                                    >
                                      {mark()}
                                    </span>
                                  )}
                                </Show>
                                <span class="min-w-0 truncate">{title(entry)}</span>
                                <Show when={itemBackground()}>
                                  <span
                                    class="inline-flex shrink-0 items-center rounded-full border border-border-weak-base bg-surface-base px-2 py-0.5 text-11-medium font-medium text-text-info-base"
                                    data-testid="session-child-agent-background-badge"
                                  >
                                    {backgroundLabel()}
                                  </span>
                                </Show>
                                <Show when={itemStatus()}>
                                  {(value) => (
                                    <span
                                      class={`shrink-0 text-11-medium font-medium ${statusClass(value())}`}
                                      data-testid="session-child-agent-status"
                                      data-status={value()}
                                      title={
                                        value() === "unknown"
                                          ? language.t("session.childAgents.statusUnknownHint")
                                          : undefined
                                      }
                                    >
                                      {language.t(`session.childAgents.status.${value()}`)}
                                    </span>
                                  )}
                                </Show>
                              </DropdownMenu.ItemLabel>
                              <Show when={itemAgent() || itemTime()}>
                                <DropdownMenu.ItemDescription class="min-w-0 text-11-regular text-text-weak">
                                  <span class={`block truncate ${platform.platform === "web" ? "lg:hidden" : "md:hidden"}`}>
                                    <Show when={itemAgent()}>{(value) => <span>@{value()}</span>}</Show>
                                    <Show when={itemAgent() && itemTime()}> - </Show>
                                    <Show when={itemTime()}>{(time) => <span>{time()}</span>}</Show>
                                  </span>
                                  <span class={`hidden min-w-0 items-center gap-1.5 ${platform.platform === "web" ? "lg:flex" : "md:flex"}`}>
                                    <Show when={itemAgent()}>
                                      {(value) => <AgentBrandChip name={value()} label={value()} compact />}
                                    </Show>
                                    <Show when={itemTime()}>
                                      {(time) => <span class="min-w-0 truncate">{time()}</span>}
                                    </Show>
                                  </span>
                                </DropdownMenu.ItemDescription>
                              </Show>
                            </div>
                          </DropdownMenu.Item>
                        )
                      }}
                    </For>
                  </DropdownMenu.Group>
                </>
              )}
            </For>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </Show>
  )
}

export function SessionComposerRegion(props: {
  backgroundShellHost: HTMLDivElement | undefined
  state: SessionComposerState
  ready: boolean
  centered: boolean
  inputRef: (el: HTMLDivElement) => void
  newSessionWorktree: string
  onNewSessionWorktreeReset: () => void
  onSubmit: (sessionID: string, options?: SubmitOptions) => void
  onSubmitFailed?: (sessionID: string) => void
  onUserMessageCreated?: (messageID: string) => void
  onSubmitted?: (options?: SubmitOptions) => void
  onAbort?: () => void | Promise<void>
  transformPromptText?: (text: string) => string
  onResponseSubmit: () => void
  onScrollToBottom: () => void
  /** Page-owned navigation intent controls whether Jump to latest is offered. */
  showJumpToLatest?: boolean
  followup?: {
    queue: () => boolean
    items: { id: string; text: string }[]
    sending?: string
    edit?: { id: string; prompt: FollowupDraft["prompt"]; context: FollowupDraft["context"] }
    onQueue: (draft: FollowupDraft, options?: { paused?: boolean }) => void
    onAbort: () => void
    onSend: (id: string) => void
    onEdit: (id: string) => void
    onEditLoaded: () => void
  }
  revert?: {
    items: { id: string; text: string }[]
    restoring?: string
    disabled?: boolean
    onRestore: (id: string) => void
  }
  childAgents?: SessionChildAgentEntry[]
  onOpenChildAgent?: (entry: SessionChildAgentEntry) => void
  subagentNavigation?: {
    parentID: string
    previous?: string
    next?: string
    earlierCount: number
    laterCount: number
    onNavigate: (sessionID: string) => void
  }
  subagentTitle?: string
  externalSession?: Session
  mathModeActive?: boolean
  setPromptDockRef: (el: HTMLDivElement) => void
}) {
  const prompt = usePrompt()
  const attachments = useComposerAttachments()
  const globalSync = useGlobalSync()
  const language = useLanguage()
  const dialog = useDialog()
  const sdk = useSDK()
  const platform = usePlatform()
  const server = useServer()
  const route = useSessionKey()

  // Writes made before the prompt store hydrates are replayed on top of disk data, so no ready() gate is needed.
  createEffect(() => {
    for (const item of takeSessionContextHandoff(route.sessionKey())) {
      attachments.add({ kind: "session", reference: item }, { source: "session-handoff" })
      console.debug(`[session-reference-new] attached id=${item.sessionID} target=${route.sessionKey()}`)
    }
  })

  const [store, setStore] = createStore({
    ready: false,
    height: 320,
    body: undefined as HTMLDivElement | undefined,
  })
  const questionResponse = useQuestionResponse()
  const questionScope = createMemo(() => JSON.stringify([questionResponse.backend(sdk.directory), sdk.directory]))
  const [heldQuestion, setHeldQuestion] = createSignal<{ scope: string; key: string; request: QuestionRequest }>()
  const heldQuestionKey = createMemo(() => {
    const held = heldQuestion()
    if (held?.scope === questionScope()) return held.key
  })
  const [heldPermission, setHeldPermission] = createSignal<PermissionRequest | undefined>()
  // Keep prompt hidden while dock exit fade is still on screen
  const [exitVisible, setExitVisible] = createStore({ question: false, permission: false })
  const [questionCollapsed, setQuestionCollapsed] = createSignal(false)
  let timer: number | undefined
  let frame: number | undefined

  createEffect(
    on(heldQuestionKey, (next, prev) => {
      if (next === prev) return
      setQuestionCollapsed(false)
    }),
  )

  createEffect(() => {
    const scope = questionScope()
    const next = props.state.questionRequest()
    if (!next) {
      setHeldQuestion((previous) => (previous?.scope === scope ? previous : undefined))
      return
    }
    const directory = sdk.directory
    const key = questionKey(questionResponse.backend(directory), directory, next)
    setHeldQuestion({ scope, key, request: next })
  })

  createEffect(() => {
    const next = props.state.permissionRequest()
    permissionPerf("dock-active", `active=${!!next}${next ? ` request=${next.id}` : ""}`)
    if (next) setHeldPermission(() => next)
  })

  const questionActive = createMemo(() => !!props.state.questionRequest())
  const questionCovering = createMemo(() => !questionCollapsed() && (questionActive() || exitVisible.question))
  const questionDocked = createMemo(
    () => questionCollapsed() && questionActive() && !props.state.permissionRequest() && !exitVisible.permission,
  )
  const promptCovered = createMemo(
    () => !!props.state.permissionRequest() || exitVisible.permission || questionCovering(),
  )
  createEffect(() => {
    console.debug(
      `[composer-question-dock] active=${questionActive()} collapsed=${questionCollapsed()} docked=${questionDocked()} promptCovered=${promptCovered()}`,
    )
  })
  // Only animate prompt enter/exit after it has been covered once (avoid first-paint flash)
  const [promptWasCovered, setPromptWasCovered] = createSignal(false)
  createEffect(() => {
    if (promptCovered()) setPromptWasCovered(true)
  })

  const clear = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timer = undefined
    }
    if (frame !== undefined) {
      cancelAnimationFrame(frame)
      frame = undefined
    }
  }

  createEffect(() => {
    route.sessionKey()
    const ready = props.ready
    const delay = 140

    clear()
    setStore("ready", false)
    if (!ready) return

    frame = requestAnimationFrame(() => {
      frame = undefined
      timer = window.setTimeout(() => {
        setStore("ready", true)
        timer = undefined
      }, delay)
    })
  })

  onCleanup(clear)

  // Desktop uses the floating todo widget instead of the bottom dock,
  // so the dock animation/margins should not run on desktop.
  const open = createMemo(
    () => store.ready && props.state.dock() && !props.state.closing() && platform.platform !== "desktop",
  )
  const progress = useSpring(() => (open() ? 1 : 0), { visualDuration: 0.3, bounce: 0 })
  const value = createMemo(() => Math.max(0, Math.min(1, progress())))
  const dock = createMemo(() => (store.ready && props.state.dock()) || value() > 0.001)
  const historyOperation = createMemo(() => {
    const id = route.params.id
    if (!id) return undefined
    const op = globalSync.session.history.operation(sdk.directory, id)
    if (!op || op.phase === "uncertain") return undefined
    return op
  })
  const rolled = createMemo(() => (!historyOperation() && props.revert?.items.length ? props.revert : undefined))
  const lift = createMemo(() => (historyOperation() || rolled() ? 18 : 36 * value()))
  const full = createMemo(() => Math.max(78, store.height))
  const skippedQuestionCount = createMemo(() => props.state.skippedQuestionRequests().length)
  const childAgentMenu = createMemo(() => {
    const onOpen = props.onOpenChildAgent
    if (!onOpen) return undefined
    return { entries: props.childAgents ?? [], onOpen }
  })
  const visibleSubagentNavigation = createMemo(() => {
    if (platform.platform !== "desktop") return undefined
    return props.subagentNavigation
  })
  // Web layouts skip the centered prev/next cluster but still need a way back
  // to the parent session — a compact button sits next to the subagent badge.
  const inlineSubagentBack = createMemo(() => {
    if (platform.platform === "desktop") return undefined
    return props.subagentNavigation
  })
  const jumpToLatestVisible = createMemo(() => !!props.onScrollToBottom && props.showJumpToLatest === true)
  // Desktop surfaces session todos as a hover capsule in the composer toolbar
  // row (alongside the child-agent / background-shell chips); the web layout
  // keeps the inline dock instead.
  const showTodoHover = createMemo(
    () => platform.platform === "desktop" && !props.externalSession && props.state.todos().length > 0,
  )
  const backgroundScope = createMemo(
    () => {
      const sessionID = route.params.id
      if (!sessionID || platform.platform !== "desktop" || platform.remoteMode) return undefined
      const directory = sdk.directory
      return {
        sessionID,
        sdk: { url: sdk.url, directory },
        platform,
        auth: server.currentFor(domainFromDirectory(directory))?.http,
      }
    },
    undefined,
    // Server list updates rebuild connection objects; keep the same-session scope.
    { equals: sameBackgroundShellScope },
  )
  const views = useSessionViews()
  const backgroundList = createMemo(() => {
    const scope = backgroundScope()
    if (!scope) return undefined
    const [state, setState] = createStore({
      entries: [] as BackgroundShellInfo[],
      count: views.shellCount(scope.sdk.directory, scope.sessionID),
      loading: false,
    })
    const request = createBackgroundShellRefresh({
      kind: "list",
      load: (signal) => listBackgroundShells({ ...scope, signal }),
      apply: (entries) => {
        views.shellCount(scope.sdk.directory, scope.sessionID, entries.length)
        setState("entries", reconcile(entries, { key: "id" }))
        setState("count", entries.length)
      },
      onError: () => setState("count", state.entries.length),
      onLoading: (loading) => setState("loading", loading),
    })
    onCleanup(request.cancel)
    return { scope, state, ...request }
  })

  const [backgroundPanelVisible, setBackgroundPanelVisible] = createSignal(false)
  createEffect(() => {
    const host = props.backgroundShellHost
    if (!host || !backgroundScope()) return
    // Cached session panels can stay mounted when another panel is shown.
    let observing = true
    const observer = new IntersectionObserver((entries) => {
      if (observing) setBackgroundPanelVisible(entries.some((entry) => entry.isIntersecting))
    })
    observer.observe(host)
    onCleanup(() => {
      observing = false
      observer.disconnect()
      setBackgroundPanelVisible(false)
    })
  })

  const backgroundVisible = () => {
    const host = props.backgroundShellHost
    return (
      backgroundPanelVisible() && !!host?.isConnected && (host.checkVisibility?.({ visibilityProperty: true }) ?? true)
    )
  }

  createEffect(() => {
    const list = backgroundList()
    if (!list || !backgroundPanelVisible()) return
    onCleanup(
      watchBackgroundShellRefresh({
        interval: 15_000,
        refresh: (reason) => {
          if (backgroundVisible()) void list.refresh(reason, { quiet: reason === "poll" })
        },
        cancel: list.cancel,
      }),
    )

    const event = sdk.event
    if (!isBackgroundShellEventSource(event)) return
    let eventRefresh: number | undefined
    const handler = (event: BackgroundShellEvent) => {
      if (event.properties?.info?.sessionID !== list.scope.sessionID || document.hidden || !backgroundVisible()) return
      if (eventRefresh !== undefined) return
      eventRefresh = window.setTimeout(() => {
        eventRefresh = undefined
        if (!document.hidden && backgroundVisible()) void list.refresh("event", { replace: true, quiet: true })
      }, 100)
    }
    const offCreated = event.on("background.shell.created", handler)
    const offUpdated = event.on("background.shell.updated", handler)
    const offExited = event.on("background.shell.exited", handler)
    onCleanup(() => {
      window.clearTimeout(eventRefresh)
      offCreated()
      offUpdated()
      offExited()
    })
  })

  const refreshBackgroundShells = () => {
    if (!document.hidden && backgroundVisible()) void backgroundList()?.refresh("manual", { replace: true })
  }

  const openBackgroundShell = (entry: BackgroundShellInfo) => {
    const scope = backgroundScope()
    if (!scope || entry.sessionID !== scope.sessionID) return
    const initial = { ...entry }
    const visible = () => backgroundScope() === scope && backgroundVisible()
    dialog.showForOwner(() => (
      <SessionBackgroundShellDialog
        entry={initial}
        visible={visible}
        load={async (signal) => {
          const items = await listBackgroundShells({ ...scope, signal })
          const info = items.find((item) => item.id === initial.id)
          if (!info) throw new Error("Background shell not found")
          return info
        }}
        stop={async () => {
          if (!visible()) return false
          const stopped = await stopBackgroundShell({ ...scope, id: initial.id })
          if (stopped && visible() && !document.hidden) {
            void backgroundList()?.refresh("stop", { replace: true, quiet: true })
          }
          return stopped
        }}
      />
    ))
  }

  const showPromptToolbar = createMemo(
    () =>
      !!props.subagentTitle ||
      (childAgentMenu()?.entries.length ?? 0) > 0 ||
      (backgroundList()?.state.count ?? 0) > 0 ||
      !!visibleSubagentNavigation() ||
      skippedQuestionCount() > 0 ||
      showTodoHover(),
  )

  createEffect(() => {
    console.debug(
      `[composer-scroll-to-latest] visible=${String(jumpToLatestVisible())} handler=${String(!!props.onScrollToBottom)} requested=${String(props.showJumpToLatest === true)} toolbar=${String(showPromptToolbar())} centeredNavigation=${String(!!visibleSubagentNavigation())}`,
    )
  })

  const openSkippedQuestions = () => {
    dialog.showForOwner(() => (
      <SessionSkippedQuestionsDialog
        requests={props.state.skippedQuestionRequests}
        onClear={props.state.clearSkippedQuestions}
      />
    ))
  }

  createEffect(() => {
    const el = store.body
    if (!el) return
    let raf: number | undefined
    const update = () => {
      if (raf !== undefined) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = undefined
        setStore("height", el.getBoundingClientRect().height)
      })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    onCleanup(() => {
      observer.disconnect()
      if (raf === undefined) return
      cancelAnimationFrame(raf)
    })
  })

  return (
    <div
      ref={props.setPromptDockRef}
      data-component="session-prompt-dock"
      class="relative shrink-0 w-full pb-3 flex flex-col justify-center items-center bg-background-stronger pointer-events-none"
    >
      <Show when={jumpToLatestVisible()}>
        <div
          data-component="composer-scroll-to-latest"
          class="pointer-events-auto absolute left-1/2 bottom-full -translate-x-1/2 z-20"
          classList={{ "mb-3": !visibleSubagentNavigation(), "mb-14": !!visibleSubagentNavigation() }}
        >
          <Tooltip placement="top" value={language.t("session.messages.jumpToLatest")}>
            <IconButton
              type="button"
              icon="arrow-down-to-line"
              variant="primary"
              size="normal"
              iconSize="medium"
              class="size-10 rounded-full shadow-md opacity-70 hover:opacity-100 transition-opacity [&_svg_path]:stroke-[2px]"
              onClick={() => {
                console.debug(
                  `[composer-scroll-to-latest] click visible=${String(jumpToLatestVisible())} requested=${String(props.showJumpToLatest === true)}`,
                )
                props.onScrollToBottom()
              }}
              aria-label={language.t("session.messages.jumpToLatest")}
            />
          </Tooltip>
        </div>
      </Show>
      <div
        data-session-content-column
        classList={{
          "w-full px-3 pointer-events-auto": true,
          "md:max-w-[var(--session-content-width)] md:mx-auto": props.centered,
          "pl-[calc(0.75rem+var(--session-inset-left,0px))] pr-[calc(0.75rem+var(--session-inset-right,0px))]": true,
        }}
      >
        <div class="relative">
          <Show when={showPromptToolbar() && !promptCovered()}>
            {/* The full-width toolbar overlaps Jump to latest. Only its controls should capture pointers. */}
            <div
              data-component="session-prompt-toolbar"
              classList={{
                "pointer-events-none absolute inset-x-0 bottom-full z-20 mb-2 min-h-7 items-center gap-2": true,
                "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]": !!visibleSubagentNavigation(),
                flex: !visibleSubagentNavigation(),
              }}
            >
              <div
                classList={{
                  "min-w-0 flex items-center gap-2 [&>*]:pointer-events-auto": true,
                  "flex-1": !visibleSubagentNavigation(),
                  "overflow-hidden": !!visibleSubagentNavigation(),
                }}
              >
                <Show when={props.subagentTitle} keyed>
                  {(title) => (
                    <span
                      data-testid="subagent-session-prompt-badge"
                      class="inline-flex min-w-0 max-w-full shrink items-center gap-1.5 overflow-hidden rounded-full border border-border-weak-base bg-surface-base px-4 py-2 text-11-medium font-medium text-text-interactive-base shadow-sm"
                      title={title}
                    >
                      <Show when={props.externalSession?.external}>
                        {(external) => (
                          <ProviderIcon
                            id={externalAdvisorIcons[external().advisor]}
                            class="size-3.5 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                      </Show>
                      <span class="min-w-0 truncate">
                        <Show
                          when={props.externalSession?.external}
                          fallback={language.t("session.childAgents.promptBadge", { title })}
                        >
                          {(external) => externalAdvisorNames[external().advisor]}
                        </Show>
                      </span>
                    </span>
                  )}
                </Show>
                <Show when={inlineSubagentBack()} keyed>
                  {(navigation) => (
                    <button
                      type="button"
                      data-testid="subagent-session-back"
                      class="inline-flex shrink-0 items-center gap-1 rounded-full border border-border-weak-base bg-surface-base px-3 py-2 text-11-medium font-medium text-text-interactive-base shadow-sm"
                      aria-label={language.t("command.session.back")}
                      onClick={() => navigation.onNavigate(navigation.parentID)}
                    >
                      <Icon name="arrow-up" size="small" />
                      <span>{language.t("command.session.back")}</span>
                    </button>
                  )}
                </Show>
                {/* Keep the open menu mounted when live child-session data changes. */}
                <Show when={childAgentMenu()}>
                  {(menu) => <SessionChildAgentMenu entries={menu().entries} onOpen={menu().onOpen} />}
                </Show>
                <Show when={backgroundList()?.state.count ? backgroundList() : undefined} keyed>
                  {(list) => (
                    <SessionBackgroundShellMenu
                      count={list.state.count}
                      entries={list.state.entries}
                      loading={list.state.loading}
                      onRefresh={refreshBackgroundShells}
                      onOpen={openBackgroundShell}
                    />
                  )}
                </Show>
              </div>
              <Show when={visibleSubagentNavigation()} keyed>
                {(navigation) => (
                  <div class="flex justify-center" data-testid="subagent-session-navigation">
                    <div class="pointer-events-auto flex items-center gap-0.5 rounded-lg border border-border-weak-base bg-background-stronger px-1 py-0.5 shadow-sm">
                      <Button
                        size="small"
                        variant="ghost"
                        class="rounded-md font-mono text-11-medium tabular-nums text-text-weak hover:text-text-strong disabled:pointer-events-none disabled:opacity-40"
                        disabled={!navigation.previous}
                        aria-label={language.t("command.session.previous")}
                        onClick={() => {
                          if (navigation.previous) navigation.onNavigate(navigation.previous)
                        }}
                      >
                        <Icon name="arrow-left" size="small" />
                        <span class="min-w-4 text-center">{navigation.earlierCount}</span>
                      </Button>
                      <div class="mx-0.5 h-4 w-px bg-border-weak-base" />
                      <Button
                        size="small"
                        variant="ghost"
                        class="rounded-md text-11-medium text-text-weak hover:text-text-strong"
                        aria-label={language.t("command.session.back")}
                        onClick={() => navigation.onNavigate(navigation.parentID)}
                      >
                        <Icon name="arrow-up" size="small" />
                        <span>{language.t("command.session.back")}</span>
                      </Button>
                      <div class="mx-0.5 h-4 w-px bg-border-weak-base" />
                      <Button
                        size="small"
                        variant="ghost"
                        class="rounded-md font-mono text-11-medium tabular-nums text-text-weak hover:text-text-strong disabled:pointer-events-none disabled:opacity-40"
                        disabled={!navigation.next}
                        aria-label={language.t("command.session.next")}
                        onClick={() => {
                          if (navigation.next) navigation.onNavigate(navigation.next)
                        }}
                      >
                        <span class="min-w-4 text-center">{navigation.laterCount}</span>
                        <Icon name="arrow-right" size="small" />
                      </Button>
                    </div>
                  </div>
                )}
              </Show>
              <Show when={!!visibleSubagentNavigation() || skippedQuestionCount() > 0 || showTodoHover()}>
                <div
                  classList={{
                    "min-w-0 flex items-center justify-end gap-2 [&>*]:pointer-events-auto": true,
                    "flex-1": !visibleSubagentNavigation(),
                  }}
                >
                  <Show when={skippedQuestionCount() > 0}>
                    <Button
                      variant="ghost"
                      size="small"
                      class="h-auto! shrink-0 rounded-full! px-4! py-2! text-text-weak hover:text-text-strong"
                      onClick={openSkippedQuestions}
                    >
                      {language.t("session.question.skipped.ended.button", { count: skippedQuestionCount() })}
                    </Button>
                  </Show>
                  {/* Session todo capsule: shares the toolbar row with the
                      child-agent / shell chips, hover reveals the list. */}
                  <Show when={showTodoHover()}>
                    <div data-slot="session-todo-hover-anchor" class="shrink-0">
                      <SessionTodoHover sessionID={route.params.id} todos={props.state.todos()} />
                    </div>
                  </Show>
                </div>
              </Show>
            </div>
          </Show>
          <Show when={props.mathModeActive && !promptCovered()}>
            <div
              data-testid="math-mode-badge"
              class="pointer-events-none absolute bottom-full left-1/2 z-20 mb-2 -translate-x-1/2"
            >
              <span class="inline-flex items-center gap-1.5 rounded-full border border-text-interactive-base/40 bg-surface-base px-4 py-2 text-11-medium font-medium text-text-interactive-base shadow-sm">
                <Markdown
                  text="$\sum$"
                  math="full"
                  highlight="defer"
                  class="[&>p]:m-0 [&>p]:flex [&>p]:items-center [&_.katex]:text-[13px] [&_.katex]:leading-none [&_.katex]:text-text-interactive-base"
                  style={{ display: "contents" }}
                  aria-hidden="true"
                />
                {language.t("session.mathMode.badge")}
              </span>
            </div>
          </Show>

          <div
            data-slot="session-question-dock-slot"
            data-docked={questionDocked() ? "true" : undefined}
            classList={{ "relative z-10": questionDocked() }}
            style={
              questionDocked()
                ? { "margin-bottom": "calc(-1 * var(--dock-shell-radius, var(--radius-4xl)))" }
                : undefined
            }
          >
            <ComposerDockExit
              active={questionActive()}
              onVisibleChange={(visible) => setExitVisible("question", visible)}
            >
              <Show when={heldQuestionKey()} keyed>
                {(key) => {
                  const initial = heldQuestion()!.request
                  const request = () => {
                    const held = heldQuestion()
                    return held?.key === key ? held.request : initial
                  }
                  return (
                    <SessionQuestionDock
                      request={request()}
                      collapsed={questionCollapsed()}
                      onCollapsedChange={setQuestionCollapsed}
                      docked={questionDocked()}
                      onSubmit={() => {
                        props.state.respondQuestion(initial)
                        props.onResponseSubmit()
                      }}
                      onSubmitFailed={() => props.state.restoreQuestion(initial)}
                    />
                  )
                }}
              </Show>
            </ComposerDockExit>
          </div>

          <ComposerDockExit
            active={!!props.state.permissionRequest()}
            onVisibleChange={(visible) => {
              permissionPerf("dock-exit-visible", `visible=${visible}`)
              setExitVisible("permission", visible)
            }}
          >
            <Show when={heldPermission()} keyed>
              {(request) => (
                <SessionPermissionDock
                  request={request}
                  directory={sdk.directory}
                  sessionID={route.params.id}
                  responding={props.state.permissionResponding()}
                  automaticFailed={props.state.permissionFailed()}
                  onDecide={(response) => {
                    props.onResponseSubmit()
                    props.state.decide(response)
                  }}
                />
              )}
            </Show>
          </ComposerDockExit>

          <div class="relative z-20">
            <ComposerDockExit active={!promptCovered()} animate={promptWasCovered()} align="start">
            <Show when={dock() && platform.platform !== "desktop"}>
              <div
                classList={{
                  "overflow-hidden": true,
                  "pointer-events-none": value() < 0.98,
                }}
                style={{
                  "max-height": `${full() * value()}px`,
                }}
              >
                <div ref={(el) => setStore("body", el)}>
                  <SessionTodoDock
                    sessionID={route.params.id}
                    todos={props.state.todos()}
                    collapseLabel={language.t("session.todo.collapse")}
                    expandLabel={language.t("session.todo.expand")}
                    dockProgress={value()}
                  />
                </div>
              </div>
            </Show>
            <Show when={historyOperation()} keyed>
              {(operation) => (
                <div
                  style={{
                    "margin-top": `${-36 * value()}px`,
                  }}
                >
                  <SessionRevertProgress operation={operation} />
                </div>
              )}
            </Show>
            <Show when={rolled()} keyed>
              {(revert) => (
                <div
                  style={{
                    "margin-top": `${-36 * value()}px`,
                  }}
                >
                  <SessionRevertDock
                    items={revert.items}
                    restoring={revert.restoring}
                    disabled={revert.disabled}
                    onRestore={revert.onRestore}
                  />
                </div>
              )}
            </Show>
            <div
              classList={{
                "relative z-30": true,
              }}
              style={{
                "margin-top": `${-lift()}px`,
              }}
            >
              <Show when={props.followup?.items.length ? props.followup : undefined}>
                {(followup) => (
                  <SessionFollowupDock
                    items={followup().items}
                    sending={followup().sending}
                    onSend={followup().onSend}
                    onEdit={followup().onEdit}
                  />
                )}
              </Show>
              <Show
                when={props.externalSession}
                fallback={
                  <PromptInput
                    ref={props.inputRef}
                    newSessionWorktree={props.newSessionWorktree}
                    onNewSessionWorktreeReset={props.onNewSessionWorktreeReset}
                    edit={props.followup?.edit}
                    onEditLoaded={props.followup?.onEditLoaded}
                    shouldQueue={props.followup?.queue}
                    onQueue={props.followup?.onQueue}
                    canIntervene={() => !props.state.blocked()}
                    onAbort={async () => {
                      props.followup?.onAbort()
                      await props.onAbort?.()
                    }}
                    transformPromptText={props.transformPromptText}
                    onSubmit={props.onSubmit}
                    onSubmitFailed={props.onSubmitFailed}
                    onUserMessageCreated={props.onUserMessageCreated}
                    onSubmitted={props.onSubmitted}
                    onScrollToBottom={props.onScrollToBottom}
                  />
                }
              >
                {(session) => <ExternalSessionComposer session={session()} />}
              </Show>
            </div>
          </ComposerDockExit>
          </div>
        </div>
      </div>
    </div>
  )
}
