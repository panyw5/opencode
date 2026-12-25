import type { CliAgentID, CliAgents, Platform } from "@/context/platform"
import type { Config } from "@opencode-ai/sdk/v2/client"

/** Reserved @-mention names for desktop CLI consult advisors (must match backend). */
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
] as const satisfies readonly (CliAgentID | "gpt-pro")[]

export type ConsultMentionID = (typeof CONSULT_MENTION_IDS)[number]

export type ReadyConsultMention = {
  id: ConsultMentionID
  name: string
  display: string
  profile?: string
  profileLabel?: string
}

export type ConsultProfileSummaryList = {
  defaultProfileID: string
  profiles: ReadonlyArray<{
    id: string
    displayName: string
  }>
}

export type ConsultProfileFetcher = (
  advisor: "antigravity" | "codex" | "claude",
) => Promise<ConsultProfileSummaryList | undefined>

const MULTI_ACCOUNT_CONSULT_IDS = new Set<string>(["antigravity", "codex", "claude"])

const CONSULT_ID_SET = new Set<string>(CONSULT_MENTION_IDS)

export function isConsultMentionID(name: string): name is ConsultMentionID {
  return CONSULT_ID_SET.has(name)
}

/** Subagents with reserved consult names are hidden so @ always means consult when ready. */
export function filterAgentsForConsultMentions<T extends { name: string }>(agents: T[]): T[] {
  return agents.filter((agent) => !isConsultMentionID(agent.name))
}

/**
 * Include explicitly configured ACP advisors, then probe enabled desktop CLIs.
 * ACP commands are validated on invocation, not launched merely to open a menu.
 */
export async function loadReadyConsultMentions(
  cliAgents: CliAgents | undefined,
  gptPro?: Pick<NonNullable<Platform["gptPro"]>, "getConfig">,
  configuration?: Pick<Config, "agent_backends" | "external_agents" | "pi">,
  fetchProfiles?: ConsultProfileFetcher,
): Promise<ReadyConsultMention[]> {
  const ready: ReadyConsultMention[] = []
  for (const id of [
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
  ] as const) {
    const backend = configuration?.agent_backends?.[id]
    if (backend?.type !== "acp" || !backend.command[0]?.trim()) continue
    const configured = id === "pi" ? configuration?.pi : configuration?.external_agents?.[id]
    if (configured?.enabled === false) continue
    if (configured?.enabled === undefined && cliAgents) {
      try {
        if ((await cliAgents.get(id)).enabled === false) continue
      } catch {
        continue
      }
    }
    const labels = {
      codex: "Codex",
      claude: "Claude",
      pi: "Pi",
      grok: "Grok",
      dsh: "DSH",
      cline: "Cline",
      droid: "Factory Droid",
      qoder: "Qoder",
      antigravity: "Antigravity",
      devin: "Devin",
      kiro: "Kiro",
      vibe: "Mistral Vibe",
      codebuddy: "CodeBuddy Code",
      copilot: "GitHub Copilot",
    }
    ready.push({ id, name: id, display: `${labels[id]} (ACP)` })
  }
  if (gptPro) {
    try {
      if ((await gptPro.getConfig()).enabled)
        ready.push({ id: "gpt-pro", name: "gpt-pro", display: "GPT-6 Pro (Chat)" })
    } catch {
      /* older desktop version */
    }
  }
  if (!cliAgents) return expandMultiAccountConsultMentions(ready, fetchProfiles)

  let descriptors: Awaited<ReturnType<CliAgents["list"]>>
  try {
    descriptors = await cliAgents.list()
  } catch {
    return expandMultiAccountConsultMentions(ready, fetchProfiles)
  }

  for (const descriptor of descriptors) {
    if (!isConsultMentionID(descriptor.id)) continue
    if (configuration?.agent_backends?.[descriptor.id]?.type === "acp") continue
    try {
      const config = await cliAgents.get(descriptor.id)
      if (config.enabled === false) continue
      const info = await cliAgents.info(descriptor.id, config)
      if (!info.installed) continue
      ready.push({
        id: descriptor.id,
        name: descriptor.id,
        display: descriptor.label || descriptor.id,
      })
    } catch {
      // Skip agents that fail to probe; menu should only show known-ready items.
    }
  }
  return expandMultiAccountConsultMentions(ready, fetchProfiles)
}

async function expandMultiAccountConsultMentions(
  ready: ReadyConsultMention[],
  fetchProfiles?: ConsultProfileFetcher,
): Promise<ReadyConsultMention[]> {
  if (!fetchProfiles) return ready
  const targets = ready.filter((item) => MULTI_ACCOUNT_CONSULT_IDS.has(item.id))
  if (targets.length === 0) return ready

  const byAdvisor = new Map<string, ConsultProfileSummaryList>()
  await Promise.all(
    targets.map(async (item) => {
      try {
        const list = await fetchProfiles(item.id as "antigravity" | "codex" | "claude")
        if (list && list.profiles.length > 1) byAdvisor.set(item.id, list)
      } catch {
        // Ignore profile lookup failures; base mention stays usable.
      }
    }),
  )
  if (byAdvisor.size === 0) return ready

  const expanded: ReadyConsultMention[] = []
  for (const item of ready) {
    expanded.push(item)
    const list = byAdvisor.get(item.id)
    if (!list) continue
    const baseLabel = item.display.replace(/\s*\(ACP\)$/, "")
    for (const profile of list.profiles) {
      const label = profile.displayName || profile.id
      expanded.push({
        id: item.id,
        name: `${item.id}:${profile.id}`,
        display: `${baseLabel} · ${label}`,
        profile: profile.id,
        profileLabel: label,
      })
    }
  }
  return expanded
}

export function consultMentionsFromPlatform(
  platform: Pick<Platform, "cliAgents" | "gptPro">,
  configuration?: Pick<Config, "agent_backends" | "external_agents" | "pi">,
  fetchProfiles?: ConsultProfileFetcher,
) {
  return loadReadyConsultMentions(platform.cliAgents, platform.gptPro, configuration, fetchProfiles)
}
