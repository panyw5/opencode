import { execFile, spawn } from "node:child_process"
import * as fs from "node:fs/promises"
import { readFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import * as Log from "@opencode-ai/core/util/log"
import { parseDshCredentials } from "@opencode-ai/util/dsh-credentials"
import type { Config } from "@/config/config"
import type { AgentQuota, AgentQuotaWindow } from "@/session/channel-schema"
import type { Advisor } from "@/session/external-schema"
import { resolveExternalCli, type ExternalCliID } from "@/tool/external-cli"
import {
  ANTIGRAVITY_TOKEN_FILES,
  antigravityAcpDir,
  resolveAntigravityAuthConfig,
} from "./antigravity-profile"
import { claudeKeychainServiceName, resolveAgentProfileRuntime } from "./agent-profiles"
import type { AcpConfig } from "./schema"

const execFileAsync = promisify(execFile)
const log = Log.create({ service: "agent-backend.quota" })

const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g

/** Advisors that have a live quota or balance probe implemented. */
export const QUOTA_SUPPORTED_ADVISORS = new Set<Advisor>([
  "codex",
  "claude",
  "kiro",
  "antigravity",
  "dsh",
  "grok",
])

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function quotaStatusFromRemaining(remainingPercent: number, exhausted = false): AgentQuota["status"] {
  if (exhausted || remainingPercent <= 15) return "critical"
  if (remainingPercent <= 35) return "warning"
  return "ok"
}

function unavailableQuota(advisor: Advisor, reason: string, checkedAt = Date.now()): AgentQuota {
  return {
    advisor,
    available: false,
    status: "unknown",
    windows: [],
    checkedAt,
    reason,
  }
}

function normalizeResetIso(value: unknown): string | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 86400) return undefined
    const ms = value > 1e12 ? value : value * 1000
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const date = new Date(trimmed)
    if (Number.isNaN(date.getTime()) || date.getTime() <= 86400_000) return undefined
    return date.toISOString()
  }
  return undefined
}

function formatDurationWindow(mins: unknown): string {
  if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0) return "Limit"
  if (mins >= 10080 && mins % 10080 === 0) {
    const weeks = mins / 10080
    return weeks === 1 ? "Weekly" : `${weeks}w`
  }
  if (mins >= 1440 && mins % 1440 === 0) {
    const days = mins / 1440
    return days === 7 ? "Weekly" : `${days}d`
  }
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`
  return `${Math.round(mins)}m`
}

function formatPlanLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined
  const value = raw.trim()
  const known: Record<string, string> = {
    prolite: "Pro Lite",
    pro: "Pro",
    plus: "Plus",
    max: "Max",
    team: "Team",
    enterprise: "Enterprise",
    free: "Free",
  }
  return known[value.toLowerCase()] ?? value
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "0"
  if (Math.abs(value) >= 1000) return value.toLocaleString("en-US", { maximumFractionDigits: 1 })
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, "")
}

function formatCurrency(currency: string, amount: number): string {
  const code = currency.toUpperCase()
  const formatted = amount.toFixed(2)
  if (code === "CNY" || code === "RMB") return `¥${formatted}`
  if (code === "USD") return `$${formatted}`
  if (code === "EUR") return `€${formatted}`
  return `${formatted} ${code}`
}

function flagValue(command: readonly string[] | undefined, name: string): string | undefined {
  if (!command?.length) return undefined
  const variants = [`--${name}`, `--${name.replaceAll("-", "_")}`]
  for (const variant of variants) {
    const index = command.findIndex((arg) => arg === variant)
    if (index >= 0 && command[index + 1]) return command[index + 1]
    const inline = command.find((arg) => arg.startsWith(`${variant}=`))
    if (inline) return inline.slice(variant.length + 1)
  }
  return undefined
}

function resolveCliSafe(
  id: ExternalCliID,
  info?: Pick<Config.Info, "external_agents">,
  extraEnv?: Record<string, string>,
) {
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv }
  try {
    const resolved = resolveExternalCli(id, info?.external_agents?.[id], mergedEnv)
    return {
      binary: resolved.binary,
      home: resolved.home,
      env: { ...mergedEnv, ...resolved.env },
    }
  } catch (error) {
    log.debug(`cli resolve failed advisor=${id} error=${String(error)}`)
    return undefined
  }
}

/** Parse Codex app-server `account/rateLimits/read` result into unified AgentQuota. */
export function parseCodexRateLimitsResult(result: unknown, checkedAt = Date.now()): AgentQuota {
  if (!result || typeof result !== "object") {
    return unavailableQuota("codex", "Empty Codex rate limits response", checkedAt)
  }
  const payload = result as Record<string, unknown>
  const snapshots: Array<{ id: string; data: Record<string, unknown> }> = []
  const byId = payload.rateLimitsByLimitId
  if (byId && typeof byId === "object") {
    for (const [id, value] of Object.entries(byId as Record<string, unknown>)) {
      if (value && typeof value === "object") snapshots.push({ id, data: value as Record<string, unknown> })
    }
  }
  if (snapshots.length === 0 && payload.rateLimits && typeof payload.rateLimits === "object") {
    const single = payload.rateLimits as Record<string, unknown>
    snapshots.push({
      id: typeof single.limitId === "string" && single.limitId ? single.limitId : "codex",
      data: single,
    })
  }
  if (snapshots.length === 0) {
    return unavailableQuota("codex", "No Codex rate limit buckets present", checkedAt)
  }

  const windows: AgentQuotaWindow[] = []
  let plan: string | undefined
  let exhausted = false
  const multipleBuckets = snapshots.length > 1

  for (const snapshot of snapshots) {
    const data = snapshot.data
    if (!plan) plan = formatPlanLabel(data.planType)
    if (data.rateLimitReachedType != null || data.spendControlReached === true) exhausted = true
    const prefix =
      multipleBuckets && typeof data.limitName === "string" && data.limitName.trim()
        ? `${data.limitName.trim()} · `
        : multipleBuckets
          ? `${snapshot.id} · `
          : ""
    for (const slot of ["primary", "secondary"] as const) {
      const rawWindow = data[slot]
      if (!rawWindow || typeof rawWindow !== "object") continue
      const win = rawWindow as Record<string, unknown>
      if (typeof win.usedPercent !== "number" || !Number.isFinite(win.usedPercent)) continue
      const usedPercent = clampPercent(win.usedPercent)
      const remainingPercent = clampPercent(100 - win.usedPercent)
      const resetAt = normalizeResetIso(win.resetsAt)
      windows.push({
        id: `${snapshot.id}-${slot}`,
        label: `${prefix}${formatDurationWindow(win.windowDurationMins)}`,
        remainingPercent,
        usedPercent,
        ...(resetAt ? { resetAt } : {}),
      })
    }
  }

  if (windows.length === 0) {
    return unavailableQuota("codex", "Codex returned no numeric rate limit windows", checkedAt)
  }

  const remainingPercent = Math.min(...windows.map((w) => w.remainingPercent))
  const status = quotaStatusFromRemaining(remainingPercent, exhausted)
  return {
    advisor: "codex",
    available: true,
    status,
    remainingPercent,
    ...(plan ? { plan: `Codex ${plan}` } : {}),
    summary: `${remainingPercent}%`,
    windows,
    checkedAt,
  }
}

/** Parse Claude `get_usage` control response or OAuth `/api/oauth/usage` payload. */
export function parseClaudeUsageResult(result: unknown, checkedAt = Date.now()): AgentQuota {
  if (!result || typeof result !== "object") {
    return unavailableQuota("claude", "Empty Claude usage response", checkedAt)
  }
  const payload = result as Record<string, unknown>

  // Support both `get_usage` control response (`{ rate_limits_available, rate_limits, subscription_type }`)
  // and direct OAuth `/api/oauth/usage` response (`{ five_hour, seven_day, ... }`).
  const isControlResponse = "rate_limits_available" in payload || "rate_limits" in payload
  if (isControlResponse && payload.rate_limits_available === false) {
    return unavailableQuota("claude", "Rate limits unavailable for current Claude auth mode", checkedAt)
  }
  const limits = (
    isControlResponse ? payload.rate_limits : payload
  ) as Record<string, unknown> | null | undefined
  if (!limits || typeof limits !== "object") {
    return unavailableQuota("claude", "No Claude rate limits payload", checkedAt)
  }

  const windows: AgentQuotaWindow[] = []
  const pushWindow = (id: string, label: string, raw: unknown) => {
    if (!raw || typeof raw !== "object") return
    const item = raw as Record<string, unknown>
    if (typeof item.utilization !== "number" || !Number.isFinite(item.utilization)) return
    const usedPercent = clampPercent(item.utilization)
    const remainingPercent = clampPercent(100 - item.utilization)
    const resetAt = normalizeResetIso(item.resets_at)
    windows.push({
      id,
      label,
      remainingPercent,
      usedPercent,
      ...(resetAt ? { resetAt } : {}),
    })
  }

  pushWindow("five_hour", "5h", limits.five_hour)
  pushWindow("seven_day", "Weekly", limits.seven_day)
  const modelScoped = Array.isArray(limits.model_scoped) ? limits.model_scoped : []
  if (modelScoped.length > 0) {
    for (const [idx, item] of modelScoped.entries()) {
      if (!item || typeof item !== "object") continue
      const entry = item as Record<string, unknown>
      const name = typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name.trim() : `Model ${idx + 1}`
      pushWindow(`model-${idx}`, `Weekly · ${name}`, entry)
    }
  } else {
    pushWindow("seven_day_opus", "Weekly · Opus", limits.seven_day_opus)
    pushWindow("seven_day_sonnet", "Weekly · Sonnet", limits.seven_day_sonnet)
  }

  const extra = limits.extra_usage
  let extraWindow: AgentQuotaWindow | undefined
  if (extra && typeof extra === "object") {
    const ex = extra as Record<string, unknown>
    if (
      ex.is_enabled === true &&
      typeof ex.monthly_limit === "number" &&
      ex.monthly_limit > 0 &&
      typeof ex.used_credits === "number"
    ) {
      const usedPct =
        typeof ex.utilization === "number" && Number.isFinite(ex.utilization)
          ? clampPercent(ex.utilization)
          : clampPercent((ex.used_credits / ex.monthly_limit) * 100)
      const remPct = clampPercent(100 - usedPct)
      const currency = typeof ex.currency === "string" && ex.currency ? ex.currency : "USD"
      const remainingAmount = Math.max(0, ex.monthly_limit - ex.used_credits)
      extraWindow = {
        id: "extra_usage",
        label: "Extra usage",
        remainingPercent: remPct,
        usedPercent: usedPct,
        detail: `${formatCurrency(currency, remainingAmount)} / ${formatCurrency(currency, ex.monthly_limit)}`,
      }
    }
  }

  if (windows.length === 0 && !extraWindow) {
    return unavailableQuota("claude", "Claude returned no active rate limit windows", checkedAt)
  }

  const coreRemaining = windows.length > 0 ? Math.min(...windows.map((w) => w.remainingPercent)) : extraWindow!.remainingPercent
  const allWindows = extraWindow ? [...windows, extraWindow] : windows
  const planTier = formatPlanLabel(payload.subscription_type)

  return {
    advisor: "claude",
    available: true,
    status: quotaStatusFromRemaining(coreRemaining),
    remainingPercent: coreRemaining,
    ...(planTier ? { plan: `Claude ${planTier}` } : {}),
    summary: `${coreRemaining}%`,
    windows: allWindows,
    checkedAt,
  }
}

/** Parse `agy usage --json` output into unified AgentQuota. */
export function parseAntigravityUsageOutput(raw: string, checkedAt = Date.now()): AgentQuota {
  let json: Record<string, unknown>
  try {
    json = JSON.parse(raw.trim()) as Record<string, unknown>
  } catch (error) {
    return unavailableQuota("antigravity", `Failed to parse agy usage JSON: ${String(error)}`, checkedAt)
  }
  const command = json.command as Record<string, unknown> | undefined
  const data = command?.data as Record<string, unknown> | undefined
  const groups = Array.isArray(data?.groups) ? data.groups : []
  const windows: AgentQuotaWindow[] = []

  for (const group of groups) {
    if (!group || typeof group !== "object") continue
    const g = group as Record<string, unknown>
    const groupName = typeof g.name === "string" && g.name.trim() ? g.name.trim() : "Quota"
    const buckets = Array.isArray(g.buckets) ? g.buckets : []
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object") continue
      const b = bucket as Record<string, unknown>
      if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) continue
      const remainingPercent = clampPercent(b.remaining_fraction * 100)
      const usedPercent = clampPercent(100 - remainingPercent)
      const winType =
        b.window === "5h"
          ? "5h"
          : b.window === "weekly"
            ? "Weekly"
            : typeof b.name === "string" && b.name.trim()
              ? b.name.trim()
              : "Limit"
      const resetAt = normalizeResetIso(b.reset_time)
      windows.push({
        id: typeof b.id === "string" && b.id ? b.id : `${groupName}-${winType}`,
        label: `${groupName} · ${winType}`,
        remainingPercent,
        usedPercent,
        ...(resetAt ? { resetAt } : {}),
      })
    }
  }

  if (windows.length === 0) {
    return unavailableQuota("antigravity", "Antigravity returned no quota buckets", checkedAt)
  }

  const remainingPercent = Math.min(...windows.map((w) => w.remainingPercent))
  return {
    advisor: "antigravity",
    available: true,
    status: quotaStatusFromRemaining(remainingPercent),
    remainingPercent,
    plan: "Antigravity",
    summary: `${remainingPercent}%`,
    windows,
    checkedAt,
  }
}

/** Parse `kiro-cli --v2 chat --no-interactive "/usage"` text output into unified AgentQuota. */
export function parseKiroUsageOutput(raw: string, checkedAt = Date.now()): AgentQuota {
  const clean = raw.replace(ANSI_ESCAPE, "")
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  let plan: string | undefined
  let planResetAt: string | undefined
  let totalUsed = 0
  let totalLimit = 0
  const windows: AgentQuotaWindow[] = []
  let bonusIndex = 0

  for (const line of lines) {
    // e.g. "Estimated Usage | resets on 2027-01-01 | KIRO PRO"
    const header = /Estimated Usage\s*\|\s*resets on\s+([0-9]{4}-[0-9]{2}-[0-9]{2})\s*\|\s*(.+)$/i.exec(line)
    if (header) {
      planResetAt = normalizeResetIso(`${header[1]}T00:00:00Z`)
      plan = header[2]?.trim() || undefined
      continue
    }

    // e.g. "Credits (1000.00 of 1000 covered in plan), 100.0%"
    const planCredits = /Credits\s*\(\s*([\d,.]+)\s+of\s+([\d,.]+)\s+covered in plan\s*\)(?:,\s*([\d.]+)%)?/i.exec(line)
    if (planCredits) {
      const used = Number.parseFloat(planCredits[1]!.replaceAll(",", ""))
      const limit = Number.parseFloat(planCredits[2]!.replaceAll(",", ""))
      if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
        const remaining = Math.max(0, limit - used)
        const usedPercent = clampPercent((used / limit) * 100)
        const remainingPercent = clampPercent((remaining / limit) * 100)
        totalUsed += Math.min(used, limit)
        totalLimit += limit
        windows.push({
          id: "plan",
          label: "Plan credits",
          remainingPercent,
          usedPercent,
          ...(planResetAt ? { resetAt: planResetAt } : {}),
          detail: `${formatCompactNumber(remaining)} / ${formatCompactNumber(limit)}`,
        })
      }
      continue
    }

    // e.g. "Kiro re:Invent bonus credits: 684.26/10000 credits used, expires in 54 days"
    // e.g. "Trial credits: 29.84/500 credits used, expires in 357 days"
    const bonus = /^(.+?):\s*([\d,.]+)\s*\/\s*([\d,.]+)\s*credits?\s+used(?:,\s*expires\s+in\s+(.+))?$/i.exec(line)
    if (bonus) {
      const label = bonus[1]!.trim()
      const used = Number.parseFloat(bonus[2]!.replaceAll(",", ""))
      const limit = Number.parseFloat(bonus[3]!.replaceAll(",", ""))
      const expiry = bonus[4]?.trim()
      if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
        const remaining = Math.max(0, limit - used)
        const usedPercent = clampPercent((used / limit) * 100)
        const remainingPercent = clampPercent((remaining / limit) * 100)
        totalUsed += Math.min(used, limit)
        totalLimit += limit
        bonusIndex += 1
        windows.push({
          id: `bonus-${bonusIndex}`,
          label,
          remainingPercent,
          usedPercent,
          detail: `${formatCompactNumber(remaining)} / ${formatCompactNumber(limit)}${expiry ? ` · ${expiry}` : ""}`,
        })
      }
    }
  }

  if (windows.length === 0 || totalLimit <= 0) {
    return unavailableQuota("kiro", "Unable to parse Kiro usage output", checkedAt)
  }

  const totalRemaining = Math.max(0, totalLimit - totalUsed)
  const remainingPercent = clampPercent((totalRemaining / totalLimit) * 100)
  return {
    advisor: "kiro",
    available: true,
    status: quotaStatusFromRemaining(remainingPercent),
    remainingPercent,
    ...(plan ? { plan } : { plan: "Kiro" }),
    summary: `${remainingPercent}%`,
    windows,
    checkedAt,
  }
}

/** Parse DeepSeek `/user/balance` response into unified AgentQuota. */
export function parseDeepSeekBalanceResult(result: unknown, checkedAt = Date.now()): AgentQuota {
  if (!result || typeof result !== "object") {
    return unavailableQuota("dsh", "Empty DeepSeek balance response", checkedAt)
  }
  const payload = result as Record<string, unknown>
  const isAvailable = payload.is_available === true
  const infos = Array.isArray(payload.balance_infos) ? payload.balance_infos : []
  const primary = infos[0] as Record<string, unknown> | undefined
  if (!primary) {
    return unavailableQuota("dsh", "No DeepSeek balance info returned", checkedAt)
  }
  const currency = typeof primary.currency === "string" && primary.currency.trim() ? primary.currency.trim() : "CNY"
  const total = Number.parseFloat(String(primary.total_balance ?? "0"))
  const granted = Number.parseFloat(String(primary.granted_balance ?? "0"))
  const toppedUp = Number.parseFloat(String(primary.topped_up_balance ?? "0"))
  if (!Number.isFinite(total)) {
    return unavailableQuota("dsh", "Invalid DeepSeek balance number", checkedAt)
  }

  const lowThreshold = currency.toUpperCase() === "CNY" || currency.toUpperCase() === "RMB" ? 5 : 1
  let status: AgentQuota["status"]
  let remainingPercent: number
  if (!isAvailable || total <= 0) {
    status = "critical"
    remainingPercent = 0
  } else if (total < lowThreshold) {
    status = "warning"
    remainingPercent = Math.max(15, Math.min(35, Math.round((total / lowThreshold) * 35)))
  } else {
    status = "ok"
    remainingPercent = 100
  }

  const formattedTotal = formatCurrency(currency, total)
  const parts: string[] = []
  if (Number.isFinite(toppedUp) && toppedUp > 0 && Number.isFinite(granted) && granted > 0) {
    parts.push(`${formatCurrency(currency, toppedUp)} + ${formatCurrency(currency, granted)}`)
  }
  const windows: AgentQuotaWindow[] = [
    {
      id: "balance",
      label: "API Balance",
      remainingPercent,
      usedPercent: 100 - remainingPercent,
      detail: parts.length ? `${formattedTotal} (${parts.join(", ")})` : formattedTotal,
    },
  ]

  return {
    advisor: "dsh",
    available: true,
    status,
    remainingPercent,
    plan: "DeepSeek API",
    summary: formattedTotal,
    windows,
    checkedAt,
  }
}

/** Best-effort parser for `grok usage --json` when Grok leader service is active. */
export function parseGrokUsageOutput(raw: string, checkedAt = Date.now()): AgentQuota {
  let json: unknown
  try {
    json = JSON.parse(raw.trim())
  } catch {
    return unavailableQuota("grok", "Grok usage did not return JSON", checkedAt)
  }
  if (!json || typeof json !== "object") {
    return unavailableQuota("grok", "Empty Grok usage payload", checkedAt)
  }
  const payload = json as Record<string, unknown>
  const windows: AgentQuotaWindow[] = []
  const extract = (id: string, label: string, obj: Record<string, unknown>) => {
    const used =
      typeof obj.usedPercent === "number"
        ? obj.usedPercent
        : typeof obj.utilization === "number"
          ? obj.utilization
          : typeof obj.used_percent === "number"
            ? obj.used_percent
            : undefined
    const rem =
      typeof obj.remainingPercent === "number"
        ? obj.remainingPercent
        : typeof obj.remaining_percent === "number"
          ? obj.remaining_percent
          : typeof obj.remaining_fraction === "number"
            ? obj.remaining_fraction * 100
            : used !== undefined
              ? 100 - used
              : undefined
    if (rem === undefined || !Number.isFinite(rem)) return
    const remainingPercent = clampPercent(rem)
    const usedPercent = used !== undefined && Number.isFinite(used) ? clampPercent(used) : clampPercent(100 - remainingPercent)
    const resetAt = normalizeResetIso(obj.resetsAt ?? obj.resets_at ?? obj.reset_time)
    windows.push({ id, label, remainingPercent, usedPercent, ...(resetAt ? { resetAt } : {}) })
  }

  if (Array.isArray(payload.windows)) {
    for (const [idx, item] of payload.windows.entries()) {
      if (item && typeof item === "object") {
        const w = item as Record<string, unknown>
        extract(String(w.id ?? `window-${idx}`), String(w.label ?? w.name ?? `Window ${idx + 1}`), w)
      }
    }
  } else {
    extract("primary", "Plan limit", payload)
  }

  if (windows.length === 0) {
    return unavailableQuota("grok", "Grok usage JSON contained no limit windows", checkedAt)
  }
  const remainingPercent = Math.min(...windows.map((w) => w.remainingPercent))
  return {
    advisor: "grok",
    available: true,
    status: quotaStatusFromRemaining(remainingPercent),
    remainingPercent,
    plan: formatPlanLabel(payload.plan ?? payload.planType) ?? "Grok",
    summary: `${remainingPercent}%`,
    windows,
    checkedAt,
  }
}

async function fetchCodexQuota(
  info: Pick<Config.Info, "external_agents"> | undefined,
  backend: AcpConfig | undefined,
  signal: AbortSignal,
  profileID?: string,
): Promise<AgentQuota> {
  const checkedAt = Date.now()
  const resolved = resolveCliSafe("codex", info, backend?.env)
  if (!resolved) return unavailableQuota("codex", "Codex CLI not found", checkedAt)

  const runtime = await resolveAgentProfileRuntime({
    advisor: "codex",
    profileID,
    fallbackHome: resolved.home,
    baseEnv: resolved.env,
  })

  log.debug(`fetch codex quota binary=${resolved.binary} profile=${runtime.profile.id} isolated=${runtime.isolated}`)
  return new Promise<AgentQuota>((resolve) => {
    let settled = false
    const finish = (quota: AgentQuota) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      try {
        child.kill()
      } catch {}
      resolve(quota)
    }

    const child = spawn(resolved.binary, ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: runtime.env,
      windowsHide: true,
    })

    const onAbort = () => finish(unavailableQuota("codex", "Codex quota probe aborted", Date.now()))
    signal.addEventListener("abort", onAbort, { once: true })
    const timer = setTimeout(
      () => finish(unavailableQuota("codex", "Codex app-server timed out", Date.now())),
      10_000,
    )

    let buf = ""
    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-1000)
    })
    child.on("error", (error) => {
      finish(unavailableQuota("codex", `Codex spawn failed: ${error.message}`, Date.now()))
    })
    child.on("close", (code) => {
      if (!settled) {
        finish(unavailableQuota("codex", `Codex app-server exited code=${code} ${stderr.trim()}`.trim(), Date.now()))
      }
    })
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8")
      const lines = buf.split("\n")
      buf = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.trim()) continue
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (msg.id === 1) {
          child.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }) + "\n",
          )
        } else if (msg.id === 2) {
          if (msg.error) {
            finish(unavailableQuota("codex", `Codex rateLimits error: ${JSON.stringify(msg.error)}`, Date.now()))
          } else {
            finish(parseCodexRateLimitsResult(msg.result, Date.now()))
          }
        }
      }
    })

    child.stdin.on("error", () => {})
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "opencode", version: "1.0" }, capabilities: {} },
      }) + "\n",
    )
  })
}

async function readClaudeOAuthToken(configHome: string, envToken?: string): Promise<string | undefined> {
  if (envToken?.trim()) return envToken.trim()

  // 1. Check <configHome>/.credentials.json (Linux / Windows / custom configHome)
  try {
    const raw = await readFile(path.join(configHome, ".credentials.json"), "utf8")
    const parsed = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: string; expiresAt?: number } }
    const token = parsed.claudeAiOauth?.accessToken?.trim()
    const expiresAt = parsed.claudeAiOauth?.expiresAt
    if (token && (!expiresAt || expiresAt > Date.now())) return token
  } catch {
    // file absent or unreadable
  }

  // 2. macOS Keychain fallback (supports both default ~/.claude and hashed CLAUDE_CONFIG_DIR service names)
  if (process.platform === "darwin") {
    const service = claudeKeychainServiceName(configHome)
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-s", service, "-w"],
        { timeout: 3000, windowsHide: true },
      )
      const parsed = JSON.parse(stdout.trim()) as { claudeAiOauth?: { accessToken?: string; expiresAt?: number } }
      const token = parsed.claudeAiOauth?.accessToken?.trim()
      const expiresAt = parsed.claudeAiOauth?.expiresAt
      if (token && (!expiresAt || expiresAt > Date.now())) return token
    } catch {
      // keychain item missing or locked
    }
  }
  return undefined
}

async function fetchClaudeQuota(
  info: Pick<Config.Info, "external_agents"> | undefined,
  backend: AcpConfig | undefined,
  signal: AbortSignal,
  profileID?: string,
): Promise<AgentQuota> {
  const checkedAt = Date.now()
  const resolved = resolveCliSafe("claude", info, backend?.env)
  const runtime = await resolveAgentProfileRuntime({
    advisor: "claude",
    profileID,
    fallbackHome: resolved?.home,
    baseEnv: resolved?.env,
  })

  // Primary: Claude Code's native stream-json control protocol (`get_usage`).
  if (resolved) {
    log.debug(`fetch claude quota via cli binary=${resolved.binary} profile=${runtime.profile.id} isolated=${runtime.isolated}`)
    const cliOutcome = await new Promise<{ ok: boolean; quota?: AgentQuota; explicitUnavailable?: boolean }>((resolve) => {
      let settled = false
      const finish = (value: { ok: boolean; quota?: AgentQuota; explicitUnavailable?: boolean }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        try {
          child.kill()
        } catch {}
        resolve(value)
      }

      const child = spawn(
        resolved.binary,
        ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: runtime.env,
          windowsHide: true,
        },
      )

      const onAbort = () => finish({ ok: false })
      signal.addEventListener("abort", onAbort, { once: true })
      const timer = setTimeout(() => finish({ ok: false }), 8_000)

      let buf = ""
      child.on("error", () => finish({ ok: false }))
      child.on("close", () => finish({ ok: false }))
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8")
        const lines = buf.split("\n")
        buf = lines.pop() ?? ""
        for (const line of lines) {
          if (!line.trim()) continue
          let msg: Record<string, unknown>
          try {
            msg = JSON.parse(line) as Record<string, unknown>
          } catch {
            continue
          }
          if (msg.type === "control_response" && msg.response && typeof msg.response === "object") {
            const resp = msg.response as Record<string, unknown>
            if (resp.request_id !== "quota") continue
            if (resp.subtype === "success") {
              const payload = resp.response as Record<string, unknown> | undefined
              const parsed = parseClaudeUsageResult(payload, Date.now())
              finish({
                ok: true,
                quota: parsed,
                explicitUnavailable: payload?.rate_limits_available === false,
              })
            } else {
              finish({ ok: false })
            }
          }
        }
      })

      child.stdin.on("error", () => {})
      child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: "quota",
          request: { subtype: "get_usage", skip_behaviors: true },
        }) + "\n",
      )
    })

    if (cliOutcome.ok && cliOutcome.quota) {
      if (cliOutcome.quota.available || cliOutcome.explicitUnavailable) return cliOutcome.quota
    }
  }

  // Fallback: direct Anthropic OAuth usage endpoint if OAuth credentials are available.
  const configHome = runtime.home
  const token = await readClaudeOAuthToken(configHome, runtime.env.CLAUDE_CODE_OAUTH_TOKEN)
  if (!token) {
    return unavailableQuota("claude", "Claude rate limits unavailable (no active OAuth session)", Date.now())
  }
  try {
    const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    })
    if (!response.ok) {
      return unavailableQuota("claude", `Claude OAuth usage HTTP ${response.status}`, Date.now())
    }
    const json = await response.json()
    return parseClaudeUsageResult(json, Date.now())
  } catch (error) {
    return unavailableQuota("claude", `Claude OAuth usage failed: ${String(error)}`, Date.now())
  }
}

async function fetchKiroQuota(
  info: Pick<Config.Info, "external_agents"> | undefined,
  backend: AcpConfig | undefined,
  signal: AbortSignal,
): Promise<AgentQuota> {
  const checkedAt = Date.now()
  const resolved = resolveCliSafe("kiro", info, backend?.env)
  if (!resolved) return unavailableQuota("kiro", "Kiro CLI not found", checkedAt)

  log.debug(`fetch kiro quota binary=${resolved.binary}`)
  try {
    const { stdout, stderr } = await execFileAsync(
      resolved.binary,
      ["--v2", "chat", "--no-interactive", "/usage"],
      {
        env: resolved.env,
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        signal,
      },
    )
    const parsed = parseKiroUsageOutput(`${stdout}\n${stderr}`, Date.now())
    return parsed
  } catch (error) {
    return unavailableQuota("kiro", `Kiro usage command failed: ${String(error)}`, Date.now())
  }
}

async function fetchAntigravityQuota(
  info: Pick<Config.Info, "external_agents"> | undefined,
  backend: AcpConfig | undefined,
  signal: AbortSignal,
  profileID?: string,
): Promise<AgentQuota> {
  const checkedAt = Date.now()
  const resolved = resolveCliSafe("antigravity", info, backend?.env)
  if (!resolved) return unavailableQuota("antigravity", "Antigravity CLI (agy) not found", checkedAt)

  const auth = await resolveAntigravityAuthConfig(profileID)
  const planLabel = auth.displayName ? `Antigravity · ${auth.displayName}` : "Antigravity"
  let env: Record<string, string | undefined> = { ...resolved.env }
  let tempHome: string | undefined

  try {
    const configuredGemini = flagValue(backend?.command, "gemini-dir")
    if (configuredGemini && !profileID) {
      env.ANTIGRAVITY_GEMINI_DIR = path.isAbsolute(configuredGemini)
        ? configuredGemini
        : path.join(homedir(), configuredGemini)
    } else if (auth.isolated) {
      const acpDir = antigravityAcpDir(auth.id)
      let tokenSource: { name: string; fullPath: string } | undefined
      for (const name of ANTIGRAVITY_TOKEN_FILES) {
        const candidate = path.join(acpDir, name)
        const ok = await fs
          .stat(candidate)
          .then((s) => s.isFile() && s.size > 2)
          .catch(() => false)
        if (ok) {
          tokenSource = { name, fullPath: candidate }
          break
        }
      }
      if (!tokenSource) {
        return unavailableQuota(
          "antigravity",
          `Antigravity profile ${auth.displayName} is not signed in`,
          Date.now(),
        )
      }
      // `agy usage --json` reads file-backed OAuth tokens from `$HOME/.gemini/antigravity-cli/`.
      tempHome = await fs.mkdtemp(path.join(tmpdir(), "opencode-agy-quota-"))
      if (process.platform !== "win32") {
        await fs.chmod(tempHome, 0o700).catch(() => {})
      }
      const cliDir = path.join(tempHome, ".gemini", "antigravity-cli")
      await fs.mkdir(cliDir, { recursive: true, mode: 0o700 })
      const target = path.join(cliDir, tokenSource.name)
      if (process.platform === "win32") {
        await fs.copyFile(tokenSource.fullPath, target)
      } else {
        await fs.symlink(tokenSource.fullPath, target)
      }
      env = {
        ...resolved.env,
        HOME: tempHome,
        USERPROFILE: tempHome,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      }
      delete env.GEMINI_HOME
      delete env.ANTIGRAVITY_GEMINI_DIR
    }

    log.debug(`fetch antigravity quota binary=${resolved.binary} profile=${auth.id} isolated=${auth.isolated}`)
    const { stdout } = await execFileAsync(resolved.binary, ["usage", "--json"], {
      env,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      signal,
    })
    const parsed = parseAntigravityUsageOutput(stdout, Date.now())
    return parsed.available ? { ...parsed, plan: planLabel } : parsed
  } catch (error) {
    return unavailableQuota("antigravity", `Antigravity usage command failed: ${String(error)}`, Date.now())
  } finally {
    if (tempHome) {
      await fs.rm(tempHome, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function fetchDshQuota(
  info: Pick<Config.Info, "external_agents"> | undefined,
  backend: AcpConfig | undefined,
  signal: AbortSignal,
): Promise<AgentQuota> {
  const checkedAt = Date.now()
  const resolved = resolveCliSafe("dsh", info, backend?.env)
  const home = resolved?.home ?? process.env.DSH_HOME?.trim() ?? path.join(homedir(), ".dsh")
  const env = resolved?.env ?? { ...process.env, ...backend?.env }

  // Skip official DeepSeek balance API if a custom non-official base URL is configured.
  const baseUrlEnv = env.DEEPSEEK_BASE_URL?.trim()
  if (baseUrlEnv && !baseUrlEnv.startsWith("https://api.deepseek.com")) {
    return unavailableQuota("dsh", "Custom DEEPSEEK_BASE_URL configured", checkedAt)
  }
  for (const filename of ["settings.yaml", "settings.yaml.imported"]) {
    try {
      const settingsText = await readFile(path.join(home, filename), "utf8")
      const baseMatch = /^\s*baseURL:\s*(.+)$/m.exec(settingsText)
      const baseUrl = baseMatch?.[1]?.trim().replace(/^['"]|['"]$/g, "")
      if (baseUrl && !baseUrl.startsWith("https://api.deepseek.com")) {
        return unavailableQuota("dsh", "Custom DSH baseURL configured", checkedAt)
      }
      break
    } catch {
      // try next file
    }
  }

  let apiKey = env.DEEPSEEK_API_KEY?.trim()
  if (!apiKey) {
    try {
      const credsText = await readFile(path.join(home, ".credentials.yaml"), "utf8")
      const map = parseDshCredentials(credsText)
      apiKey = map.get("DEEPSEEK_API_KEY")?.trim()
    } catch {
      // credentials file absent
    }
  }
  if (!apiKey) {
    return unavailableQuota("dsh", "No DeepSeek API key configured", checkedAt)
  }

  log.debug(`fetch dsh quota via DeepSeek balance API home=${home}`)
  try {
    const response = await fetch("https://api.deepseek.com/user/balance", {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    })
    if (!response.ok) {
      return unavailableQuota("dsh", `DeepSeek balance HTTP ${response.status}`, Date.now())
    }
    const json = await response.json()
    return parseDeepSeekBalanceResult(json, Date.now())
  } catch (error) {
    return unavailableQuota("dsh", `DeepSeek balance request failed: ${String(error)}`, Date.now())
  }
}

async function fetchGrokQuota(
  info: Pick<Config.Info, "external_agents"> | undefined,
  backend: AcpConfig | undefined,
  signal: AbortSignal,
): Promise<AgentQuota> {
  const checkedAt = Date.now()
  const resolved = resolveCliSafe("grok", info, backend?.env)
  if (!resolved) return unavailableQuota("grok", "Grok CLI not found", checkedAt)

  log.debug(`fetch grok quota binary=${resolved.binary}`)
  try {
    const { stdout } = await execFileAsync(resolved.binary, ["usage", "--json"], {
      env: resolved.env,
      timeout: 5_000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      signal,
    })
    return parseGrokUsageOutput(stdout, Date.now())
  } catch (error) {
    return unavailableQuota("grok", `Grok usage unavailable: ${String(error)}`, Date.now())
  }
}

/** Collect live account quota or balance for an external ACP advisor. */
export async function probeAgentQuota(input: {
  advisor: Advisor
  profileID?: string
  config?: Pick<Config.Info, "external_agents" | "agent_backends">
  signal: AbortSignal
}): Promise<AgentQuota> {
  const started = Date.now()
  const rawBackend = input.config?.agent_backends?.[input.advisor]
  const backend = rawBackend?.type === "acp" ? rawBackend : undefined

  let result: AgentQuota
  switch (input.advisor) {
    case "codex":
      result = await fetchCodexQuota(input.config, backend, input.signal, input.profileID)
      break
    case "claude":
      result = await fetchClaudeQuota(input.config, backend, input.signal, input.profileID)
      break
    case "kiro":
      result = await fetchKiroQuota(input.config, backend, input.signal)
      break
    case "antigravity":
      result = await fetchAntigravityQuota(input.config, backend, input.signal, input.profileID)
      break
    case "dsh":
      result = await fetchDshQuota(input.config, backend, input.signal)
      break
    case "grok":
      result = await fetchGrokQuota(input.config, backend, input.signal)
      break
    default:
      result = unavailableQuota(input.advisor, `Quota probe not supported for ${input.advisor}`, Date.now())
      break
  }

  log.info(
    `probe advisor=${input.advisor} profile=${input.profileID ?? "default"} available=${result.available} status=${result.status} remaining=${result.remainingPercent ?? "none"} windows=${result.windows.length} elapsedMs=${Date.now() - started}${result.reason ? ` reason=${result.reason}` : ""}`,
  )
  return result
}
