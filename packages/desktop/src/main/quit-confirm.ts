import type { MessageBoxOptions } from "electron"
import type { QuitActivityKind, QuitConfirmView, QuitConfirmViewGroup } from "../preload/types"
export type QuitActivityItem = {
  kind: QuitActivityKind
  id: string
  sessionID?: string
  sessionTitle?: string
  directory?: string
  project?: string
  detail?: string
}
export type QuitActivity = {
  activeSessions: number
  backgroundShells: number
  backgroundTasks: number
  consultations?: number
  items: QuitActivityItem[]
}
export type QuitUpstream = {
  url: string
  username: string
  password: string
}
type Log = (message: string, meta?: Record<string, unknown>, level?: "info" | "warn") => void
const KINDS: QuitActivityKind[] = ["session", "shell", "task", "consultation"]
const VIEW_ITEM_LIMIT = 30
function count(activity: QuitActivity, kind: QuitActivityKind) {
  if (kind === "session") return activity.activeSessions
  if (kind === "shell") return activity.backgroundShells
  if (kind === "task") return activity.backgroundTasks
  return activity.consultations ?? 0
}
export function hasActiveWork(activity: QuitActivity | null | undefined): boolean {
  if (!activity) return false
  return KINDS.some((kind) => count(activity, kind) > 0)
}
function basename(directory: string) {
  return directory.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || directory
}
export function mergeQuitActivity(
  backend: QuitActivity | null | undefined,
  consultations: QuitActivityItem[] = [],
): QuitActivity {
  const items = backend?.items ?? []
  const titles = new Map(
    items.filter((item) => item.sessionID && item.sessionTitle).map((item) => [item.sessionID!, item] as const),
  )
  const extra = consultations.map((item) => {
    const known = item.sessionID ? titles.get(item.sessionID) : undefined
    const directory = item.directory ?? known?.directory
    return {
      ...item,
      ...(known?.sessionTitle && !item.sessionTitle ? { sessionTitle: known.sessionTitle } : {}),
      ...(directory ? { directory } : {}),
      ...(!item.project && (known?.project || directory)
        ? { project: known?.project ?? basename(directory!) }
        : {}),
    }
  })
  return {
    activeSessions: Math.max(0, backend?.activeSessions ?? 0),
    backgroundShells: Math.max(0, backend?.backgroundShells ?? 0),
    backgroundTasks: Math.max(0, backend?.backgroundTasks ?? 0),
    consultations: consultations.length,
    items: [...items, ...extra],
  }
}
function parseItem(value: unknown): QuitActivityItem | undefined {
  if (!value || typeof value !== "object") return
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== "string" || !KINDS.includes(raw.kind as QuitActivityKind)) return
  const text = (key: string) => (typeof raw[key] === "string" && raw[key] ? { [key]: raw[key] as string } : {})
  return {
    kind: raw.kind as QuitActivityKind,
    id: raw.id,
    ...text("sessionID"),
    ...text("sessionTitle"),
    ...text("directory"),
    ...text("project"),
    ...text("detail"),
  }
}
export async function fetchGlobalActivity(
  upstream: QuitUpstream | undefined,
  options?: {
    fetchImpl?: typeof fetch
    timeoutMs?: number
    log?: Log
  },
): Promise<QuitActivity | null> {
  if (!upstream) return null
  const fetchImpl = options?.fetchImpl ?? fetch
  const timeoutMs = options?.timeoutMs ?? 2000
  let endpoint: URL
  try {
    endpoint = new URL("/global/activity", upstream.url)
  } catch (error) {
    options?.log?.("quit activity invalid upstream url", { url: upstream.url, error: String(error) }, "warn")
    return null
  }
  const headers = new Headers()
  if (upstream.password) {
    const auth = Buffer.from(`${upstream.username}:${upstream.password}`).toString("base64")
    headers.set("authorization", `Basic ${auth}`)
  }
  try {
    const res = await fetchImpl(endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      options?.log?.("quit activity request failed", { status: res.status }, "warn")
      return null
    }
    const body = (await res.json()) as Partial<Record<keyof QuitActivity, unknown>>
    const number = (value: unknown) => (typeof value === "number" ? value : 0)
    const activity: QuitActivity = {
      activeSessions: number(body.activeSessions),
      backgroundShells: number(body.backgroundShells),
      backgroundTasks: number(body.backgroundTasks),
      items: Array.isArray(body.items) ? body.items.flatMap((item) => parseItem(item) ?? []) : [],
    }
    options?.log?.(
      "quit activity fetched",
      {
        activeSessions: activity.activeSessions,
        backgroundShells: activity.backgroundShells,
        backgroundTasks: activity.backgroundTasks,
        items: activity.items.length,
        titled: activity.items.filter((item) => item.sessionTitle).length,
      },
      "info",
    )
    return activity
  } catch (error) {
    options?.log?.("quit activity fetch error", { error: String(error) }, "warn")
    return null
  }
}
export function resolveQuitLocale(storedRaw: unknown, fallbackLocale: string): "zh" | "en" {
  const candidates: string[] = []
  if (typeof storedRaw === "string" && storedRaw.trim()) {
    try {
      const parsed = JSON.parse(storedRaw) as { locale?: unknown }
      if (typeof parsed?.locale === "string") candidates.push(parsed.locale)
    } catch {
      candidates.push(storedRaw)
    }
  } else if (storedRaw && typeof storedRaw === "object" && "locale" in storedRaw) {
    const locale = (storedRaw as { locale?: unknown }).locale
    if (typeof locale === "string") candidates.push(locale)
  }
  if (fallbackLocale) candidates.push(fallbackLocale)
  for (const raw of candidates) {
    const normalized = raw.trim().toLowerCase()
    if (!normalized) continue
    if (normalized.startsWith("zh")) return "zh"
    return "en"
  }
  return "en"
}
const TEXT = {
  zh: {
    title: "确认退出 OpenCode",
    message: "以下任务仍在运行，退出会中断它们。",
    warning: "退出后运行中的会话、Shell 与任务都会被终止。",
    cancel: "取消",
    confirm: "仍然退出",
    untitled: "未命名会话",
    unknownProject: "其他",
    kind: { session: "会话", shell: "Shell", task: "后台任务", consultation: "GPT-Pro 咨询" },
    summary: (kind: QuitActivityKind, n: number) =>
      ({
        session: `${n} 个活动会话`,
        shell: `${n} 个后台 Shell`,
        task: `${n} 个后台任务`,
        consultation: `${n} 个 GPT-Pro 咨询`,
      })[kind],
    more: (n: number) => `另有 ${n} 项未列出`,
  },
  en: {
    title: "Quit OpenCode?",
    message: "The following work is still running and will be interrupted.",
    warning: "Quitting stops running sessions, shells, and background tasks.",
    cancel: "Cancel",
    confirm: "Quit Anyway",
    untitled: "Untitled session",
    unknownProject: "Other",
    kind: { session: "Session", shell: "Shell", task: "Background task", consultation: "GPT-Pro consultation" },
    summary: (kind: QuitActivityKind, n: number) =>
      ({
        session: `${n} active ${n === 1 ? "session" : "sessions"}`,
        shell: `${n} background ${n === 1 ? "shell" : "shells"}`,
        task: `${n} background ${n === 1 ? "task" : "tasks"}`,
        consultation: `${n} GPT-Pro ${n === 1 ? "consultation" : "consultations"}`,
      })[kind],
    more: (n: number) => `${n} more not listed`,
  },
}
export function buildQuitConfirmView(activity: QuitActivity, locale: "zh" | "en"): QuitConfirmView {
  const text = TEXT[locale]
  const groups = new Map<string, QuitConfirmViewGroup>()
  const listed = activity.items.slice(0, VIEW_ITEM_LIMIT)
  for (const item of listed) {
    const project = item.project || text.unknownProject
    const key = `${project}\u0000${item.directory ?? ""}`
    const group = groups.get(key) ?? { project, ...(item.directory ? { directory: item.directory } : {}), items: [] }
    group.items.push({
      kind: item.kind,
      kindLabel: text.kind[item.kind],
      title: item.sessionTitle || text.untitled,
      ...(item.detail ? { detail: item.detail } : {}),
    })
    groups.set(key, group)
  }
  const total = KINDS.reduce((sum, kind) => sum + count(activity, kind), 0)
  const hidden = Math.max(0, total - listed.length)
  return {
    title: text.title,
    message: text.message,
    warning: text.warning,
    cancelLabel: text.cancel,
    confirmLabel: text.confirm,
    summary: KINDS.filter((kind) => count(activity, kind) > 0).map((kind) => ({
      kind,
      label: text.summary(kind, count(activity, kind)),
    })),
    groups: [...groups.values()],
    ...(hidden > 0 ? { moreLabel: text.more(hidden) } : {}),
  }
}
export function buildQuitConfirmDialogOptions(view: QuitConfirmView): MessageBoxOptions {
  const lines = [view.summary.map((item) => item.label).join(" · "), ""]
  for (const group of view.groups) {
    lines.push(group.project)
    for (const item of group.items) {
      lines.push(`  • [${item.kindLabel}] ${item.title}${item.detail ? ` — ${item.detail}` : ""}`)
    }
  }
  if (view.moreLabel) lines.push(`  … ${view.moreLabel}`)
  lines.push("", view.warning)
  return {
    type: "warning",
    title: view.title,
    message: view.message,
    detail: lines.join("\n"),
    buttons: [view.cancelLabel, view.confirmLabel],
    defaultId: 0,
    cancelId: 0,
  }
}
export async function confirmQuitIfActive(deps: {
  getUpstream: () => QuitUpstream | undefined
  getConsultations?: () => QuitActivityItem[]
  getLocale: () => "zh" | "en"
  /** Returns the user's choice, or undefined when the in-app dialog is unavailable. */
  showRendererDialog?: (view: QuitConfirmView) => Promise<boolean | undefined>
  showDialog: (options: MessageBoxOptions) => Promise<{ response: number }>
  fetchImpl?: typeof fetch
  log?: Log
}): Promise<boolean> {
  const backend = await fetchGlobalActivity(deps.getUpstream(), {
    fetchImpl: deps.fetchImpl,
    log: deps.log,
  })
  const consultations = deps.getConsultations?.() ?? []
  const activity = mergeQuitActivity(backend, consultations)
  deps.log?.(
    "quit confirmation evaluated",
    {
      activeSessions: activity.activeSessions,
      backgroundShells: activity.backgroundShells,
      backgroundTasks: activity.backgroundTasks,
      consultations: activity.consultations,
      items: activity.items.length,
    },
    "info",
  )
  if (!hasActiveWork(activity)) return true
  const view = buildQuitConfirmView(activity, deps.getLocale())
  const inApp = await deps.showRendererDialog?.(view)
  if (inApp !== undefined) {
    deps.log?.("quit confirmation in-app dialog closed", { confirmed: inApp }, "info")
    return inApp
  }
  deps.log?.("quit confirmation falling back to native dialog", { groups: view.groups.length }, "info")
  const result = await deps.showDialog(buildQuitConfirmDialogOptions(view))
  const confirmed = result.response === 1
  deps.log?.("quit confirmation dialog closed", { confirmed, response: result.response }, "info")
  return confirmed
}
