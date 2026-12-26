import type { Message, Part } from "@opencode-ai/sdk/v2"

// Mirrors Session.isDefaultTitle in packages/opencode/src/session/session.ts.
const DEFAULT_TITLE = /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export const isDefaultSessionTitle = (title: string | undefined) => !!title && DEFAULT_TITLE.test(title)

/** Visible text of the session's first user message, on one line and truncated. */
export function firstUserMessageText(
  messages: readonly Message[] | undefined,
  parts: Record<string, readonly Part[] | undefined>,
  max = 60,
) {
  const first = messages?.find((message) => message.role === "user")
  if (!first) return undefined
  const text = (parts[first.id] ?? [])
    .flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : []))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
  if (!text) return undefined
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * Display-only title: a default ("New session - <time>") or missing title shows
 * the first user message instead. The stored title is never changed, so the
 * server's title rules (agent title, generated title) still apply.
 */
export function displaySessionTitle(title: string | undefined, fallback: () => string | undefined) {
  if (title && !isDefaultSessionTitle(title)) return title
  return fallback() ?? title
}
