import { fileURLToPath } from "url"
import { ALL_PROFILE_ADVISORS } from "@/agent-backend/agent-profiles"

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
  | "vibe"
  | "codebuddy"
  | "copilot"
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
  | "vibe_consult"
  | "codebuddy_consult"
  | "copilot_consult"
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
  "vibe",
  "codebuddy",
  "copilot",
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
  vibe: { tool: "vibe_consult", label: "Mistral Vibe" },
  codebuddy: { tool: "codebuddy_consult", label: "CodeBuddy Code" },
  copilot: { tool: "copilot_consult", label: "GitHub Copilot" },
  "gpt-pro": { tool: "gpt_pro_consult", label: "GPT-6 Pro (Chat)" },
}

export const PROFILE_CONSULT_MENTION_IDS = ALL_PROFILE_ADVISORS
export type ProfileConsultMentionID = (typeof PROFILE_CONSULT_MENTION_IDS)[number]

const PROFILE_CONSULT_ID_SET = new Set<string>(PROFILE_CONSULT_MENTION_IDS)

export function isConsultMention(name: string): name is ConsultMentionID {
  return Object.hasOwn(CONSULT_MENTIONS, name)
}

export function isProfileConsultMentionID(name: string): name is ProfileConsultMentionID {
  return PROFILE_CONSULT_ID_SET.has(name)
}

export type ParsedConsultMention = {
  id: ConsultMentionID
  tool: ConsultMentionTool
  label: string
  profile?: string
}

/**
 * Parse a consult @-mention name, supporting both bare advisor names (`antigravity`)
 * and account-scoped mentions (`antigravity:work`, `codex:personal`, `claude:team`).
 */
export function parseConsultMention(name: string): ParsedConsultMention | undefined {
  if (isConsultMention(name)) {
    return { id: name, ...CONSULT_MENTIONS[name] }
  }
  const colon = name.indexOf(":")
  if (colon <= 0) return undefined
  const base = name.slice(0, colon)
  const profile = name.slice(colon + 1)
  if (!isProfileConsultMentionID(base)) return undefined
  if (!profile || /\s/.test(profile)) return undefined
  return { id: base, ...CONSULT_MENTIONS[base], profile }
}

export function isAnyConsultMention(name: string): boolean {
  return Boolean(parseConsultMention(name))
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
    tool === "vibe_consult" ||
    tool === "codebuddy_consult" ||
    tool === "copilot_consult" ||
    tool === "gpt_pro_consult"
  )
}

export function consultMentionFor(name: string) {
  return parseConsultMention(name)
}

export const CONSULT_MENTION_GUIDANCE_KIND = "consult-mention-guidance"

/** Files the user attached to a message that mentions @gpt-pro. */
export type GptProMentionFiles = {
  /** Local paths the agent may pass to gpt_pro_consult `files`. */
  paths: readonly string[]
  /** Pasted attachments without a local path; visible to the agent only. */
  pasted: readonly string[]
}

/** Split a user message's file parts into attachable local paths and pasted-only names. */
export function gptProMentionFiles(
  parts: readonly { type: string; url?: string; filename?: string }[],
): GptProMentionFiles {
  const paths: string[] = []
  const pasted: string[] = []
  for (const part of parts) {
    if (part.type !== "file" || !part.url) continue
    if (part.url.startsWith("file:")) {
      const url = new URL(part.url)
      url.search = ""
      paths.push(fileURLToPath(url))
      continue
    }
    pasted.push(part.filename || "attachment")
  }
  return { paths: [...new Set(paths)], pasted }
}

/** The composer's GPT-Pro foreground/background toggle, carried on the user text part. */
export function gptProBackgroundChoice(parts: readonly { type: string; metadata?: Record<string, unknown> }[]) {
  const value = parts.find((part) => part.type === "text" && typeof part.metadata?.gptProBackground === "boolean")
    ?.metadata?.gptProBackground
  return typeof value === "boolean" ? value : undefined
}

function gptProGuidance(options?: { gptProFiles?: GptProMentionFiles; gptProBackground?: boolean }) {
  const files = options?.gptProFiles
  return [
    "For @gpt-pro, call the gpt_pro_consult tool with action=consult. Write the consultation prompt yourself: state the question, the relevant context and findings so far, and the kind of answer you need. Do not forward the user's message verbatim.",
    files?.paths.length
      ? [
          "Files the user attached to this message. Pass the ones GPT-Pro needs through the files parameter:",
          ...files.paths.map((file) => `- ${file}`),
        ].join("\n")
      : "Pass any local files GPT-Pro needs through the files parameter.",
    files?.pasted.length
      ? `Pasted attachments without a local path (${files.pasted.join(", ")}) cannot be passed through files; put what GPT-Pro needs from them into the prompt.`
      : undefined,
    options?.gptProBackground === undefined
      ? undefined
      : `The user chose background=${options.gptProBackground} for this consultation; pass that value.`,
    "Call gpt_pro_consult once for this request. If it pauses or fails, follow the tool's instructions; do not start a replacement consultation.",
  ].filter((line): line is string => Boolean(line))
}

export function buildConsultMentionGuidance(
  names: Iterable<string>,
  options?: {
    currentAdvisor?: string
    availableTools?: ReadonlySet<string>
    gptProFiles?: GptProMentionFiles
    gptProBackground?: boolean
  },
) {
  const instructions = [...new Set(names)].flatMap((name) => {
    const mention = parseConsultMention(name)
    if (!mention) return []
    if (mention.id === options?.currentAdvisor && !mention.profile)
      return [`@${name} refers to the current agent; do not start a separate consultation for it.`]
    if (options?.availableTools && !options.availableTools.has(mention.tool))
      return [
        `@${name} requested ${mention.tool}, which is not exposed in this session. Explain that limitation; do not route around it.`,
      ]
    if (mention.id === "gpt-pro") return gptProGuidance(options)
    // dsh_consult already uses `profile` for the DSH boot profile, so its account parameter is `account`.
    const profileDirective = mention.profile
      ? ` with ${mention.id === "dsh" ? "account" : "profile"}="${mention.profile}"`
      : ""
    return [
      `For @${name}, use the ${mention.tool} tool${profileDirective} if available for the requested consultation. Evaluate the advisor's permission needs before calling: use read-only only when file reading/searching is sufficient (ACP automatically denies shell/execute commands and MCP tools in read-only mode). When the task requires shell commands, scripts, builds/tests, numerical computation, or file changes, request permission_mode=workspace-write explicitly.`,
    ]
  })
  if (!instructions.length) return ""
  return [
    "External agent mentions in this user message are consultation requests, not direct forwards or subagent tasks.",
    ...instructions,
    "Compose a self-contained prompt for each tool call in your own words. Include only the relevant goal, constraints, and necessary context or file references. Do not relay the user's message, conversation history, or sensitive data wholesale, and attach only the files the advisor needs.",
    "If the requested tool is unavailable or denied, explain that to the user. Do not invoke the CLI or ACP adapter directly, substitute another advisor, or repeat a consultation that already ran for this request.",
  ].join("\n")
}
