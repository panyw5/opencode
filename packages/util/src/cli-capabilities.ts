// Product support, independent of local installation and login status. ACP
// negotiates its capabilities separately when connecting to an adapter.
const text = {
  create: true, resume: true, stream: true, list: false, import: false,
  attachment: false, permission: false, compaction: false, transfer: false,
  switchTransport: false, fork: false, forkAtMessage: false, deferredTail: false,
} as const
const history = { ...text, fork: true, forkAtMessage: true } as const
const unavailable = { ...text, create: false, resume: false, stream: false, tools: "disabled" } as const

export const cliCapabilities = {
  codex: { ...history, tools: "read-only", modes: ["restricted", "workspace-write", "vendor-default", "full-access"] },
  claude: { ...history, tools: "disabled", permission: true, modes: ["restricted", "ask", "workspace-write", "vendor-default", "full-access"] },
  pi: { ...history, tools: "disabled", modes: ["restricted", "vendor-default", "full-access"] },
  dsh: { ...history, tools: "read-only", modes: ["restricted", "workspace-write", "vendor-default", "full-access"] },
  grok: { ...history, deferredTail: true, tools: "read-only", modes: ["restricted", "vendor-default", "full-access"] },
  droid: { ...history, deferredTail: true, tools: "read-only", modes: ["restricted", "vendor-default", "full-access"] },
  qoder: { ...unavailable, reason: "resume-unverified" },
  cline: { ...unavailable, reason: "interactive-resume" },
  devin: { ...unavailable, reason: "identity-unverified" },
  kiro: { ...text, tools: "disabled", modes: ["restricted", "vendor-default", "full-access"] },
  antigravity: { ...unavailable, reason: "permissions-unverified" },
  vibe: { ...text, tools: "disabled", modes: ["restricted", "workspace-write", "vendor-default", "full-access"] },
  codebuddy: { ...text, tools: "disabled", modes: ["restricted", "workspace-write", "vendor-default", "full-access"] },
  copilot: { ...text, tools: "disabled", modes: ["restricted", "workspace-write", "vendor-default", "full-access"] },
} as const

type Advisor = keyof typeof cliCapabilities
export type CliAdvisor = { [K in Advisor]: (typeof cliCapabilities)[K]["create"] extends true ? K : never }[Advisor]
export type CliMode = (typeof cliCapabilities)[CliAdvisor]["modes"][number]
export const cliAdvisors = (Object.keys(cliCapabilities) as Advisor[]).filter(
  (id): id is CliAdvisor => cliCapabilities[id].create && cliCapabilities[id].resume,
)

export function cliModes(advisor: string): readonly CliMode[] {
  const key = cliAdvisors.find(id => id === advisor)
  return key ? cliCapabilities[key].modes : []
}

type AgentToggle = { enabled?: boolean } | undefined
export type AgentToggleConfig = { external_agents?: Record<string, AgentToggle>; pi?: AgentToggle }
/** Desktop-only advisor toggles, keyed by advisor id. */
export type LocalAgentToggles = Record<string, AgentToggle>

/**
 * Same order the server uses: the config file wins, then the desktop toggle. An advisor
 * with neither is disabled.
 */
export function advisorEnabled(id: string, config?: AgentToggleConfig, local?: LocalAgentToggles) {
  const configured = config?.external_agents?.[id]?.enabled ?? (id === "pi" ? config?.pi?.enabled : undefined)
  return configured ?? local?.[id]?.enabled ?? false
}

export function enabledCliAdvisors(config?: AgentToggleConfig, local?: LocalAgentToggles) {
  return cliAdvisors.filter(id => advisorEnabled(id, config, local))
}

// ACP message cuts also require a compatible adapter and a verified native turn ID.
export function supportsAcpHistory(advisor?: string | null) {
  return advisor === "codex" || advisor === "claude" || advisor === "pi"
}

export function cliMode(advisor: string, requested = "restricted"): CliMode {
  const mode = cliModes(advisor).find(item => item === requested)
  if (!mode) throw new Error(`Unsupported CLI permission mode for ${advisor}`)
  return mode
}

export function supportsCliHistory(id: string | null | undefined) {
  return cliAdvisors.some(advisor => advisor === id && cliCapabilities[advisor].forkAtMessage)
}

export function forksOnFirstInput(id: string | null | undefined): id is "grok" | "droid" {
  return cliAdvisors.some(advisor => advisor === id && cliCapabilities[advisor].deferredTail)
}
