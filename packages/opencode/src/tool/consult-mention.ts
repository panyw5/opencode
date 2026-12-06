/** Reserved @-mention names that route to external CLI consult tools (not task/subagent). */
export type ConsultMentionID =
  | "codex"
  | "claude"
  | "grok"
  | "dsh"
  | "pi"
  | "cline"
  | "droid"
  | "qoder"
  | "antigravity"
  | "devin"
  | "kiro"
  | "gpt-pro"

export type ConsultMentionTool =
  | "codex_consult"
  | "claude_consult"
  | "grok_consult"
  | "dsh_consult"
  | "pi_consult"
  | "cline_consult"
  | "droid_consult"
  | "qoder_consult"
  | "antigravity_consult"
  | "devin_consult"
  | "kiro_consult"
  | "gpt_pro_consult"

export const CONSULT_MENTION_IDS = [
  "codex",
  "claude",
  "grok",
  "dsh",
  "pi",
  "cline",
  "droid",
  "qoder",
  "antigravity",
  "devin",
  "kiro",
  "gpt-pro",
] as const satisfies readonly ConsultMentionID[]

export const CONSULT_MENTIONS: Record<ConsultMentionID, { tool: ConsultMentionTool; label: string }> = {
  codex: { tool: "codex_consult", label: "Codex" },
  claude: { tool: "claude_consult", label: "Claude" },
  grok: { tool: "grok_consult", label: "Grok" },
  dsh: { tool: "dsh_consult", label: "DeepSeek" },
  pi: { tool: "pi_consult", label: "Pi" },
  cline: { tool: "cline_consult", label: "Cline" },
  droid: { tool: "droid_consult", label: "Factory Droid" },
  qoder: { tool: "qoder_consult", label: "Qoder" },
  antigravity: { tool: "antigravity_consult", label: "Antigravity" },
  devin: { tool: "devin_consult", label: "Devin" },
  kiro: { tool: "kiro_consult", label: "Kiro" },
  "gpt-pro": { tool: "gpt_pro_consult", label: "GPT-6 Pro (Chat)" },
}

export function isConsultMention(name: string): name is ConsultMentionID {
  return Object.hasOwn(CONSULT_MENTIONS, name)
}

export function isConsultTool(tool: string): tool is ConsultMentionTool {
  return (
    tool === "codex_consult" ||
    tool === "claude_consult" ||
    tool === "grok_consult" ||
    tool === "dsh_consult" ||
    tool === "pi_consult" ||
    tool === "cline_consult" ||
    tool === "droid_consult" ||
    tool === "qoder_consult" ||
    tool === "antigravity_consult" ||
    tool === "devin_consult" ||
    tool === "kiro_consult" ||
    tool === "gpt_pro_consult"
  )
}

export function consultMentionFor(name: string) {
  if (!isConsultMention(name)) return undefined
  return { id: name as ConsultMentionID, ...CONSULT_MENTIONS[name] }
}

export const CONSULT_MENTION_GUIDANCE_KIND = "consult-mention-guidance"

export function buildConsultMentionGuidance(
  names: Iterable<string>,
  options?: { currentAdvisor?: string; availableTools?: ReadonlySet<string> },
) {
  const instructions = [...new Set(names)].flatMap((name) => {
    const mention = consultMentionFor(name)
    // GPT-Pro uses a separate browser flow with its own attachment consent.
    if (!mention || name === "gpt-pro") return []
    if (name === options?.currentAdvisor)
      return [`@${name} refers to the current agent; do not start a separate consultation for it.`]
    if (options?.availableTools && !options.availableTools.has(mention.tool))
      return [`@${name} requested ${mention.tool}, which is not exposed in this session. Explain that limitation; do not route around it.`]
    return [`For @${name}, use the ${mention.tool} tool if available for the requested consultation.`]
  })
  if (!instructions.length) return ""
  return [
    "External agent mentions in this user message are consultation requests, not direct forwards or subagent tasks.",
    ...instructions,
    "Compose a self-contained prompt for each tool call in your own words. Include only the relevant goal, constraints, and necessary context or file references. Do not relay the user's message, conversation history, sensitive data, or attachments wholesale.",
    "If the requested tool is unavailable or denied, explain that to the user. Do not invoke the CLI or ACP adapter directly, substitute another advisor, or repeat a consultation that already ran for this request.",
  ].join("\n")
}

/**
 * Build the consult CLI prompt from the user's current turn.
 * Prefer user text + @file paths; do not rely on the main agent to rephrase.
 */
export function buildConsultPromptFromParts(parts: readonly unknown[], includeFileReferences = true): string {
  const texts: string[] = []
  const files: string[] = []
  const mentionTokens: string[] = []

  for (const raw of parts) {
    const part = raw as {
      type?: string
      text?: string
      synthetic?: boolean
      ignored?: boolean
      filename?: string
      source?: { path?: string; value?: string }
    }
    if (part.type === "agent" && part.source?.value?.trim()) mentionTokens.push(part.source.value)
    if (part.type === "text" && !part.synthetic && !part.ignored) {
      const text = part.text?.trim()
      if (text) texts.push(text)
    }
    if (includeFileReferences && part.type === "file") {
      const path = part.source?.path?.trim() || part.filename?.trim()
      if (path) files.push(path)
    }
  }

  // Mention parts already carry the routing target; strip the literal "@name"
  // tokens so the external agent sees only the question itself.
  const stripped = texts.map((text) => {
    let result = text
    for (const token of mentionTokens) result = result.split(token).join("")
    return result
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim()
  })

  const body = stripped.filter(Boolean).join("\n\n").trim()
  if (files.length === 0) return body
  const fileBlock = ["Referenced files:", ...files.map((path) => `- ${path}`)].join("\n")
  return body ? `${body}\n\n${fileBlock}` : fileBlock
}

/** Synthetic note for the main agent after a direct consult finishes (optional follow-up turn). */
export function buildConsultFollowupSynthetic(names: string[]): string {
  const labels = names.map((name) => consultMentionFor(name)?.label ?? name).filter(Boolean)
  const list = labels.length ? labels.join(", ") : "the external advisor"
  return [
    `The user invoked ${list} via @-mention.`,
    "The consultation tool result is already in this conversation.",
    names.some((name) => isConsultMention(name) && name !== "gpt-pro")
      ? "For external CLI results, inspect the external_consultation handoff. It supplies the child task_id, summary previews, and user_intervened/read_before_summary flags. If read_before_summary is true, call task_transcript with read_transcript.arguments and inspect relevant earlier pages before summarizing. Do not use the final intervention reply alone as the original consultation result."
      : undefined,
    "Summarize the advisor output for the user and continue only if further action is needed.",
    names.includes("gpt-pro")
      ? "If GPT-Pro is running with background=true, continue independent exploration: progress and completion arrive automatically. Do not sleep, poll or resend. For a foreground unfinished consultation, use status with consultation_id. Never treat partial output as final."
      : "Do not re-invoke the same consult tool unless the user asks for another consultation.",
  ]
    .filter(Boolean)
    .join(" ")
}
