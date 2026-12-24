import type { MessageBoxOptions } from "electron"

export type QuitActivity = {
  activeSessions: number
  backgroundShells: number
  backgroundTasks: number
}

export type QuitUpstream = {
  url: string
  username: string
  password: string
}

export function hasActiveWork(activity: QuitActivity | null | undefined): boolean {
  if (!activity) return false
  return activity.activeSessions > 0 || activity.backgroundShells > 0 || activity.backgroundTasks > 0
}

export function mergeQuitActivity(
  backend: QuitActivity | null | undefined,
  extraBackgroundTasks = 0,
): QuitActivity {
  return {
    activeSessions: Math.max(0, backend?.activeSessions ?? 0),
    backgroundShells: Math.max(0, backend?.backgroundShells ?? 0),
    backgroundTasks: Math.max(0, (backend?.backgroundTasks ?? 0) + Math.max(0, extraBackgroundTasks)),
  }
}

export async function fetchGlobalActivity(
  upstream: QuitUpstream | undefined,
  options?: {
    fetchImpl?: typeof fetch
    timeoutMs?: number
    log?: (message: string, meta?: Record<string, unknown>, level?: "info" | "warn") => void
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
    const body = (await res.json()) as Partial<QuitActivity>
    const activity: QuitActivity = {
      activeSessions: typeof body.activeSessions === "number" ? body.activeSessions : 0,
      backgroundShells: typeof body.backgroundShells === "number" ? body.backgroundShells : 0,
      backgroundTasks: typeof body.backgroundTasks === "number" ? body.backgroundTasks : 0,
    }
    options?.log?.("quit activity fetched", activity, "info")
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

export function buildQuitConfirmDialogOptions(activity: QuitActivity, locale: "zh" | "en"): MessageBoxOptions {
  if (locale === "zh") {
    const lines: string[] = []
    if (activity.activeSessions > 0) lines.push(`• 活动会话：${activity.activeSessions} 个`)
    if (activity.backgroundShells > 0) lines.push(`• 背景 Shell：${activity.backgroundShells} 个`)
    if (activity.backgroundTasks > 0) lines.push(`• 背景任务：${activity.backgroundTasks} 个`)
    lines.push("")
    lines.push("退出将中断仍在运行的任务与进程。")
    return {
      type: "warning",
      title: "确认退出 OpenCode",
      message: "仍有运行中的任务，确定要退出 OpenCode 吗？",
      detail: lines.join("\n"),
      buttons: ["取消", "仍然退出"],
      defaultId: 0,
      cancelId: 0,
    }
  }

  const lines: string[] = []
  if (activity.activeSessions > 0) {
    lines.push(`• Active ${activity.activeSessions === 1 ? "session" : "sessions"}: ${activity.activeSessions}`)
  }
  if (activity.backgroundShells > 0) {
    lines.push(
      `• Background ${activity.backgroundShells === 1 ? "shell" : "shells"}: ${activity.backgroundShells}`,
    )
  }
  if (activity.backgroundTasks > 0) {
    lines.push(`• Background ${activity.backgroundTasks === 1 ? "task" : "tasks"}: ${activity.backgroundTasks}`)
  }
  lines.push("")
  lines.push("Quitting will interrupt running sessions and background processes.")
  return {
    type: "warning",
    title: "Confirm Quit OpenCode",
    message: "Active work is still running. Are you sure you want to quit OpenCode?",
    detail: lines.join("\n"),
    buttons: ["Cancel", "Quit Anyway"],
    defaultId: 0,
    cancelId: 0,
  }
}

export async function confirmQuitIfActive(deps: {
  getUpstream: () => QuitUpstream | undefined
  getExtraBackgroundTasks?: () => number
  getLocale: () => "zh" | "en"
  showDialog: (options: MessageBoxOptions) => Promise<{ response: number }>
  fetchImpl?: typeof fetch
  log?: (message: string, meta?: Record<string, unknown>, level?: "info" | "warn") => void
}): Promise<boolean> {
  const backend = await fetchGlobalActivity(deps.getUpstream(), {
    fetchImpl: deps.fetchImpl,
    log: deps.log,
  })
  const extra = deps.getExtraBackgroundTasks?.() ?? 0
  const activity = mergeQuitActivity(backend, extra)
  deps.log?.("quit confirmation evaluated", { ...activity, extraGptPro: extra }, "info")
  if (!hasActiveWork(activity)) return true

  const options = buildQuitConfirmDialogOptions(activity, deps.getLocale())
  const result = await deps.showDialog(options)
  const confirmed = result.response === 1
  deps.log?.("quit confirmation dialog closed", { confirmed, response: result.response }, "info")
  return confirmed
}
