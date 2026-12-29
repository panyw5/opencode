import { createEffect, createMemo, createUniqueId, For, on, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { SegmentedControl } from "@opencode-ai/ui/segmented-control"
import { Select } from "@opencode-ai/ui/select"
import { TextField } from "@opencode-ai/ui/text-field"
import { acpCommands } from "@opencode-ai/util/acp-command"
import { cliAdvisors } from "@opencode-ai/util/cli-capabilities"
import type {
  Config,
  OpencodeClient,
  AgentBackendChannelOptionsResponse,
  AgentBackendPrepareResponse,
  AgentBackendProbeResponse,
} from "@opencode-ai/sdk/v2/client"
import { useLanguage } from "@/context/language"
import { useGlobalSDK } from "@/context/global-sdk"
import { useServer } from "@/context/server"
import { mainDomain } from "@/pages/layout/extra-agents"
import { parseAcpCommand, parseAcpEnvironment } from "./agent-backend-config"
import { createAgentBackendStatus, managedAcpLatest, managedAcpSelection, managedAcpVersions } from "./agent-backend-status"
import { ActionStatusPopover, type ActionStatusPopoverPlacement } from "./action-status-popover"
import { AgentSettingsCard, AgentSettingsDetails, AgentSettingsField, AgentSettingsGrid } from "./agent-settings-layout"
import { AgentToolsExposure } from "./agent-tools-exposure"
import { AntigravityAuthCard } from "./antigravity-auth-card"
import { ExternalAgentProfilesCard, isManagedProfileAdvisor } from "./external-agent-profiles-card"
import { Link } from "./link"
import { ChannelModelSelect } from "./session-channel-picker"

export type AdvisorID =
  | "claude"
  | "codex"
  | "pi"
  | "grok"
  | "dsh"
  | "cline"
  | "droid"
  | "qoder"
  | "antigravity"
  | "devin"
  | "kiro"
  | "vibe"
  | "codebuddy"
  | "copilot"
type AcpConfig = Extract<NonNullable<NonNullable<Config["agent_backends"]>["claude"]>, { type: "acp" }>
type ActionAnchor = "update" | "version" | "recommend" | "refresh" | "test" | "message" | "save"

const normalizePermission = (value?: string): "deny" | "opencode" => (value === "deny" ? "deny" : "opencode")

function backendSignature(backend: NonNullable<Config["agent_backends"]>[AdvisorID], advisor: AdvisorID) {
  if (backend?.type !== "acp")
    return JSON.stringify({ type: backend?.type ?? (advisor === "pi" ? "native-rpc" : "cli-json") })
  return JSON.stringify({
    type: backend.type,
    command: backend.command,
    managed: backend.managed,
    env: Object.fromEntries(Object.entries(backend.env ?? {}).sort(([a], [b]) => a.localeCompare(b))),
    model: backend.model?.trim() || undefined,
    mode: backend.mode?.trim() || undefined,
    permission: normalizePermission(backend.permission),
    tools: backend.tools?.length ? [...backend.tools].sort() : undefined,
  })
}

// The connection test covers how the agent is launched, not which tools are offered.
// Empty and absent optional fields mean the same thing, so they are normalized away.
const connectionKey = (config: AcpConfig) =>
  JSON.stringify({
    type: config.type,
    command: config.command,
    managed: config.managed,
    env: Object.fromEntries(Object.entries(config.env ?? {}).sort(([a], [b]) => a.localeCompare(b))),
    model: config.model?.trim() || undefined,
    mode: config.mode?.trim() || undefined,
    permission: normalizePermission(config.permission),
  })

const ADAPTER_OPTIONS_CACHE_TTL_MS = 5 * 60 * 1000
const adapterOptionsCache = new Map<string, { at: number; promise: Promise<AgentBackendChannelOptionsResponse> }>()

function adapterOptionsKey(source: {
  advisor: AdvisorID
  managed?: { version: string }
  command: string
  env: string
}) {
  return JSON.stringify([source.advisor, source.managed?.version ?? "", source.command, source.env])
}

export function AgentBackendSettings(props: {
  advisor: AdvisorID
  config: Config
  client: OpencodeClient
  adapterStatus?: ReturnType<typeof createAgentBackendStatus>
  remote?: boolean
  onSave: (patch: Partial<Config>) => Promise<unknown>
  cliSettings?: () => JSX.Element
  cliInstalled?: boolean
  sourceUrl?: string
}) {
  const { t } = useLanguage()
  const versionID = createUniqueId()
  const [state, setState] = createStore({
    type: (props.config.agent_backends?.[props.advisor]?.type ??
      (props.advisor === "pi" ? "native-rpc" : "cli-json")) as string,
    source: "managed",
    version: "",
    command: "[]",
    recommendation: "",
    env: "{}",
    model: "",
    mode: "",
    permission: "opencode",
    tools: ((props.config.agent_backends?.[props.advisor] as AcpConfig | undefined)?.tools ?? []) as string[],
    confirmation: undefined as AgentBackendPrepareResponse | undefined,
    confirmMessage: false,
    result: undefined as AgentBackendProbeResponse | undefined,
    tested: "",
    busy: "",
    busyDetail: "",
    error: "",
    upgradeNotice: "",
    saved: false,
    activeAnchor: undefined as ActionAnchor | undefined,
    popoverOpen: false,
  })
  let controller: AbortController | undefined
  let generation = 0
  onCleanup(() => {
    generation++
    controller?.abort()
  })
  const status = props.adapterStatus ?? createAgentBackendStatus(() => props.client)
  const recipe = createMemo(() => status.latest?.adapters.find((item) => item.advisor === props.advisor))
  const loginHelp = () => {
    if (props.advisor === "grok") return t("agentBackend.loginHelp.grok")
    if (props.advisor === "cline") return t("agentBackend.loginHelp.cline")
    if (props.advisor === "droid") return t("agentBackend.loginHelp.droid")
    if (props.advisor === "qoder") return t("agentBackend.loginHelp.qoder")
    if (props.advisor === "antigravity") return t("agentBackend.loginHelp.antigravity")
    if (props.advisor === "devin") return t("agentBackend.loginHelp.devin")
    if (props.advisor === "kiro") return t("agentBackend.loginHelp.kiro")
    if (props.advisor === "vibe") return t("agentBackend.loginHelp.vibe")
    if (props.advisor === "codebuddy") return t("agentBackend.loginHelp.codebuddy")
    if (props.advisor === "copilot") return t("agentBackend.loginHelp.copilot")
    return recipe()?.loginHelp ?? t("agentBackend.loginHelp")
  }
  const installed = createMemo(() => recipe()?.installed.find((item) => item.version === state.version))
  const active = () => props.config.agent_backends?.[props.advisor]
  const activeVersion = () => {
    const backend = active()
    return backend?.type === "acp" ? backend.managed?.version : undefined
  }
  const installDisabled = () => !!state.busy || !!installed() || !recipe()?.releases.includes(state.version)
  const cliType = () => (props.advisor === "pi" ? "native-rpc" : "cli-json")
  const acpInstalled = createMemo(() => (recipe()?.installed.length ?? 0) > 0 || active()?.type === "acp")
  const supportsCliSessions = () => cliAdvisors.some((id) => id === props.advisor)
  const tabs = createMemo(() => [
    {
      value: cliType(),
      label:
        props.advisor === "pi"
          ? supportsCliSessions()
            ? t("agentBackend.transportRpcSessions")
            : t("agentBackend.transportRpc")
          : supportsCliSessions()
            ? t("agentBackend.transportCliSessions")
            : t("agentBackend.transportCli"),
      installed: props.cliInstalled === true,
    },
    { value: "acp", label: t("agentBackend.transportAcp"), installed: acpInstalled() },
  ])
  const managedMode = () =>
    state.source === "managed" && (!!recipe() || !status.latest || !!activeVersion())
  const customMode = () => state.source === "custom" || (!!status.latest && !recipe() && !managedMode())
  const invalidate = () => {
    setState("confirmMessage", false)
    setState({
      tested: "",
      result: undefined,
      saved: false,
      confirmation: undefined,
      recommendation: "",
      upgradeNotice: "",
      popoverOpen: false,
    })
  }
  const change = (
    key: "type" | "source" | "version" | "command" | "env" | "model" | "mode" | "permission",
    value: string,
  ) => {
    setState(key, value)
    invalidate()
  }
  const draft = (): AcpConfig => {
    const useManaged = managedMode()
    const adapter = useManaged ? recipe() : undefined
    const managed = useManaged ? installed() : undefined
    if (useManaged && !adapter) throw new Error(status.latest ? t("agentBackend.customOnly") : t("common.loading"))
    if (useManaged && !managed) throw new Error(t("agentBackend.notInstalled"))
    return {
      type: "acp",
      command: managed?.command ?? parseAcpCommand(state.command),
      ...(managed && adapter ? { managed: { advisor: adapter.advisor, version: managed.version } } : {}),
      env: parseAcpEnvironment(state.env),
      model: state.model.trim() || undefined,
      mode: state.mode.trim() || undefined,
      permission: normalizePermission(state.permission),
      // Saving merges into the stored config, so clearing a saved selection must send an explicit [].
      ...(state.tools.length || (active() as AcpConfig | undefined)?.tools?.length ? { tools: [...state.tools] } : {}),
    }
  }
  const modelSource = createMemo(() => ({
    advisor: props.advisor,
    client: props.client,
    managed: managedMode() ? installed() : undefined,
    command: state.command,
    env: state.env,
  }))
  const loadAdapterOptions = (source: ReturnType<typeof modelSource>, signal?: AbortSignal) => {
    const key = adapterOptionsKey(source)
    const hit = adapterOptionsCache.get(key)
    if (hit && Date.now() - hit.at < ADAPTER_OPTIONS_CACHE_TTL_MS) return hit.promise
    const promise = source.client.agentBackend
      .channelOptions({ advisor: source.advisor, config: draft() }, { ...(signal ? { signal } : {}), throwOnError: true })
      .then((res) => res.data)
      .catch((error) => {
        if (adapterOptionsCache.get(key)?.promise === promise) adapterOptionsCache.delete(key)
        throw error
      })
    adapterOptionsCache.set(key, { at: Date.now(), promise })
    return promise
  }
  // Warm up adapter models/modes in the background when viewing an already-configured ACP agent.
  createEffect(() => {
    if (state.type !== "acp") return
    const saved = active()
    if (saved?.type !== "acp") return
    const source = modelSource()
    try {
      const current = draft()
      if (current.command.join("\0") !== saved.command.join("\0")) return
    } catch {
      return
    }
    void loadAdapterOptions(source).catch(() => {})
  })
  const tested = () => {
    try {
      return state.tested === connectionKey(draft()) && state.result?.status === "ready"
    } catch {
      return false
    }
  }
  const resultTitle = () =>
    state.result?.status === "ready"
      ? t("agentBackend.ready")
      : state.result?.status === "authentication_required"
        ? t("agentBackend.authRequired")
        : t("agentBackend.failed")
  const recommending = () => state.busy === "recommend"
  const cardBusy = () => !!state.busy && !recommending()
  const busyLabel = () => {
    switch (state.busy) {
      case "save":
        return t("agentBackend.busy.save")
      case "probe":
        return t("agentBackend.busy.probe")
      case "message":
        return t("agentBackend.busy.message")
      case "login":
        return t("agentBackend.busy.login")
      case "prepare":
        return t("agentBackend.busy.prepare")
      case "latest":
        return t("agentBackend.busy.latest")
      case "remove":
        return t("agentBackend.busy.remove")
      case "commit":
        return t("agentBackend.busy.commit")
      case "uninstall":
        return t("agentBackend.busy.uninstall")
      default:
        return state.busy
    }
  }
  const busyDetailLabel = () => {
    switch (state.busyDetail) {
      case "probing":
        return t("agentBackend.busyDetail.probing")
      case "sending":
        return t("agentBackend.busyDetail.sending")
      case "writing":
        return t("agentBackend.busyDetail.writing")
      default:
        return ""
    }
  }
  createEffect(() => {
    const adapter = recipe()
    if (!adapter) return
    const version = managedAcpSelection(adapter, state.version, activeVersion())
    if (version !== state.version) change("version", version)
  })
  const backendKey = createMemo(() => backendSignature(props.config.agent_backends?.[props.advisor], props.advisor))
  const pendingActivation = createMemo(() => {
    if (state.type !== "acp") return false
    try {
      return backendSignature(draft(), props.advisor) !== backendKey()
    } catch {
      return false
    }
  })
  // The save button is only useful when the form differs from what is stored. An unreadable
  // draft counts as changed so saving can report what is wrong with it.
  const dirty = createMemo(() => {
    try {
      const next =
        state.type === "acp"
          ? draft()
          : { type: props.advisor === "pi" ? ("native-rpc" as const) : ("cli-json" as const) }
      return backendSignature(next, props.advisor) !== backendKey()
    } catch {
      return true
    }
  })
  const saveDisabled = () => !!state.busy || !status.latest || !dirty()
  let submitted: { advisor: AdvisorID; client: OpencodeClient; signature: string } | undefined
  const perform = async (name: string, fn: (signal: AbortSignal, current: () => boolean) => Promise<void>) => {
    if (state.busy) return
    const run = ++generation
    setState("confirmMessage", false)
    const operation = new AbortController()
    const advisor = props.advisor
    const current = () => run === generation && !operation.signal.aborted
    controller = operation
    setState({ busy: name, busyDetail: "", error: "", ...(name === "recommend" ? {} : { saved: false }) })
    console.info(`[agent-backend.settings] start advisor=${advisor} action=${name} run=${run}`)
    try {
      await fn(operation.signal, current)
      if (run === generation && operation.signal.aborted) setState("error", t("agentBackend.cancelled"))
      console.info(
        `[agent-backend.settings] finished advisor=${advisor} action=${name} run=${run} current=${current()}`,
      )
    } catch (error) {
      const message = error && typeof error === "object" && "message" in error ? error.message : error
      if (run === generation) {
        setState(
          "error",
          operation.signal.aborted
            ? t("agentBackend.cancelled")
            : typeof message === "string" && message.trim()
              ? message
              : t("agentBackend.operationFailed"),
        )
      }
      console.warn(
        `[agent-backend.settings] failed advisor=${advisor} action=${name} run=${run} cancelled=${operation.signal.aborted}`,
      )
    } finally {
      if (run === generation) setState({ busy: "", busyDetail: "" })
    }
  }
  let initialized: { advisor: AdvisorID; client: OpencodeClient; signature: string } | undefined
  createEffect(
    on(
      () => [props.advisor, backendKey(), props.client] as const,
      ([advisor, signature, client]) => {
        if (initialized?.advisor === advisor && initialized.client === client && initialized.signature === signature)
          return
        initialized = { advisor, client, signature }
        setState("confirmMessage", false)
        if (submitted?.advisor === advisor && submitted.client === client && submitted.signature === signature) {
          submitted = undefined
          console.info(`[agent-backend.settings] saved baseline accepted advisor=${advisor}`)
          return
        }
        submitted = undefined
        const backend = props.config.agent_backends?.[advisor]
        generation++
        controller?.abort()
        setState({
          type: backend?.type ?? (advisor === "pi" ? "native-rpc" : "cli-json"),
          source: backend?.type === "acp" && !backend.managed ? "custom" : "managed",
          version: backend?.type === "acp" ? (backend.managed?.version ?? "") : "",
          command: backend?.type === "acp" ? JSON.stringify(backend.command) : "[]",
          recommendation: "",
          env: backend?.type === "acp" ? JSON.stringify(backend.env ?? {}) : "{}",
          model: backend?.type === "acp" ? (backend.model ?? "") : "",
          mode: backend?.type === "acp" ? (backend.mode ?? "") : "",
          permission: backend?.type === "acp" ? normalizePermission(backend.permission) : "opencode",
          tools: backend?.type === "acp" ? [...(backend.tools ?? [])] : [],
          busy: "",
          error: "",
          upgradeNotice: "",
          confirmation: undefined,
          result: undefined,
          tested: "",
          saved: false,
          activeAnchor: undefined,
          popoverOpen: false,
        })
        console.info(`[agent-backend.settings] draft initialized advisor=${advisor}`)
      },
    ),
  )
  const openAnchor = (anchor: ActionAnchor) => {
    setState({ activeAnchor: anchor, popoverOpen: true })
    console.info(`[agent-backend.settings] anchor open advisor=${props.advisor} anchor=${anchor}`)
  }
  const dismissPopover = () => {
    if (cardBusy()) return
    console.info(
      `[agent-backend.settings] anchor dismiss advisor=${props.advisor} anchor=${state.activeAnchor ?? "none"}`,
    )
    setState({
      popoverOpen: false,
      confirmation: undefined,
      confirmMessage: false,
      error: "",
      upgradeNotice: "",
      recommendation: "",
    })
  }
  const anchorOpen = (anchor: ActionAnchor) => {
    if (!state.popoverOpen || state.activeAnchor !== anchor) return false
    if (cardBusy()) return true
    if (state.confirmation) return true
    if (state.confirmMessage && tested() && !state.busy) return true
    if (state.error) return true
    if (anchor === "refresh" && status.error) return true
    if (state.upgradeNotice) return true
    if (anchor === "recommend" && state.recommendation) return true
    if (state.result && (anchor === "test" || anchor === "message" || anchor === "save")) return true
    if (state.saved && anchor === "save") return true
    return false
  }
  const anchorTitle = (anchor: ActionAnchor) => {
    if (cardBusy()) return t("agentBackend.working")
    if (state.confirmation) return t("agentBackend.confirmation")
    if (state.confirmMessage && tested() && !state.busy) return t("agentBackend.messageTest")
    if (state.error || (anchor === "refresh" && status.error)) return t("agentBackend.failed")
    if (state.result && (anchor === "test" || anchor === "message" || anchor === "save")) return resultTitle()
    if (state.saved && anchor === "save") return t("agentBackend.saved")
    if (state.upgradeNotice) return t("agentSettings.adapter")
    if (anchor === "recommend" && state.recommendation) return t("agentBackend.suggestedCommand")
    return undefined
  }
  const anchorRole = (anchor: ActionAnchor): "alertdialog" | undefined =>
    !cardBusy() && state.confirmation && state.activeAnchor === anchor ? "alertdialog" : undefined
  const renderAnchorPopover = (
    anchor: ActionAnchor,
    placement: ActionStatusPopoverPlacement,
    trigger: JSX.Element,
  ) => (
    <ActionStatusPopover
      anchor={anchor}
      open={anchorOpen(anchor)}
      title={anchorTitle(anchor)}
      placement={placement}
      busy={cardBusy()}
      role={anchorRole(anchor)}
      ariaLabel={anchorRole(anchor) === "alertdialog" ? t("agentBackend.confirmation") : anchorTitle(anchor)}
      onClose={dismissPopover}
      trigger={trigger}
    >
      <div class="flex flex-col gap-3 whitespace-pre-wrap break-words text-12-regular">
        <Show when={cardBusy()}>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span role="status" class="flex min-w-0 items-center gap-2 text-12-regular text-text-weak">
              <Icon name="refresh" size="small" class="shrink-0 animate-spin" />
              <span class="text-text-base">{busyLabel()}</span>
              <Show when={busyDetailLabel()}>
                <span class="text-text-weak">· {busyDetailLabel()}</span>
              </Show>
            </span>
            <Button size="small" variant="ghost" onClick={() => controller?.abort()}>
              {t("common.cancel")}
            </Button>
          </div>
        </Show>
        <Show when={!cardBusy() && state.confirmation}>
          {(confirmation) => (
            <div class="flex flex-col gap-2 break-all text-12-regular">
              <strong>
                {t("agentBackend.confirmation")}: {confirmation().action} {confirmation().package}@
                {confirmation().version}
              </strong>
              <p>
                {t("agentBackend.target")}: {confirmation().target}
              </p>
              <p>{confirmation().directory}</p>
              <p>{confirmation().source}</p>
              <code class="text-11-regular">{confirmation().integrity}</code>
              <p class="text-text-weak">{t("agentBackend.installNotice")}</p>
              <div class="flex justify-end gap-2 pt-1">
                <Button size="small" variant="ghost" disabled={!!state.busy} onClick={dismissPopover}>
                  {t("common.cancel")}
                </Button>
                <Button
                  size="small"
                  variant="primary"
                  disabled={!!state.busy}
                  onClick={() => void commit(confirmation())}
                >
                  {t("agentBackend.confirm")}
                </Button>
              </div>
            </div>
          )}
        </Show>
        <Show when={!cardBusy() && state.confirmMessage && tested()}>
          <div role="group" aria-label={t("agentBackend.messageTest")} class="flex flex-col gap-3">
            <p class="text-12-regular text-text-warning-base" role="status">
              {t("agentBackend.messageConsent")}
            </p>
            <div class="flex justify-end gap-2">
              <Button size="small" variant="ghost" onClick={dismissPopover}>
                {t("common.cancel")}
              </Button>
              <Button
                size="small"
                variant="secondary"
                onClick={() => {
                  if (state.confirmMessage && tested()) void probe(true)
                }}
              >
                {t("agentBackend.confirmMessage")}
              </Button>
            </div>
          </div>
        </Show>
        <Show when={!cardBusy() && anchor === "refresh" && status.error}>
          <p role="alert" class="text-12-regular text-text-danger-base whitespace-pre-wrap break-words">
            {status.error}
          </p>
        </Show>
        <Show when={!cardBusy() && state.error}>
          <p role="alert" class="text-12-regular text-text-danger-base whitespace-pre-wrap break-words">
            {state.error}
          </p>
        </Show>
        <Show when={!cardBusy() && state.upgradeNotice}>
          <p class="text-12-regular text-text-base break-words" role="status">
            {state.upgradeNotice}
          </p>
        </Show>
        <Show when={!cardBusy() && anchor === "recommend" && state.recommendation}>
          <p class="text-12-regular text-text-weak break-words" role="status">
            {state.recommendation}
          </p>
        </Show>
        <Show when={!cardBusy() && state.result && (anchor === "test" || anchor === "message" || anchor === "save")}>
          <div role="status" class="flex flex-col gap-2">
            <Show when={state.result?.status === "ready" && !state.result?.response}>
              <span class="flex items-center gap-2 text-text-base">
                <Icon name="circle-check" size="small" class="shrink-0 text-icon-success-base" />
                {state.result?.message || t("agentBackend.ready")}
              </span>
            </Show>
            <Show when={state.result?.status !== "ready" && state.result?.message}>
              <p>{state.result?.message}</p>
            </Show>
            <Show when={state.result?.response}>
              <pre class="whitespace-pre-wrap rounded-md bg-surface-base/70 p-2 font-mono text-11-regular">
                {state.result?.response}
              </pre>
            </Show>
            <Show when={state.result?.status === "authentication_required"}>
              <p>{loginHelp()}</p>
              <For each={state.result?.authMethods}>
                {(method) => (
                  <div class="flex flex-col gap-1.5 rounded-md border border-border-weak-base/70 p-2">
                    <Show when={method.description}>
                      <p class="text-text-weak">{method.description}</p>
                    </Show>
                    <Show when={method.environment?.length}>
                      <p class="text-text-weak">
                        {t("agentBackend.environmentNames")}: {method.environment.join(", ")}
                      </p>
                    </Show>
                    <div>
                      <Button
                        size="small"
                        variant="secondary"
                        disabled={!!state.busy || !!props.remote || method.type !== "agent"}
                        onClick={() => void probe(false, method.id)}
                      >
                        {t("agentBackend.login")}: {method.name}
                      </Button>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </Show>
        <Show when={!cardBusy() && state.saved && anchor === "save"}>
          <span role="status" class="flex items-center gap-2 text-text-base">
            <Icon name="circle-check" size="small" class="shrink-0 text-icon-success-base" />
            {t("agentBackend.saved")}
          </span>
        </Show>
      </div>
    </ActionStatusPopover>
  )
  const recommend = () => {
    openAnchor("recommend")
    return perform("recommend", async (signal, current) => {
      setState("recommendation", "")
      const { data } = await props.client.agentBackend.recommendCommand(
        { advisor: props.advisor },
        { signal, throwOnError: true },
      )
      if (!current()) return
      if (!data?.command?.length) {
        setState("recommendation", t("agentBackend.recommendation.unavailable"))
        return
      }
      const command = JSON.stringify(data.command)
      if (command !== state.command) change("command", command)
      console.info(
        `[agent-backend.settings] recommendation selected advisor=${props.advisor} list=${data.list} load=${data.load}`,
      )
      if (!data.list || !data.load) {
        openAnchor("recommend")
        setState("recommendation", t("agentBackend.recommendation.limited"))
      }
    })
  }
  const prepare = (action: "install" | "remove", version = state.version) => {
    openAnchor(version === "latest" ? "update" : "version")
    return perform(version === "latest" ? "latest" : action === "remove" ? "remove" : "prepare", async (signal, current) => {
      setState({ confirmation: undefined, upgradeNotice: "" })
      const adapter = recipe()
      if (!adapter) throw new Error(t("agentBackend.customOnly"))
      console.info(`[agent-backend.settings] prepare advisor=${adapter.advisor} action=${action} version=${version}`)
      const result = await props.client.agentBackend.prepare(
        { advisor: adapter.advisor, version, action },
        { signal, throwOnError: true },
      )
      if (!current()) return
      const confirmation = result.data
      if (version === "latest") {
        const currentAdapter = recipe()
        const decision = currentAdapter ? managedAcpLatest(currentAdapter, confirmation, activeVersion()) : "invalid"
        console.info(
          `[agent-backend.settings] latest advisor=${adapter.advisor} version=${confirmation?.version} decision=${decision}`,
        )
        if (decision === "invalid") throw new Error(t("agentBackend.invalidLatest"))
        if (decision === "older") {
          setState(
            "upgradeNotice",
            t("agentBackend.latestOlder", { version: confirmation.version, active: activeVersion() ?? "" }),
          )
          return
        }
        if (decision === "installed") {
          if (state.version !== confirmation.version) change("version", confirmation.version)
          openAnchor("update")
          setState("upgradeNotice", t("agentBackend.latestInstalled", { version: confirmation.version }))
          return
        }
      }
      if (!confirmation?.token) throw new Error(t("agentBackend.operationFailed"))
      setState("confirmation", confirmation)
    })
  }
  const commit = (confirmation: AgentBackendPrepareResponse) => {
    const anchor = state.activeAnchor ?? "version"
    openAnchor(anchor)
    return perform(confirmation.action === "remove" ? "uninstall" : "commit", async (signal, current) => {
      const { token, action, version, advisor } = confirmation
      setState("confirmation", undefined)
      const { data } = await props.client.agentBackend.commit({ token }, { signal, throwOnError: true })
      if (!current()) return
      if (!data?.adapters) throw new Error(t("agentBackend.operationFailed"))
      status.replace(data)
      if (action === "remove") {
        setState({ tested: "", result: undefined, popoverOpen: false })
        return
      }
      if (!data.adapters.find((item) => item.advisor === advisor)?.installed.some((item) => item.version === version)) {
        throw new Error(t("agentBackend.notInstalled"))
      }
      change("version", version)
      openAnchor(anchor)
      setState("upgradeNotice", t("agentBackend.installedSelected", { version }))
    })
  }
  const testConnection = async (
    config: AcpConfig,
    signal: AbortSignal,
    current: () => boolean,
    message = false,
    authMethod?: string,
  ) => {
    const advisor = props.advisor
    setState("busyDetail", message ? "sending" : "probing")
    console.info(`[agent-backend.settings] probe advisor=${advisor} message=${message} login=${!!authMethod}`)
    const result = await props.client.agentBackend.probe(
      { advisor, config, message, authMethod },
      { signal, throwOnError: true },
    )
    if (!current()) {
      console.info(`[agent-backend.settings] probe discarded advisor=${advisor}`)
      return false
    }
    setState({ result: result.data, tested: result.data.status === "ready" ? connectionKey(config) : "" })
    console.info(`[agent-backend.settings] probe result advisor=${advisor} status=${result.data.status}`)
    return result.data.status === "ready"
  }
  const probe = (message = false, authMethod?: string) => {
    openAnchor(authMethod ? (state.activeAnchor ?? "test") : message ? "message" : "test")
    return perform(authMethod ? "login" : message ? "message" : "probe", async (signal, current) => {
      await testConnection(draft(), signal, current, message, authMethod)
    })
  }
  const save = () => {
    openAnchor("save")
    return perform("save", async (signal, current) => {
      const advisor = props.advisor
      const backend =
        state.type === "acp" ? draft() : { type: advisor === "pi" ? ("native-rpc" as const) : ("cli-json" as const) }
      if (backend.type === "acp") {
        // Changing only the offered tools keeps the saved launch settings, so no new probe is needed.
        const saved = active()
        const verified = tested() || (saved?.type === "acp" && connectionKey(saved) === connectionKey(backend))
        console.info(`[agent-backend.settings] save validation advisor=${advisor} cached=${verified}`)
        if (!verified && !(await testConnection(backend, signal, current))) {
          console.info(`[agent-backend.settings] save blocked advisor=${advisor}`)
          return
        }
      }
      if (!current()) return
      setState("busyDetail", "writing")
      console.info(`[agent-backend.settings] save submit advisor=${advisor} type=${backend.type}`)
      submitted = { advisor, client: props.client, signature: backendSignature(backend, advisor) }
      const saved = active()
      const clearModel = backend.type === "acp" && !backend.model && saved?.type === "acp" && !!saved.model
      await props.onSave({
        agent_backends: {
          ...props.config.agent_backends,
          [advisor]: clearModel ? { ...backend, model: "" } : backend,
        },
      })
      console.info(`[agent-backend.settings] save completed advisor=${advisor} current=${current()}`)
      if (current()) setState("saved", true)
    })
  }
  const sourceOptions = createMemo(() => [
    ...(recipe() || managedMode() ? [{ value: "managed", label: t("agentBackend.managed") }] : []),
    { value: "custom", label: t("agentBackend.custom") },
  ])
  const permissionOptions = createMemo(() => [
    { value: "deny", label: t("agentBackend.deny") },
    { value: "opencode", label: t("agentBackend.opencode") },
  ])
  const versionOptions = createMemo(() => {
    const adapter = recipe()
    if (!adapter) return [{ value: state.version, label: state.version || t("common.loading") }]
    return managedAcpVersions(adapter, activeVersion()).map((version) => ({
      value: version,
      label:
        version +
        (version === adapter.recommended ? ` (${t("agentBackend.recommended")})` : "") +
        (adapter.installed.some((item) => item.version === version)
          ? ` · ${t("agentBackend.installed")}`
          : !adapter.releases.includes(version)
            ? ` · ${t("agentBackend.versionUnavailable")}`
            : ""),
    }))
  })
  return (
    <section data-agent-backend={props.advisor} class="flex min-w-0 flex-col gap-3">
      <SegmentedControl
        variant="tablist"
        id={versionID}
        aria-label={t("agentBackend.transport")}
        size="medium"
        fill
        class="max-w-[460px]"
        options={tabs().map((tab) => ({
          value: tab.value,
          label: tab.label,
          trailing: tab.installed ? (
            <Icon name="check-small" size="small" aria-label={t("agentBackend.installed")} />
          ) : undefined,
        }))}
        current={state.type}
        onSelect={(value) => change("type", value)}
        disabled={!!state.busy}
      />
      <div
        role="tabpanel"
        id={`${versionID}-panel`}
        aria-labelledby={`${versionID}-tab-${state.type}`}
        class="flex min-w-0 flex-col gap-3"
      >
        <AgentSettingsGrid>
          <Show when={state.type !== "acp" && props.sourceUrl}>
            {(url) => (
              <AgentSettingsCard title={t("agentSettings.cliSource")} size="compact">
                <Link
                  href={url()}
                  title={url()}
                  style={{ "text-decoration": "none" }}
                  class="group flex min-h-7 min-w-0 items-center gap-2 text-text-base transition-colors hover:text-text-strong"
                >
                  <Icon
                    name="github"
                    size="small"
                    class="shrink-0 text-text-weak transition-colors group-hover:text-text-strong"
                  />
                  <span class="truncate font-mono text-12-regular">{url().replace(/^https?:\/\//, "")}</span>
                  <Icon
                    name="arrow-right"
                    size="small"
                    class="shrink-0 text-text-weak transition-colors group-hover:text-text-strong"
                  />
                </Link>
              </AgentSettingsCard>
            )}
          </Show>
          <Show when={state.type === "acp"}>
            <AgentSettingsCard title={t("agentBackend.source")} size="compact">
              <Select
                triggerProps={{ "aria-label": t("agentBackend.source") }}
                options={sourceOptions()}
                current={sourceOptions().find((o) => o.value === (customMode() ? "custom" : state.source))}
                value={(o) => o.value}
                label={(o) => o.label}
                onSelect={(o) => o && change("source", o.value)}
                disabled={!!state.busy}
                variant="secondary"
                size="small"
                triggerVariant="settings"
                triggerStyle={{ height: "2.25rem", "justify-content": "space-between" }}
              />
            </AgentSettingsCard>
            <Show when={managedMode()}>
              <AgentSettingsCard
                title={t("agentSettings.adapter")}
                badge={pendingActivation() && active()?.type !== "acp" ? t("agentBackend.notEnabledBadge") : undefined}
                size="compact"
              >
                <div class="flex min-w-0 flex-wrap items-center gap-3">
                  <Select
                    triggerProps={{ "aria-label": t("agentBackend.version"), id: versionID }}
                    options={versionOptions()}
                    current={versionOptions().find((o) => o.value === state.version)}
                    value={(o) => o.value}
                    label={(o) => o.label}
                    onSelect={(o) => o && change("version", o.value)}
                    disabled={!!state.busy || !recipe()}
                    variant="secondary"
                    size="small"
                    triggerVariant="settings"
                    triggerStyle={{ height: "2.25rem" }}
                  />
                  <div class="flex min-w-0 flex-wrap items-center gap-2">
                    {renderAnchorPopover(
                      "update",
                      "bottom-start",
                      <Button
                        size="small"
                        style={{ height: "2.25rem" }}
                        variant="secondary"
                        disabled={!!state.busy || !recipe()}
                        onClick={() => void prepare("install", "latest")}
                      >
                        {t("agentBackend.update")}
                      </Button>,
                    )}
                    {renderAnchorPopover(
                      "version",
                      "bottom-start",
                      <Show
                        when={installed()}
                        fallback={
                          <Button
                            size="small"
                            style={{ height: "2.25rem" }}
                            variant="secondary"
                            disabled={installDisabled()}
                            onClick={() => void prepare("install")}
                          >
                            {t("agentBackend.install")}
                          </Button>
                        }
                      >
                        <Button
                          size="small"
                          style={{ height: "2.25rem" }}
                          variant="ghost"
                          disabled={!!state.busy || activeVersion() === state.version}
                          onClick={() => void prepare("remove")}
                        >
                          {t("agentBackend.remove")}
                        </Button>
                      </Show>,
                    )}
                  </div>
                </div>
                <Show when={status.latest && (!status.latest.node || !status.latest.npm)}>
                  <p class="text-12-regular text-text-danger-base" role="alert">
                    {t("agentBackend.dependencies")}: {!status.latest?.node ? "Node.js " : ""}
                    {!status.latest?.npm ? "npm " : ""}· {t("agentBackend.missing")}
                  </p>
                </Show>
              </AgentSettingsCard>
            </Show>
            <Show when={customMode()}>
              <AgentSettingsCard title={t("agentBackend.command")} badge={t("agentSettings.required")}>
                <TextField
                  label={t("agentBackend.command")}
                  hideLabel
                  value={state.command}
                  disabled={!!state.busy}
                  onChange={(value) => change("command", value)}
                  placeholder={JSON.stringify(acpCommands(props.advisor)[0] ?? ["/path/to/adapter", "--acp"])}
                  suffix={
                    <Show when={acpCommands(props.advisor).length > 0}>
                      {renderAnchorPopover(
                        "recommend",
                        "bottom-end",
                        <Button
                          size="small"
                          variant="secondary"
                          disabled={!!state.busy}
                          aria-busy={recommending()}
                          onClick={() => void recommend()}
                        >
                          <Show when={recommending()}>
                            <Icon name="refresh" size="small" class="shrink-0 animate-spin motion-reduce:animate-none" />
                          </Show>
                          {t("agentBackend.suggestedCommand")}
                        </Button>,
                      )}
                    </Show>
                  }
                />
              </AgentSettingsCard>
            </Show>
          </Show>
        </AgentSettingsGrid>
        <Show when={pendingActivation() && active()?.type !== "acp"}>
          <p class="text-12-regular text-text-warning-base" role="status">
            {t("agentBackend.notEnabled")}
          </p>
        </Show>
        <Show when={state.type === "acp" && props.advisor === "antigravity"}>
          <AntigravityAuthCard
            client={props.client}
            command={() => {
              try {
                return parseAcpCommand(state.command)
              } catch {
                return undefined
              }
            }}
            onAuthenticated={() => {
              void status.refresh()
            }}
          />
        </Show>
        <Show when={isManagedProfileAdvisor(props.advisor) ? props.advisor : undefined} keyed>
          {(advisor) => (
            <ExternalAgentProfilesCard
              advisor={advisor}
              client={props.client}
              onChanged={() => {
                void status.refresh()
              }}
            />
          )}
        </Show>
        <Show when={state.type === "acp"}>
          <AgentSettingsCard size="wide">
            <AgentSettingsGrid>
              <AgentSettingsField wide>
                <div class="flex min-w-0 flex-col gap-2">
                  <span data-slot="input-label">{t("agentBackend.model")}</span>
                  <Show when={modelSource()} keyed>
                    {(source) => (
                      <ChannelModelSelect
                        advisor={source.advisor}
                        draftModel={state.model}
                        onSelectModel={(model) => {
                          if (model !== state.model) change("model", model)
                        }}
                        settings={{
                          label: t("agentBackend.model"),
                          get disabled() {
                            return !!state.busy
                          },
                          load: (signal) => loadAdapterOptions(source, signal),
                        }}
                      />
                    )}
                  </Show>
                </div>
              </AgentSettingsField>
              <div class="flex min-w-[160px] max-w-full flex-col gap-2">
                <span data-slot="input-label">{t("agentBackend.mode")}</span>
                <Show when={modelSource()} keyed>
                  {(source) => (
                    <AcpModeSelect
                      value={state.mode}
                      label={t("agentBackend.mode")}
                      disabled={!!state.busy}
                      load={(signal) => loadAdapterOptions(source, signal)}
                      onSelect={(mode) => {
                        if (mode !== state.mode) change("mode", mode)
                      }}
                    />
                  )}
                </Show>
              </div>
              <div class="flex min-w-0 max-w-full flex-col gap-2">
                <span data-slot="input-label">{t("agentBackend.permission")}</span>
                <Select
                  triggerProps={{ "aria-label": t("agentBackend.permission") }}
                  options={permissionOptions()}
                  current={permissionOptions().find((o) => o.value === state.permission)}
                  value={(o) => o.value}
                  label={(o) => o.label}
                  onSelect={(o) => o && change("permission", o.value)}
                  disabled={!!state.busy}
                  triggerVariant="field"
                />
              </div>
            </AgentSettingsGrid>
          </AgentSettingsCard>
          <AgentToolsExposure
            advisor={props.advisor}
            client={props.client}
            selected={state.tools}
            onChange={(next) => setState({ tools: next, saved: false, confirmMessage: false })}
          />
        </Show>
        <Show when={state.type === "acp"}>
          <AgentSettingsCard size="wide">
            <AgentSettingsDetails title={t("agentBackend.advanced")}>
              <TextField
                multiline
                label={t("agentBackend.environment")}
                value={state.env}
                disabled={!!state.busy}
                onChange={(value) => change("env", value)}
              />
              <p class="text-12-regular text-text-weak">{t("agentBackend.safety")}</p>
            </AgentSettingsDetails>
            <AgentSettingsDetails title={t("agentSettings.runtimeDetails")}>
              <div class="text-12-regular break-all">
                {status.latest?.platform}/{status.latest?.arch}
                <br />
                {status.latest?.directory}
              </div>
              <Show when={recipe() && state.source === "managed"}>
                <div class="text-12-regular break-all">
                  {recipe()?.package}
                  <br />
                  <a
                    href={recipe()?.source}
                    target="_blank"
                    rel="noreferrer"
                    class="text-text-interactive-base underline"
                  >
                    {t("agentSettings.source")}
                  </a>
                </div>
                <div class="text-12-regular break-all">
                  {t("agentBackend.dependencies")}: {recipe()?.requires.join(", ")}
                  <br />
                  Node: {status.latest?.node || t("agentBackend.missing")}
                  <br />
                  npm: {status.latest?.npm || t("agentBackend.missing")}
                </div>
                <Show when={installed()}>
                  <code class="text-11-regular break-all">{JSON.stringify(installed()?.command)}</code>
                </Show>
              </Show>
            </AgentSettingsDetails>
          </AgentSettingsCard>
        </Show>
        <Show when={status.error && (!state.popoverOpen || state.activeAnchor !== "refresh")}>
          <p role="alert" class="text-12-regular text-text-danger-base">
            {status.error}
          </p>
        </Show>
        <Show when={state.type === "acp" || !props.cliSettings}>
          <div class="flex w-full flex-wrap items-center justify-end gap-2 border-t border-border-weak-base pt-3">
            {renderAnchorPopover(
              "refresh",
              "top-end",
              <Button
                size="small"
                variant="ghost"
                icon="refresh"
                disabled={!!state.busy || status.loading}
                onClick={() => {
                  setState({ upgradeNotice: "", confirmMessage: false, error: "" })
                  openAnchor("refresh")
                  void status.refresh()
                }}
              >
                {t("agentBackend.refresh")}
              </Button>,
            )}
            <Show when={state.type === "acp"}>
              {renderAnchorPopover(
                "test",
                "top-end",
                <Button
                  size="small"
                  variant="ghost"
                  icon="link"
                  disabled={!!state.busy || !status.latest || (managedMode() && !installed())}
                  onClick={() => void probe()}
                >
                  {t("agentBackend.test")}
                </Button>,
              )}
              {renderAnchorPopover(
                "message",
                "top-end",
                <Button
                  size="small"
                  variant="ghost"
                  icon="comment"
                  disabled={!!state.busy || !tested() || state.confirmMessage}
                  onClick={() => {
                    setState("confirmMessage", true)
                    openAnchor("message")
                  }}
                >
                  {t("agentBackend.messageTest")}
                </Button>,
              )}
            </Show>
            {renderAnchorPopover(
              "save",
              "top-end",
              <Button
                size="small"
                variant="secondary"
                icon="save"
                disabled={saveDisabled()}
                onClick={() => void save()}
                class="config-save-button"
                data-config-save-state={saveDisabled() ? "disabled" : "active"}
              >
                {t("agentBackend.activate")}
              </Button>,
            )}
          </div>
        </Show>
        <Show when={state.type !== "acp"}>{props.cliSettings?.()}</Show>
      </div>
    </section>
  )
}

const DEFAULT_MODE_VALUE = "__default__"

function AcpModeSelect(props: {
  value: string
  label: string
  disabled: boolean
  load: (signal: AbortSignal) => Promise<AgentBackendChannelOptionsResponse>
  onSelect: (mode: string) => void
}) {
  const { t } = useLanguage()
  const abort = new AbortController()
  onCleanup(() => abort.abort())
  const [state, setState] = createStore<{
    loading: boolean
    loaded: boolean
    modes: Array<{ id: string; name: string }>
  }>({ loading: false, loaded: false, modes: [] })

  const loadModes = async () => {
    if (state.loading || (state.loaded && state.modes.length > 0)) return
    setState("loading", true)
    try {
      const data = await props.load(abort.signal)
      if (abort.signal.aborted) return
      setState({ modes: data?.modes ?? [], loaded: true })
    } catch {
      if (!abort.signal.aborted) setState("loaded", false)
    } finally {
      if (!abort.signal.aborted) setState("loading", false)
    }
  }

  const options = createMemo(() => {
    const items: Array<{ id: string; name: string }> = [
      { id: DEFAULT_MODE_VALUE, name: state.loading ? t("common.loading") : t("agentBackend.modeDefault") },
      ...state.modes,
    ]
    const current = props.value.trim()
    if (current && !items.some((item) => item.id === current)) {
      items.push({ id: current, name: current })
    }
    return items
  })

  const currentOption = createMemo(() => {
    const current = props.value.trim()
    return (current ? options().find((item) => item.id === current) : undefined) ?? options()[0]
  })

  return (
    <Select
      triggerProps={{ "aria-label": props.label }}
      options={options()}
      current={currentOption()}
      value={(o) => o.id}
      label={(o) => (o.id === DEFAULT_MODE_VALUE && !state.loading ? t("common.default") : o.name)}
      onOpenChange={(open) => {
        if (open) void loadModes()
      }}
      onSelect={(o) => o && props.onSelect(o.id === DEFAULT_MODE_VALUE ? "" : o.id)}
      disabled={props.disabled}
      triggerVariant="field"
    />
  )
}

export function RemoteAgentBackendSettings() {
  const { t } = useLanguage()
  const sdk = useGlobalSDK()
  const server = useServer()
  const advisorOptions = (
    [
      "claude",
      "codex",
      "pi",
      "grok",
      "dsh",
      "cline",
      "droid",
      "qoder",
      "antigravity",
      "devin",
      "kiro",
      "vibe",
      "codebuddy",
      "copilot",
    ] satisfies AdvisorID[]
  ).map((id) => ({
    value: id,
    label:
      id === "kiro"
        ? "Kiro"
        : id === "vibe"
          ? "Mistral Vibe"
          : id === "codebuddy"
            ? "CodeBuddy Code"
            : id === "copilot"
              ? "GitHub Copilot"
              : id,
  }))
  const [state, setState] = createStore({
    advisor: "claude" as AdvisorID,
    config: {} as Config,
    error: "",
    loaded: false,
  })
  const client = () => sdk.forDomain(mainDomain).client
  createEffect(() => {
    const current = client()
    const abort = new AbortController()
    setState({ loaded: false, error: "" })
    onCleanup(() => abort.abort())
    void current.global.config
      .get({ throwOnError: true, signal: abort.signal })
      .then((result) => {
        if (!abort.signal.aborted) setState({ config: result.data, loaded: true })
      })
      .catch((error) => {
        if (!abort.signal.aborted) setState("error", String(error))
      })
  })
  return (
    <div class="max-w-3xl mx-auto p-6 flex flex-col gap-4">
      <h1 class="text-20-medium">{t("agentBackend.title")}</h1>
      <p>{server.current?.displayName}</p>
      <Select
        triggerProps={{ "aria-label": t("agentBackend.advisor") }}
        options={advisorOptions}
        current={advisorOptions.find((o) => o.value === state.advisor)}
        value={(o) => o.value}
        label={(o) => o.label}
        onSelect={(o) => o && setState("advisor", o.value as AdvisorID)}
        variant="secondary"
        size="small"
        triggerVariant="settings"
      />
      <Show when={state.error}>
        <p role="alert">{state.error}</p>
      </Show>
      <Show when={state.loaded}>
        <AgentBackendSettings
          advisor={state.advisor}
          config={state.config}
          client={client()}
          remote
          onSave={async (patch) => {
            const result = await client().global.config.update({ config: patch }, { throwOnError: true })
            setState("config", result.data)
          }}
        />
      </Show>
    </div>
  )
}
