import { For, Show, createComputed, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import type { JSX } from "solid-js"
import { Popover as Kobalte } from "@kobalte/core/popover"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { List } from "@opencode-ai/ui/list"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Select } from "@opencode-ai/ui/select"
import { Tag } from "@opencode-ai/ui/tag"
import { TextShimmer } from "@opencode-ai/ui/text-shimmer"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { showToast } from "@opencode-ai/ui/toast"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { handoffCreatedSession } from "@/context/session-draft-handoff"
import { loadChannelOptions, loadSessionChannel } from "@/context/channel-options-cache"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { Identifier } from "@/utils/id"
import { useNavigate } from "@solidjs/router"
import type { AgentBackendChannelOptionsResponse, AgentSession, Session } from "@opencode-ai/sdk/v2/client"
import { ChannelQuotaRing, ChannelQuotaTooltipContent, useChannelQuotas } from "@/components/channel-quota"
import {
  fetchAgentProfilesSummary,
  isMultiAccountAdvisor,
  type ProfileSummaryItem,
} from "@/components/external-agent-profiles-card"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useSessionTabs } from "@/context/session-tabs"
import { useSync } from "@/context/sync"
import { useSessionLayout } from "@/pages/session/session-layout"
import { useSDK } from "@/context/sdk"
import type { CliAgents } from "@/context/platform"
import { advisorEnabled, type AgentToggleConfig, type LocalAgentToggles } from "@opencode-ai/util/cli-capabilities"
import "./session-channel-picker.css"

export const CHANNEL_IDS = [
  "codex",
  "claude",
  "grok",
  "dsh",
  "pi",
  "cline",
  "droid",
  "qoder",
  "antigravity",
  "devin",
  "kiro",
  "vibe",
  "codebuddy",
  "copilot",
] as const
export type ChannelID = (typeof CHANNEL_IDS)[number]
export const CHANNEL_LABELS: Record<string, string> = {
  codex: "Codex",
  claude: "Claude Code",
  grok: "Grok",
  dsh: "DSH",
  pi: "Pi",
  cline: "Cline",
  droid: "Factory Droid",
  qoder: "Qoder",
  antigravity: "Antigravity",
  devin: "Devin",
  kiro: "Kiro",
  vibe: "Mistral Vibe",
  codebuddy: "CodeBuddy Code",
  copilot: "GitHub Copilot",
}

const CHANNEL_ICONS: Record<string, string> = {
  codex: "openai",
  claude: "anthropic",
  grok: "xai",
  dsh: "deepseek",
  vibe: "mistral",
  copilot: "github-copilot",
}

/** Vendor brand colors; monochrome marks without one keep the surrounding text color. */
const CHANNEL_COLORS: Record<string, string> = {
  claude: "#D97757",
  dsh: "#4D6BFE",
  pi: "#E0A62E",
  cline: "#A78BFA",
  droid: "#EF6F2E",
  qoder: "#2ADB5C",
  vibe: "#FA500F",
  codebuddy: "#6C4DFF",
  antigravity: "#3186FF",
}

export function ChannelIcon(props: { id: string; class?: string }) {
  const cls = () => props.class ?? "size-[22px] shrink-0"
  // Official marks from the vendors' own sites.
  if (props.id === "opencode")
    return (
      <svg viewBox="0 0 240 300" class={cls()} aria-hidden="true">
        <path fill="currentColor" fill-opacity="0.38" d="M180 240H60V120H180V240Z" />
        <path fill="currentColor" d="M180 60H60V240H180V60ZM240 300H0V0H240V300Z" />
      </svg>
    )
  if (props.id === "pi")
    return (
      <svg viewBox="0 0 800 800" class={cls()} aria-hidden="true">
        <path fill="#F09082" d="M165.29 165.29H517.36V400H400V282.65H165.29Z" />
        <path fill="#4D9ABF" d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z" />
        <path fill="#F1BE58" d="M517.36 400H634.72V634.72H517.36Z" />
      </svg>
    )
  return (
    <ProviderIcon
      id={CHANNEL_ICONS[props.id] ?? props.id}
      class={cls()}
      style={{ color: CHANNEL_COLORS[props.id] }}
      aria-hidden="true"
    />
  )
}

type BackendConfig = { type?: string; command?: readonly string[] }

/** Advisors that can actually drive a session: enabled and ACP configured with a command. */
export function readyChannels(
  config?: AgentToggleConfig & { agent_backends?: Record<string, BackendConfig | undefined> },
  local?: LocalAgentToggles,
) {
  return CHANNEL_IDS.filter((id) => {
    const backend = config?.agent_backends?.[id]
    if (backend?.type !== "acp" || !backend.command?.[0]?.trim()) return false
    return advisorEnabled(id, config, local)
  }).map((id) => ({ id, label: CHANNEL_LABELS[id] }))
}

/** Reads the desktop advisor toggles; resolves empty on platforms without a desktop store. */
export async function loadLocalAgentToggles(cliAgents?: CliAgents): Promise<LocalAgentToggles> {
  if (!cliAgents) return {}
  const entries = await Promise.all(
    CHANNEL_IDS.map(async (id) => {
      try {
        return [id, { enabled: (await cliAgents.get(id)).enabled }] as const
      } catch (error) {
        console.warn(`[channel] desktop toggle read failed advisor=${id} error=${String(error)}`)
        return [id, undefined] as const
      }
    }),
  )
  const toggles = Object.fromEntries(entries)
  console.debug(
    `[channel] desktop toggles ${entries.map(([id, value]) => `${id}=${String(value?.enabled)}`).join(" ")}`,
  )
  return toggles
}

export type SessionChoice = { id: string; label: string; kind: "acp" | "cli" }

/** One entry per advisor; advisors with both transports use the transport chosen in Settings (ACP by default). */
export function sessionChoices(
  acp: readonly string[],
  cli: readonly string[],
  prefer: (advisor: string) => "acp" | "cli" | undefined,
): SessionChoice[] {
  return CHANNEL_IDS.filter((id) => acp.includes(id) || cli.includes(id)).map((id) => {
    const both = acp.includes(id) && cli.includes(id)
    const kind = both ? (prefer(id) ?? "acp") : acp.includes(id) ? "acp" : "cli"
    return { id, label: CHANNEL_LABELS[id], kind }
  })
}

export function ChannelToggles(props: {
  options: SessionChoice[]
  kind?: "acp" | "cli"
  current?: string
  profileID?: string
  onSelect: (advisor: string | undefined, kind?: "acp" | "cli") => void
}) {
  const language = useLanguage()
  const choices = createMemo((): SessionChoice[] => [
    { id: "opencode", label: language.t("prompt.channel.native"), kind: "acp" },
    ...props.options,
  ])
  const quotas = useChannelQuotas(() =>
    props.options
      .filter((item) => item.kind === "acp")
      .map((item) =>
        item.id === props.current && isMultiAccountAdvisor(item.id) && props.profileID
          ? { advisor: item.id, profileID: props.profileID }
          : item.id,
      ),
  )

  let containerRef: HTMLDivElement | undefined
  let barRef: HTMLDivElement | undefined
  let fullWidth = 0
  const [iconOnly, setIconOnly] = createSignal(false)

  const measure = () => {
    const container = containerRef
    const bar = barRef
    if (!container || !bar) return
    const avail = container.clientWidth
    if (avail <= 0) return
    if (!iconOnly()) {
      const needed = bar.scrollWidth + 2
      if (needed > 2) fullWidth = needed
      if (needed > avail) {
        console.debug(`[channel-toggles] switching to icon-only avail=${avail} needed=${needed}`)
        setIconOnly(true)
      }
    } else if (fullWidth > 0 && avail >= fullWidth + 12) {
      console.debug(`[channel-toggles] restoring labels avail=${avail} fullWidth=${fullWidth}`)
      setIconOnly(false)
    }
  }

  const choicesKey = createMemo(() => choices().map((item) => `${item.id}:${item.kind}`).join(","))

  createEffect(() => {
    choicesKey()
    fullWidth = 0
    setIconOnly(false)
    requestAnimationFrame(measure)
  })

  onMount(() => {
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => measure())
    if (containerRef) observer.observe(containerRef)
    if (barRef) observer.observe(barRef)
    onCleanup(() => observer.disconnect())
  })

  return (
    <Show when={choices().length > 0}>
      <div ref={containerRef} data-slot="prompt-channels-wrap" class="flex w-full min-w-0 justify-center">
        <div
          ref={barRef}
          data-slot="prompt-channels"
          data-icon-only={iconOnly() ? "true" : undefined}
          role="group"
          aria-label={language.t("prompt.channel.label")}
        >
          <For each={choices()}>
            {(item) => {
              const active = () =>
                item.id === "opencode"
                  ? !props.current
                  : item.id === props.current && (props.kind ?? "acp") === item.kind
              const label = () => `${item.label}${item.kind === "cli" ? " · CLI" : ""}`
              const profileID = () =>
                item.id === props.current && isMultiAccountAdvisor(item.id) ? props.profileID : undefined
              const quota = () =>
                item.id === "opencode" || item.kind === "cli" ? undefined : quotas.quota(item.id, profileID())
              const loading = () =>
                item.id === "opencode" || item.kind === "cli" ? false : quotas.loading(item.id, profileID())
              const hasQuota = () => Boolean(quota()?.available)
              const showTooltip = () => hasQuota() || iconOnly()
              return (
                <Tooltip
                  placement="top"
                  openDelay={180}
                  inactive={!showTooltip()}
                  class="prompt-channel-segment"
                  contentClass={hasQuota() ? "channel-quota-tooltip-content" : undefined}
                  value={
                    <Show when={hasQuota() ? quota() : undefined} fallback={<span>{label()}</span>}>
                      {(q) => <ChannelQuotaTooltipContent label={label()} quota={q()} loading={loading()} />}
                    </Show>
                  }
                >
                  <button
                    type="button"
                    data-slot="prompt-channel-item"
                    aria-pressed={active()}
                    aria-label={label()}
                    data-channel-id={item.id}
                    data-channel-kind={item.id === "opencode" ? undefined : item.kind}
                    title={showTooltip() ? undefined : language.t("prompt.channel.label")}
                    onClick={() =>
                      props.onSelect(item.id === "opencode" || active() ? undefined : item.id, item.kind)
                    }
                  >
                    <ChannelIcon id={item.id} class="size-[17px] shrink-0" />
                    <Show when={!iconOnly()}>
                      <span data-slot="prompt-channel-label">{label()}</span>
                    </Show>
                    <ChannelQuotaRing quota={quota()} loading={loading()} size={13} />
                  </button>
                </Tooltip>
              )
            }}
          </For>
        </div>
      </div>
    </Show>
  )
}

/** Read-only channel type hint for a session whose channel can no longer change. */
export function ChannelBadge(props: { id: string; cli?: boolean; working?: boolean; profileID?: string }) {
  const language = useLanguage()
  const profileID = () => (isMultiAccountAdvisor(props.id) ? props.profileID : undefined)
  const quotas = useChannelQuotas(() =>
    props.cli ? [] : [{ advisor: props.id, profileID: profileID() }],
  )
  let wasWorking = false
  createEffect(() => {
    const cli = props.cli
    const busy = !cli && Boolean(props.working)
    if (!cli && wasWorking && !busy) {
      const advisor = props.id
      const pid = profileID()
      const timer = window.setTimeout(() => void quotas.refresh(advisor, pid), 1500)
      onCleanup(() => window.clearTimeout(timer))
    }
    wasWorking = busy
  })
  const quota = () => (props.cli ? undefined : quotas.quota(props.id, profileID()))
  const loading = () => !props.cli && quotas.loading(props.id, profileID())
  const hasQuota = () => Boolean(quota()?.available)
  const label = () => `${CHANNEL_LABELS[props.id] ?? props.id}${props.cli ? " · CLI" : ""}`
  return (
    <Tooltip
      placement="top"
      openDelay={160}
      inactive={!hasQuota()}
      contentClass="channel-quota-tooltip-content"
      value={
        <Show when={quota()}>
          {(q) => <ChannelQuotaTooltipContent label={label()} quota={q()} loading={loading()} locked />}
        </Show>
      }
    >
      <div
        data-slot="prompt-channel-badge"
        class="flex h-9 shrink-0 select-none items-center gap-2 rounded-full border border-border-weak-base px-3.5 text-13-medium text-text-weak transition-colors"
        classList={{
          "cursor-pointer hover:border-border-base hover:text-text-base": hasQuota(),
        }}
        title={hasQuota() ? undefined : language.t("prompt.channel.locked")}
        onClick={() => {
          if (hasQuota()) void quotas.refresh(props.id, profileID())
        }}
      >
        <ChannelIcon id={props.id} class="size-5 shrink-0" />
        <span class="whitespace-nowrap">{label()}</span>
        <ChannelQuotaRing quota={quota()} loading={loading()} size={14} />
      </div>
    </Tooltip>
  )
}

export function ChannelModelSelect(props: {
  sessionID?: string
  advisor?: string
  draftModel?: string
  onSelectModel?: (model: string) => void
  draftMode?: string
  onSelectMode?: (mode: string) => void
  triggerStyle?: JSX.CSSProperties
  class?: string
  modeClass?: string
  compact?: boolean
  onImportSupport?: (supported: boolean | undefined) => void
  settings?: {
    label: string
    disabled: boolean
    load: (signal: AbortSignal) => Promise<AgentBackendChannelOptionsResponse>
  }
}) {
  const sdk = props.settings ? undefined : useSDK()
  const language = useLanguage()
  const abort = new AbortController()
  onCleanup(() => abort.abort())
  const [state, setState] = createStore<{
    loading: boolean
    loaded: boolean
    failed?: boolean
    current?: string
    options: Array<{ id: string; name: string }>
    currentMode?: string
    savingMode?: boolean
    modes: Array<{ id: string; name: string }>
  }>({ loading: false, loaded: false, options: [], modes: [] })
  const [revision, setRevision] = createSignal(0)

  const load = async () => {
    if (state.loaded || state.loading) return
    if (!props.sessionID && !props.advisor) return
    setState({ loading: true, failed: false })
    const target = props.sessionID ? `session=${props.sessionID}` : `advisor=${props.advisor}`
    console.debug(`[channel] loading options ${target}`)
    try {
      const data = props.settings ? await props.settings.load(abort.signal) : await loadSessionOptions()
      if (abort.signal.aborted) return
      if (data) {
        props.onImportSupport?.(data.sessionImport)
        setState({
          options: data.models ?? [],
          current: props.sessionID ? data.model : (props.draftModel ?? data.model),
          modes: data.modes ?? [],
          currentMode: props.sessionID ? data.mode : (props.draftMode ?? data.mode),
          loaded: true,
        })
        console.debug(
          `[channel] loaded options ${target} models=${data.models?.length ?? 0} modes=${data.modes?.length ?? 0} mode=${data.mode ?? "none"} sessionImport=${data.sessionImport ?? "unknown"}`,
        )
      }
    } catch (error) {
      if (abort.signal.aborted) return
      console.warn(`[channel] options failed ${target} error=${String(error)}`)
      setState({ loaded: true, failed: true })
    } finally {
      if (!abort.signal.aborted) {
        setState("loading", false)
        setRevision((value) => value + 1)
      }
    }
  }

  const loadSessionOptions = async () => {
    if (!sdk) return
    const sessionID = props.sessionID
    const result = sessionID
      ? await loadSessionChannel({ url: sdk.url, sessionID }, () => sdk.client.session.channel({ sessionID }))
      : await loadChannelOptions({ url: sdk.url, directory: sdk.directory, advisor: props.advisor! }, () =>
          sdk.client.agentBackend.channelOptions({ advisor: props.advisor as ChannelID }),
        )
    return result.data
  }

  const select = async (model: string | undefined) => {
    if (!model) return
    if (!props.sessionID || !sdk) {
      props.onSelectModel?.(model)
      return
    }
    const previous = state.current
    setState("current", model)
    try {
      await sdk.client.session.channelUpdate({
        sessionID: props.sessionID,
        channelUpdateInput: { model },
      })
      console.debug(`[channel] model updated session=${props.sessionID} model=${model}`)
    } catch (error) {
      console.warn(`[channel] model update failed session=${props.sessionID} model=${model} error=${String(error)}`)
      setState("current", previous)
    }
  }

  const selectMode = async (mode: string | undefined) => {
    if (!mode || state.savingMode || !state.modes.some((option) => option.id === mode)) return
    if (!props.sessionID || !sdk) {
      props.onSelectMode?.(mode)
      return
    }
    const sessionID = props.sessionID
    setState("savingMode", true)
    try {
      const result = await sdk.client.session.channelUpdate({
        sessionID,
        channelUpdateInput: { mode },
      })
      if (!result.data) throw result.error ?? new Error("ACP mode update rejected")
      if (props.sessionID === sessionID) setState("currentMode", mode)
      console.debug(`[channel] mode updated session=${props.sessionID} mode=${mode}`)
    } catch (error) {
      console.warn(`[channel] mode update failed session=${props.sessionID} mode=${mode} error=${String(error)}`)
      if (props.sessionID === sessionID) showToast({ title: language.t("prompt.channel.mode"), description: String(error) })
    } finally {
      setState("savingMode", false)
    }
  }

  const models = createMemo(() => {
    revision()
    return state.options
  })
  const modes = createMemo(() => {
    revision()
    return state.modes
  })
  // Load before the menu opens so the list is ready when the popover shows.
  createEffect(() => {
    if (!props.settings && (props.sessionID || props.advisor)) void load()
  })
  // A draft that becomes a session keeps this instance: carry the draft's
  // selection over synchronously (no placeholder frame), then reconcile with
  // the session's live options in the background.
  let boundSession = untrack(() => props.sessionID)
  createComputed(() => {
    const id = props.sessionID
    const from = boundSession
    boundSession = id
    if (!id || id === from || from || !untrack(() => state.loaded)) return
    untrack(() => {
      const model = props.draftModel ?? state.current
      const mode = props.draftMode ?? state.currentMode
      console.debug(
        `[channel] bound draft to session=${id} keep model=${model ?? "none"} mode=${mode ?? "none"} options=${state.options.length}`,
      )
      setState({ current: model, currentMode: mode })
      const target = sdk
      if (!target) return
      void loadSessionChannel({ url: target.url, sessionID: id }, () => target.client.session.channel({ sessionID: id }))
        .then((result) => {
          const data = result.data
          if (props.sessionID !== id || abort.signal.aborted || !data) return
          console.debug(
            `[channel] bound session refreshed session=${id} model=${data.model ?? "none"} mode=${data.mode ?? "none"} models=${data.models?.length ?? 0}`,
          )
          // Replace only what changed: a new options array makes the mode Select
          // re-emit its value, which would PATCH the mode of a busy session.
          const same = (a: Array<{ id: string; name: string }>, b: Array<{ id: string; name: string }>) =>
            a.length === b.length && a.every((item, index) => item.id === b[index]?.id && item.name === b[index]?.name)
          const next = {
            ...(data.models?.length && !same(state.options, data.models) ? { options: data.models } : {}),
            ...(data.modes?.length && !same(state.modes, data.modes) ? { modes: data.modes } : {}),
            ...((data.model ?? model) !== state.current ? { current: data.model ?? model } : {}),
            ...((data.mode ?? mode) !== state.currentMode ? { currentMode: data.mode ?? mode } : {}),
          }
          console.debug(`[channel] bound session reconcile session=${id} changed=${Object.keys(next).join(",") || "none"}`)
          if (!Object.keys(next).length) return
          setState(next)
          setRevision((value) => value + 1)
        })
        .catch((error) => console.warn(`[channel] bound session refresh failed session=${id} error=${String(error)}`))
    })
  })
  const selected = () => (props.sessionID ? state.current : (props.draftModel ?? state.current))
  const current = createMemo(() => {
    revision()
    const value = selected()
    if (!value) return undefined
    const list = models()
    return (
      list.find((item) => item.id === value) ??
      // Codex reports the reasoning effort alongside the model, e.g. "gpt-6.1-sol[high]".
      list.find((item) => value.startsWith(`${item.id}[`))
    )
  })
  const selectedMode = () => (props.sessionID ? state.currentMode : (props.draftMode ?? state.currentMode))
  const currentMode = createMemo(() => {
    revision()
    const list = modes()
    if (list.length === 0) return undefined
    const value = selectedMode()
    return list.find((item) => item.id === value)
  })
  const [open, setOpen] = createSignal(false)
  // Retry a failed or empty load when the menu is opened again.
  const retry = () => {
    if (state.loading || (state.loaded && state.options.length)) return
    setState("loaded", false)
    void load()
  }
  const label = () => CHANNEL_LABELS[props.advisor!] ?? props.advisor
  const modelLabel = () =>
    current()?.name ??
    (props.settings ? props.draftModel || language.t("common.default") : language.t("prompt.channel.model"))
  const defaultModel = createMemo(() => ({ id: "", name: language.t("agentBackend.modelDefault") }))
  const menuModels = createMemo(() => (props.settings ? [defaultModel(), ...models()] : models()))
  const menuCurrent = () => (props.settings && !props.draftModel ? defaultModel() : current())
  const menuStatus = () => {
    if (state.loading) return language.t("prompt.channel.loading")
    if (state.failed) return language.t("agentBackend.modelLoadFailed")
    if (!models().length) return language.t("prompt.channel.empty")
  }
  const ModeSelect = () => (
    <Select
      triggerVariant="inline"
      size={props.compact ? "small" : "normal"}
      options={modes()}
      disabled={state.savingMode}
      current={currentMode()}
      value={(item) => item.id}
      label={(item) => item.name}
      onSelect={(item) => void selectMode(item?.id)}
      class={props.modeClass ?? props.class ?? "prompt-agent"}
      valueClass="truncate"
      triggerStyle={props.triggerStyle}
      triggerProps={{
        "aria-label": language.t("prompt.channel.mode"),
        "data-slot": "prompt-channel-mode",
      }}
    />
  )

  return (
    <>
      <Show when={!props.settings && !props.compact && props.advisor && modes().length > 0}>
        <ModeSelect />
      </Show>
      <Show
        when={props.advisor}
        fallback={
          <Button
            type="button"
            variant="ghost"
            size={props.compact ? "small" : "normal"}
            data-select-trigger="inline"
            class={props.class}
            style={props.triggerStyle}
            disabled
          >
            <span class="truncate">{language.t("prompt.channel.model")}</span>
          </Button>
        }
      >
        <Kobalte
          open={open()}
          onOpenChange={(next) => {
            setOpen(next)
            if (next) retry()
          }}
          modal={false}
          placement={props.settings ? "bottom-start" : "top-start"}
          flip
          fitViewport={!!props.settings}
          gutter={4}
        >
          <Kobalte.Trigger
            as={Button}
            type="button"
            variant={props.settings ? "secondary" : "ghost"}
            size={props.settings ? "large" : props.compact ? "small" : "normal"}
            class={props.settings ? undefined : props.class}
            data-slot={props.settings ? "select-select-trigger" : undefined}
            data-select-trigger={props.settings ? "field" : "inline"}
            data-config-model-trigger={props.settings ? "" : undefined}
            style={props.triggerStyle}
            disabled={props.settings?.disabled}
            aria-label={props.settings?.label ?? language.t("prompt.channel.model")}
          >
            <span class="truncate">{modelLabel()}</span>
            <Icon name="chevron-down" size="small" class="shrink-0" />
          </Kobalte.Trigger>
          <Kobalte.Portal>
            <Kobalte.Content
              data-component={props.settings ? "select-content" : "popover-content"}
              data-select-searchable={props.settings ? "" : undefined}
              data-kb-top-layer=""
              class={
                props.settings
                  ? undefined
                  : "w-[390px] max-w-[calc(100vw-24px)] h-[39rem] max-h-[calc(100vh-96px)] flex flex-col p-2 overflow-hidden"
              }
              style={{ "z-index": 100 }}
              onEscapeKeyDown={(event) => {
                if (!props.settings) return
                setOpen(false)
                event.preventDefault()
                event.stopPropagation()
              }}
            >
              <Kobalte.Title class="sr-only">
                {props.settings?.label ?? language.t("prompt.channel.model")}
              </Kobalte.Title>
              <Show when={!props.settings && props.compact && modes().length > 0}>
                <div class="flex items-center gap-2 px-3 py-2">
                  <span class="text-13-medium text-text-weak">{language.t("prompt.channel.mode")}</span>
                  <ModeSelect />
                </div>
              </Show>
              <Show when={!props.settings}>
                <div
                  class="mb-2 rounded-lg border px-3 py-2.5"
                  style={{
                    "background-color": "var(--apple-light-alpha-5)",
                    "border-color": "var(--border-weak-base)",
                  }}
                >
                  <div class="flex min-w-0 items-start gap-2.5">
                    <ChannelIcon id={props.advisor!} class="mt-0.5 size-6 shrink-0" />
                    <div class="min-w-0 flex-1">
                      <div class="truncate text-16-medium font-semibold text-text-strong">{modelLabel()}</div>
                      <div class="mt-0.5 truncate text-12-regular text-text-weak">{label()}</div>
                    </div>
                  </div>
                </div>
              </Show>
              <List
                class={
                  props.settings
                    ? undefined
                    : "model-selector-list flex-1 min-h-0 [&_[data-slot=list-viewport]]:flex-1 [&_[data-slot=list-viewport]]:min-h-0 p-1"
                }
                virtual={false}
                search={{ placeholder: language.t("dialog.model.search.placeholder"), autofocus: true }}
                emptyMessage={
                  state.loading ? (
                    <span data-slot="channel-model-loading">
                      <TextShimmer text={language.t("prompt.channel.loading")} active={true} />
                    </span>
                  ) : (
                    language.t("prompt.channel.empty")
                  )
                }
                key={(item) => item.id}
                items={menuModels()}
                current={menuCurrent()}
                filterKeys={["name", "id"]}
                sortBy={(a, b) => Number(!!a.id) - Number(!!b.id) || a.name.localeCompare(b.name)}
                groupBy={props.settings ? undefined : label}
                groupHeader={() => (
                  <span data-slot="model-provider-heading">
                    <ChannelIcon id={props.advisor!} class="size-4 shrink-0" />
                    <span class="truncate">{label()}</span>
                  </span>
                )}
                onSelect={(item) => {
                  setOpen(false)
                  if (props.settings) {
                    if (item && !props.settings.disabled) props.onSelectModel?.(item.id)
                    return
                  }
                  void select(item?.id)
                }}
              >
                {(item) => (
                  <div
                    class={
                      props.settings ? "min-w-0 flex-1 truncate" : "w-full flex items-center gap-x-2 text-13-regular"
                    }
                  >
                    <span class="truncate">{item.name}</span>
                  </div>
                )}
              </List>
              <Show when={props.settings && menuStatus()}>
                <p role="status" class="px-2.5 py-1.5 text-12-regular text-text-weak">
                  {menuStatus()}
                </p>
              </Show>
            </Kobalte.Content>
          </Kobalte.Portal>
        </Kobalte>
      </Show>
    </>
  )
}

type AgentSessionItem = { id: string; name: string; updated?: string }

/** Account selector shown for multi-account external agents (Antigravity, Codex, Claude) when >= 2 profiles exist. */
export function ExternalAgentAccountPicker(props: {
  advisor: string
  sessionID?: string
  profileID?: string
  onSelectProfile?: (profileID: string) => void
  compact?: boolean
  triggerStyle?: JSX.CSSProperties
}) {
  const sdk = useSDK()
  const [profiles, setProfiles] = createSignal<ProfileSummaryItem[]>([])
  const [defaultID, setDefaultID] = createSignal<string>("")

  createEffect(() => {
    const advisor = props.advisor
    if (!isMultiAccountAdvisor(advisor)) {
      setProfiles([])
      setDefaultID("")
      return
    }
    let alive = true
    void fetchAgentProfilesSummary(sdk.client, advisor)
      .then((res) => {
        if (!alive || !res) return
        setProfiles(res.profiles)
        setDefaultID(res.defaultProfileID)
      })
      .catch(() => {})
    onCleanup(() => {
      alive = false
    })
  })

  const currentProfile = createMemo(() => {
    const list = profiles()
    const targetID = props.profileID || defaultID()
    return list.find((p) => p.id === targetID) ?? list[0]
  })

  return (
    <Show when={profiles().length > 1}>
      <Show
        when={!props.sessionID}
        fallback={
          <Show when={currentProfile()}>
            {(profile) => (
              <span
                data-slot="external-agent-account-badge"
                data-advisor={props.advisor}
                class="inline-flex h-8 items-center gap-1.5 rounded-full border border-border-weak-base bg-surface-raised-base px-2.5 text-12-medium text-text-weak shrink-0"
              >
                <span
                  class="size-1.5 rounded-full shrink-0"
                  classList={{
                    "bg-icon-success-base": profile().ready,
                    "bg-border-strong-base": !profile().ready,
                  }}
                />
                <span
                  class="max-w-36 truncate"
                  title={
                    profile().accountEmail
                      ? `${profile().displayName} (${profile().accountEmail})`
                      : profile().displayName
                  }
                >
                  {profile().displayName}
                </span>
                <Show when={profile().accountEmail}>
                  {(email) => <span class="max-w-32 truncate font-mono text-11-regular opacity-75">{email()}</span>}
                </Show>
              </span>
            )}
          </Show>
        }
      >
        <Select<ProfileSummaryItem>
          size="small"
          variant="ghost"
          options={profiles()}
          current={currentProfile()}
          value={(item) => item.id}
          label={(item) => (item.accountEmail ? `${item.displayName} · ${item.accountEmail}` : item.displayName)}
          triggerStyle={props.compact ? undefined : props.triggerStyle}
          onSelect={(item) => {
            if (item) props.onSelectProfile?.(item.id)
          }}
        />
      </Show>
    </Show>
  )
}

/** One channel toolbar for every client size; the ACP agent owns its capabilities. */
export function ChannelControls(props: {
  advisor: string
  sessionID?: string
  profileID?: string
  onSelectProfile?: (profileID: string) => void
  model?: string
  mode?: string
  onSelectModel: (model: string) => void
  onSelectMode: (mode: string) => void
  compact: boolean
  importSessions: boolean
  triggerStyle?: JSX.CSSProperties
}) {
  const [state, setState] = createStore<{ sessionImport?: boolean }>({})
  return (
    <>
      <Show when={isMultiAccountAdvisor(props.advisor)}>
        <ExternalAgentAccountPicker
          advisor={props.advisor}
          sessionID={props.sessionID}
          profileID={props.profileID}
          onSelectProfile={props.onSelectProfile}
          compact={props.compact}
          triggerStyle={props.triggerStyle}
        />
      </Show>
      <ChannelModelSelect
        advisor={props.advisor}
        sessionID={props.sessionID}
        draftModel={props.model}
        draftMode={props.mode}
        onSelectModel={props.onSelectModel}
        onSelectMode={props.onSelectMode}
        compact={props.compact}
        class={props.compact ? "prompt-model-trigger min-w-0 flex-1 h-11 justify-start gap-1 px-2" : undefined}
        triggerStyle={props.compact ? undefined : props.triggerStyle}
        onImportSupport={(supported) => {
          console.debug(`[channel] import capability advisor=${props.advisor} supported=${supported ?? "unknown"}`)
          setState("sessionImport", supported)
        }}
      />
      <Show when={props.importSessions && state.sessionImport !== false}>
        <ChannelSessionPicker
          advisor={props.advisor}
          model={props.model}
          mode={props.mode}
          compact={props.compact}
          class={props.compact ? "size-11 shrink-0 rounded-full p-0" : undefined}
          triggerStyle={props.compact ? undefined : props.triggerStyle}
        />
      </Show>
    </>
  )
}

/** Button that opens a floating dialog listing the agent's existing sessions. */
export function ChannelSessionPicker(props: {
  advisor: string
  model?: string
  mode?: string
  class?: string
  triggerStyle?: JSX.CSSProperties
  compact?: boolean
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const label = () => language.t("prompt.channel.sessions")
  return (
    <Button
      type="button"
      variant="ghost"
      size={props.compact ? "small" : "normal"}
      data-select-trigger="inline"
      class={props.class}
      style={props.triggerStyle}
      aria-label={label()}
      data-action="prompt-session-import"
      title={props.compact ? label() : undefined}
      onClick={() => {
        console.debug(`[channel] open session import advisor=${props.advisor}`)
        dialog.show(() => <AgentSessionDialog advisor={props.advisor} model={props.model} mode={props.mode} />)
      }}
    >
      <Icon name="clock" size="small" class="shrink-0" />
      <Show when={!props.compact}>
        <span class="truncate">{label()}</span>
      </Show>
    </Button>
  )
}

type PreviewMessage = { kind: string; text: string }

function AgentSessionDialog(props: { advisor: string; model?: string; mode?: string }) {
  const dialog = useDialog()
  const sdk = useSDK()
  const language = useLanguage()
  const navigate = useNavigate()
  const layout = useLayout()
  const sessionTabs = useSessionTabs()
  const sync = useSync()
  const { params } = useSessionLayout()
  const [state, setState] = createStore<{
    loading: boolean
    supported: boolean
    busy?: string
    failed?: boolean
    sessions: AgentSession[]
  }>({ loading: true, supported: true, sessions: [] })
  const [selected, setSelected] = createSignal<AgentSessionItem>()
  const [preview, setPreview] = createStore<{
    loading: boolean
    failed: boolean
    unavailable?: string
    messages: PreviewMessage[]
  }>({
    loading: false,
    failed: false,
    messages: [],
  })
  const previewCache = new Map<string, { messages: PreviewMessage[]; unavailable?: string }>()
  // Reuse the same client-minted session ID across retries of the same agent session.
  const pickIDs = new Map<string, string>()

  onMount(async () => {
    try {
      const result = await sdk.client.agentBackend.agentSessions(
        { advisor: props.advisor as ChannelID },
        { throwOnError: true },
      )
      const data = result.data
      setState({
        supported: !!data?.supported && !!data?.loadable,
        sessions: data?.sessions ?? [],
      })
      console.debug(`[channel] loaded agent sessions advisor=${props.advisor} count=${data?.sessions?.length ?? 0}`)
    } catch (error) {
      console.warn(`[channel] agent sessions failed advisor=${props.advisor} error=${String(error)}`)
      setState({ supported: false, sessions: [] })
    } finally {
      setState("loading", false)
    }
  })

  const select = async (item: AgentSessionItem | undefined) => {
    if (!item || item.id === selected()?.id) return
    setSelected(item)
    const cached = previewCache.get(item.id)
    if (cached) {
      setPreview({ loading: false, failed: false, unavailable: cached.unavailable, messages: cached.messages })
      return
    }
    setPreview({ loading: true, failed: false, unavailable: undefined, messages: [] })
    try {
      const result = await sdk.client.agentBackend.agentSessionPreview(
        {
          advisor: props.advisor as ChannelID,
          sessionID: item.id,
        },
        { throwOnError: true },
      )
      const messages = result.data?.messages ?? []
      const unavailable = result.data?.unavailable
      previewCache.set(item.id, { messages, unavailable })
      if (selected()?.id === item.id) setPreview({ loading: false, failed: false, unavailable, messages })
    } catch (error) {
      console.warn(
        `[channel] session preview failed advisor=${props.advisor} agentSession=${item.id} error=${String(error)}`,
      )
      if (selected()?.id === item.id) setPreview({ loading: false, failed: true, messages: [] })
    }
  }

  const pick = async (item: AgentSessionItem) => {
    if (state.busy) return
    setState({ busy: item.id, failed: false })
    try {
      const directory = sdk.directory
      const draftID = params.draftID
      const draft = layout.sessionBar.drafts().find((item) => item.id === draftID)
      const client = sdk.client
      const createSession = sdk.client.session.create.bind(sdk.client.session) as (
        parameters?: undefined,
        options?: {
          body?: {
            id?: string
            title?: string
            channel?: { kind: "acp"; advisor: string; model?: string; mode?: string; acpSessionID?: string }
          }
        },
      ) => Promise<{ data?: Session }>
      const sessionID = pickIDs.get(item.id) ?? Identifier.descending("session")
      pickIDs.set(item.id, sessionID)
      const session = await createSession(undefined, {
        body: {
          id: sessionID,
          title: item.name,
          channel: {
            kind: "acp",
            advisor: props.advisor,
            acpSessionID: item.id,
            ...(props.model ? { model: props.model } : {}),
            ...(props.mode ? { mode: props.mode } : {}),
          },
        },
      }).then((x) => x.data)
      if (!session) throw new Error("No session returned")
      console.debug(
        `[channel] bound agent session advisor=${props.advisor} agentSession=${item.id} session=${session.id}`,
      )
      sync.session.created({ directory, info: session })
      pickIDs.delete(item.id)
      // Warm the channel process so `session/load` replays the agent history into messages.
      void client.session
        .channel({ sessionID: session.id })
        .catch((error) => console.warn(`[channel] warm failed session=${session.id} error=${String(error)}`))
      try {
        handoffCreatedSession({
          tab: { directory, id: session.id },
          draft,
          active: !params.id && params.draftID === draftID && sdk.directory === directory,
          tabs: sessionTabs,
          navigate,
        })
      } catch (error) {
        console.warn(`[channel] handoff failed after create session=${session.id} error=${String(error)}`)
        navigate(`/${base64Encode(directory)}/session/${session.id}`)
      }
      dialog.close()
    } catch (error) {
      console.warn(`[channel] load agent session failed advisor=${props.advisor} error=${String(error)}`)
      setState({ busy: undefined, failed: true })
    }
  }

  const items = createMemo<AgentSessionItem[]>(() =>
    state.sessions
      .map((session) => ({
        id: session.id,
        name: session.title ?? session.id,
        updated: session.updated,
      }))
      .sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? "")),
  )

  const emptyMessage = () =>
    state.loading
      ? language.t("prompt.channel.sessions.loading")
      : state.supported
        ? language.t("prompt.channel.sessions.empty")
        : language.t("prompt.channel.sessions.unsupported")

  return (
    <Dialog
      title={
        <span class="flex items-center gap-2.5">
          <span>{language.t("prompt.channel.sessions")}</span>
          <Tag
            size="large"
            class="inline-flex items-center gap-1.5 rounded-full"
            style={{
              "border-color": `color-mix(in srgb, ${CHANNEL_COLORS[props.advisor] ?? "var(--icon-weak-base)"} 40%, transparent)`,
              "background-color": `color-mix(in srgb, ${CHANNEL_COLORS[props.advisor] ?? "var(--icon-weak-base)"} 10%, transparent)`,
              color: CHANNEL_COLORS[props.advisor] ?? "var(--text-weak)",
            }}
          >
            <ChannelIcon id={props.advisor} class="size-4 shrink-0" />
            <span>{CHANNEL_LABELS[props.advisor] ?? props.advisor}</span>
          </Tag>
        </span>
      }
      description={<span class="truncate">{sdk.directory}</span>}
      containerStyle={{
        height: "min(calc(100vh - 16px), 600px)",
        width: selected() ? "min(calc(100vw - 32px), 1080px)" : "min(calc(100vw - 32px), 520px)",
      }}
      class="flex min-h-0 flex-col"
    >
      <Show
        when={!state.loading}
        fallback={
          <div data-component="agent-session-loading" class="flex min-h-[320px] flex-1 items-center justify-center">
            <TextShimmer class="text-14-regular" text={language.t("prompt.channel.sessions.loading")} />
          </div>
        }
      >
        <div class="flex min-h-0 flex-1">
          <div
            data-component="agent-sessions-list"
            classList={{
              "flex min-w-0 flex-col": true,
              "w-[520px] shrink-0 border-r border-border-weak-base": !!selected(),
              "flex-1": !selected(),
            }}
          >
            <List
              class="flex-1 min-h-0 px-4 pb-4 [&_[data-slot=list-viewport]]:flex-1 [&_[data-slot=list-viewport]]:min-h-0"
              virtual={false}
              search={{ placeholder: language.t("prompt.channel.sessions.search"), autofocus: true }}
              emptyMessage={emptyMessage()}
              key={(item) => item.id}
              items={items()}
              current={selected()}
              filterKeys={["name"]}
              onSelect={(item) => void select(item)}
            >
              {(item) => (
                <div class="flex min-w-0 flex-1 items-start gap-x-2.5 text-left">
                  <ChannelIcon id={props.advisor} class="mt-[7px] size-3.5 shrink-0" />
                  <div class="min-w-0 flex-1 text-left">
                    <div class="truncate text-14-medium text-text-strong">{item.name}</div>
                    <Show when={item.updated}>
                      <div class="mt-0.5 truncate text-12-regular text-text-weak">
                        {new Date(item.updated!).toLocaleString()}
                      </div>
                    </Show>
                  </div>
                  <Show when={state.busy === item.id}>
                    <Icon name="refresh" size="small" class="shrink-0 animate-spin" />
                  </Show>
                </div>
              )}
            </List>
          </div>
          <Show when={selected()}>
            {(item) => (
              <div class="flex min-w-0 flex-1 flex-col">
                <div class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3">
                  <Show
                    when={!preview.loading}
                    fallback={
                      <div class="flex flex-1 items-center justify-center">
                        <TextShimmer
                          class="text-13-regular"
                          text={language.t("prompt.channel.sessions.preview.loading")}
                        />
                      </div>
                    }
                  >
                    <For each={preview.messages}>
                      {(message) => (
                        <div
                          class="rounded-lg px-3 py-2"
                          style={{
                            "background-color":
                              message.kind === "user"
                                ? `color-mix(in srgb, ${CHANNEL_COLORS[props.advisor] ?? "var(--icon-weak-base)"} 12%, transparent)`
                                : "var(--surface-raised-base)",
                          }}
                        >
                          <div class="text-11-medium text-text-weak">
                            {message.kind === "user"
                              ? language.t("prompt.channel.sessions.preview.you")
                              : (CHANNEL_LABELS[props.advisor] ?? props.advisor)}
                          </div>
                          <div class="mt-1 line-clamp-4 whitespace-pre-wrap break-words text-13-regular text-text-base">
                            {message.text}
                          </div>
                        </div>
                      )}
                    </For>
                    <Show when={preview.messages.length === 0}>
                      <div class="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center text-13-regular text-text-weak">
                        <span>
                          {language.t(
                            preview.unavailable
                              ? "prompt.channel.sessions.preview.unavailable"
                              : preview.failed
                                ? "prompt.channel.sessions.preview.failed"
                                : "prompt.channel.sessions.preview.empty",
                          )}
                        </span>
                        <Show when={preview.unavailable}>
                          {(reason) => (
                            <span class="break-all text-12-regular text-text-weak opacity-70">{reason()}</span>
                          )}
                        </Show>
                      </div>
                    </Show>
                  </Show>
                </div>
                <div class="flex items-center justify-end gap-2 px-4 pt-3 pb-4">
                  <Show when={state.failed}>
                    <span role="alert" class="text-12-regular text-text-weak">
                      {language.t("prompt.channel.sessions.openFailed")}
                    </span>
                  </Show>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={!!state.busy || !!preview.unavailable}
                    onClick={() => void pick(item())}
                  >
                    <Show when={state.busy === item().id}>
                      <Icon name="refresh" size="small" class="shrink-0 animate-spin" />
                    </Show>
                    <span>{language.t("prompt.channel.sessions.open")}</span>
                  </Button>
                </div>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </Dialog>
  )
}
