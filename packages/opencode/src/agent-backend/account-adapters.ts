import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import * as path from "node:path"
import { promisify } from "node:util"
import { parseDshCredentials } from "@opencode-ai/util/dsh-credentials"
import { maskAccountEmail } from "./antigravity-profile"

const execFileAsync = promisify(execFile)

/**
 * One adapter per external agent whose accounts are managed by the unified account service
 * (`agent-profiles.ts`). An adapter only describes where the agent keeps its state and how to
 * sign in; storage, selection, isolation and launch wiring are shared.
 */

export const ACCOUNT_AUTH_METHODS = ["oauth", "device-auth", "setup-token", "api-key", "terminal"] as const
export type AccountAuthMethod = (typeof ACCOUNT_AUTH_METHODS)[number]

export type AccountLogin = {
  args: string[]
  interaction: "browser" | "device"
  /** Route the CLI's browser launch through the URL-capturing helper. */
  browserHelper?: boolean
}

export type AccountCheckInput = {
  dir: string
  isolated: boolean
  apiKey: string
  oauthToken: string
  env: NodeJS.ProcessEnv
}

export type AccountVerify = (run: (args: string[]) => Promise<string>, method: AccountAuthMethod) => Promise<string>

export type AccountAdapter = {
  label: string
  /** Environment variable the CLI reads its configuration directory from. */
  homeEnv: string
  /** Default configuration directory, relative to the user's home. */
  hostFolder: string
  /**
   * `directory`: each isolated account gets its own configuration directory.
   * `env`: accounts share the host directory and differ only by injected credentials.
   */
  isolation: "directory" | "env"
  /** Host variables that would leak another account into an isolated profile. */
  removedEnv: readonly string[]
  methods: readonly AccountAuthMethod[]
  apiKeyEnv?: string
  setupTokenEnv?: string
  baseUrlEnv?: string
  apiKeyLabel?: string
  /** Hostnames a captured sign-in URL may point to. */
  authHosts: readonly string[]
  login?: Partial<Record<"oauth" | "device-auth", AccountLogin>>
  /** Persist an API key through the CLI itself (key is written to stdin). */
  apiKeyLogin?: string[]
  verify?: AccountVerify
  /**
   * `files` are relative to the profile directory. They are only removed from directories
   * OpenCode owns, unless `hostFiles` allows removing them from the host directory too.
   */
  logout?: { args?: string[]; files: readonly string[]; hostFiles?: boolean; keychainService?: (dir: string) => string }
  /** Shown for the `terminal` method; `$HOME_ENV` and `$DIR` are substituted. */
  terminalCommand?: string
  prepareDir?: (dir: string) => void
  hasCredentials: (input: AccountCheckInput) => Promise<boolean>
  accountEmail?: (input: { dir: string; isolated: boolean }) => Promise<string | undefined>
}

export const LAUNCH_ENV = ["BROWSER", "ELECTRON_RUN_AS_NODE", "CHROME_CRASHPAD_PIPE_NAME"]

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch {
    return undefined
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function filled(value: unknown) {
  return typeof value === "string" && value.trim().length > 0
}

async function exists(file: string) {
  return fs.stat(file).then(
    (stat) => stat.isFile() && stat.size > 0,
    () => false,
  )
}

/**
 * macOS Keychain service name used by Claude Code for a given configDir.
 * Default `~/.claude` uses `"Claude Code-credentials"`; a custom `CLAUDE_CONFIG_DIR`
 * appends an 8-char SHA-256 hex digest of the directory path.
 */
export function claudeKeychainServiceName(configDir: string): string {
  const defaultDir = path.resolve(path.join(homedir(), ".claude"))
  const normalized = path.resolve(configDir)
  if (normalized === defaultDir) return "Claude Code-credentials"
  const suffix = createHash("sha256").update(normalized).digest("hex").slice(0, 8)
  return `Claude Code-credentials-${suffix}`
}

const keychainCache = new Map<string, { value: boolean; checkedAt: number }>()
const KEYCHAIN_CACHE_TTL_MS = 5_000

async function hasDarwinKeychainService(service: string): Promise<boolean> {
  if (process.platform !== "darwin") return false
  const now = Date.now()
  const cached = keychainCache.get(service)
  if (cached && now - cached.checkedAt < KEYCHAIN_CACHE_TTL_MS) return cached.value
  // Metadata-only lookup (no -w): never exposes the secret and never prompts.
  const value = await execFileAsync("security", ["find-generic-password", "-s", service], {
    timeout: 2_000,
    windowsHide: true,
  }).then(
    () => true,
    () => false,
  )
  keychainCache.set(service, { value, checkedAt: now })
  return value
}

export function invalidateProfileKeychainCache() {
  keychainCache.clear()
}

function decodeJwtEmail(jwt: unknown): string | undefined {
  if (typeof jwt !== "string") return undefined
  const part = jwt.split(".")[1]
  if (!part) return undefined
  try {
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>
    return filled(payload.email) ? (payload.email as string).trim() : undefined
  } catch {
    return undefined
  }
}

export function ensureCodexFileCredentialStore(dir: string) {
  const configPath = path.join(dir, "config.toml")
  let content = ""
  try {
    content = readFileSync(configPath, "utf8")
  } catch {}
  const line = 'cli_auth_credentials_store = "file"'
  // Only the root table counts: the same key inside a [section] is a different setting.
  const lines = content.split("\n")
  const header = lines.findIndex((item) => /^\s*\[/.test(item))
  const root = header === -1 ? lines : lines.slice(0, header)
  const existing = root.findIndex((item) => /^\s*cli_auth_credentials_store\s*=/.test(item))
  if (existing !== -1 && root[existing]!.trim() === line) return
  if (existing !== -1) root[existing] = line
  else root.unshift(line)
  const next = [...root, ...(header === -1 ? [] : lines.slice(header))].join("\n").replace(/\n*$/, "\n")
  writeFileSync(configPath, next, { encoding: "utf8", mode: 0o600 })
  if (process.platform !== "win32") chmodSync(configPath, 0o600)
}

const codex: AccountAdapter = {
  label: "Codex",
  homeEnv: "CODEX_HOME",
  hostFolder: ".codex",
  isolation: "directory",
  removedEnv: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID", ...LAUNCH_ENV],
  methods: ["oauth", "device-auth", "api-key"],
  apiKeyEnv: "OPENAI_API_KEY",
  baseUrlEnv: "OPENAI_BASE_URL",
  apiKeyLabel: "OpenAI API key",
  authHosts: ["openai.com"],
  login: {
    oauth: { args: ["login"], interaction: "browser", browserHelper: true },
    "device-auth": { args: ["login", "--device-auth"], interaction: "device" },
  },
  apiKeyLogin: ["login", "--with-api-key"],
  verify: async (run) => {
    const summary = (await run(["login", "status"])).split(/\r?\n/).filter(Boolean).at(-1) ?? ""
    if (/not logged in/i.test(summary)) throw new Error(summary || "Codex is not logged in for this profile.")
    return summary
  },
  logout: { args: ["logout"], files: ["auth.json"], hostFiles: true },
  // Keep tokens in <profileDir>/auth.json instead of a shared OS keychain entry.
  prepareDir: ensureCodexFileCredentialStore,
  hasCredentials: async ({ dir, isolated, env }) => {
    const auth = record(await readJson(path.join(dir, "auth.json")))
    const tokens = record(auth?.tokens)
    if (auth && (filled(auth.OPENAI_API_KEY) || filled(auth.access_token))) return true
    if (tokens && (filled(tokens.access_token) || filled(tokens.refresh_token) || filled(tokens.id_token))) return true
    if (isolated) return false
    if (filled(env.OPENAI_API_KEY)) return true
    return hasDarwinKeychainService("Codex Auth")
  },
  accountEmail: async ({ dir }) => {
    const auth = record(await readJson(path.join(dir, "auth.json")))
    const tokens = record(auth?.tokens)
    return maskAccountEmail(
      decodeJwtEmail(tokens?.id_token) ??
        decodeJwtEmail(tokens?.access_token) ??
        decodeJwtEmail(auth?.id_token) ??
        decodeJwtEmail(auth?.access_token),
    )
  },
}

const claude: AccountAdapter = {
  label: "Claude",
  homeEnv: "CLAUDE_CONFIG_DIR",
  hostFolder: ".claude",
  isolation: "directory",
  removedEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", ...LAUNCH_ENV],
  methods: ["oauth", "setup-token", "api-key"],
  apiKeyEnv: "ANTHROPIC_API_KEY",
  setupTokenEnv: "CLAUDE_CODE_OAUTH_TOKEN",
  baseUrlEnv: "ANTHROPIC_BASE_URL",
  apiKeyLabel: "Anthropic API key",
  authHosts: ["claude.ai", "anthropic.com", "claude.com"],
  login: { oauth: { args: ["auth", "login"], interaction: "browser", browserHelper: true } },
  verify: async (run, method) => {
    if (method === "api-key" || method === "setup-token") {
      await run(["--version"])
      return method === "api-key" ? "API key configured" : "Setup token configured"
    }
    // `claude auth status` reports JSON or text login state for the active CLAUDE_CONFIG_DIR.
    const raw = await run(["auth", "status"])
    const parsed = record((() => {
      try {
        return JSON.parse(raw)
      } catch {
        return undefined
      }
    })())
    if (parsed) {
      if (parsed.loggedIn === false) throw new Error("Claude is not logged in for this profile.")
      return [parsed.authMethod, parsed.email].filter((v) => typeof v === "string" && v).join(" · ")
    }
    if (/not logged in|unauthenticated/i.test(raw)) throw new Error(raw || "Claude is not logged in for this profile.")
    return raw.split(/\r?\n/).filter(Boolean)[0] ?? ""
  },
  logout: {
    args: ["auth", "logout"],
    files: [".credentials.json"],
    hostFiles: true,
    keychainService: claudeKeychainServiceName,
  },
  hasCredentials: async ({ dir, isolated, oauthToken, env }) => {
    if (oauthToken.trim()) return true
    const creds = record(record(await readJson(path.join(dir, ".credentials.json")))?.claudeAiOauth)
    if (filled(creds?.accessToken)) return true
    if (await hasDarwinKeychainService(claudeKeychainServiceName(dir))) return true
    return !isolated && (filled(env.CLAUDE_CODE_OAUTH_TOKEN) || filled(env.ANTHROPIC_API_KEY))
  },
  accountEmail: async ({ dir, isolated }) => {
    const files = isolated
      ? [path.join(dir, ".claude.json")]
      : [path.join(dir, ".claude.json"), path.join(homedir(), ".claude.json")]
    for (const file of files) {
      const email = record(record(await readJson(file))?.oauthAccount)?.emailAddress
      if (filled(email)) return maskAccountEmail(email as string)
    }
    return undefined
  },
}

const grok: AccountAdapter = {
  label: "Grok",
  homeEnv: "GROK_HOME",
  hostFolder: ".grok",
  isolation: "directory",
  removedEnv: ["GROK_HOME", "XAI_API_KEY", ...LAUNCH_ENV],
  methods: ["oauth", "device-auth", "api-key"],
  apiKeyEnv: "XAI_API_KEY",
  apiKeyLabel: "xAI API key",
  authHosts: ["x.ai"],
  login: {
    oauth: { args: ["login", "--oauth"], interaction: "browser", browserHelper: true },
    "device-auth": { args: ["login", "--device-auth"], interaction: "device" },
  },
  logout: { args: ["logout"], files: ["auth.json"] },
  hasCredentials: async ({ dir, isolated, env }) => {
    const auth = record(await readJson(path.join(dir, "auth.json")))
    if (auth && Object.values(auth).some((entry) => filled(record(entry)?.key) || filled(record(entry)?.refresh_token)))
      return true
    return !isolated && filled(env.XAI_API_KEY)
  },
  accountEmail: async ({ dir }) => {
    const auth = record(await readJson(path.join(dir, "auth.json")))
    const email = Object.values(auth ?? {})
      .map((entry) => record(entry)?.email)
      .find(filled)
    return maskAccountEmail(email as string | undefined)
  },
}

const qoder: AccountAdapter = {
  label: "Qoder",
  homeEnv: "QODER_CONFIG_DIR",
  hostFolder: ".qoder",
  isolation: "directory",
  removedEnv: ["QODER_CONFIG_DIR", ...LAUNCH_ENV],
  methods: ["oauth"],
  authHosts: ["qoder.com"],
  login: { oauth: { args: ["login"], interaction: "browser", browserHelper: true } },
  logout: { files: [".auth/user"] },
  hasCredentials: ({ dir }) => exists(path.join(dir, ".auth", "user")),
}

const cline: AccountAdapter = {
  label: "Cline",
  homeEnv: "CLINE_DIR",
  hostFolder: ".cline",
  isolation: "directory",
  removedEnv: ["CLINE_DIR", ...LAUNCH_ENV],
  methods: ["terminal"],
  authHosts: [],
  terminalCommand: "$HOME_ENV=$DIR cline auth",
  logout: { files: ["data/settings/providers.json"] },
  hasCredentials: async ({ dir }) => {
    const providers = record(record(await readJson(path.join(dir, "data", "settings", "providers.json")))?.providers)
    return Object.values(providers ?? {}).some((entry) => record(record(entry)?.settings) !== undefined)
  },
}

const pi: AccountAdapter = {
  label: "Pi",
  homeEnv: "PI_CODING_AGENT_DIR",
  hostFolder: ".pi/agent",
  isolation: "directory",
  removedEnv: ["PI_CODING_AGENT_DIR", ...LAUNCH_ENV],
  methods: ["terminal"],
  authHosts: [],
  terminalCommand: "$HOME_ENV=$DIR pi auth login <provider>",
  logout: { files: ["auth.json"] },
  hasCredentials: async ({ dir }) => Object.keys(record(await readJson(path.join(dir, "auth.json"))) ?? {}).length > 0,
}

const dsh: AccountAdapter = {
  label: "DeepSeek Harness",
  homeEnv: "DSH_HOME",
  hostFolder: ".dsh",
  // DSH_HOME also holds the booted DSH profiles and plugins; accounts only swap the API key.
  isolation: "env",
  removedEnv: ["DEEPSEEK_API_KEY"],
  methods: ["api-key"],
  apiKeyEnv: "DEEPSEEK_API_KEY",
  apiKeyLabel: "DeepSeek API key",
  authHosts: [],
  hasCredentials: async ({ dir, apiKey, env, isolated }) => {
    if (apiKey.trim()) return true
    if (isolated) return false
    if (filled(env.DEEPSEEK_API_KEY)) return true
    // The DSH settings page stores the host key in <DSH_HOME>/.credentials.yaml (read by dsh_consult too).
    const text = await fs.readFile(path.join(dir, ".credentials.yaml"), "utf8").catch(() => "")
    return filled(parseDshCredentials(text).get("DEEPSEEK_API_KEY"))
  },
}

// Vibe and CodeBuddy keep their browser sign-in outside their configuration directory (the Vibe
// OIDC token sits in a shared macOS keychain entry), so only API-key accounts can be separated.
// Both CLIs prefer the key variable over stored logins (verified: an invalid key fails with 401).
const vibe: AccountAdapter = {
  label: "Mistral Vibe",
  homeEnv: "VIBE_HOME",
  hostFolder: ".vibe",
  isolation: "env",
  removedEnv: ["MISTRAL_API_KEY"],
  methods: ["api-key"],
  apiKeyEnv: "MISTRAL_API_KEY",
  apiKeyLabel: "Mistral API key",
  authHosts: [],
  hasCredentials: async ({ apiKey, env, isolated }) => apiKey.trim().length > 0 || (!isolated && filled(env.MISTRAL_API_KEY)),
}

const codebuddy: AccountAdapter = {
  label: "CodeBuddy Code",
  homeEnv: "CODEBUDDY_CONFIG_DIR",
  hostFolder: ".codebuddy",
  isolation: "env",
  removedEnv: ["CODEBUDDY_API_KEY", "CODEBUDDY_API_KEY_DISABLED"],
  methods: ["api-key"],
  apiKeyEnv: "CODEBUDDY_API_KEY",
  apiKeyLabel: "CodeBuddy API key",
  authHosts: [],
  hasCredentials: async ({ apiKey, env, isolated }) =>
    apiKey.trim().length > 0 || (!isolated && filled(env.CODEBUDDY_API_KEY)),
}

export const ACCOUNT_ADVISORS = ["codex", "claude", "grok", "qoder", "cline", "pi", "dsh", "vibe", "codebuddy"] as const
export type AccountAdvisor = (typeof ACCOUNT_ADVISORS)[number]

export const ACCOUNT_ADAPTERS: Record<AccountAdvisor, AccountAdapter> = {
  codex,
  claude,
  grok,
  qoder,
  cline,
  pi,
  dsh,
  vibe,
  codebuddy,
}

/** Capabilities the settings UI renders an account card from. */
export function accountCapabilities(advisor: AccountAdvisor) {
  const adapter = ACCOUNT_ADAPTERS[advisor]
  return {
    label: adapter.label,
    methods: [...adapter.methods],
    homeEnv: adapter.homeEnv,
    hostFolder: `~/${adapter.hostFolder}`,
    isolation: adapter.isolation,
    apiKeyLabel: adapter.apiKeyLabel ?? null,
    baseUrl: Boolean(adapter.baseUrlEnv),
  }
}

/** Shell command a user runs to sign a `terminal` profile in. */
export function accountTerminalCommand(advisor: AccountAdvisor, dir: string) {
  const adapter = ACCOUNT_ADAPTERS[advisor]
  if (!adapter.terminalCommand) return undefined
  const quoted = /^[\w./~-]+$/.test(dir) ? dir : `'${dir.replaceAll("'", "'\\''")}'`
  return adapter.terminalCommand.replace("$HOME_ENV", () => adapter.homeEnv).replace("$DIR", () => quoted)
}

export function accountAdapter(advisor: AccountAdvisor): AccountAdapter {
  return ACCOUNT_ADAPTERS[advisor]
}

/** Create a private profile directory and apply the adapter's isolation settings. */
export function prepareAccountDir(advisor: AccountAdvisor, dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700)
    } catch {}
  }
  accountAdapter(advisor).prepareDir?.(dir)
}
