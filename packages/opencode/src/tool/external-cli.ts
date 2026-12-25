import path from "node:path"
import { homedir } from "node:os"
import { existsSync } from "node:fs"
import { which } from "@/util/which"
import { parseDshConsultDefaults, type DshConsultDefaults } from "@opencode-ai/util/dsh-config"
import type { Advisor } from "@/session/external-schema"
import type { Config } from "@/config/config"

export type ExternalCliID =
  | "codex"
  | "claude"
  | "dsh"
  | "grok"
  | "cline"
  | "droid"
  | "qoder"
  | "antigravity"
  | "devin"
  | "kiro"
  | "vibe"
  | "codebuddy"
  | "copilot"
export type ExternalCliConfig = {
  enabled?: boolean
  binaryPath?: string
  configHome?: string
  /** Default model used when the calling agent does not pass a model override. */
  model?: string
  defaults?: DshConsultDefaults
}

const homes = {
  codex: ["CODEX_HOME", ".codex"],
  claude: ["CLAUDE_CONFIG_DIR", ".claude"],
  dsh: ["DSH_HOME", ".dsh"],
  grok: ["GROK_HOME", ".grok"],
  cline: ["CLINE_DIR", ".cline"],
  droid: ["DROID_CONFIG_DIR", ".factory"],
  qoder: ["QODER_CONFIG_DIR", ".qoder"],
  antigravity: ["ANTIGRAVITY_GEMINI_DIR", ".gemini"],
  // Devin reads ~/.config/devin/config.json; DEVIN_CONFIG_DIR is our resolver
  // convention only — the consult tool maps the home to `--config <home>/config.json`.
  devin: ["DEVIN_CONFIG_DIR", ".config/devin"],
  kiro: ["KIRO_HOME", ".kiro"],
  vibe: ["VIBE_HOME", ".vibe"],
  codebuddy: ["CODEBUDDY_CONFIG_DIR", ".codebuddy"],
  copilot: ["COPILOT_HOME", ".copilot"],
} as const

export function resolveExternalAgentConfig(
  id: Advisor,
  config?: ExternalCliConfig,
  env: NodeJS.ProcessEnv = process.env,
) {
  const stored = (() => {
    if (!env.OPENCODE_EXTERNAL_AGENTS) return undefined
    try {
      const value = JSON.parse(env.OPENCODE_EXTERNAL_AGENTS)[id]
      if (!value || typeof value !== "object") return undefined
      return {
        enabled: typeof value.enabled === "boolean" ? value.enabled : undefined,
        binaryPath: typeof value.binaryPath === "string" ? value.binaryPath : undefined,
        configHome: typeof value.configHome === "string" ? value.configHome : undefined,
        model: typeof value.model === "string" ? value.model : undefined,
        defaults: id === "dsh" && value.defaults !== undefined ? parseDshConsultDefaults(value.defaults) : undefined,
      }
    } catch {
      throw new Error("Invalid desktop external agent configuration")
    }
  })()
  return { ...stored, ...config }
}

export function resolveExternalCli(
  id: ExternalCliID,
  config?: ExternalCliConfig,
  env: NodeJS.ProcessEnv = process.env,
) {
  const effective = resolveExternalAgentConfig(id, config, env)
  if (effective.enabled === false) throw new Error(id + " integration is disabled")
  const base = env.OPENCODE_CLIENT === "desktop" ? homedir() : process.cwd()
  const expand = (value: string) =>
    value === "~" ? homedir() : /^~[/\\]/.test(value) ? path.join(homedir(), value.slice(2)) : value
  const executable = expand(effective.binaryPath?.trim() || (id === "kiro" ? "kiro-cli" : id))
  // The Antigravity IDE ships an `antigravity` app opener; the agent CLI is `agy`.
  const preferred = id === "antigravity" && executable === "antigravity" ? "agy" : executable
  const managed = path.join(
    path.resolve(base, expand(env.GROK_HOME?.trim() || path.join(homedir(), ".grok"))),
    "bin",
    process.platform === "win32" ? "grok.exe" : "grok",
  )
  const binary = /[/\\]/.test(executable)
    ? path.resolve(base, executable)
    : (which(preferred, env) ??
      (preferred !== executable ? which(executable, env) : undefined) ??
      (id === "qoder" && executable === "qoder" ? which("qodercli", env) : undefined) ??
      (id === "grok" && !effective.binaryPath?.trim() && existsSync(managed) ? managed : undefined))
  if (!binary)
    throw new Error(id + " CLI not found. Install it or configure its executable in Settings > External agents.")
  const [variable, folder] = homes[id]
  const home = path.resolve(
    base,
    expand(effective.configHome?.trim() || env[variable]?.trim() || path.join(homedir(), folder)),
  )
  return {
    binary,
    home,
    env: { [variable]: home },
    model: effective.model?.trim() || undefined,
    defaults: effective.defaults,
  }
}

/** Per-advisor runtime config: merges the desktop-store env overlay with file
    config. Every advisor lives under `external_agents` (the config loader folds
    the legacy top-level `pi` block into `external_agents.pi`). */
export function resolveAdvisorConfig(
  advisor: Advisor,
  info?: Pick<Config.Info, "external_agents">,
  env?: NodeJS.ProcessEnv,
) {
  return resolveExternalAgentConfig(advisor, info?.external_agents?.[advisor], env)
}

/** First non-blank model in precedence order (call param → backend config →
    agent default), or undefined when every candidate is empty. */
export function pickModel(...candidates: Array<string | undefined>) {
  for (const value of candidates) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

export function externalTurnFailure(input: {
  advisor: string
  exitCode: number | null
  completed?: boolean
  error?: string
  answer: string
  stderr: string
}): string | undefined {
  if (input.exitCode !== 0 || input.error || !input.completed) {
    const reason =
      input.error || input.stderr.trim().slice(0, 2000) || "Stream ended without a successful terminal event"
    return input.advisor + " failed (exit " + input.exitCode + "): " + reason
  }
  if (!input.answer.trim()) return input.advisor + " returned an empty response"
  return undefined
}
