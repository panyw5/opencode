export type AssistantWindow = {
  id: string
  number: number
  session?: string
  /** Connection key of the server that owns `session` (sessions are per server) */
  server?: string
  title?: string
  context: boolean
  variant?: string
}

export type AssistantWindows = {
  open: boolean
  maximized: boolean
  windows: AssistantWindow[]
  active?: string
  next: number
}

/**
 * Windows saved before sessions recorded their server were all created on this
 * machine's sidecar: the quick assistant predates SSH servers.
 */
export const LEGACY_SESSION_SERVER = "sidecar"

/** Whether the active main server may load, verify or clear this window's session. */
export function assistantWindowOwnedBy(item: Pick<AssistantWindow, "session" | "server">, active: string | undefined) {
  if (!item.session) return true
  return (item.server ?? LEGACY_SESSION_SERVER) === active
}

export function newAssistantWindow(id: string, number: number): AssistantWindow {
  return { id, number, context: true }
}

export function initialAssistantWindows(): AssistantWindows {
  return {
    open: false,
    maximized: false,
    windows: [newAssistantWindow("legacy", 1)],
    active: "legacy",
    next: 2,
  }
}

export function migrateAssistantWindows(value: unknown): AssistantWindows {
  const initial = initialAssistantWindows()
  if (!value || typeof value !== "object") return initial
  const saved = value as Partial<AssistantWindows> & {
    session?: Record<string, string | undefined>
    context?: boolean
    variant?: string
  }
  if (!Array.isArray(saved.windows)) {
    return {
      ...initial,
      open: !!saved.open,
      maximized: !!saved.maximized,
      windows: [
        {
          ...initial.windows[0],
          session: saved.session?.__quick__,
          server: saved.session?.__quick__ ? LEGACY_SESSION_SERVER : undefined,
          context: saved.context ?? initial.windows[0].context,
          variant: saved.variant,
        },
      ],
    }
  }
  const ids = new Set<string>()
  const windows = saved.windows
    .filter((item) => {
      if (
        !item ||
        typeof item.id !== "string" ||
        !Number.isSafeInteger(item.number) ||
        item.number < 1 ||
        ids.has(item.id)
      )
        return false
      ids.add(item.id)
      return true
    })
    .map((item) => (item.session && !item.server ? { ...item, server: LEGACY_SESSION_SERVER } : item))
  return {
    open: !!saved.open && windows.length > 0,
    maximized: !!saved.maximized,
    windows,
    active: ids.has(saved.active ?? "") ? saved.active : windows[0]?.id,
    next: Math.max(Number.isSafeInteger(saved.next) ? saved.next! : 1, ...windows.map((item) => item.number + 1), 1),
  }
}

export function activeAfterClose(windows: AssistantWindow[], active: string | undefined, closing: string) {
  if (active !== closing) return active
  const index = windows.findIndex((item) => item.id === closing)
  return windows[index + 1]?.id ?? windows[index - 1]?.id
}

export function openAssistantSession(saved: AssistantWindows, session: string, id: string): AssistantWindows {
  const existing = saved.windows.find((item) => item.session === session)
  if (existing) return { ...saved, open: true, active: existing.id }
  return {
    ...saved,
    open: true,
    active: id,
    next: saved.next + 1,
    windows: [...saved.windows, { id, number: saved.next, session, context: false }],
  }
}

export function assistantWindowTitle(title: string | undefined, question = "") {
  const value = title?.trim()
  const placeholder = !value || value === "Quick Assistant" || /^New session - \d{4}-\d{2}-\d{2}T/.test(value)
  const text = (placeholder ? question : value).replace(/\s+/g, " ").trim()
  if (!text) return undefined
  return text.length > 100 ? text.slice(0, 97) + "..." : text
}
