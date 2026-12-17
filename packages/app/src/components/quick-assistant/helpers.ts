import type { Message, Part, Session } from "@opencode-ai/sdk/v2/client"

export async function resolveQuickSession(input: {
  sessionID?: string
  load: (id: string) => Promise<Session | undefined>
  create: () => Promise<Session | undefined>
  unavailable: (id: string, reason: "missing" | "archived") => void
}) {
  if (input.sessionID) {
    const existing = await input.load(input.sessionID).catch((error: unknown) => {
      if (!isSessionNotFoundError(error)) throw error
      return undefined
    })
    if (existing && !existing.time.archived) return { session: existing, created: false }
    input.unavailable(input.sessionID, existing ? "archived" : "missing")
  }
  return { session: await input.create(), created: true }
}

export async function loadQuickRequestSessions(
  sessionIDs: string[],
  load: (id: string) => Promise<Session | undefined>,
) {
  const seen = new Set<string>()
  const sessions: Session[] = []
  for (let id of sessionIDs) {
    while (id && !seen.has(id)) {
      seen.add(id)
      const session = await load(id)
      if (!session) break
      sessions.push(session)
      id = session.parentID ?? ""
    }
  }
  return sessions
}

export function removeQuickRequest<T extends { id: string }>(items: T[] | undefined, id: string): T[] {
  return (items ?? []).filter((item) => item.id !== id)
}

export function patchAgentQuestionDeny(input: unknown) {
  const agent = input && typeof input === "object" && !Array.isArray(input) ? input : {}
  const permission =
    (agent as Record<string, unknown>).permission &&
    typeof (agent as Record<string, unknown>).permission === "object" &&
    !Array.isArray((agent as Record<string, unknown>).permission)
      ? (agent as Record<string, unknown>).permission
      : {}
  const nextPermission = { ...(permission as Record<string, unknown>) }
  if (nextPermission.question !== undefined && nextPermission.question !== "deny") return input
  nextPermission.question = "allow"
  return {
    ...(agent as Record<string, unknown>),
    permission: nextPermission,
  }
}

export function quickQuestionAnswers(
  questions: Array<{ multiple?: boolean; custom?: boolean }>,
  selected: Record<number, string[]>,
  custom: Record<number, string>,
) {
  return questions.map((question, index) => {
    const values = selected[index] ?? []
    const text = question.custom === false ? "" : (custom[index] ?? "").trim()
    if (!text) return values
    return question.multiple ? [...values.filter((item) => item !== text), text] : [text]
  })
}

export function quickRequestNotFound(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) return false
  seen.add(error)
  const value = error as Record<string, unknown>
  if (value.status === 404 || value.statusCode === 404) return true
  if (["QuestionNotFoundError", "PermissionNotFoundError"].includes(String(value.name))) return true
  return [value.cause, value.body, value.data].some((item) => quickRequestNotFound(item, seen))
}

export function render(parts: Part[] | undefined) {
  if (!parts?.length) return ""
  return parts
    .map((part) => {
      if (part.type === "text") return part.text
      if (part.type === "reasoning") return part.text
      if (part.type === "tool") return `[tool] ${part.tool}`
      if (part.type === "file") return `[file] ${part.filename || part.url}`
      if (part.type === "agent") return `@${part.name}`
      return ""
    })
    .filter(Boolean)
    .join("\n")
    .trim()
}

export function quickAssistantMessageContent(parts: Part[] | undefined) {
  return {
    text: render(parts?.filter((part) => part.type !== "tool")),
    tools: (parts ?? []).filter((part): part is Extract<Part, { type: "tool" }> => part.type === "tool"),
  }
}

export function mergeMessages(a: Message[] | undefined, b: Message[]) {
  return Array.from(
    [...(a ?? []), ...b].reduce((map, item) => map.set(item.id, item), new Map<string, Message>()).values(),
  ).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export type SessionContextMessage = {
  role: "user" | "assistant"
  text: string
}

type SessionContextPage = {
  items: Array<{ info: Message; parts: Part[] }>
  cursor?: string
}

export async function collectSessionContext(loadPage: (before?: string) => Promise<SessionContextPage>, maxPages = 10) {
  const messages = new Map<string, { info: Message; parts: Part[] }>()
  const cursors = new Set<string>()
  let before: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const result = await loadPage(before)
    for (const item of result.items) messages.set(item.info.id, item)
    if (!result.cursor) {
      return {
        items: [...messages.values()].sort((a, b) => a.info.id.localeCompare(b.info.id)),
        complete: true,
        pages: page + 1,
      }
    }
    if (result.cursor === before || cursors.has(result.cursor))
      throw new Error("Session messages pagination did not advance")
    cursors.add(result.cursor)
    before = result.cursor
  }
  return {
    items: [...messages.values()].sort((a, b) => a.info.id.localeCompare(b.info.id)),
    complete: false,
    pages: maxPages,
  }
}

const FULL_CONTEXT_TOTAL_CHARS = 20_000
const FULL_CONTEXT_USER_CHARS = 1_500
const FULL_CONTEXT_ASSISTANT_CHARS = 5_000

export function fullSessionContextMessages(items: Array<{ info: Message; parts: Part[] }>) {
  const candidates = items
    .map((item) => ({
      role: item.info.role,
      text: item.parts
        .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text" && !part.synthetic)
        .map((part) => part.text)
        .join("\n")
        .trim(),
    }))
    .filter((message): message is SessionContextMessage => !!message.text)

  const clip = (message: SessionContextMessage, limit: number) => {
    if (message.text.length <= limit) return message
    if (message.role === "user") return { ...message, text: `${message.text.slice(0, limit - 3)}...` }
    const head = Math.ceil((limit - 5) * 0.6)
    return { ...message, text: `${message.text.slice(0, head)}\n...\n${message.text.slice(-(limit - head - 5))}` }
  }

  const firstUser = candidates.findIndex((message) => message.role === "user")
  const first = firstUser === -1 ? undefined : clip(candidates[firstUser], FULL_CONTEXT_USER_CHARS)
  let remaining = FULL_CONTEXT_TOTAL_CHARS - (first?.text.length ?? 0)
  const result: SessionContextMessage[] = []
  for (let index = candidates.length - 1; index >= 0 && remaining >= 10; index--) {
    if (index === firstUser) continue
    const message = candidates[index]
    const clipped = clip(
      message,
      Math.min(message.role === "user" ? FULL_CONTEXT_USER_CHARS : FULL_CONTEXT_ASSISTANT_CHARS, remaining),
    )
    remaining -= clipped.text.length
    result.unshift(clipped)
  }
  return first ? [first, ...result] : result
}

export function context(
  dir: string,
  id: string,
  session: Session | undefined,
  count: number,
  options?: {
    messages?: SessionContextMessage[]
    complete?: boolean
  },
) {
  if (!dir || !id) return ""
  const recent = options?.messages ?? []
  const metadata = [
    "<current-opencode-session>",
    `directory: ${dir}`,
    `session_id: ${id}`,
    `title: ${session?.title || "Untitled"}`,
    `message_count: ${count}`,
    `history_scope: ${options?.complete === false ? "partial" : "complete"}`,
    `text_scope: ${recent.length} bounded excerpts`,
    "snapshot_source: OpenCode app",
    "snapshot_note: The messages below were attached by the app. Use session_transcript with session_id if more history is needed. Do not read localhost URLs or SQLite. Project file access is separate and read-only when granted.",
  ]
  if (recent.length > 0) {
    metadata.push(
      "<session-messages>",
      ...recent.flatMap((message) => [`<message role=\"${message.role}\">`, message.text, "</message>"]),
      "</session-messages>",
    )
  }
  return [...metadata, "</current-opencode-session>"].join("\n")
}

export function prompt(text: string, extra: string, on: boolean) {
  return [on ? extra : "", text].filter(Boolean).join("\n\n")
}

export function splitInjectedSessionContext(text: string) {
  const start = "<current-opencode-session>\ndirectory: "
  const closing = "\n</current-opencode-session>"
  const end = `${closing}\n\n`
  if (!text.startsWith(start)) return { message: text }
  const index = text.indexOf(end)
  if (index === -1) return text.endsWith(closing) ? { context: text, message: "" } : { message: text }
  return {
    context: text.slice(0, index + end.length - 2),
    message: text.slice(index + end.length),
  }
}

export function isSessionNotFoundError(err: unknown, seen = new Set<unknown>()): boolean {
  if (!err || typeof err !== "object") return false
  if (seen.has(err)) return false
  seen.add(err)

  const obj = err as Record<string, unknown>
  if (obj.name === "NotFoundError" || obj.name === "SessionNotFoundError") return true

  const data = obj.data
  if (data && typeof data === "object" && isSessionNotFoundError(data, seen)) return true

  const body = obj.body
  if (body && typeof body === "object" && isSessionNotFoundError(body, seen)) return true

  const cause = obj.cause
  if (cause && typeof cause === "object" && isSessionNotFoundError(cause, seen)) return true

  return false
}

const QUICK_ASSISTANT_SLIDE_MIN_MESSAGES = 6
const QUICK_ASSISTANT_SLIDE_MAX_MESSAGES = 16
const QUICK_ASSISTANT_SLIDE_CHAR_BUDGET = 12_000

function messagePartChars(parts: Part[] | undefined) {
  let total = 0
  for (const part of parts ?? []) {
    if (part.type === "text" || part.type === "reasoning") total += part.text.length
  }
  return total
}

/**
 * Selects a small message window around the active viewport (tail or reading anchor)
 * so the slide-in transition paints immediately without laying out dozens of off-screen messages.
 */
export function quickAssistantInitialSlice(
  list: Message[],
  parts: Record<string, Part[] | undefined> | undefined,
  anchorMessageID?: string,
): Message[] {
  if (list.length <= QUICK_ASSISTANT_SLIDE_MIN_MESSAGES) return list
  if (anchorMessageID) {
    const index = list.findIndex((item) => item.id === anchorMessageID)
    if (index !== -1) {
      let start = index
      let end = index + 1
      let chars = messagePartChars(parts?.[list[index].id])
      while (end - start < QUICK_ASSISTANT_SLIDE_MAX_MESSAGES && (start > 0 || end < list.length)) {
        const count = end - start
        if (count >= QUICK_ASSISTANT_SLIDE_MIN_MESSAGES && chars >= QUICK_ASSISTANT_SLIDE_CHAR_BUDGET) break
        if (start > 0) {
          start -= 1
          chars += messagePartChars(parts?.[list[start].id])
        }
        if (end < list.length && end - start < QUICK_ASSISTANT_SLIDE_MAX_MESSAGES) {
          chars += messagePartChars(parts?.[list[end].id])
          end += 1
        }
      }
      return list.slice(start, end)
    }
  }
  let start = list.length
  let chars = 0
  while (start > 0 && list.length - start < QUICK_ASSISTANT_SLIDE_MAX_MESSAGES) {
    const count = list.length - start
    if (count >= QUICK_ASSISTANT_SLIDE_MIN_MESSAGES && chars >= QUICK_ASSISTANT_SLIDE_CHAR_BUDGET) break
    start -= 1
    chars += messagePartChars(parts?.[list[start].id])
  }
  return list.slice(start)
}
