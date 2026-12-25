import type { MessageV2 } from "./message-v2"

/**
 * Pure helpers for composer inline completion (ghost text).
 * The Effect wiring lives in SessionPrompt.complete; this file only shapes the
 * context sent to the model and cleans the raw model output.
 */

export const SYSTEM = [
  "You are an inline autocomplete engine for the message composer of an AI coding assistant app.",
  "The user is typing their next message to an AI agent. You see the recent conversation and the user's current draft.",
  "<latest_tool_calls>, when present, summarizes the tools the agent ran after the user's last message (status, target, short result).",
  "",
  "Task:",
  "- If the draft is empty: predict the next message the user is most likely to send, based on the conversation.",
  "- Otherwise: predict the text that continues the draft from exactly where it ends.",
  "",
  "Rules:",
  "- Output ONLY the text to insert. No quotes, no explanations, no markdown, no labels.",
  "- Never repeat the draft. Start exactly where the draft ends; begin with a space only when one is needed.",
  "- Keep it short: one sentence at most (about 25 English words or 50 Chinese characters). Stop at a natural boundary.",
  "- Use the language of the draft, or of the user's earlier messages when the draft is empty.",
  "- Write in the user's voice (a request or instruction to the agent), never as the assistant.",
  "- When there is no confident suggestion, output nothing.",
].join("\n")

/** Total characters of conversation context sent to the model. */
export const CONTEXT_BUDGET = 8000
/** Per-message cap; long messages keep their head and tail. */
export const MESSAGE_CAP = 1200
/** Hard cap on accepted suggestion length. */
export const OUTPUT_CAP = 240
/** Number of latest messages loaded from storage. */
export const HISTORY_LIMIT = 24
/** Tool calls kept from the latest round (newest wins). */
export const TOOL_LIMIT = 12
/** Character budget for the tool summary section. */
export const TOOL_BUDGET = 1500
const TOOL_LABEL_CAP = 100
const TOOL_RESULT_CAP = 120
const LABEL_KEYS = ["description", "command", "filePath", "path", "pattern", "url", "query", "prompt"] as const

export function clip(text: string, cap = MESSAGE_CAP) {
  if (text.length <= cap) return text
  const head = Math.floor(cap / 3)
  return `${text.slice(0, head)}\n…\n${text.slice(text.length - (cap - head))}`
}

function messageText(message: MessageV2.WithParts) {
  return message.parts
    .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored ? [part.text.trim()] : []))
    .filter(Boolean)
    .join("\n")
}

/** Render the newest messages (ascending input) into a transcript within the budget. */
export function transcript(messages: readonly MessageV2.WithParts[], budget = CONTEXT_BUDGET) {
  const lines: string[] = []
  let used = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message) continue
    const text = messageText(message)
    if (!text) continue
    const line = `[${message.info.role}]\n${clip(text)}`
    if (used + line.length > budget && lines.length > 0) break
    lines.push(line)
    used += line.length
  }
  return lines.reverse().join("\n\n")
}

function oneLine(text: string, cap: number) {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= cap ? flat : `${flat.slice(0, cap - 1)}…`
}

function isRealUser(message: MessageV2.WithParts) {
  return message.info.role === "user" && messageText(message).length > 0
}

function toolLabel(part: MessageV2.ToolPart) {
  const title = "title" in part.state ? part.state.title : undefined
  if (title?.trim()) return oneLine(title, TOOL_LABEL_CAP)
  const input = part.state.input ?? {}
  const question = Array.isArray(input.questions) ? input.questions[0] : undefined
  const asked = question?.header ?? question?.question
  if (typeof asked === "string" && asked.trim()) return oneLine(asked, TOOL_LABEL_CAP)
  for (const key of LABEL_KEYS) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return oneLine(value, TOOL_LABEL_CAP)
  }
  const raw = JSON.stringify(input)
  return raw && raw !== "{}" ? oneLine(raw, TOOL_LABEL_CAP) : ""
}

function stripAnsi(text: string) {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "")
}

/** Skip closing brackets and long opaque tokens such as hashes or base64. */
function meaningful(line: string) {
  if (!line || /^[\[\]{}(),;:'"`]+$/.test(line)) return false
  if (!/[\p{L}\p{N}]/u.test(line)) return false
  return !/^\S{40,}$/.test(line) && !/\s\S{60,}$/.test(line)
}

function toolResult(part: MessageV2.ToolPart) {
  const state = part.state
  if (state.status === "error") return `error: ${oneLine(stripAnsi(state.error), TOOL_RESULT_CAP)}`
  if (state.status !== "completed" || state.time.compacted) return ""
  // The last meaningful line usually carries the verdict (e.g. "3 pass 0 fail").
  const last = stripAnsi(state.output)
    .split("\n")
    .map((line) => line.trim())
    .filter(meaningful)
    .at(-1)
  return last ? `→ ${oneLine(last, TOOL_RESULT_CAP)}` : ""
}

/**
 * Summarize tool calls the agent made after the user's last message.
 * Returns "" when the latest round has no tool calls.
 */
export function toolSummary(messages: readonly MessageV2.WithParts[], budget = TOOL_BUDGET) {
  const start = messages.findLastIndex(isRealUser) + 1
  const parts = messages
    .slice(start)
    .filter((message) => message.info.role === "assistant")
    .flatMap((message) => message.parts.filter((part): part is MessageV2.ToolPart => part.type === "tool"))
  if (parts.length === 0) return ""
  const lines: string[] = []
  let used = 0
  for (let i = parts.length - 1; i >= 0 && lines.length < TOOL_LIMIT; i--) {
    const part = parts[i]!
    const line = ["-", part.tool, `[${part.state.status}]`, toolLabel(part), toolResult(part)].filter(Boolean).join(" ")
    if (used + line.length > budget && lines.length > 0) break
    lines.push(line)
    used += line.length + 1
  }
  const omitted = parts.length - lines.length
  return [...(omitted > 0 ? [`(${omitted} earlier calls omitted)`] : []), ...lines.reverse()].join("\n")
}

export function request(draft: string, context: string, avoid: readonly string[] = [], tools = "") {
  const others = avoid.map((item) => item.trim()).filter(Boolean)
  return [
    "<conversation>",
    context || "(no previous messages)",
    "</conversation>",
    "",
    ...(tools ? ["<latest_tool_calls>", tools, "</latest_tool_calls>", ""] : []),
    draft ? "<draft>" : "<draft/>",
    ...(draft ? [draft, "</draft>"] : []),
    "",
    ...(others.length
      ? ["These suggestions were rejected; propose something different:", ...others.map((item) => `- ${item}`), ""]
      : []),
    draft ? "Continue the draft." : "Predict the user's next message.",
  ].join("\n")
}

/** Turn raw model output into the text to insert after the draft. */
export function clean(raw: string, draft: string) {
  let text = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^```[^\n]*\n?/, "")
    .replace(/\n?```\s*$/, "")
    .replace(/^\s*\n+/, "")
  text = text.split("\n")[0] ?? ""
  text = text.replace(/^(completion|continuation|suggestion|next message)\s*[:：]\s*/i, "")
  // The composer is plain text; drop emphasis markers models add anyway.
  text = text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1")
  if (/^(["“「『]).*(["”」』])$/.test(text.trim())) text = text.trim().slice(1, -1)
  if (text.trimEnd().length === 0) return ""
  if (draft) {
    // Models sometimes echo the draft (or its last line) before the continuation.
    const tail = draft.split("\n").at(-1) ?? ""
    if (text.startsWith(draft)) text = text.slice(draft.length)
    else if (tail && text.startsWith(tail)) text = text.slice(tail.length)
    // Collapse a duplicated space at the join.
    if (/\s$/.test(draft)) text = text.replace(/^\s+/, "")
  } else {
    text = text.trimStart()
  }
  text = text.trimEnd()
  if (text.length > OUTPUT_CAP) text = text.slice(0, OUTPUT_CAP)
  return text
}

export * as SessionPromptCompletion from "./prompt-completion"
