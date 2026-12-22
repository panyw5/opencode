import { For, Show, createEffect, createMemo, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { AgentQuota, AgentQuotaWindow } from "@opencode-ai/sdk/v2/client"
import { ProgressCircle, type ProgressCircleProps } from "@opencode-ai/ui/progress-circle"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"

type QuotaEntry = {
  data?: AgentQuota
  loading: boolean
  fetchedAt?: number
}

const STORAGE_KEY = "opencode.channelQuota.v1"
const AVAILABLE_TTL_MS = 2 * 60 * 1000
const UNAVAILABLE_TTL_MS = 30 * 1000
const REFRESH_INTERVAL_MS = 3 * 60 * 1000
const PERSIST_MAX_AGE_MS = 30 * 60 * 1000

/** ACP advisors with a backend account quota or balance probe. */
export const QUOTA_ADVISORS = new Set<string>(["codex", "claude", "kiro", "antigravity", "dsh", "grok"])

function loadPersisted(): Record<string, QuotaEntry> {
  if (typeof sessionStorage === "undefined") return {}
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, AgentQuota>
    const now = Date.now()
    const initial: Record<string, QuotaEntry> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || !value.available) continue
      if (typeof value.checkedAt !== "number" || now - value.checkedAt > PERSIST_MAX_AGE_MS) continue
      initial[key] = { data: value, loading: false, fetchedAt: value.checkedAt }
    }
    return initial
  } catch {
    return {}
  }
}

const [quotaStore, setQuotaStore] = createStore<Record<string, QuotaEntry>>(loadPersisted())
const inFlight = new Map<string, Promise<void>>()

function persistStore() {
  if (typeof sessionStorage === "undefined") return
  try {
    const snapshot: Record<string, AgentQuota> = {}
    for (const [key, entry] of Object.entries(quotaStore)) {
      if (entry?.data?.available) snapshot[key] = entry.data
    }
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot))
  } catch {
    // ignore storage quota errors
  }
}

function storeKey(url: string, advisor: string, profileID?: string) {
  const pid = profileID?.trim()
  return pid ? `${url}\n${advisor}\n${pid}` : `${url}\n${advisor}`
}

type QuotaClient = Pick<ReturnType<typeof useSDK>, "url" | "client">

export type QuotaTarget = string | { advisor: string; profileID?: string }

function normalizeTarget(target: QuotaTarget): { advisor: string; profileID?: string } {
  if (typeof target === "string") return { advisor: target }
  const profileID = target.profileID?.trim() || undefined
  return { advisor: target.advisor, profileID }
}

export function fetchChannelQuota(
  sdk: QuotaClient,
  advisor: string,
  options?: { force?: boolean; profileID?: string },
): Promise<void> {
  if (!QUOTA_ADVISORS.has(advisor)) return Promise.resolve()
  const profileID = options?.profileID?.trim() || undefined
  const key = storeKey(sdk.url, advisor, profileID)
  const existing = quotaStore[key]
  const now = Date.now()
  if (!options?.force && existing?.fetchedAt) {
    const ttl = existing.data?.available ? AVAILABLE_TTL_MS : UNAVAILABLE_TTL_MS
    if (now - existing.fetchedAt < ttl) return Promise.resolve()
  }
  const active = inFlight.get(key)
  if (active && !options?.force) return active

  setQuotaStore(key, {
    data: existing?.data,
    loading: true,
    fetchedAt: existing?.fetchedAt,
  })
  console.debug(
    `[channel-quota] fetching advisor=${advisor}${profileID ? ` profileID=${profileID}` : ""} force=${Boolean(options?.force)}`,
  )

  let promise: Promise<void> | undefined
  promise = (async () => {
    try {
      const result = await sdk.client.agentBackend.quota({
        advisor: advisor as AgentQuota["advisor"],
        ...(profileID ? { profileID } : {}),
        ...(options?.force ? { force: true } : {}),
      })
      const data = result.data
      if (data) {
        setQuotaStore(key, {
          data,
          loading: false,
          fetchedAt: Date.now(),
        })
        persistStore()
        console.debug(
          `[channel-quota] loaded advisor=${advisor}${profileID ? ` profileID=${profileID}` : ""} available=${data.available} status=${data.status} remaining=${data.remainingPercent ?? "none"}`,
        )
      } else {
        setQuotaStore(key, {
          data: existing?.data,
          loading: false,
          fetchedAt: Date.now(),
        })
      }
    } catch (error) {
      console.warn(
        `[channel-quota] failed advisor=${advisor}${profileID ? ` profileID=${profileID}` : ""} error=${String(error)}`,
      )
      setQuotaStore(key, {
        data: existing?.data,
        loading: false,
        fetchedAt: Date.now(),
      })
    } finally {
      if (inFlight.get(key) === promise) inFlight.delete(key)
    }
  })()

  inFlight.set(key, promise)
  return promise
}

/** Reactive access + background polling for one or more ACP advisors' account quota. */
export function useChannelQuotas(targets: () => readonly QuotaTarget[], source?: QuotaClient) {
  const sdk = source ?? useSDK()

  const supported = createMemo(() => {
    const seen = new Set<string>()
    const list: Array<{ advisor: string; profileID?: string }> = []
    for (const raw of targets()) {
      const item = normalizeTarget(raw)
      if (!QUOTA_ADVISORS.has(item.advisor)) continue
      const dedupeKey = `${item.advisor}\n${item.profileID ?? ""}`
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey)
        list.push(item)
      }
    }
    return list
  })

  createEffect(() => {
    const list = supported()
    if (list.length === 0) return
    for (const item of list) void fetchChannelQuota(sdk, item.advisor, { profileID: item.profileID })

    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      for (const item of list) void fetchChannelQuota(sdk, item.advisor, { profileID: item.profileID })
    }, REFRESH_INTERVAL_MS)
    onCleanup(() => window.clearInterval(timer))
  })

  return {
    entry: (advisor: string, profileID?: string): QuotaEntry | undefined =>
      quotaStore[storeKey(sdk.url, advisor, profileID)],
    quota: (advisor: string, profileID?: string): AgentQuota | undefined =>
      quotaStore[storeKey(sdk.url, advisor, profileID)]?.data,
    loading: (advisor: string, profileID?: string): boolean =>
      Boolean(quotaStore[storeKey(sdk.url, advisor, profileID)]?.loading),
    refresh: (advisor: string, profileID?: string) => fetchChannelQuota(sdk, advisor, { force: true, profileID }),
  }
}

export function mapQuotaStatusToCircle(status: AgentQuota["status"] | undefined): ProgressCircleProps["status"] {
  if (status === "ok") return "success"
  if (status === "warning") return "warning"
  if (status === "critical") return "critical"
  return "default"
}

function toPercent(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(numeric)) return 0
  return Math.max(0, Math.min(100, numeric))
}

function windowStatus(win: AgentQuotaWindow, fallback: AgentQuota["status"]): AgentQuota["status"] {
  if (win.id === "balance") return fallback
  const pct = toPercent(win.remainingPercent)
  if (pct <= 15) return "critical"
  if (pct <= 35) return "warning"
  return "ok"
}

function statusBarColor(status: AgentQuota["status"]) {
  if (status === "critical") return "var(--border-critical-selected)"
  if (status === "warning") return "var(--border-warning-selected)"
  if (status === "ok") return "var(--border-success-selected)"
  return "var(--border-active)"
}

function statusTextClass(status: AgentQuota["status"]) {
  if (status === "critical") return "text-icon-critical-base"
  if (status === "warning") return "text-icon-warning-base"
  if (status === "ok") return "text-icon-success-base"
  return "text-text-weak"
}

export function formatResetLabel(
  iso: string | undefined,
  locale: string,
  t: ReturnType<typeof useLanguage>["t"],
): string | undefined {
  if (!iso) return undefined
  const date = new Date(iso)
  const ms = date.getTime()
  if (Number.isNaN(ms)) return undefined
  const diffMs = ms - Date.now()
  if (diffMs > 0 && diffMs < 14 * 24 * 60 * 60 * 1000) {
    const totalMinutes = Math.max(1, Math.round(diffMs / 60_000))
    const days = Math.floor(totalMinutes / (60 * 24))
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
    const minutes = totalMinutes % 60
    const isZh = locale.toLowerCase().startsWith("zh")
    const parts: string[] = []
    if (days > 0) parts.push(isZh ? `${days}天` : `${days}d`)
    if (hours > 0) parts.push(isZh ? `${hours}小时` : `${hours}h`)
    if (days === 0 && minutes > 0) parts.push(isZh ? `${minutes}分` : `${minutes}m`)
    const rel = parts.join(isZh ? "" : " ")
    if (rel) return t("prompt.channel.quota.resetsIn", { time: rel })
  }
  const formatted = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(Math.abs(diffMs) < 30 * 24 * 60 * 60 * 1000 ? { hour: "2-digit", minute: "2-digit" } : {}),
  }).format(date)
  return t("prompt.channel.quota.resetsAt", { time: formatted })
}

export function ChannelQuotaRing(props: {
  quota?: AgentQuota
  loading?: boolean
  size?: number
  class?: string
}) {
  const available = () => Boolean(props.quota?.available)
  const size = () => props.size ?? 15
  const remaining = () => toPercent(props.quota?.remainingPercent ?? 0)
  const exhausted = () => props.quota?.status === "critical" && remaining() <= 0
  const trackColor = () =>
    exhausted()
      ? "color-mix(in srgb, var(--border-critical-selected) 45%, transparent)"
      : "light-dark(var(--border-weak-base), rgba(255, 255, 255, 0.22))"

  return (
    <Show when={available()}>
      <span
        data-slot="channel-quota-ring"
        data-advisor={props.quota?.advisor}
        data-status={props.quota?.status}
        data-remaining={String(remaining())}
        class={`relative inline-flex shrink-0 items-center justify-center ${props.loading ? "opacity-65 animate-pulse" : ""} ${props.class ?? ""}`}
        style={{ width: `${size()}px`, height: `${size()}px` }}
        aria-hidden="true"
      >
        <ProgressCircle
          size={size()}
          strokeWidth={2.2}
          percentage={remaining()}
          status={mapQuotaStatusToCircle(props.quota?.status)}
          style={{
            "--progress-circle-background": trackColor(),
          }}
        />
        <Show when={exhausted()}>
          <span
            class="pointer-events-none absolute rounded-full"
            style={{
              width: "4px",
              height: "4px",
              "background-color": "var(--border-critical-selected)",
            }}
          />
        </Show>
      </span>
    </Show>
  )
}

export function ChannelQuotaTooltipContent(props: {
  label: string
  quota: AgentQuota
  loading?: boolean
  locked?: boolean
}) {
  const language = useLanguage()
  const title = () => props.quota.plan || props.label
  const headline = () => {
    if (props.quota.summary) return props.quota.summary
    if (typeof props.quota.remainingPercent === "number") return `${props.quota.remainingPercent}%`
    return ""
  }

  return (
    <div data-component="channel-quota-tooltip" class="flex flex-col gap-2">
      <div class="flex items-center justify-between gap-3">
        <span class="truncate text-12-medium font-semibold text-text-strong">{title()}</span>
        <Show when={headline()}>
          {(value) => (
            <span class={`shrink-0 text-12-medium font-semibold tabular-nums ${statusTextClass(props.quota.status)}`}>
              {props.quota.windows[0]?.id === "balance"
                ? value()
                : language.t("prompt.channel.quota.remaining", { value: value() })}
            </span>
          )}
        </Show>
      </div>

      <Show when={props.quota.windows.length > 0}>
        <div class="flex flex-col gap-2">
          <For each={props.quota.windows}>
            {(win) => {
              const st = () => windowStatus(win, props.quota.status)
              const resetText = () => formatResetLabel(win.resetAt, language.intl(), language.t)
              const rightLabel = () => (win.detail ? win.detail : `${win.remainingPercent}%`)
              return (
                <div class="flex flex-col gap-1">
                  <div class="flex items-baseline justify-between gap-2 text-11-regular">
                    <span class="min-w-0 truncate text-text-base">{win.label}</span>
                    <span class="shrink-0 tabular-nums text-text-strong font-medium">{rightLabel()}</span>
                  </div>
                  <div class="h-1 w-full overflow-hidden rounded-full bg-border-weak-base/60">
                    <div
                      class="h-full rounded-full transition-[width] duration-300"
                      style={{
                        width: `${toPercent(win.remainingPercent)}%`,
                        "background-color": statusBarColor(st()),
                      }}
                    />
                  </div>
                  <Show when={resetText()}>
                    {(text) => <div class="text-[10px] leading-3.5 text-text-weak">{text()}</div>}
                  </Show>
                </div>
              )
            }}
          </For>
        </div>
      </Show>

      <Show when={props.locked || props.loading}>
        <div class="flex items-center justify-between gap-2 border-t border-border-weak-base/60 pt-1.5 text-[10px] leading-3.5 text-text-weak">
          <Show when={props.locked}>
            <span>{language.t("prompt.channel.quota.clickRefresh")}</span>
          </Show>
          <Show when={props.loading}>
            <span>{language.t("prompt.channel.quota.refreshing")}</span>
          </Show>
        </div>
      </Show>
    </div>
  )
}
