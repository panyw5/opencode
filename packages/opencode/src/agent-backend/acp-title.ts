/**
 * Title arbitration for ACP channel sessions.
 *
 * ACP agents may publish a title through `session_info_update`, but the
 * protocol does not advertise whether they do. Some generate a real title
 * (Kiro, Claude Code, Codex, Grok, Antigravity), some only echo the first
 * prompt (Pi, Mistral Vibe) and some send nothing (DSH, Cline, Devin).
 *
 * On the first turn of a default-titled session the agent gets
 * {@link TITLE_WAIT_MS} to publish a generated title. Echoes only fill in a
 * provisional title. If no generated title arrives in time, OpenCode's own
 * title generation takes over, and once it has, later agent titles are
 * ignored.
 */

export const TITLE_WAIT_MS = 5_000
/** Shorter titles that merely start a prompt are treated as real summaries. */
const ECHO_PREFIX_MIN = 40
const MAX_TITLE_LENGTH = 100

export type Round = {
  /** waiting: inside the agent window; agent/opencode/user: the owner of the title is decided. */
  phase: "waiting" | "agent" | "opencode" | "user"
  /** Texts the agent may echo back: the user's text and the agent-facing prompt. */
  sent: string[]
  /** Last echo title written by this round; OpenCode or the agent may still replace it. */
  echo?: string
  startedAt: number
}

export type Decision =
  | { action: "apply"; kind: "echo" | "agent"; title: string; reason: string }
  | { action: "ignore"; kind?: "echo" | "agent"; reason: string }

const normalize = (value: string) => value.replace(/\s+/g, " ").trim()
const trimEllipsis = (value: string) => value.replace(/(?:\.\.\.|…)$/u, "").trimEnd()

export function clip(title: string) {
  return title.length > MAX_TITLE_LENGTH ? title.substring(0, MAX_TITLE_LENGTH - 3) + "..." : title
}

/** True when the agent only repeated (a prefix of) what it was sent instead of summarising it. */
export function isEchoTitle(title: string, sent: readonly string[]) {
  const candidate = trimEllipsis(normalize(title))
  if (!candidate) return false
  return sent.some((text) => {
    const source = normalize(text)
    if (!source) return false
    if (source === candidate) return true
    return candidate.length >= ECHO_PREFIX_MIN && source.startsWith(candidate)
  })
}

export function begin(sent: readonly string[], now = Date.now()): Round {
  return { phase: "waiting", sent: sent.filter((text) => text.trim().length > 0), startedAt: now }
}

/** Remember the exact prompt the agent received so its echo can be recognised. */
export function recordPrompt(round: Round | undefined, prompt: string) {
  if (!round || round.phase !== "waiting" || !prompt.trim() || round.sent.includes(prompt)) return
  round.sent.push(prompt)
}

/** Whether a title already on the session may still be replaced by this round. */
export function replaceable(round: Round | undefined, current: string, isDefault: (title: string) => boolean) {
  if (isDefault(current)) return true
  return !!round?.echo && round.echo === current
}

/**
 * Decide what to do with an agent-published title. Mutates `round` to record
 * the outcome; the caller performs the write.
 */
export function decide(input: {
  round: Round | undefined
  title: string
  current: string
  isDefault: (title: string) => boolean
}): Decision {
  const title = clip(input.title.trim())
  if (!title) return { action: "ignore", reason: "empty" }
  const { round } = input
  if (!round) {
    // No first-turn window (later turns, imported sessions): keep the
    // historical rule and only fill a default title.
    if (input.isDefault(input.current)) return { action: "apply", kind: "agent", title, reason: "no-round-default" }
    return { action: "ignore", reason: "no-round-non-default" }
  }
  const kind = isEchoTitle(title, round.sent) ? "echo" : "agent"
  if (round.phase !== "waiting") return { action: "ignore", kind, reason: `settled-${round.phase}` }
  if (!replaceable(round, input.current, input.isDefault)) {
    // Someone else (usually the user) renamed the session inside the window.
    round.phase = "user"
    return { action: "ignore", kind, reason: "renamed" }
  }
  if (kind === "echo") {
    if (input.current === title) return { action: "ignore", kind, reason: "echo-unchanged" }
    round.echo = title
    return { action: "apply", kind, title, reason: "echo-provisional" }
  }
  round.phase = "agent"
  return { action: "apply", kind, title, reason: "agent-generated" }
}

/** Called when the window closes; true means OpenCode should generate the title. */
export function expire(round: Round | undefined) {
  if (!round || round.phase !== "waiting") return false
  round.phase = "opencode"
  return true
}

export * as AcpTitle from "./acp-title"
