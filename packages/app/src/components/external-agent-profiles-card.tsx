import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { Select } from "@opencode-ai/ui/select"
import { TextField } from "@opencode-ai/ui/text-field"
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { AgentSettingsCard, AgentSettingsField, AgentSettingsGrid } from "./agent-settings-layout"
import { getRawOpencodeClient, type AntigravityAuthStatus } from "./antigravity-auth-card"
import { invalidateAgentProfilesSummary } from "@/context/channel-options-cache"

export const MANAGED_PROFILE_ADVISORS = ["codex", "claude", "grok", "qoder", "cline", "pi", "dsh", "vibe", "codebuddy"] as const
export type ManagedProfileAdvisor = (typeof MANAGED_PROFILE_ADVISORS)[number]
export type MultiAccountAdvisor = "antigravity" | ManagedProfileAdvisor

export type AgentProfileAuthMethod = "oauth" | "device-auth" | "setup-token" | "api-key" | "terminal"

type AgentProfileCapabilities = {
  label: string
  methods: AgentProfileAuthMethod[]
  homeEnv: string
  hostFolder: string
  isolation: "directory" | "env"
  apiKeyLabel: string | null
  baseUrl: boolean
}

export type AgentProfilePublic = {
  id: string
  displayName: string
  authMethod: AgentProfileAuthMethod
  isolated: boolean
  hasApiKey: boolean
  hasOAuthToken: boolean
  hasToken: boolean
  accountEmail?: string
  baseUrl: string
  configDir: string
  createdAt: number
  terminalCommand?: string
}

export type AgentProfilesStatus = {
  advisor: ManagedProfileAdvisor
  capabilities: AgentProfileCapabilities
  defaultProfileID: string
  profiles: AgentProfilePublic[]
  activeProfileID: string | null
  phase: "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled"
  flowID: string | null
  interaction: "browser" | "device" | null
  authorizationUrl: string | null
  userCode: string | null
  expiresAt: number | null
  message: string | null
}

export type ProfileSummaryItem = {
  id: string
  displayName: string
  isolated: boolean
  ready: boolean
  accountEmail?: string
}

export type ProfileSummaryList = {
  defaultProfileID: string
  profiles: ProfileSummaryItem[]
}

export const MULTI_ACCOUNT_ADVISORS = new Set<string>(["antigravity", ...MANAGED_PROFILE_ADVISORS])

export function isMultiAccountAdvisor(advisor: string): advisor is MultiAccountAdvisor {
  return MULTI_ACCOUNT_ADVISORS.has(advisor)
}

export function isManagedProfileAdvisor(advisor: string): advisor is ManagedProfileAdvisor {
  return (MANAGED_PROFILE_ADVISORS as readonly string[]).includes(advisor)
}

type GenericRawClient = {
  get: <T = unknown>(opts: { url: string }) => Promise<{ data?: T; error?: unknown }>
  post: <T = unknown>(opts: {
    url: string
    body?: unknown
    headers?: Record<string, string>
  }) => Promise<{ data?: T; error?: unknown }>
  put: <T = unknown>(opts: {
    url: string
    body?: unknown
    headers?: Record<string, string>
  }) => Promise<{ data?: T; error?: unknown }>
}

function rawHttp(client: OpencodeClient): GenericRawClient {
  return getRawOpencodeClient(client) as unknown as GenericRawClient
}

/** Unified lightweight profile list fetcher for composer account pickers and home quota grid. */
export async function fetchAgentProfilesSummary(
  client: OpencodeClient,
  advisor: string,
): Promise<ProfileSummaryList | undefined> {
  if (!isMultiAccountAdvisor(advisor)) return undefined
  const http = rawHttp(client)
  if (advisor === "antigravity") {
    const res = await http.get<AntigravityAuthStatus>({ url: "/agent-backend/antigravity/auth" })
    if (!res.data) return undefined
    return {
      defaultProfileID: res.data.defaultProfileID,
      profiles: res.data.profiles.map((p) => ({
        id: p.id,
        displayName: p.displayName,
        isolated: p.isolated,
        ready: p.hasToken || p.hasApiKey,
        ...(p.accountEmail ? { accountEmail: p.accountEmail } : {}),
      })),
    }
  }
  const res = await http.post<AgentProfilesStatus>({
    url: "/agent-backend/profiles/status",
    headers: { "Content-Type": "application/json" },
    body: { advisor },
  })
  if (!res.data) return undefined
  return {
    defaultProfileID: res.data.defaultProfileID,
    profiles: res.data.profiles.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      isolated: p.isolated,
      ready: p.hasToken || p.hasApiKey || p.hasOAuthToken,
      ...(p.accountEmail ? { accountEmail: p.accountEmail } : {}),
    })),
  }
}

type MethodOption = {
  value: AgentProfileAuthMethod
  label: string
}

const profileIdentityFallback: Record<
  ManagedProfileAdvisor,
  Pick<AgentProfileCapabilities, "label" | "homeEnv" | "hostFolder">
> = {
  codex: { label: "Codex", homeEnv: "CODEX_HOME", hostFolder: "~/.codex" },
  claude: { label: "Claude", homeEnv: "CLAUDE_CONFIG_DIR", hostFolder: "~/.claude" },
  grok: { label: "Grok", homeEnv: "GROK_HOME", hostFolder: "~/.grok" },
  qoder: { label: "Qoder", homeEnv: "QODER_CONFIG_DIR", hostFolder: "~/.qoder" },
  cline: { label: "Cline", homeEnv: "CLINE_DIR", hostFolder: "~/.cline" },
  pi: { label: "Pi", homeEnv: "PI_CODING_AGENT_DIR", hostFolder: "~/.pi/agent" },
  dsh: { label: "DeepSeek Harness", homeEnv: "DSH_HOME", hostFolder: "~/.dsh" },
  vibe: { label: "Mistral Vibe", homeEnv: "VIBE_HOME", hostFolder: "~/.vibe" },
  codebuddy: { label: "CodeBuddy Code", homeEnv: "CODEBUDDY_CONFIG_DIR", hostFolder: "~/.codebuddy" },
}

// Preserve the existing Codex and Claude field copy without special-casing their capabilities.
const legacyApiKeyCopy: Record<string, { label: string; placeholder: string; baseUrl: string }> = {
  "OpenAI API key": { label: "OpenAI API Key", placeholder: "sk-...", baseUrl: "https://api.openai.com/v1" },
  "Anthropic API key": {
    label: "Anthropic API Key",
    placeholder: "sk-ant-api03-...",
    baseUrl: "https://api.anthropic.com",
  },
}

export function ExternalAgentProfilesCard(props: {
  advisor: ManagedProfileAdvisor
  client: OpencodeClient
  onChanged?: () => void
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const isZh = () => language.locale().startsWith("zh")

  const [state, setState] = createStore({
    loading: true,
    busy: false,
    saving: false,
    error: "",
    status: undefined as AgentProfilesStatus | undefined,
    selectedID: "",
    displayName: "",
    authMethod: undefined as AgentProfileAuthMethod | undefined,
    isolated: false,
    baseUrl: "",
    apiKeyInput: "",
    oauthTokenInput: "",
    adding: false,
    newProfileName: "",
    copied: "",
  })
  const [dirty, setDirty] = createSignal(false)

  const capabilities = () => state.status?.capabilities
  const identity = () => capabilities() ?? profileIdentityFallback[props.advisor]
  const brand = () => identity().label
  const hostEnvName = () => identity().homeEnv
  const hostDefaultDir = () => identity().hostFolder
  const envIsolation = () => capabilities()?.isolation === "env"
  const apiKeyCopy = () => {
    const label = capabilities()?.apiKeyLabel
    return label && Object.hasOwn(legacyApiKeyCopy, label) ? legacyApiKeyCopy[label] : undefined
  }
  const apiKeyLabel = () => apiKeyCopy()?.label ?? capabilities()?.apiKeyLabel ?? (isZh() ? "API 密钥" : "API key")
  const methodOptions = createMemo((): MethodOption[] => {
    const oauthLabel = brand() === "Codex" ? "ChatGPT" : brand()
    const labels: Record<AgentProfileAuthMethod, string> = {
      oauth: isZh() ? `${oauthLabel} 浏览器登录 (OAuth)` : `${oauthLabel} Browser OAuth`,
      "device-auth": isZh() ? "设备码登录 (Device Code)" : "Device Code (Remote)",
      "setup-token": isZh() ? "Setup Token (长期令牌)" : "Setup Token (Long-lived)",
      "api-key": apiKeyLabel(),
      terminal: isZh() ? "在终端登录" : "Sign in from a terminal",
    }
    return (capabilities()?.methods ?? []).map((value) => ({ value, label: labels[value] }))
  })

  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let lastPhase: AgentProfilesStatus["phase"] | undefined
  let requestSeq = 0
  let alive = true

  const http = () => rawHttp(props.client)

  const extractError = (error: unknown) => {
    if (!error) return isZh() ? "请求失败" : "Request failed"
    if (typeof error === "string") return error
    if (typeof error === "object" && error !== null) {
      const record = error as { message?: unknown; error?: { message?: unknown } }
      if (typeof record.message === "string") return record.message
      if (typeof record.error?.message === "string") return record.error.message
    }
    return String(error)
  }

  const selectedProfile = createMemo(() => {
    const profiles = state.status?.profiles ?? []
    return (
      profiles.find((p) => p.id === state.selectedID) ??
      profiles.find((p) => p.id === state.status?.defaultProfileID) ??
      profiles[0]
    )
  })

  const syncDraftFromProfile = (profile: AgentProfilePublic | undefined) => {
    if (!profile) return
    setState({
      selectedID: profile.id,
      displayName: profile.displayName,
      authMethod: profile.authMethod,
      isolated: profile.isolated,
      baseUrl: profile.baseUrl,
      apiKeyInput: "",
      oauthTokenInput: "",
    })
    setDirty(false)
  }

  const applyStatus = (next: AgentProfilesStatus, forceSelectID?: string) => {
    const prevPhase = lastPhase
    lastPhase = next.phase
    setState("status", next)
    setState("loading", false)
    setState("error", "")

    const targetID = forceSelectID ?? state.selectedID
    const exists = next.profiles.some((p) => p.id === targetID)
    const nextSelected = exists ? targetID : next.defaultProfileID
    if (forceSelectID || !exists || !dirty()) {
      syncDraftFromProfile(next.profiles.find((p) => p.id === nextSelected) ?? next.profiles[0])
    }

    if (prevPhase !== "succeeded" && next.phase === "succeeded") {
      invalidateAgentProfilesSummary(undefined, props.advisor)
      props.onChanged?.()
    }
    schedulePoll(next.phase)
  }

  const schedulePoll = (phase: AgentProfilesStatus["phase"] | undefined) => {
    clearTimeout(pollTimer)
    if (!alive) return
    if (phase === "starting" || phase === "waiting" || phase === "verifying") {
      pollTimer = setTimeout(() => {
        void loadStatus(true)
      }, 1500)
    }
  }

  const loadStatus = async (silent = false) => {
    const advisor = props.advisor
    const seq = ++requestSeq
    if (!silent) setState("loading", true)
    try {
      const res = await http().post<AgentProfilesStatus>({
        url: "/agent-backend/profiles/status",
        headers: { "Content-Type": "application/json" },
        body: { advisor },
      })
      if (!alive || seq !== requestSeq || props.advisor !== advisor) return
      if (res.error) throw res.error
      if (res.data) applyStatus(res.data)
    } catch (err) {
      if (!alive || seq !== requestSeq) return
      setState("loading", false)
      if (!silent) setState("error", extractError(err))
    }
  }

  createEffect(() => {
    const _advisor = props.advisor
    clearTimeout(pollTimer)
    lastPhase = undefined
    setState({
      loading: true,
      error: "",
      status: undefined,
      selectedID: "",
      adding: false,
      newProfileName: "",
    })
    void loadStatus(false)
  })

  onCleanup(() => {
    alive = false
    clearTimeout(pollTimer)
  })

  const selectProfile = (profile: AgentProfilePublic) => {
    setState("error", "")
    syncDraftFromProfile(profile)
  }

  const createProfile = async () => {
    const name = state.newProfileName.trim()
    const authMethod = capabilities()?.methods[0]
    if (!name || !authMethod) return
    setState("busy", true)
    setState("error", "")
    try {
      const res = await http().post<AgentProfilesStatus>({
        url: "/agent-backend/profiles/create",
        headers: { "Content-Type": "application/json" },
        body: {
          advisor: props.advisor,
          displayName: name,
          authMethod,
          isolated: true,
        },
      })
      if (res.error) throw res.error
      if (res.data) {
        const created = res.data.profiles[res.data.profiles.length - 1]
        setState({ adding: false, newProfileName: "" })
        invalidateAgentProfilesSummary(undefined, props.advisor)
        applyStatus(res.data, created?.id)
        props.onChanged?.()
      }
    } catch (err) {
      setState("error", extractError(err))
    } finally {
      setState("busy", false)
    }
  }

  const saveCurrentProfile = async (extra?: {
    setDefault?: boolean
    clearApiKey?: boolean
    clearOAuthToken?: boolean
    isolatedOverride?: boolean
  }) => {
    const profile = selectedProfile()
    if (!profile) return undefined
    setState("saving", true)
    setState("error", "")
    try {
      const res = await http().put<AgentProfilesStatus>({
        url: "/agent-backend/profiles/update",
        headers: { "Content-Type": "application/json" },
        body: {
          advisor: props.advisor,
          profileID: profile.id,
          displayName: state.displayName.trim() || profile.displayName,
          authMethod: state.authMethod ?? profile.authMethod,
          isolated: extra?.isolatedOverride ?? state.isolated,
          ...(capabilities()?.baseUrl ? { baseUrl: state.baseUrl.trim() } : {}),
          ...(state.apiKeyInput.trim() ? { apiKey: state.apiKeyInput.trim() } : {}),
          ...(extra?.clearApiKey ? { clearApiKey: true } : {}),
          ...(state.oauthTokenInput.trim() ? { oauthToken: state.oauthTokenInput.trim() } : {}),
          ...(extra?.clearOAuthToken ? { clearOAuthToken: true } : {}),
          ...(extra?.setDefault ? { setDefault: true } : {}),
        },
      })
      if (res.error) throw res.error
      if (res.data) {
        setState({ apiKeyInput: "", oauthTokenInput: "" })
        setDirty(false)
        invalidateAgentProfilesSummary(undefined, props.advisor)
        applyStatus(res.data, profile.id)
        props.onChanged?.()
        return res.data
      }
    } catch (err) {
      setState("error", extractError(err))
    } finally {
      setState("saving", false)
    }
    return undefined
  }

  const startSignIn = async (options?: { verifyOnly?: boolean }) => {
    const profile = selectedProfile()
    if (!profile) return
    setState("busy", true)
    setState("error", "")
    try {
      if (dirty() || state.apiKeyInput.trim() || state.oauthTokenInput.trim()) {
        const saved = await saveCurrentProfile()
        if (!saved) return
      }
      const res = await http().post<AgentProfilesStatus>({
        url: "/agent-backend/profiles/auth/start",
        headers: { "Content-Type": "application/json" },
        body: {
          advisor: props.advisor,
          profileID: profile.id,
          verifyOnly: options?.verifyOnly,
        },
      })
      if (res.error) throw res.error
      if (res.data) applyStatus(res.data, profile.id)
    } catch (err) {
      setState("error", extractError(err))
    } finally {
      setState("busy", false)
    }
  }

  const cancelSignIn = async () => {
    setState("busy", true)
    try {
      const res = await http().post<AgentProfilesStatus>({
        url: "/agent-backend/profiles/auth/cancel",
        headers: { "Content-Type": "application/json" },
        body: {
          advisor: props.advisor,
          flowID: state.status?.flowID ?? undefined,
        },
      })
      if (res.error) throw res.error
      if (res.data) applyStatus(res.data)
    } catch (err) {
      setState("error", extractError(err))
    } finally {
      setState("busy", false)
    }
  }

  const logoutCurrent = async () => {
    const profile = selectedProfile()
    if (!profile) return
    setState("busy", true)
    setState("error", "")
    try {
      const res = await http().post<AgentProfilesStatus>({
        url: "/agent-backend/profiles/auth/logout",
        headers: { "Content-Type": "application/json" },
        body: {
          advisor: props.advisor,
          profileID: profile.id,
        },
      })
      if (res.error) throw res.error
      if (res.data) {
        invalidateAgentProfilesSummary(undefined, props.advisor)
        applyStatus(res.data, profile.id)
        props.onChanged?.()
      }
    } catch (err) {
      setState("error", extractError(err))
    } finally {
      setState("busy", false)
    }
  }

  const deleteCurrent = async () => {
    const profile = selectedProfile()
    if (!profile) return
    setState("busy", true)
    setState("error", "")
    try {
      const res = await http().post<AgentProfilesStatus>({
        url: "/agent-backend/profiles/delete",
        headers: { "Content-Type": "application/json" },
        body: {
          advisor: props.advisor,
          profileID: profile.id,
        },
      })
      if (res.error) throw res.error
      if (res.data) {
        invalidateAgentProfilesSummary(undefined, props.advisor)
        applyStatus(res.data, res.data.defaultProfileID)
        props.onChanged?.()
      }
    } catch (err) {
      setState("error", extractError(err))
    } finally {
      setState("busy", false)
    }
  }

  const copyText = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value)
    setState("copied", key)
    setTimeout(() => {
      if (state.copied === key) setState("copied", "")
    }, 1500)
  }

  const openUrl = (url: string) => {
    if (platform.openLink) platform.openLink(url)
    else window.open(url, "_blank", "noopener,noreferrer")
  }

  const isFlowForSelected = () =>
    Boolean(state.status?.activeProfileID && state.status.activeProfileID === selectedProfile()?.id)
  const flowPhase = () => (isFlowForSelected() ? state.status?.phase : "idle")
  const inProgress = () =>
    flowPhase() === "starting" || flowPhase() === "waiting" || flowPhase() === "verifying"
  const isReady = () => {
    const p = selectedProfile()
    if (!p) return false
    return p.hasToken || p.hasApiKey || p.hasOAuthToken
  }
  const isDefault = () => selectedProfile()?.id === state.status?.defaultProfileID
  const canDelete = () => (state.status?.profiles.length ?? 0) > 1

  const cliCmd = () => props.advisor
  const usesTerminalLogin = () => state.authMethod === "terminal"
  const usesInteractiveLogin = () => state.authMethod === "oauth" || state.authMethod === "device-auth"

  return (
    <AgentSettingsCard title={isZh() ? `${brand()} 多账号 Profile 管理` : `${brand()} Multi-Account Profiles`}>
      <div class="flex flex-col gap-3">
        <Show
          when={!state.loading || state.status}
          fallback={
            <div class="text-12-regular text-text-weak">
              {isZh() ? "正在读取账号列表..." : "Loading profiles..."}
            </div>
          }
        >
          {/* Top Profile Pill Switcher */}
          <div class="flex flex-wrap items-center gap-1.5">
            <For each={state.status?.profiles ?? []}>
              {(profile) => {
                const active = () => profile.id === selectedProfile()?.id
                const ready = () => profile.hasToken || profile.hasApiKey || profile.hasOAuthToken
                const def = () => profile.id === state.status?.defaultProfileID
                return (
                  <button
                    type="button"
                    data-profile-pill={`${props.advisor}:${profile.id}`}
                    onClick={() => selectProfile(profile)}
                    class="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-12-medium transition-colors"
                    classList={{
                      "border-border-info-base bg-surface-info-base/25 text-text-strong": active(),
                      "border-border-weak-base bg-surface-raised-base text-text-weak hover:text-text-base": !active(),
                    }}
                  >
                    <span
                      class="size-1.5 rounded-full shrink-0"
                      classList={{
                        "bg-icon-success-base": ready(),
                        "bg-icon-warning-base": !ready(),
                      }}
                    />
                    <span>{profile.displayName}</span>
                    <Show when={profile.accountEmail}>
                      {(email) => <span class="text-11-regular font-mono opacity-75">{email()}</span>}
                    </Show>
                    <span class="rounded bg-surface-secondary/80 px-1.5 py-0.25 text-10-medium opacity-85">
                      {profile.isolated
                        ? ready()
                          ? isZh()
                            ? "独立 · 已登录"
                            : "Isolated"
                          : isZh()
                            ? "独立 · 未登录"
                            : "Isolated · Sign in"
                        : isZh()
                          ? `本机 ${cliCmd()}`
                          : `Local ${cliCmd()}`}
                    </span>
                    <Show when={def()}>
                      <span class="text-11-regular opacity-75">({isZh() ? "默认" : "default"})</span>
                    </Show>
                  </button>
                )
              }}
            </For>

            <Show
              when={state.adding}
              fallback={
                <Button
                  type="button"
                  size="small"
                  variant="ghost"
                  icon="plus"
                  disabled={!methodOptions().length || inProgress() || state.busy || state.saving}
                  data-action={`add-${props.advisor}-profile`}
                  onClick={() => setState({ adding: true, newProfileName: "" })}
                >
                  {isZh() ? "添加账号" : "Add account"}
                </Button>
              }
            >
              <div class="flex items-center gap-1.5">
                <TextField
                  value={state.newProfileName}
                  placeholder={isZh() ? "账号名称（如 工作号）" : "Account name (e.g. Work)"}
                  disabled={state.saving || state.busy}
                  onChange={(value) => setState("newProfileName", value)}
                  onKeyDown={(e: KeyboardEvent) => {
                    if (e.key === "Enter" && state.newProfileName.trim()) {
                      e.preventDefault()
                      void createProfile()
                    } else if (e.key === "Escape") {
                      setState({ adding: false, newProfileName: "" })
                    }
                  }}
                />
                <Button
                  type="button"
                  size="small"
                  variant="primary"
                  disabled={state.busy || state.saving || !state.newProfileName.trim()}
                  onClick={() => void createProfile()}
                >
                  {isZh() ? "创建" : "Create"}
                </Button>
                <Button
                  type="button"
                  size="small"
                  variant="ghost"
                  disabled={state.busy || state.saving}
                  onClick={() => setState({ adding: false, newProfileName: "" })}
                >
                  {isZh() ? "取消" : "Cancel"}
                </Button>
              </div>
            </Show>
          </div>

          {/* Availability & Mode Status Banner */}
          <Show when={selectedProfile()}>
            {(profile) => (
              <>
                <div
                  class="flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-12-regular"
                  classList={{
                    "border-border-success-base/60 bg-surface-success-base/10": isReady(),
                    "border-border-warning-base/60 bg-surface-warning-base/10": !isReady() && !state.isolated,
                    "border-border-weak-base bg-surface-base/60": !isReady() && state.isolated,
                  }}
                >
                  <Icon
                    name={isReady() ? "circle-check" : "circle-ban-sign"}
                    size="small"
                    class="mt-0.5 shrink-0"
                    classList={{
                      "text-icon-success-base": isReady(),
                      "text-icon-warning-base": !isReady() && !state.isolated,
                      "text-icon-weak": !isReady() && state.isolated,
                    }}
                  />
                  <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div class="flex flex-wrap items-center gap-1.5 text-12-medium text-text-strong">
                      <span>
                        {!state.isolated
                          ? isReady()
                            ? isZh()
                              ? `已就绪 · 直接复用本机 ${cliCmd()} 账号`
                              : `Ready · Using local ${cliCmd()} account`
                            : isZh()
                              ? `未检测到本机 ${cliCmd()} 登录凭据`
                              : `Local ${cliCmd()} sign-in not detected`
                          : isReady()
                            ? isZh()
                              ? "已登录 · 独立隔离账号"
                              : "Signed in · Isolated account"
                            : isZh()
                              ? "待登录 · 独立隔离账号"
                              : "Sign-in required · Isolated account"}
                      </span>
                      <Show when={profile().accountEmail}>
                        {(email) => (
                          <span class="rounded bg-surface-secondary/80 px-1.5 py-0.5 font-mono text-11-regular text-text-base">
                            {email()}
                          </span>
                        )}
                      </Show>
                    </div>
                    <div class="text-11-regular text-text-weak break-all">
                      {!state.isolated
                        ? isReady()
                          ? isZh()
                            ? `已检测到本机 ${hostDefaultDir()} 登录凭据，无需再次登录，新建会话选择 ${brand()} 即可直接使用。`
                            : `Local ${hostDefaultDir()} credentials detected. Ready to use in ${brand()} sessions without signing in again.`
                           : usesTerminalLogin() || envIsolation()
                             ? isZh()
                               ? `此账号使用本机 ${hostDefaultDir()} 目录，但尚未检测到凭据。`
                               : `This profile uses the local ${hostDefaultDir()} directory, but no credentials were detected.`
                             : isZh()
                               ? `当前配置为复用本机 ${cliCmd()}，但未检测到凭据（${profile().configDir}）。请在终端登录或点击下方按钮登录。`
                               : `Configured to reuse local ${cliCmd()}, but no credentials were detected in ${profile().configDir}.`
                        : envIsolation()
                          ? isZh()
                            ? `独立账号仍使用本机 ${hostDefaultDir()} 目录，但不会继承本机 API 密钥，而是使用此账号单独保存的密钥。`
                            : `Isolated profiles still use the local ${hostDefaultDir()} directory, but use their own stored API key instead of inheriting the host key.`
                          : isReady()
                            ? isZh()
                              ? `此账号凭据独立隔离存储（${hostEnvName()}），与本机 ${cliCmd()} 及其他账号互不干扰，可在新建会话时自由切换。`
                              : `Credentials are stored in an isolated ${hostEnvName()} directory, separate from local ${cliCmd()} and other accounts.`
                            : isZh()
                              ? `独立隔离账号不会读取本机 ${cliCmd()} 登录态，请先完成登录以绑定第二个账号。`
                              : `Isolated accounts do not share local ${cliCmd()} login. Sign in below to link another account.`}
                    </div>
                  </div>
                </div>

                {/* Account Name + Credential Mode + Sign-in Method (matching Antigravity 1:1) */}
                <AgentSettingsGrid>
                  <AgentSettingsField>
                    <TextField
                      label={isZh() ? "账号名称" : "Account name"}
                      value={state.displayName}
                      placeholder={isZh() ? "如：个人号 / 工作号" : "e.g. Personal / Work"}
                      disabled={inProgress() || state.busy}
                      onChange={(value) => {
                        setState("displayName", value)
                        setDirty(true)
                      }}
                    />
                  </AgentSettingsField>

                  <AgentSettingsField>
                    <div class="flex min-w-0 max-w-full flex-col gap-2">
                      <span data-slot="input-label">{isZh() ? "凭据模式" : "Credential mode"}</span>
                      <div
                        data-config-surface="control"
                        class="inline-flex h-10 items-center rounded-xl border border-border-weak-base p-1"
                      >
                        <button
                          type="button"
                          disabled={inProgress() || state.busy || state.saving}
                          onClick={() => {
                            if (!state.isolated) return
                            setState("isolated", false)
                            void saveCurrentProfile({ isolatedOverride: false })
                          }}
                          class="inline-flex h-full items-center rounded-lg px-3 text-13-medium transition-colors"
                          classList={{
                            "bg-surface-raised-base text-text-strong shadow-xs": !state.isolated,
                            "text-text-weak hover:text-text-base": state.isolated,
                          }}
                        >
                          {isZh() ? `复用本机 ${cliCmd()}` : `Local ${cliCmd()}`}
                        </button>
                        <button
                          type="button"
                          disabled={inProgress() || state.busy || state.saving}
                          onClick={() => {
                            if (state.isolated) return
                            setState("isolated", true)
                            void saveCurrentProfile({ isolatedOverride: true })
                          }}
                          class="inline-flex h-full items-center rounded-lg px-3 text-13-medium transition-colors"
                          classList={{
                            "bg-surface-raised-base text-text-strong shadow-xs": state.isolated,
                            "text-text-weak hover:text-text-base": !state.isolated,
                          }}
                        >
                          {isZh() ? "独立隔离账号" : "Isolated profile"}
                        </button>
                      </div>
                    </div>
                  </AgentSettingsField>

                  <Show when={state.isolated}>
                    <AgentSettingsField>
                      <div class="flex min-w-0 max-w-full flex-col gap-2">
                        <span data-slot="input-label">{isZh() ? "登录方式" : "Sign-in method"}</span>
                        <Select<MethodOption>
                          triggerVariant="field"
                          triggerProps={{ "aria-label": isZh() ? "登录方式" : "Sign-in method" }}
                          options={methodOptions()}
                          current={methodOptions().find((m) => m.value === state.authMethod) ?? methodOptions()[0]}
                          value={(item) => item.value}
                          label={(item) => item.label}
                          disabled={inProgress() || state.busy}
                          onSelect={(item) => {
                            if (!item) return
                            setState("authMethod", item.value)
                            setDirty(true)
                          }}
                        />
                      </div>
                    </AgentSettingsField>
                  </Show>
                </AgentSettingsGrid>

                {/* API Key input */}
                <Show when={state.isolated && state.authMethod === "api-key"}>
                  <AgentSettingsGrid>
                    <AgentSettingsField>
                      <div class="flex flex-col gap-2">
                        <span data-slot="input-label">{apiKeyLabel()}</span>
                        <div class="flex items-center gap-2">
                          <TextField
                            type="password"
                            value={state.apiKeyInput}
                             placeholder={profile().hasApiKey ? "••••••••••••" : (apiKeyCopy()?.placeholder ?? apiKeyLabel())}
                            disabled={inProgress() || state.busy}
                            onChange={(value) => {
                              setState("apiKeyInput", value)
                              setDirty(true)
                            }}
                          />
                          <Show when={profile().hasApiKey}>
                            <Button
                              type="button"
                              size="small"
                              variant="ghost"
                              disabled={inProgress() || state.busy || state.saving}
                              onClick={() => void saveCurrentProfile({ clearApiKey: true })}
                            >
                              {isZh() ? "清除密钥" : "Clear key"}
                            </Button>
                          </Show>
                        </div>
                        <span class="text-11-regular text-text-weak">
                          {profile().hasApiKey
                            ? isZh()
                              ? "已安全保存；输入新值可覆盖"
                              : "Saved securely; enter a new value to replace"
                            : isZh()
                              ? "密钥按账号独立保存，不受宿主环境变量干扰"
                              : "Stored per-account and isolated from ambient env vars"}
                        </span>
                      </div>
                    </AgentSettingsField>
                     <Show when={capabilities()?.baseUrl}>
                       <AgentSettingsField>
                         <TextField
                           label={isZh() ? "自定义 Base URL（可选）" : "Custom Base URL (optional)"}
                           value={state.baseUrl}
                           placeholder={apiKeyCopy()?.baseUrl ?? "https://api.example.com"}
                           disabled={inProgress() || state.busy}
                           onChange={(value) => {
                             setState("baseUrl", value)
                             setDirty(true)
                           }}
                         />
                       </AgentSettingsField>
                     </Show>
                  </AgentSettingsGrid>
                </Show>

                {/* Claude Setup Token input */}
                 <Show when={state.isolated && state.authMethod === "setup-token"}>
                  <div class="flex flex-col gap-2">
                    <span data-slot="input-label">Claude Setup Token (CLAUDE_CODE_OAUTH_TOKEN)</span>
                    <div class="flex items-center gap-2">
                      <TextField
                        type="password"
                        value={state.oauthTokenInput}
                        placeholder={profile().hasOAuthToken ? "••••••••••••" : "sk-ant-oat01-..."}
                        disabled={inProgress() || state.busy}
                        onChange={(value) => {
                          setState("oauthTokenInput", value)
                          setDirty(true)
                        }}
                      />
                      <Show when={profile().hasOAuthToken}>
                        <Button
                          type="button"
                          size="small"
                          variant="ghost"
                          disabled={inProgress() || state.busy || state.saving}
                          onClick={() => void saveCurrentProfile({ clearOAuthToken: true })}
                        >
                          {isZh() ? "清除令牌" : "Clear token"}
                        </Button>
                      </Show>
                    </div>
                    <span class="text-11-regular text-text-weak">
                      {isZh()
                        ? "在终端运行 `claude setup-token` 获取长期 OAuth 令牌并粘贴到此处"
                        : "Run `claude setup-token` in a terminal and paste the long-lived OAuth token here"}
                    </span>
                  </div>
                </Show>

                 <Show when={usesTerminalLogin() && profile().terminalCommand}>
                   {(command) => (
                     <div class="flex min-w-0 flex-col gap-2">
                       <p class="text-12-regular text-text-weak">
                         {isZh()
                           ? "在终端运行以下命令，完成登录后点击「检查登录状态」。"
                           : "Run this command in a terminal, then select Check sign-in when you’re done."}
                       </p>
                       <div class="flex min-w-0 items-center gap-2 rounded-md border border-border-weak-base bg-surface-raised-base px-3 py-2">
                         <code class="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-12-regular text-text-strong">
                           {command()}
                         </code>
                         <Button
                           type="button"
                           size="small"
                           variant="ghost"
                           onClick={() => copyText("terminal", command())}
                         >
                           {state.copied === "terminal" ? (isZh() ? "已复制" : "Copied") : isZh() ? "复制" : "Copy"}
                         </Button>
                       </div>
                     </div>
                   )}
                 </Show>

                 {/* Active Login Progress Box */}
                <Show when={isFlowForSelected() && (inProgress() || state.status?.message)}>
                  <div class="flex flex-col gap-2.5 rounded-md border border-border-info-base bg-surface-info-base/20 p-3 text-12-regular">
                    <Show when={state.status?.message}>
                      <div
                        classList={{
                          "text-text-strong": flowPhase() !== "failed",
                          "text-text-danger-base": flowPhase() === "failed",
                        }}
                      >
                        {state.status?.message}
                      </div>
                    </Show>
                     <Show when={!usesTerminalLogin() && state.status?.userCode}>
                      {(code) => (
                        <div class="flex items-center gap-2">
                          <span class="text-text-weak">{isZh() ? "设备验证码：" : "Device code:"}</span>
                          <code class="rounded bg-surface-raised-base px-2 py-0.5 text-14-medium text-text-strong tracking-wider">
                            {code()}
                          </code>
                          <Button type="button" size="small" variant="ghost" onClick={() => copyText("code", code())}>
                            {state.copied === "code" ? (isZh() ? "已复制" : "Copied") : isZh() ? "复制" : "Copy"}
                          </Button>
                        </div>
                      )}
                    </Show>
                     <Show when={!usesTerminalLogin() && state.status?.authorizationUrl}>
                      {(url) => (
                        <div class="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="small"
                            variant="primary"
                            icon="square-arrow-top-right"
                            onClick={() => openUrl(url())}
                          >
                            {isZh() ? "打开登录链接" : "Open sign-in link"}
                          </Button>
                          <Button type="button" size="small" variant="ghost" onClick={() => copyText("url", url())}>
                            {state.copied === "url"
                              ? isZh()
                                ? "已复制链接"
                                : "Copied URL"
                              : isZh()
                                ? "复制链接"
                                : "Copy URL"}
                          </Button>
                        </div>
                      )}
                    </Show>
                  </div>
                </Show>

                <Show when={state.error}>
                  <p role="alert" class="text-12-regular text-text-danger-base whitespace-pre-wrap break-words">
                    {state.error}
                  </p>
                </Show>

                {/* Action Buttons (matching Antigravity hierarchy) */}
                <div class="flex flex-wrap items-center gap-2 pt-1">
                  <Show when={dirty() || !!state.apiKeyInput.trim() || !!state.oauthTokenInput.trim()}>
                    <Button
                      type="button"
                      size="small"
                      variant="secondary"
                      disabled={state.saving || state.busy || inProgress()}
                      onClick={() => void saveCurrentProfile()}
                    >
                      {state.saving ? (isZh() ? "保存中…" : "Saving…") : isZh() ? "保存账号设置" : "Save account"}
                    </Button>
                  </Show>
                  <Show
                    when={!inProgress()}
                    fallback={
                      <Button
                        type="button"
                        size="small"
                        variant="ghost"
                        disabled={state.busy}
                        onClick={() => void cancelSignIn()}
                      >
                        {isZh() ? "取消" : "Cancel"}
                      </Button>
                    }
                  >
                    <Show
                       when={isReady() && !usesTerminalLogin()}
                      fallback={
                        <Button
                          type="button"
                          size="small"
                          variant="primary"
                          disabled={state.busy || state.saving}
                          onClick={() => void startSignIn()}
                        >
                           {usesTerminalLogin()
                             ? isZh()
                               ? "检查登录状态"
                               : "Check sign-in"
                             : !state.isolated
                               ? isZh()
                                 ? `登录本机 ${cliCmd()}`
                                 : `Sign in local ${cliCmd()}`
                               : usesInteractiveLogin()
                                 ? isZh()
                                   ? `登录 ${brand()}`
                                   : `Sign in to ${brand()}`
                                 : isZh()
                                   ? "验证凭据并连接"
                                   : "Verify credentials"}
                        </Button>
                      }
                    >
                      <>
                        <Button
                          type="button"
                          size="small"
                          variant="secondary"
                          disabled={state.busy || state.saving}
                          onClick={() => void startSignIn({ verifyOnly: true })}
                        >
                          {!state.isolated
                            ? isZh()
                              ? "验证是否可用"
                              : "Verify availability"
                            : isZh()
                              ? "验证连接"
                              : "Verify connection"}
                        </Button>
                        <Button
                          type="button"
                          size="small"
                          variant="ghost"
                          disabled={state.busy || state.saving}
                          onClick={() => void startSignIn()}
                        >
                          {!state.isolated
                            ? isZh()
                              ? `重新登录本机 ${cliCmd()}`
                              : `Re-authenticate local ${cliCmd()}`
                            : usesInteractiveLogin()
                              ? isZh()
                                ? "重新登录"
                                : "Re-authenticate"
                              : isZh()
                                ? "重新验证凭据"
                                : "Re-verify credentials"}
                        </Button>
                      </>
                    </Show>
                  </Show>
                  <Show when={!isDefault()}>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      disabled={state.busy || state.saving || inProgress()}
                      onClick={() => void saveCurrentProfile({ setDefault: true })}
                    >
                      {isZh() ? "设为默认账号" : "Set as default"}
                    </Button>
                  </Show>
                  <Show when={state.isolated && isReady() && !inProgress()}>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      disabled={state.busy || state.saving}
                      onClick={() => void logoutCurrent()}
                    >
                      {isZh() ? "退出登录" : "Sign out"}
                    </Button>
                  </Show>
                  <Show when={canDelete()}>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      disabled={state.busy || state.saving || inProgress()}
                      onClick={() => void deleteCurrent()}
                    >
                      {isZh() ? "删除账号" : "Delete"}
                    </Button>
                  </Show>
                </div>
              </>
            )}
          </Show>
        </Show>
      </div>
    </AgentSettingsCard>
  )
}
