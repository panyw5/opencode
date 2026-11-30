import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Markdown } from "@opencode-ai/ui/markdown"
import { externalToolIcon } from "@opencode-ai/ui/message-part"
import { useSpring } from "@opencode-ai/ui/motion-spring"
import { TextShimmer } from "@opencode-ai/ui/text-shimmer"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { PromptInput } from "@/components/prompt-input"
import { permissionPerf } from "@/utils/permission-perf"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { ExternalSessionComposer } from "./external-session-composer"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { usePrompt } from "@/context/prompt"
import { useSDK } from "@/context/sdk"
import { useServer } from "@/context/server"
import { useSync } from "@/context/sync"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { getSessionHandoff, setSessionHandoff, takeSessionContextHandoff } from "@/pages/session/handoff"
import { useSessionKey } from "@/pages/session/session-layout"
import {
  listBackgroundShells,
  stopBackgroundShell,
  type BackgroundShellInfo,
} from "@/pages/session/background-shell-api"
import {
  collectRunningExternalTools,
  findExternalToolSnapshot,
  formatExternalToolElapsed,
  type ExternalToolSnapshot,
  type RunningExternalTool,
} from "@/pages/session/composer/session-external-tool-activity"
import { SessionPermissionDock } from "@/pages/session/composer/session-permission-dock"
import { SessionQuestionDock } from "@/pages/session/composer/session-question-dock"
import { SessionSkippedQuestionsDialog } from "@/pages/session/composer/session-skipped-questions-dialog"
import { SessionFollowupDock } from "@/pages/session/composer/session-followup-dock"
import { SessionRevertDock } from "@/pages/session/composer/session-revert-dock"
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
} satisfies Record<NonNullable<Session["external"]>["advisor"], string>

function ComposerDockExit(props: {
  active: boolean
  children: JSX.Element
  /** When false, snap open/closed without spring (e.g. first paint of prompt). Default true. */
  animate?: boolean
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

  const measure = (el: HTMLElement) => {
    const next = Math.max(el.scrollHeight, el.getBoundingClientRect().height)
    if (next > 0) setStore("height", next)
  }

  createEffect(() => {
    props.onVisibleChange?.(visible())
  })

  createEffect(() => {
    const el = store.body
    if (!el) return
    let raf: number | undefined
    const update = () => {
      if (raf !== undefined) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = undefined
        measure(el)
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
    <Show when={visible()}>
      <div
        style={{
          display: "flex",
          "flex-direction": "column",
          "justify-content": "flex-end",
          overflow: settledOpen() ? "visible" : "hidden",
          "max-height": maxHeight(),
          opacity: `${value()}`,
          "pointer-events": props.active ? "auto" : "none",
        }}
      >
        <div
          class="relative"
          ref={(el) => {
            setStore("body", el)
            measure(el)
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

type BackgroundShellEventSource = {
  on(type: BackgroundShellEventName, handler: () => void): VoidFunction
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
  loading: boolean
  onRefresh: () => void
  onOpen: (entry: BackgroundShellInfo) => void
}) {
  const language = useLanguage()
  const [open, setOpen] = createSignal(false)

  createEffect(() => {
    if (open()) props.onRefresh()
  })

  return (
    <DropdownMenu open={open()} onOpenChange={setOpen} gutter={6} placement="top-start">
      <DropdownMenu.Trigger
        as={Button}
        variant="ghost"
        size="small"
        icon="console"
        class="h-auto! rounded-full! px-4! py-2! text-text-weak hover:text-text-strong data-[expanded]:bg-surface-base-active"
        aria-label="查看背景shell"
        data-testid="session-background-shell-menu-trigger"
      >
        <span>查看背景shell</span>
        <Show when={props.entries.length > 0}>
          <span class="text-11-medium text-text-weak">({props.entries.length})</span>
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
  load: (id: string) => Promise<BackgroundShellInfo>
  stop: (id: string) => Promise<boolean>
}) {
  const dialog = useDialog()
  const [current, setCurrent] = createSignal(props.entry)
  const [state, setState] = createStore({
    loading: false,
    stopping: false,
    error: undefined as string | undefined,
  })
  let request = 0

  const currentID = createMemo(() => current().id)
  const currentStatus = createMemo(() => current().status)
  const title = createMemo(() => current().description || current().command)
  const output = createMemo(() => current().outputTail || "(no output)")
  const status = createMemo(() => {
    const entry = current()
    if (entry.status === "error" && typeof entry.exitCode === "number") return `error ${entry.exitCode}`
    return entry.status
  })

  const refresh = async (quiet = false, id = currentID()) => {
    const active = ++request
    if (!quiet) setState("loading", true)
    setState("error", undefined)
    try {
      const next = await props.load(id)
      if (active === request) setCurrent(next)
    } catch (e) {
      if (active !== request) return
      setState("error", e instanceof Error ? e.message : String(e))
    } finally {
      if (active === request) setState("loading", false)
    }
  }

  const stop = async () => {
    const id = currentID()
    if (currentStatus() !== "running" || state.stopping) return
    setState({ stopping: true, error: undefined })
    try {
      const stopped = await props.stop(id)
      if (!stopped) throw new Error("背景 shell 未能停止")
      await refresh(true, id)
    } catch (e) {
      setState("error", e instanceof Error ? e.message : String(e))
    } finally {
      setState("stopping", false)
    }
  }

  onMount(() => {
    void refresh()
  })

  createEffect(() => {
    const id = currentID()
    if (currentStatus() !== "running") return
    const timer = window.setInterval(() => {
      void refresh(true, id)
    }, 2_000)
    onCleanup(() => window.clearInterval(timer))
  })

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
                <span class="truncate">{current().cwd}</span>
              </div>
            </div>
            <div class="flex shrink-0 items-center gap-1">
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
              <Button
                variant="ghost"
                size="large"
                icon="refresh"
                class="rounded-md"
                disabled={state.loading || state.stopping}
                onClick={() => void refresh()}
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

function SessionExternalActivityMenu(props: {
  entries: RunningExternalTool[]
  onOpen: (entry: RunningExternalTool) => void
}) {
  const [open, setOpen] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())

  createEffect(() => {
    if (props.entries.length === 0) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    onCleanup(() => window.clearInterval(timer))
  })

  const first = createMemo(() => props.entries[0])
  const icon = createMemo(() => {
    const entry = first()
    if (!entry) return "brain" as const
    return externalToolIcon(entry.tool, { toolKind: entry.toolKind, title: entry.title })
  })
  const elapsed = createMemo(() => formatExternalToolElapsed(first()?.startedAt, now()))

  return (
    <Show
      when={props.entries.length > 1}
      fallback={
        <Show when={first()}>
          {(entry) => (
            <Button
              variant="ghost"
              size="small"
              icon={icon()}
              class="h-auto! max-w-[360px] rounded-full! border border-border-weak-base bg-surface-base/90 px-3.5! py-1.5! text-text-strong shadow-xs hover:bg-surface-base-hover"
              title={entry().title}
              aria-label={`外部工具运行中: ${entry().title}`}
              data-testid="session-external-tool-activity-trigger"
              onClick={() => props.onOpen(entry())}
            >
              <span class="min-w-0 truncate">
                <TextShimmer text={entry().title} active />
              </span>
              <Show when={elapsed()}>
                {(time) => <span class="shrink-0 font-mono text-11-medium tabular-nums text-text-weak">{time()}</span>}
              </Show>
            </Button>
          )}
        </Show>
      }
    >
      <DropdownMenu open={open()} onOpenChange={setOpen} gutter={6} placement="top-start">
        <DropdownMenu.Trigger
          as={Button}
          variant="ghost"
          size="small"
          icon={icon()}
          class="h-auto! max-w-[360px] rounded-full! border border-border-weak-base bg-surface-base/90 px-3.5! py-1.5! text-text-strong shadow-xs hover:bg-surface-base-hover data-[expanded]:bg-surface-base-active"
          aria-label={`外部工具运行中 (${props.entries.length})`}
          data-testid="session-external-tool-activity-trigger"
        >
          <span class="min-w-0 truncate">
            <TextShimmer text={first()?.title ?? "外部工具运行中"} active />
          </span>
          <span class="shrink-0 text-11-medium text-text-weak">({props.entries.length})</span>
          <Icon name="chevron-down" size="small" class="shrink-0 text-icon-weak" />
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
                运行中的外部工具
              </DropdownMenu.GroupLabel>
              <For each={props.entries}>
                {(entry) => {
                  const time = () => formatExternalToolElapsed(entry.startedAt, now())
                  return (
                    <DropdownMenu.Item
                      class="min-w-0"
                      onSelect={() => props.onOpen(entry)}
                      data-testid="session-external-tool-activity-item"
                    >
                      <div class="min-w-0 flex flex-col gap-1">
                        <DropdownMenu.ItemLabel class="truncate text-13-medium text-text-strong">
                          {entry.title}
                        </DropdownMenu.ItemLabel>
                        <DropdownMenu.ItemDescription class="truncate text-11-regular text-text-weak">
                          <span class={`font-medium ${backgroundShellStatusClass(entry.status)}`}>{entry.status}</span>
                          <Show when={time()}>
                            {(value) => (
                              <>
                                <span> - </span>
                                <span class="font-mono tabular-nums">{value()}</span>
                              </>
                            )}
                          </Show>
                        </DropdownMenu.ItemDescription>
                      </div>
                    </DropdownMenu.Item>
                  )
                }}
              </For>
            </DropdownMenu.Group>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu>
    </Show>
  )
}

function SessionExternalToolDialog(props: {
  initial: ExternalToolSnapshot
  resolve: (messageID: string, partID: string) => ExternalToolSnapshot | undefined
}) {
  const dialog = useDialog()
  const current = createMemo(() => props.resolve(props.initial.messageID, props.initial.id) ?? props.initial)
  const [now, setNow] = createSignal(Date.now())

  createEffect(() => {
    const status = current().status
    if (status !== "running" && status !== "pending") return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    onCleanup(() => window.clearInterval(timer))
  })

  const elapsed = createMemo(() => {
    const entry = current()
    const end = entry.status === "running" || entry.status === "pending" ? now() : (entry.endedAt ?? now())
    return formatExternalToolElapsed(entry.startedAt, end)
  })
  const output = createMemo(() => current().output || "(等待输出中…)")

  return (
    <Dialog
      title="外部工具输出"
      size="large"
      class="max-h-[min(720px,calc(100dvh-64px))]"
      action={<IconButton icon="close" size="large" variant="ghost" aria-label="关闭" onClick={() => dialog.close()} />}
    >
      <div class="flex min-h-0 flex-col gap-3 px-4 pb-4">
        <div class="rounded-lg border border-border-weak-base bg-surface-raised-base px-3 py-2">
          <div class="truncate text-13-medium text-text-strong">{current().title}</div>
          <div class="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-11-regular text-text-weak">
            <span class={`font-medium ${backgroundShellStatusClass(current().status)}`}>{current().status}</span>
            <Show when={elapsed()}>
              {(value) => <span class="font-mono tabular-nums">{value()}</span>}
            </Show>
            <span class="truncate font-mono">{current().callID}</span>
          </div>
        </div>

        <Markdown
          text={shellOutputMarkdown(output())}
          highlight="full"
          class="max-h-[52dvh] min-h-48 overflow-auto rounded-lg bg-background-base font-mono text-11-regular leading-5 [&_.shiki]:m-0 [&_.shiki]:max-w-none [&_.shiki]:overflow-x-auto [&_.shiki]:rounded-lg [&_.shiki]:border-border-weak-base [&_.shiki]:bg-background-base [&_.shiki]:p-3 [&_.shiki]:font-mono [&_.shiki]:!text-[calc(var(--font-size-base)*0.8)] [&_.shiki]:!leading-5"
          data-testid="session-external-tool-output"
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
  const entries = createChildAgentMenuEntries(() => props.entries)
  const groups = createChildAgentMenuGroups(entries)
  const visibleGroups = createMemo(() => groups.filter((group) => group.entries().length > 0))
  let contentRef: HTMLDivElement | undefined
  let scrollTimer: number | undefined
  let keyboardScrollUntil = 0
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
    return value ? `@${value}` : undefined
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
    keyboardScrollUntil = performance.now() + 150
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
          as={Button}
          variant="secondary"
          size="small"
          icon="branch"
          class="h-auto! rounded-full! px-4! py-2! text-text-weak hover:text-text-strong data-[expanded]:bg-button-secondary-active [&>[data-component=icon]:first-child>svg]:[transform:scaleY(-1)]"
          aria-label={language.t("session.childAgents.open")}
          data-testid="session-child-agent-menu-trigger"
        >
          <span>{language.t("session.childAgents.button", { count: props.entries.length })}</span>
          <Icon name="chevron-down" size="small" class="text-icon-weak" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            ref={(el: HTMLDivElement) => {
              contentRef = el
              // Kobalte scrolls the highlighted item fully into view whenever the
              // focused key changes - including pointer hover - which makes edge
              // items jump. Swallow programmatic scrollTop writes except shortly
              // after a keydown, so keyboard navigation still auto-scrolls while
              // hover does not.
              const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")
              if (!descriptor?.get || !descriptor.set) return
              Object.defineProperty(el, "scrollTop", {
                configurable: true,
                get(this: HTMLElement) {
                  return descriptor.get!.call(this)
                },
                set(this: HTMLElement, value: number) {
                  if (performance.now() < keyboardScrollUntil) descriptor.set!.call(this, value)
                },
              })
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
                                <DropdownMenu.ItemDescription class="truncate text-11-regular text-text-weak">
                                  <Show when={itemAgent()}>{(value) => <span>{value()}</span>}</Show>
                                  <Show when={itemTime()}>
                                    {(time) => (
                                      <>
                                        <Show when={itemAgent()}>
                                          <span> - </span>
                                        </Show>
                                        <span>{time()}</span>
                                      </>
                                    )}
                                  </Show>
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
    onQueue: (draft: FollowupDraft) => void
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
  const language = useLanguage()
  const dialog = useDialog()
  const sdk = useSDK()
  const platform = usePlatform()
  const server = useServer()
  const sync = useSync()
  const route = useSessionKey()

  const handoffPrompt = createMemo(() => getSessionHandoff(route.sessionKey())?.prompt)

  const previewPrompt = () =>
    prompt
      .current()
      .map((part) => {
        if (part.type === "file") return `[file:${part.path}]`
        if (part.type === "agent") return `@${part.name}`
        if (part.type === "image") return `[image:${part.filename}]`
        return part.content
      })
      .join("")
      .trim()

  createEffect(() => {
    if (!prompt.ready()) return
    for (const item of takeSessionContextHandoff(route.sessionKey())) {
      prompt.context.add(item)
      console.debug(`[session-reference-new] attached id=${item.sessionID} target=${route.sessionKey()}`)
    }
    setSessionHandoff(route.sessionKey(), { prompt: previewPrompt() })
  })

  const [store, setStore] = createStore({
    ready: false,
    height: 320,
    body: undefined as HTMLDivElement | undefined,
  })
  const [heldQuestion, setHeldQuestion] = createSignal<QuestionRequest | undefined>()
  const [heldPermission, setHeldPermission] = createSignal<PermissionRequest | undefined>()
  // Keep prompt hidden while dock exit fade is still on screen
  const [exitVisible, setExitVisible] = createStore({ question: false, permission: false })
  const [backgroundShells, setBackgroundShells] = createSignal<BackgroundShellInfo[]>([])
  const [backgroundShellsLoading, setBackgroundShellsLoading] = createSignal(false)
  let timer: number | undefined
  let frame: number | undefined
  let backgroundRequest = 0

  createEffect(() => {
    const next = props.state.questionRequest()
    if (next) setHeldQuestion(() => next)
  })

  createEffect(() => {
    const next = props.state.permissionRequest()
    permissionPerf("dock-active", `active=${!!next}${next ? ` request=${next.id}` : ""}`)
    if (next) setHeldPermission(() => next)
  })

  const promptCovered = createMemo(() => props.state.blocked() || exitVisible.question || exitVisible.permission)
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
  const rolled = createMemo(() => (props.revert?.items.length ? props.revert : undefined))
  const lift = createMemo(() => (rolled() ? 18 : 36 * value()))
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
  const runningExternalTools = createMemo(() => {
    const sessionID = route.params.id
    if (!sessionID) return []
    const messages = sync.data.message[sessionID]
    if (!messages?.length) return []
    return collectRunningExternalTools(messages, sync.data.part)
  })
  createEffect(() => {
    const active = runningExternalTools()
    if (active.length === 0) return
    console.debug(
      `[external-tool-activity] session=${route.params.id ?? "none"} running=${active.length} titles=${active.map((item) => item.title).join(" | ")}`,
    )
  })
  const openExternalTool = (entry: RunningExternalTool) => {
    console.debug(
      `[external-tool-activity] open dialog session=${route.params.id ?? "none"} part=${entry.id} tool=${entry.tool}`,
    )
    dialog.showForOwner(() => (
      <SessionExternalToolDialog
        initial={entry}
        resolve={(messageID, partID) => findExternalToolSnapshot(sync.data.part, messageID, partID)}
      />
    ))
  }
  const showPromptToolbar = createMemo(
    () =>
      !!props.subagentTitle ||
      (childAgentMenu()?.entries.length ?? 0) > 0 ||
      (platform.platform === "desktop" && backgroundShells().length > 0) ||
      runningExternalTools().length > 0 ||
      !!visibleSubagentNavigation() ||
      skippedQuestionCount() > 0 ||
      showTodoHover(),
  )

  createEffect(() => {
    console.debug(
      `[composer-scroll-to-latest] visible=${String(jumpToLatestVisible())} handler=${String(!!props.onScrollToBottom)} requested=${String(props.showJumpToLatest === true)}`,
    )
  })

  const refreshBackgroundShells = () => {
    if (platform.remoteMode) {
      backgroundRequest++
      setBackgroundShells([])
      setBackgroundShellsLoading(false)
      console.info("[background-shell] refresh skipped reason=remote-mode")
      return
    }
    const sessionID = route.params.id
    if (!sessionID) {
      setBackgroundShells([])
      return
    }
    const request = ++backgroundRequest
    setBackgroundShellsLoading(true)
    void listBackgroundShells({
      sdk,
      platform,
      auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
      sessionID,
    })
      .then((items) => {
        if (request !== backgroundRequest) return
        setBackgroundShells(items)
      })
      .catch(() => {
        if (request !== backgroundRequest) return
        setBackgroundShells([])
      })
      .finally(() => {
        if (request === backgroundRequest) setBackgroundShellsLoading(false)
      })
  }

  const loadBackgroundShell = async (id: string) => {
    if (platform.remoteMode) throw new Error("Background shells are unavailable in remote sessions")
    const sessionID = route.params.id
    if (!sessionID) throw new Error("Background shell session is not available")
    const items = await listBackgroundShells({
      sdk,
      platform,
      auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
      sessionID,
    })
    const info = items.find((item) => item.id === id)
    if (!info) throw new Error("Background shell not found")
    setBackgroundShells(items)
    return info
  }

  const stopSessionBackgroundShell = (id: string) => {
    if (platform.remoteMode) return Promise.reject(new Error("Background shells are unavailable in remote sessions"))
    return stopBackgroundShell({
      sdk,
      platform,
      auth: server.currentFor(domainFromDirectory(sdk.directory))?.http,
      id,
    })
  }

  const openBackgroundShell = (entry: BackgroundShellInfo) => {
    dialog.showForOwner(() => (
      <SessionBackgroundShellDialog entry={entry} load={loadBackgroundShell} stop={stopSessionBackgroundShell} />
    ))
  }

  createEffect(() => {
    route.params.id
    sdk.directory
    setBackgroundShells([])
    refreshBackgroundShells()
  })

  createEffect(() => {
    const handler = () => refreshBackgroundShells()
    const event = sdk.event
    if (!isBackgroundShellEventSource(event)) return
    const offCreated = event.on("background.shell.created", handler)
    const offUpdated = event.on("background.shell.updated", handler)
    const offExited = event.on("background.shell.exited", handler)
    onCleanup(() => {
      offCreated?.()
      offUpdated?.()
      offExited?.()
    })
  })

  const openSkippedQuestions = () => {
    dialog.showForOwner(() => (
      <SessionSkippedQuestionsDialog
        requests={props.state.skippedQuestionRequests}
        invalidation={props.state.skippedQuestionInvalidation}
        sessionEnded={props.state.skippedQuestionSessionEnded}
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
          class="pointer-events-auto absolute left-1/2 bottom-full mb-3 -translate-x-1/2 z-20"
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
        <ComposerDockExit
          active={!!props.state.questionRequest()}
          onVisibleChange={(visible) => setExitVisible("question", visible)}
        >
          <Show when={heldQuestion()} keyed>
            {(request) => (
              <SessionQuestionDock
                request={request}
                onSubmit={() => {
                  props.state.respondQuestion(request)
                  props.onResponseSubmit()
                }}
                onSubmitFailed={() => props.state.restoreQuestion(request)}
              />
            )}
          </Show>
        </ComposerDockExit>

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
                responding={props.state.permissionResponding()}
                onDecide={(response) => {
                  props.onResponseSubmit()
                  props.state.decide(response)
                }}
              />
            )}
          </Show>
        </ComposerDockExit>

        <ComposerDockExit active={!promptCovered()} animate={promptWasCovered()}>
          <Show
            when={prompt.ready()}
            fallback={
              <>
                <Show when={rolled()} keyed>
                  {(revert) => (
                    <div class="pb-2">
                      <SessionRevertDock
                        items={revert.items}
                        restoring={revert.restoring}
                        disabled={revert.disabled}
                        onRestore={revert.onRestore}
                      />
                    </div>
                  )}
                </Show>
                <div class="w-full min-h-32 md:min-h-40 rounded-md border border-border-weak-base bg-background-base/50 px-4 py-3 text-text-weak whitespace-pre-wrap pointer-events-none">
                  {handoffPrompt() || language.t("prompt.loading")}
                </div>
              </>
            }
          >
            <Show when={showPromptToolbar()}>
              <div
                data-component="session-prompt-toolbar"
                classList={{
                  "absolute inset-x-0 bottom-full z-20 mb-2 min-h-7 items-center gap-2": true,
                  "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]": !!visibleSubagentNavigation(),
                  flex: !visibleSubagentNavigation(),
                }}
              >
                <div
                  classList={{
                    "min-w-0 flex items-center gap-2": true,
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
                  <Show when={platform.platform === "desktop" && backgroundShells().length > 0}>
                    <SessionBackgroundShellMenu
                      entries={backgroundShells()}
                      loading={backgroundShellsLoading()}
                      onRefresh={refreshBackgroundShells}
                      onOpen={openBackgroundShell}
                    />
                  </Show>
                  <Show when={runningExternalTools().length > 0}>
                    <SessionExternalActivityMenu entries={runningExternalTools()} onOpen={openExternalTool} />
                  </Show>
                </div>
                <Show when={visibleSubagentNavigation()} keyed>
                  {(navigation) => (
                    <div class="flex justify-center" data-testid="subagent-session-navigation">
                      <div class="flex items-center gap-0.5 rounded-lg border border-border-weak-base bg-background-stronger px-1 py-0.5 shadow-sm">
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
                      "min-w-0 flex items-center justify-end gap-2": true,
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
                        {language.t(
                          props.state.skippedQuestionSessionEnded()
                            ? "session.question.skipped.ended.button"
                            : "session.question.skipped.button",
                          { count: skippedQuestionCount() },
                        )}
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
              <Show when={props.mathModeActive}>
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
          </Show>
        </ComposerDockExit>
      </div>
    </div>
  )
}
