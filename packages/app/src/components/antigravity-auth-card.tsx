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
import { invalidateAgentProfilesSummary } from "@/context/channel-options-cache"

export type AntigravityAuthMethod = "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform"

export type AntigravityProfilePublic = {
  id: string
  displayName: string
  authMethod: AntigravityAuthMethod
  isolated: boolean
  hasApiKey: boolean
  hasToken: boolean
  accountEmail?: string
  gcpProject: string
  gcpLocation: string
  createdAt: number
}

export type AntigravityAuthStatus = {
  defaultProfileID: string
  profiles: AntigravityProfilePublic[]
  activeProfileID: string | null
  phase: "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled"
  flowID: string | null
  interaction: "code" | "loopback" | null
  authorizationUrl: string | null
  expiresAt: number | null
  message: string | null
}

type MethodOption = {
  value: AntigravityAuthMethod
  label: string
}

type RawHttpClient = {
  get: (opts: { url: string }) => Promise<{ data?: AntigravityAuthStatus; error?: unknown }>
  post: (opts: {
    url: string
    body?: unknown
    headers?: Record<string, string>
  }) => Promise<{ data?: AntigravityAuthStatus; error?: unknown }>
  put: (opts: {
    url: string
    body?: unknown
    headers?: Record<string, string>
  }) => Promise<{ data?: AntigravityAuthStatus; error?: unknown }>
}

export function getRawOpencodeClient(client: OpencodeClient): RawHttpClient {
  const holder = client as unknown as { client?: RawHttpClient; _client?: RawHttpClient }
  const inner = holder.client ?? holder._client
  if (!inner) throw new Error("OpenCode HTTP client is unavailable")
  return inner
}

export function AntigravityAuthCard(props: {
  client: OpencodeClient
  command?: () => string[] | undefined
  onAuthenticated?: () => void
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const isZh = () => language.locale().startsWith("zh")

  const methodOptions = (): MethodOption[] => [
    { value: "oauth-personal", label: isZh() ? "Google 账号（个人版）" : "Google account" },
    { value: "oauth-business", label: isZh() ? "Gemini Enterprise（企业版）" : "Gemini Enterprise" },
    { value: "gemini-api-key", label: isZh() ? "Gemini API Key" : "Gemini API key" },
    { value: "agent-platform", label: isZh() ? "Agent Platform / Vertex AI" : "Agent Platform / Vertex AI" },
  ]

  const [state, setState] = createStore({
    loading: true,
    busy: false,
    saving: false,
    error: "",
    status: undefined as AntigravityAuthStatus | undefined,
    selectedID: "",
    displayName: "",
    authMethod: "oauth-personal" as AntigravityAuthMethod,
    isolated: true,
    gcpProject: "",
    gcpLocation: "",
    apiKeyInput: "",
    responseInput: "",
    adding: false,
    newProfileName: "",
  })
  const [dirty, setDirty] = createSignal(false)
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let lastPhase: AntigravityAuthStatus["phase"] | undefined
  let requestSeq = 0
  let alive = true

  const rawClient = () => getRawOpencodeClient(props.client)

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

  const syncDraftFromProfile = (profile: AntigravityProfilePublic | undefined) => {
    if (!profile) return
    setState({
      selectedID: profile.id,
      displayName: profile.displayName,
      authMethod: profile.authMethod,
      isolated: profile.isolated,
      gcpProject: profile.gcpProject,
      gcpLocation: profile.gcpLocation,
      apiKeyInput: "",
    })
    setDirty(false)
  }

  const applyStatus = (next: AntigravityAuthStatus, forceSelectID?: string) => {
    const prevPhase = lastPhase
    lastPhase = next.phase
    setState("status", next)
    const targetID =
      forceSelectID ??
      (next.profiles.some((p) => p.id === state.selectedID) ? state.selectedID : next.defaultProfileID)
    const target = next.profiles.find((p) => p.id === targetID) ?? next.profiles[0]
    if (forceSelectID || !state.selectedID || !dirty()) {
      syncDraftFromProfile(target)
    }
    if (prevPhase && prevPhase !== "succeeded" && next.phase === "succeeded") {
      setState("responseInput", "")
      invalidateAgentProfilesSummary(undefined, "antigravity")
      props.onAuthenticated?.()
    }
  }

  const stopPolling = () => {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = undefined
    }
  }

  const refresh = async (forceSelectID?: string) => {
    const seq = ++requestSeq
    try {
      const res = await rawClient().get({ url: "/agent-backend/antigravity/auth" })
      if (!alive || seq !== requestSeq) return
      if (res.error) throw new Error(extractError(res.error))
      if (res.data) applyStatus(res.data, forceSelectID)
      setState("error", "")
    } catch (err) {
      if (!alive || seq !== requestSeq) return
      setState("error", extractError(err))
    } finally {
      if (alive && seq === requestSeq) setState("loading", false)
    }
  }

  const schedulePoll = () => {
    stopPolling()
    if (!alive) return
    const phase = state.status?.phase
    if (phase !== "starting" && phase !== "waiting" && phase !== "verifying") return
    const scheduledSeq = requestSeq
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      if (!alive || scheduledSeq !== requestSeq) return
      void refresh().finally(() => {
        if (alive) schedulePoll()
      })
    }, 1_000)
  }

  createEffect(() => {
    void refresh()
  })

  createEffect(() => {
    const phase = state.status?.phase
    if (phase === "starting" || phase === "waiting" || phase === "verifying") {
      if (!pollTimer) schedulePoll()
    } else {
      stopPolling()
    }
  })

  onCleanup(() => {
    alive = false
    requestSeq += 1
    stopPolling()
  })

  const createProfile = async () => {
    const name = state.newProfileName.trim()
    if (!name) return
    stopPolling()
    const seq = ++requestSeq
    setState({ saving: true, error: "" })
    try {
      const prevIDs = new Set((state.status?.profiles ?? []).map((p) => p.id))
      const res = await rawClient().post({
        url: "/agent-backend/antigravity/profiles",
        headers: { "Content-Type": "application/json" },
        body: { displayName: name, authMethod: "oauth-personal", isolated: true },
      })
      if (!alive || seq !== requestSeq) return
      if (res.error) throw new Error(extractError(res.error))
      if (res.data) {
        const created = res.data.profiles.find((p) => !prevIDs.has(p.id))
        invalidateAgentProfilesSummary(undefined, "antigravity")
        applyStatus(res.data, created?.id)
      }
      setState({ adding: false, newProfileName: "" })
    } catch (err) {
      if (alive && seq === requestSeq) setState("error", extractError(err))
    } finally {
      if (alive && seq === requestSeq) setState("saving", false)
    }
  }

  const saveConfig = async (override?: { clearApiKey?: boolean; setDefault?: boolean }) => {
    const profile = selectedProfile()
    if (!profile) return false
    stopPolling()
    const seq = ++requestSeq
    setState({ saving: true, error: "" })
    try {
      const res = await rawClient().put({
        url: "/agent-backend/antigravity/profiles/update",
        headers: { "Content-Type": "application/json" },
        body: {
          profileID: profile.id,
          displayName: state.displayName.trim() || profile.displayName,
          authMethod: state.authMethod,
          isolated: state.isolated,
          gcpProject: state.gcpProject.trim(),
          gcpLocation: state.gcpLocation.trim(),
          ...(override?.clearApiKey ? { clearApiKey: true } : {}),
          ...(override?.setDefault ? { setDefault: true } : {}),
          ...(!override?.clearApiKey && state.apiKeyInput.trim() ? { apiKey: state.apiKeyInput.trim() } : {}),
        },
      })
      if (!alive || seq !== requestSeq) return false
      if (res.error) throw new Error(extractError(res.error))
      if (res.data) {
        invalidateAgentProfilesSummary(undefined, "antigravity")
        applyStatus(res.data, profile.id)
      }
      return true
    } catch (err) {
      if (alive && seq === requestSeq) setState("error", extractError(err))
      return false
    } finally {
      if (alive && seq === requestSeq) setState("saving", false)
    }
  }

  const removeProfile = async () => {
    const profile = selectedProfile()
    if (!profile) return
    stopPolling()
    const seq = ++requestSeq
    setState({ busy: true, error: "" })
    try {
      const res = await rawClient().post({
        url: "/agent-backend/antigravity/profiles/delete",
        headers: { "Content-Type": "application/json" },
        body: { profileID: profile.id },
      })
      if (!alive || seq !== requestSeq) return
      if (res.error) throw new Error(extractError(res.error))
      if (res.data) {
        invalidateAgentProfilesSummary(undefined, "antigravity")
        applyStatus(res.data, res.data.defaultProfileID)
      }
    } catch (err) {
      if (alive && seq === requestSeq) setState("error", extractError(err))
    } finally {
      if (alive && seq === requestSeq) setState("busy", false)
    }
  }

  const startSignIn = async (options?: { verifyOnly?: boolean }) => {
    const profile = selectedProfile()
    if (!profile) return
    if (dirty() || state.apiKeyInput.trim()) {
      const saved = await saveConfig()
      if (!saved) return
    }
    stopPolling()
    const seq = ++requestSeq
    setState({ busy: true, error: "", responseInput: "" })
    try {
      const command = props.command?.()
      const res = await rawClient().post({
        url: "/agent-backend/antigravity/auth/start",
        headers: { "Content-Type": "application/json" },
        body: {
          profileID: profile.id,
          ...(command?.length ? { command } : {}),
          ...(options?.verifyOnly ? { verifyOnly: true } : {}),
        },
      })
      if (!alive || seq !== requestSeq) return
      if (res.error) throw new Error(extractError(res.error))
      if (res.data) applyStatus(res.data, profile.id)
    } catch (err) {
      if (alive && seq === requestSeq) setState("error", extractError(err))
    } finally {
      if (alive && seq === requestSeq) setState("busy", false)
    }
  }

  const submitResponse = async () => {
    const flowID = state.status?.flowID
    const value = state.responseInput.trim()
    if (!flowID || !value) return
    stopPolling()
    const seq = ++requestSeq
    setState({ busy: true, error: "" })
    try {
      const res = await rawClient().post({
        url: "/agent-backend/antigravity/auth/respond",
        headers: { "Content-Type": "application/json" },
        body: { flowID, value },
      })
      if (!alive || seq !== requestSeq) return
      if (res.error) throw new Error(extractError(res.error))
      if (res.data) applyStatus(res.data)
      setState("responseInput", "")
    } catch (err) {
      if (alive && seq === requestSeq) setState("error", extractError(err))
    } finally {
      if (alive && seq === requestSeq) setState("busy", false)
    }
  }

  const cancelSignIn = async () => {
    stopPolling()
    const seq = ++requestSeq
    setState({ busy: true, error: "" })
    try {
      const res = await rawClient().post({
        url: "/agent-backend/antigravity/auth/cancel",
        headers: { "Content-Type": "application/json" },
        body: { flowID: state.status?.flowID ?? undefined },
      })
      if (!alive || seq !== requestSeq) return
      if (res.error) throw new Error(extractError(res.error))
      if (res.data) applyStatus(res.data)
      setState("responseInput", "")
    } catch (err) {
      if (alive && seq === requestSeq) setState("error", extractError(err))
    } finally {
      if (alive && seq === requestSeq) setState("busy", false)
    }
  }

  const logout = async () => {
    const profile = selectedProfile()
    if (!profile) return
    stopPolling()
    const seq = ++requestSeq
    setState({ busy: true, error: "" })
    try {
      const command = props.command?.()
      const res = await rawClient().post({
        url: "/agent-backend/antigravity/auth/logout",
        headers: { "Content-Type": "application/json" },
        body: {
          profileID: profile.id,
          ...(command?.length ? { command } : {}),
        },
      })
      if (!alive || seq !== requestSeq) return
      if (res.error) throw new Error(extractError(res.error))
      if (res.data) {
        invalidateAgentProfilesSummary(undefined, "antigravity")
        applyStatus(res.data, profile.id)
      }
    } catch (err) {
      if (alive && seq === requestSeq) setState("error", extractError(err))
    } finally {
      if (alive && seq === requestSeq) setState("busy", false)
    }
  }

  const activePhase = () => {
    const p = state.status?.phase
    return p === "starting" || p === "waiting" || p === "verifying"
  }

  const flowForSelected = () =>
    state.status?.activeProfileID === null || state.status?.activeProfileID === selectedProfile()?.id

  const needsGcp = () => state.isolated && (state.authMethod === "oauth-business" || state.authMethod === "agent-platform")
  const needsApiKey = () => state.isolated && (state.authMethod === "gemini-api-key" || state.authMethod === "agent-platform")
  const usesBrowser = () => state.authMethod === "oauth-personal" || state.authMethod === "oauth-business"
  const isDefault = () => selectedProfile()?.id === state.status?.defaultProfileID
  const canDelete = () => (state.status?.profiles.length ?? 0) > 1
  const selectedReady = () => {
    const profile = selectedProfile()
    if (!profile) return false
    if (profile.isolated !== state.isolated) return false
    return profile.hasToken || profile.hasApiKey
  }

  return (
    <AgentSettingsCard
      title={isZh() ? "Antigravity 多账号 Profile 管理" : "Antigravity Account Profiles"}
      size="wide"
    >
      <div class="flex flex-col gap-3">
        {/* Multi-profile selector strip */}
        <div class="flex flex-wrap items-center gap-2">
          <For each={state.status?.profiles ?? []}>
            {(profile) => {
              const active = () => profile.id === selectedProfile()?.id
              const signedIn = () => profile.hasToken || profile.hasApiKey
              const def = () => profile.id === state.status?.defaultProfileID
              return (
                <button
                  type="button"
                  disabled={activePhase() && state.status?.activeProfileID !== profile.id}
                  onClick={() => syncDraftFromProfile(profile)}
                  class="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-12-medium transition-colors"
                  classList={{
                    "border-border-info-base bg-surface-info-base/25 text-text-strong": active(),
                    "border-border-weak-base bg-surface-raised-base text-text-weak hover:text-text-base": !active(),
                  }}
                >
                  <span
                    class="size-1.5 rounded-full shrink-0"
                    classList={{
                      "bg-icon-success-base": signedIn(),
                      "bg-icon-warning-base": !signedIn(),
                    }}
                  />
                  <span>{profile.displayName}</span>
                  <Show when={profile.accountEmail}>
                    {(email) => <span class="text-11-regular font-mono opacity-75">{email()}</span>}
                  </Show>
                  <span class="rounded bg-surface-secondary/80 px-1.5 py-0.25 text-10-medium opacity-85">
                    {profile.isolated
                      ? signedIn()
                        ? isZh()
                          ? "独立 · 已登录"
                          : "Isolated"
                        : isZh()
                          ? "独立 · 未登录"
                          : "Isolated · Sign in"
                      : isZh()
                        ? "本机 agy"
                        : "Local agy"}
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
                size="small"
                variant="ghost"
                icon="plus"
                disabled={activePhase() || state.busy || state.saving}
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
                disabled={state.saving}
                onChange={(value) => setState("newProfileName", value)}
                onKeyDown={(event: KeyboardEvent) => {
                  if (event.key === "Enter" && state.newProfileName.trim()) {
                    event.preventDefault()
                    void createProfile()
                  } else if (event.key === "Escape") {
                    setState({ adding: false, newProfileName: "" })
                  }
                }}
              />
              <Button
                size="small"
                variant="primary"
                disabled={state.saving || !state.newProfileName.trim()}
                onClick={() => void createProfile()}
              >
                {isZh() ? "创建" : "Create"}
              </Button>
              <Button
                size="small"
                variant="ghost"
                disabled={state.saving}
                onClick={() => setState({ adding: false, newProfileName: "" })}
              >
                {isZh() ? "取消" : "Cancel"}
              </Button>
            </div>
          </Show>
        </div>

        {/* Availability & Mode Status Banner */}
        <Show when={!state.loading && selectedProfile()}>
          <div
            class="flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-12-regular"
            classList={{
              "border-border-success-base/60 bg-surface-success-base/10": selectedReady(),
              "border-border-warning-base/60 bg-surface-warning-base/10": !selectedReady() && !state.isolated,
              "border-border-weak-base bg-surface-base/60": !selectedReady() && state.isolated,
            }}
          >
            <Icon
              name={selectedReady() ? "circle-check" : "circle-ban-sign"}
              size="small"
              class="mt-0.5 shrink-0"
              classList={{
                "text-icon-success-base": selectedReady(),
                "text-icon-warning-base": !selectedReady() && !state.isolated,
                "text-icon-weak": !selectedReady() && state.isolated,
              }}
            />
            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
              <div class="flex flex-wrap items-center gap-1.5 text-12-medium text-text-strong">
                <span>
                  {!state.isolated
                    ? selectedReady()
                      ? isZh()
                        ? "已就绪 · 直接复用本机 agy 账号"
                        : "Ready · Using local agy account"
                      : isZh()
                        ? "未检测到本机 agy 登录凭据"
                        : "Local agy sign-in not detected"
                    : selectedReady()
                      ? isZh()
                        ? "已登录 · 独立隔离账号"
                        : "Signed in · Isolated account"
                      : isZh()
                        ? "待登录 · 独立隔离账号"
                        : "Sign-in required · Isolated account"}
                </span>
                <Show when={selectedProfile()?.accountEmail}>
                  {(email) => (
                    <span class="rounded bg-surface-secondary/80 px-1.5 py-0.5 font-mono text-11-regular text-text-base">
                      {email()}
                    </span>
                  )}
                </Show>
              </div>
              <div class="text-11-regular text-text-weak">
                {!state.isolated
                  ? selectedReady()
                    ? isZh()
                      ? "已检测到本机 agy 登录凭据（~/.gemini / 系统钥匙串），无需再次 Google 登录，新建会话选择 Antigravity 即可直接使用。"
                      : "Local agy credentials detected (~/.gemini / system keychain). Ready to use in Antigravity sessions without signing in again."
                    : isZh()
                      ? "当前配置为复用本机 agy，但未检测到凭据。请在终端运行 agy login，或点击下方按钮登录本机 agy。"
                      : "Configured to reuse local agy, but no credentials were detected. Run `agy login` in terminal or sign in below."
                  : selectedReady()
                    ? isZh()
                      ? "此账号凭据独立隔离存储，与本机 agy 及其他账号互不干扰，可在新建会话时自由切换。"
                      : "Credentials are stored in an isolated profile directory, separate from local agy and other accounts."
                    : isZh()
                      ? "独立隔离账号不会读取本机 agy 登录态（仅自动复用 ~/.gemini 技能/规则/MCP），请先完成登录以绑定第二个账号。"
                      : "Isolated accounts do not share local agy login (only ~/.gemini skills/rules/MCP). Sign in below to link another account."}
              </div>
            </div>
          </div>
        </Show>

        {/* Account Name + Mode Switcher (+ Sign-in Method when isolated) */}
        <AgentSettingsGrid>
          <AgentSettingsField>
            <TextField
              label={isZh() ? "账号名称" : "Account name"}
              value={state.displayName}
              placeholder={isZh() ? "如：个人号 / 工作号" : "e.g. Personal / Work"}
              disabled={activePhase() || state.busy}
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
                  disabled={activePhase() || state.busy}
                  onClick={() => {
                    if (!state.isolated) return
                    setState("isolated", false)
                    setDirty(true)
                  }}
                  class="inline-flex h-full items-center rounded-lg px-3 text-13-medium transition-colors"
                  classList={{
                    "bg-surface-raised-base text-text-strong shadow-xs": !state.isolated,
                    "text-text-weak hover:text-text-base": state.isolated,
                  }}
                >
                  {isZh() ? "复用本机 agy" : "Local agy"}
                </button>
                <button
                  type="button"
                  disabled={activePhase() || state.busy}
                  onClick={() => {
                    if (state.isolated) return
                    setState("isolated", true)
                    setDirty(true)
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
                  current={methodOptions().find((item) => item.value === state.authMethod)}
                  value={(item) => item.value}
                  label={(item) => item.label}
                  disabled={activePhase() || state.busy}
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

        <Show when={needsGcp()}>
          <AgentSettingsGrid>
            <AgentSettingsField>
              <TextField
                label={isZh() ? "GCP 项目 ID" : "GCP project"}
                value={state.gcpProject}
                placeholder="my-gcp-project"
                disabled={activePhase() || state.busy}
                onChange={(value) => {
                  setState("gcpProject", value)
                  setDirty(true)
                }}
              />
            </AgentSettingsField>
            <AgentSettingsField>
              <TextField
                label={isZh() ? "GCP 区域" : "GCP location"}
                value={state.gcpLocation}
                placeholder="us-central1"
                disabled={activePhase() || state.busy}
                onChange={(value) => {
                  setState("gcpLocation", value)
                  setDirty(true)
                }}
              />
            </AgentSettingsField>
          </AgentSettingsGrid>
        </Show>

        <Show when={needsApiKey()}>
          <div class="flex flex-col gap-2">
            <span data-slot="input-label">{isZh() ? "API Key" : "API key"}</span>
            <div class="flex items-center gap-2">
              <TextField
                type="password"
                value={state.apiKeyInput}
                placeholder={selectedProfile()?.hasApiKey ? "••••••••••••" : "AIza..."}
                disabled={activePhase() || state.busy}
                onChange={(value) => {
                  setState("apiKeyInput", value)
                  setDirty(true)
                }}
              />
              <Show when={selectedProfile()?.hasApiKey}>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={activePhase() || state.busy || state.saving}
                  onClick={() => void saveConfig({ clearApiKey: true })}
                >
                  {isZh() ? "清除密钥" : "Clear key"}
                </Button>
              </Show>
            </div>
            <span class="text-11-regular text-text-weak">
              {selectedProfile()?.hasApiKey
                ? isZh()
                  ? "已安全保存（独立于 settings.json）；输入新值可覆盖"
                  : "Saved outside settings.json; enter a new value to replace"
                : isZh()
                  ? "密钥按账号独立保存，不会写入 settings.json，且不受宿主环境变量干扰"
                  : "Stored per-account outside settings.json and isolated from ambient env vars"}
            </span>
          </div>
        </Show>

        <Show when={state.status?.phase === "waiting" && state.status.authorizationUrl && flowForSelected()}>
          <div class="flex flex-col gap-2.5 rounded-md border border-border-info-base bg-surface-info-base/20 p-3 text-12-regular">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-text-strong">
                {state.status?.interaction === "code"
                  ? isZh()
                    ? `1. 为「${selectedProfile()?.displayName}」打开 Google 登录，完成后粘贴页面显示的授权码：`
                    : `1. Open Google sign-in for "${selectedProfile()?.displayName}", then paste the code below:`
                  : isZh()
                    ? `1. 为「${selectedProfile()?.displayName}」打开 Google 登录（远程登录请粘贴 localhost 回调 URL）：`
                    : `1. Open Google sign-in for "${selectedProfile()?.displayName}" (paste localhost redirect URL if remote):`}
              </span>
              <Button
                size="small"
                variant="primary"
                icon="square-arrow-top-right"
                onClick={() => {
                  const url = state.status?.authorizationUrl
                  if (url) platform.openLink(url)
                }}
              >
                {isZh() ? "打开 Google 登录" : "Open Google Sign-in"}
              </Button>
            </div>
            <div class="flex items-center gap-2">
              <TextField
                value={state.responseInput}
                placeholder={
                  state.status?.interaction === "code"
                    ? isZh()
                      ? "粘贴 Antigravity 页面显示的授权码或完整回调 URL"
                      : "Paste code from Antigravity page or full callback URL"
                    : isZh()
                      ? "远程登录时粘贴 http://127.0.0.1:.../ 回调 URL"
                      : "Paste http://127.0.0.1:.../ redirect URL if remote"
                }
                disabled={state.busy}
                onChange={(value) => setState("responseInput", value)}
                onKeyDown={(event: KeyboardEvent) => {
                  if (event.key === "Enter" && state.responseInput.trim()) {
                    event.preventDefault()
                    void submitResponse()
                  }
                }}
              />
              <Button
                size="small"
                variant="secondary"
                disabled={state.busy || !state.responseInput.trim()}
                onClick={() => void submitResponse()}
              >
                {isZh() ? "提交" : "Submit"}
              </Button>
            </div>
          </div>
        </Show>

        <Show when={state.status?.message && flowForSelected()}>
          <div
            role="status"
            class="flex items-center gap-2 text-12-regular"
            classList={{
              "text-text-danger-base": state.status?.phase === "failed",
              "text-text-base": state.status?.phase !== "failed",
            }}
          >
            <Show when={activePhase()}>
              <Icon name="refresh" size="small" class="shrink-0 animate-spin text-icon-weak" />
            </Show>
            <Show when={state.status?.phase === "succeeded"}>
              <Icon name="circle-check" size="small" class="shrink-0 text-icon-success-base" />
            </Show>
            <span>{state.status?.message}</span>
          </div>
        </Show>

        <Show when={state.error}>
          <p role="alert" class="text-12-regular text-text-danger-base whitespace-pre-wrap break-words">
            {state.error}
          </p>
        </Show>

        <div class="flex flex-wrap items-center gap-2 pt-1">
          <Show when={dirty() || !!state.apiKeyInput.trim()}>
            <Button
              size="small"
              variant="secondary"
              disabled={state.saving || state.busy || activePhase()}
              onClick={() => void saveConfig()}
            >
              {state.saving ? (isZh() ? "保存中…" : "Saving…") : isZh() ? "保存账号设置" : "Save account"}
            </Button>
          </Show>
          <Show
            when={!activePhase()}
            fallback={
              <Button size="small" variant="ghost" disabled={state.busy} onClick={() => void cancelSignIn()}>
                {isZh() ? "取消" : "Cancel"}
              </Button>
            }
          >
            <Show
              when={!state.isolated}
              fallback={
                <>
                  <Show
                    when={!selectedReady()}
                    fallback={
                      <>
                        <Button
                          size="small"
                          variant="secondary"
                          disabled={state.busy || state.saving || state.loading || !selectedProfile()}
                          onClick={() => void startSignIn({ verifyOnly: true })}
                        >
                          {isZh() ? "验证连接" : "Verify connection"}
                        </Button>
                        <Button
                          size="small"
                          variant="ghost"
                          disabled={state.busy || state.saving || state.loading || !selectedProfile()}
                          onClick={() => void startSignIn()}
                        >
                          {usesBrowser()
                            ? isZh()
                              ? "重新登录"
                              : "Re-authenticate"
                            : isZh()
                              ? "重新验证凭据"
                              : "Re-verify credentials"}
                        </Button>
                      </>
                    }
                  >
                    <Button
                      size="small"
                      variant="primary"
                      disabled={state.busy || state.saving || state.loading || !selectedProfile()}
                      onClick={() => void startSignIn()}
                    >
                      {usesBrowser()
                        ? isZh()
                          ? "使用 Google 登录"
                          : "Sign in with Google"
                        : isZh()
                          ? "验证凭据并连接"
                          : "Verify credentials"}
                    </Button>
                  </Show>
                </>
              }
            >
              <Show
                when={selectedReady()}
                fallback={
                  <Button
                    size="small"
                    variant="primary"
                    disabled={state.busy || state.saving || state.loading || !selectedProfile()}
                    onClick={() => void startSignIn()}
                  >
                    {isZh() ? "登录本机 agy" : "Sign in local agy"}
                  </Button>
                }
              >
                <Button
                  size="small"
                  variant="secondary"
                  disabled={state.busy || state.saving || state.loading || !selectedProfile()}
                  onClick={() => void startSignIn({ verifyOnly: true })}
                >
                  {isZh() ? "验证是否可用" : "Verify availability"}
                </Button>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={state.busy || state.saving || state.loading || !selectedProfile()}
                  onClick={() => void startSignIn()}
                >
                  {isZh() ? "重新登录本机 agy" : "Re-authenticate local agy"}
                </Button>
              </Show>
            </Show>
          </Show>
          <Show when={!isDefault() && selectedProfile()}>
            <Button
              size="small"
              variant="ghost"
              disabled={state.busy || state.saving || activePhase()}
              onClick={() => void saveConfig({ setDefault: true })}
            >
              {isZh() ? "设为默认账号" : "Set as default"}
            </Button>
          </Show>
          <Show when={state.isolated && selectedReady()}>
            <Button
              size="small"
              variant="ghost"
              disabled={state.busy || state.saving || activePhase() || !selectedProfile()}
              onClick={() => void logout()}
            >
              {isZh() ? "退出登录" : "Sign out"}
            </Button>
          </Show>
          <Show when={canDelete()}>
            <Button
              size="small"
              variant="ghost"
              disabled={state.busy || state.saving || activePhase()}
              onClick={() => void removeProfile()}
            >
              {isZh() ? "删除账号" : "Delete"}
            </Button>
          </Show>
        </div>
      </div>
    </AgentSettingsCard>
  )
}
