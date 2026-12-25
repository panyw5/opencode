import { ExtraAgentBrandIcon } from "./extra-agent-brand-icon"
import { ProviderChip, type ProviderChipProps } from "./provider-chip"
import { isConsultMentionID, type ConsultMentionID } from "./prompt-input/consult-mentions"

const brands: Record<ConsultMentionID, Pick<ProviderChipProps, "icon" | "tone">> = {
  "gpt-pro": { icon: "openai", tone: "chatgpt" },
  codex: { icon: "openai", tone: "codex" },
  claude: { icon: "anthropic", tone: "claude" },
  grok: { icon: () => <ExtraAgentBrandIcon id="grok" />, tone: "grok" },
  dsh: { icon: "deepseek", tone: "deepseek" },
  pi: { icon: () => <ExtraAgentBrandIcon id="pi" />, tone: "pi" },
  cline: { icon: () => <ExtraAgentBrandIcon id="cline" />, tone: "cline" },
  droid: { icon: () => <ExtraAgentBrandIcon id="droid" />, tone: "droid" },
  qoder: { icon: () => <ExtraAgentBrandIcon id="qoder" />, tone: "qoder" },
  antigravity: { icon: "antigravity", tone: "antigravity" },
  devin: { icon: () => <ExtraAgentBrandIcon id="devin" />, tone: "devin" },
  kiro: { icon: () => <ExtraAgentBrandIcon id="kiro" />, tone: "kiro" },
  vibe: { icon: () => <ExtraAgentBrandIcon id="vibe" />, tone: "vibe" },
  codebuddy: { icon: () => <ExtraAgentBrandIcon id="codebuddy" />, tone: "codebuddy" },
  copilot: { icon: "github-copilot", tone: "copilot" },
}

export function AgentBrandChip(props: { name: string; label: string; compact?: boolean }) {
  const brand = () => {
    const id = props.name.toLowerCase()
    return isConsultMentionID(id) ? brands[id] : { icon: "opencode", tone: "opencode" as const }
  }
  return <ProviderChip {...brand()} label={props.label} compact={props.compact} />
}
