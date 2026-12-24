import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import * as path from "node:path"
import { promisify } from "node:util"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import { maskAccountEmail } from "./antigravity-profile"
import type { AcpConfig } from "./schema"

const execFileAsync = promisify(execFile)
const log = Log.create({ service: "agent-backend.profiles" })

export const MANAGED_PROFILE_ADVISORS = ["codex", "claude"] as const
export type ManagedProfileAdvisor = (typeof MANAGED_PROFILE_ADVISORS)[number]

export const ALL_PROFILE_ADVISORS = ["antigravity", "codex", "claude"] as const
export type ProfileAdvisor = (typeof ALL_PROFILE_ADVISORS)[number]

export const DEFAULT_PROFILE_ID = "default"

export const CODEX_AUTH_METHODS = ["oauth", "device-auth", "api-key"] as const
export const CLAUDE_AUTH_METHODS = ["oauth", "setup-token", "api-key"] as const
export const AGENT_PROFILE_AUTH_METHODS = ["oauth", "device-auth", "setup-token", "api-key"] as const
export type AgentProfileAuthMethod = (typeof AGENT_PROFILE_AUTH_METHODS)[number]

export const PROFILE_AUTH_BROWSER_MARKER = "__OPENCODE_AGENT_AUTH_URL__"

const BROWSER_HELPER_SOURCE =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${PROFILE_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`

export type AgentProfileRecord = {
  id: string
  displayName: string
  authMethod: AgentProfileAuthMethod
  isolated: boolean
  baseUrl: string
  createdAt: number
}

export type AgentProfileSecrets = {
  apiKey: string
  oauthToken: string
}

export type AgentProfileConfig = AgentProfileRecord & AgentProfileSecrets

export type AgentProfilePublic = AgentProfileRecord & {
  hasApiKey: boolean
  hasOAuthToken: boolean
  hasToken: boolean
  accountEmail?: string
  configDir: string
}

export type AgentProfilesStore = {
  defaultProfileID: string
  profiles: AgentProfileRecord[]
}

const CODEX_REMOVED_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "BROWSER",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
])

const CLAUDE_REMOVED_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "BROWSER",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
])

export function isManagedProfileAdvisor(value: string): value is ManagedProfileAdvisor {
  return (MANAGED_PROFILE_ADVISORS as readonly string[]).includes(value)
}

export function isProfileAdvisor(value: string): value is ProfileAdvisor {
  return (ALL_PROFILE_ADVISORS as readonly string[]).includes(value)
}

export function allowedAuthMethodsForAdvisor(advisor: ManagedProfileAdvisor): readonly AgentProfileAuthMethod[] {
  return advisor === "codex" ? CODEX_AUTH_METHODS : CLAUDE_AUTH_METHODS
}

export function normalizeAuthMethod(advisor: ManagedProfileAdvisor, method?: string): AgentProfileAuthMethod {
  const allowed = allowedAuthMethodsForAdvisor(advisor)
  if (method && (allowed as readonly string[]).includes(method)) {
    return method as AgentProfileAuthMethod
  }
  return "oauth"
}

export function agentProfileConfigIssue(
  advisor: ManagedProfileAdvisor,
  config: Pick<AgentProfileConfig, "authMethod" | "apiKey" | "oauthToken">,
): string | null {
  if (config.authMethod === "api-key") {
    return config.apiKey.trim()
      ? null
      : advisor === "codex"
        ? "Enter an OpenAI API key for this Codex profile."
        : "Enter an Anthropic API key for this Claude profile."
  }
  if (config.authMethod === "setup-token") {
    return config.oauthToken.trim()
      ? null
      : "Paste a Claude setup token (generated via `claude setup-token`)."
  }
  return null
}

export function agentProfilesStorageRoot(advisor: ManagedProfileAdvisor): string {
  return path.join(Global.Path.data, "agent-backends", advisor)
}

export function profileHash(profileID: string): string {
  return createHash("sha256").update(profileID).digest("hex").slice(0, 24)
}

export function agentProfileDir(advisor: ManagedProfileAdvisor, profileID = DEFAULT_PROFILE_ID): string {
  return path.join(agentProfilesStorageRoot(advisor), "profiles", profileHash(profileID))
}

function profilesStorePath(advisor: ManagedProfileAdvisor): string {
  return path.join(agentProfilesStorageRoot(advisor), "profiles.json")
}

function profileCredentialsPath(advisor: ManagedProfileAdvisor, profileID: string): string {
  return path.join(agentProfilesStorageRoot(advisor), "credentials", `${profileHash(profileID)}.json`)
}

export function defaultHostConfigDir(advisor: ManagedProfileAdvisor, env: NodeJS.ProcessEnv = process.env): string {
  if (advisor === "codex") {
    const configured = env.CODEX_HOME?.trim()
    return configured ? expandHome(configured) : path.join(homedir(), ".codex")
  }
  const configured = env.CLAUDE_CONFIG_DIR?.trim()
  return configured ? expandHome(configured) : path.join(homedir(), ".claude")
}

export function resolveProfileConfigDir(
  advisor: ManagedProfileAdvisor,
  record: Pick<AgentProfileRecord, "id" | "isolated">,
  fallbackHostDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!record.isolated) {
    return fallbackHostDir ? path.resolve(expandHome(fallbackHostDir)) : defaultHostConfigDir(advisor, env)
  }
  return agentProfileDir(advisor, record.id)
}

function expandHome(value: string): string {
  if (value === "~") return homedir()
  if (/^~[/\\]/.test(value)) return path.join(homedir(), value.slice(2))
  return value
}

async function writePrivateFile(filePath: string, content: string) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 })
  if (process.platform !== "win32") {
    await fs.chmod(filePath, 0o600).catch(() => {})
  }
}

function defaultProfileRecord(): AgentProfileRecord {
  return {
    id: DEFAULT_PROFILE_ID,
    displayName: "Default",
    authMethod: "oauth",
    isolated: false,
    baseUrl: "",
    createdAt: Date.now(),
  }
}

function sanitizeProfileID(raw: string, existing: Set<string>): string {
  const base =
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "account"
  const prefix = /^[a-z]/.test(base) ? base : `acc-${base}`
  if (!existing.has(prefix)) return prefix
  let n = 2
  while (existing.has(`${prefix}-${n}`)) n += 1
  return `${prefix}-${n}`
}

async function readProfileSecrets(advisor: ManagedProfileAdvisor, profileID: string): Promise<AgentProfileSecrets> {
  try {
    const raw = await fs.readFile(profileCredentialsPath(advisor, profileID), "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
      oauthToken: typeof parsed.oauthToken === "string" ? parsed.oauthToken.trim() : "",
    }
  } catch {
    return { apiKey: "", oauthToken: "" }
  }
}

async function writeProfileSecrets(
  advisor: ManagedProfileAdvisor,
  profileID: string,
  secrets: AgentProfileSecrets,
) {
  const file = profileCredentialsPath(advisor, profileID)
  const apiKey = secrets.apiKey.trim()
  const oauthToken = secrets.oauthToken.trim()
  if (apiKey || oauthToken) {
    await writePrivateFile(file, JSON.stringify({ apiKey, oauthToken }, null, 2) + "\n")
  } else {
    await fs.rm(file, { force: true }).catch(() => {})
  }
}

/**
 * Compute macOS Keychain service name used by Claude Code for a given configDir.
 * Default `~/.claude` uses `"Claude Code-credentials"`; custom `CLAUDE_CONFIG_DIR`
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
  try {
    // Metadata-only lookup (no -w): never exposes secret and never prompts Keychain UI.
    await execFileAsync("security", ["find-generic-password", "-s", service], {
      timeout: 2_000,
      windowsHide: true,
    })
    keychainCache.set(service, { value: true, checkedAt: now })
    return true
  } catch {
    keychainCache.set(service, { value: false, checkedAt: now })
    return false
  }
}

export function invalidateProfileKeychainCache() {
  keychainCache.clear()
}

async function hasCodexAuthFile(configDir: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(path.join(configDir, "auth.json"), "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.trim()) return true
    const tokens = parsed.tokens as Record<string, unknown> | undefined
    if (tokens && typeof tokens === "object") {
      if (typeof tokens.access_token === "string" && tokens.access_token.trim()) return true
      if (typeof tokens.refresh_token === "string" && tokens.refresh_token.trim()) return true
      if (typeof tokens.id_token === "string" && tokens.id_token.trim()) return true
    }
    if (typeof parsed.access_token === "string" && parsed.access_token.trim()) return true
    return false
  } catch {
    return false
  }
}

async function hasClaudeCredentialsFile(configDir: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(path.join(configDir, ".credentials.json"), "utf8")
    const parsed = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: string } }
    return typeof parsed.claudeAiOauth?.accessToken === "string" && parsed.claudeAiOauth.accessToken.trim().length > 0
  } catch {
    return false
  }
}

async function hasStoredToken(
  advisor: ManagedProfileAdvisor,
  record: AgentProfileRecord,
  secrets: AgentProfileSecrets,
  configDir: string,
): Promise<boolean> {
  if (advisor === "codex") {
    if (await hasCodexAuthFile(configDir)) return true
    if (!record.isolated && process.env.OPENAI_API_KEY?.trim()) return true
    if (!record.isolated && process.platform === "darwin") {
      // Codex may store credentials in macOS Keychain under "Codex Auth" for host default home.
      if (await hasDarwinKeychainService("Codex Auth")) return true
    }
    return false
  }

  // Claude
  if (secrets.oauthToken.trim()) return true
  if (await hasClaudeCredentialsFile(configDir)) return true
  if (await hasDarwinKeychainService(claudeKeychainServiceName(configDir))) return true
  if (!record.isolated && (process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || process.env.ANTHROPIC_API_KEY?.trim())) {
    return true
  }
  return false
}

async function saveProfilesStore(advisor: ManagedProfileAdvisor, store: AgentProfilesStore) {
  await writePrivateFile(profilesStorePath(advisor), JSON.stringify(store, null, 2) + "\n")
}

export async function readAgentProfilesStore(advisor: ManagedProfileAdvisor): Promise<AgentProfilesStore> {
  try {
    const raw = await fs.readFile(profilesStorePath(advisor), "utf8")
    const parsed = JSON.parse(raw) as Partial<AgentProfilesStore>
    if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
      const profiles: AgentProfileRecord[] = parsed.profiles
        .filter((item): item is AgentProfileRecord => Boolean(item && typeof item.id === "string" && item.id.trim()))
        .map((item) => ({
          id: item.id.trim(),
          displayName:
            typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : item.id.trim(),
          authMethod: normalizeAuthMethod(advisor, item.authMethod),
          isolated: typeof item.isolated === "boolean" ? item.isolated : item.id.trim() !== DEFAULT_PROFILE_ID,
          baseUrl: typeof item.baseUrl === "string" ? item.baseUrl.trim() : "",
          createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
        }))
      if (profiles.length > 0) {
        const defaultProfileID =
          typeof parsed.defaultProfileID === "string" && profiles.some((p) => p.id === parsed.defaultProfileID)
            ? parsed.defaultProfileID
            : profiles[0]!.id
        return { defaultProfileID, profiles }
      }
    }
  } catch {
    // Store not created yet.
  }

  const def = defaultProfileRecord()
  return { defaultProfileID: def.id, profiles: [def] }
}

function decodeJwtEmail(jwt: unknown): string | undefined {
  if (typeof jwt !== "string") return undefined
  const parts = jwt.split(".")
  if (parts.length < 2 || !parts[1]) return undefined
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>
    return typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : undefined
  } catch {
    return undefined
  }
}

async function readCodexAccountEmail(configDir: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(path.join(configDir, "auth.json"), "utf8")
    const parsed = JSON.parse(raw) as {
      tokens?: { id_token?: unknown; access_token?: unknown }
      id_token?: unknown
      access_token?: unknown
    }
    const email =
      decodeJwtEmail(parsed.tokens?.id_token) ??
      decodeJwtEmail(parsed.tokens?.access_token) ??
      decodeJwtEmail(parsed.id_token) ??
      decodeJwtEmail(parsed.access_token)
    return maskAccountEmail(email)
  } catch {
    return undefined
  }
}

async function readClaudeAccountEmail(record: AgentProfileRecord, configDir: string): Promise<string | undefined> {
  const candidates = record.isolated
    ? [path.join(configDir, ".claude.json")]
    : [path.join(configDir, ".claude.json"), path.join(homedir(), ".claude.json")]
  for (const file of candidates) {
    try {
      const raw = await fs.readFile(file, "utf8")
      const parsed = JSON.parse(raw) as { oauthAccount?: { emailAddress?: unknown } }
      const email = parsed.oauthAccount?.emailAddress
      if (typeof email === "string" && email.trim()) return maskAccountEmail(email)
    } catch {
      // Missing or unreadable config file.
    }
  }
  return undefined
}

export async function listAgentProfilesPublic(
  advisor: ManagedProfileAdvisor,
  fallbackHostDir?: string,
): Promise<{ defaultProfileID: string; profiles: AgentProfilePublic[] }> {
  const store = await readAgentProfilesStore(advisor)
  const profiles = await Promise.all(
    store.profiles.map(async (record): Promise<AgentProfilePublic> => {
      const configDir = resolveProfileConfigDir(advisor, record, fallbackHostDir)
      const [secrets, accountEmail] = await Promise.all([
        readProfileSecrets(advisor, record.id),
        advisor === "codex" ? readCodexAccountEmail(configDir) : readClaudeAccountEmail(record, configDir),
      ])
      const hasToken = await hasStoredToken(advisor, record, secrets, configDir)
      return {
        ...record,
        hasApiKey: secrets.apiKey.length > 0,
        hasOAuthToken: secrets.oauthToken.length > 0,
        hasToken,
        ...(accountEmail ? { accountEmail } : {}),
        configDir,
      }
    }),
  )
  return { defaultProfileID: store.defaultProfileID, profiles }
}

function findAgentProfile(
  advisor: ManagedProfileAdvisor,
  store: AgentProfilesStore,
  requested: string,
): AgentProfileRecord {
  const query = requested.trim()
  const lower = query.toLowerCase()
  const match =
    store.profiles.find((p) => p.id === query) ??
    store.profiles.find((p) => p.id.toLowerCase() === lower) ??
    store.profiles.find((p) => p.displayName.toLowerCase() === lower)
  if (match) return match
  const label = advisor === "codex" ? "Codex" : "Claude"
  const available = store.profiles.map((p) =>
    p.displayName && p.displayName !== p.id ? `${p.id} (${p.displayName})` : p.id,
  )
  throw new Error(`Unknown ${label} profile "${query}". Available profiles: ${available.join(", ")}`)
}

export async function resolveAgentProfileConfig(
  advisor: ManagedProfileAdvisor,
  profileID?: string,
  options?: { strict?: boolean },
): Promise<AgentProfileConfig> {
  const store = await readAgentProfilesStore(advisor)
  const trimmed = profileID?.trim()
  const target = trimmed
    ? options?.strict
      ? findAgentProfile(advisor, store, trimmed)
      : (store.profiles.find((p) => p.id === trimmed) ??
        store.profiles.find((p) => p.id === store.defaultProfileID) ??
        store.profiles[0] ??
        defaultProfileRecord())
    : (store.profiles.find((p) => p.id === store.defaultProfileID) ?? store.profiles[0] ?? defaultProfileRecord())
  const secrets = await readProfileSecrets(advisor, target.id)
  return { ...target, ...secrets }
}

export async function createAgentProfile(
  advisor: ManagedProfileAdvisor,
  input: {
    displayName: string
    authMethod?: AgentProfileAuthMethod
    isolated?: boolean
    apiKey?: string
    oauthToken?: string
    baseUrl?: string
  },
): Promise<AgentProfileRecord> {
  const name = input.displayName.trim()
  if (!name) throw new Error("Profile name cannot be empty.")
  const store = await readAgentProfilesStore(advisor)
  const existingIDs = new Set(store.profiles.map((p) => p.id))
  const id = sanitizeProfileID(name, existingIDs)
  const record: AgentProfileRecord = {
    id,
    displayName: name,
    authMethod: normalizeAuthMethod(advisor, input.authMethod),
    isolated: input.isolated ?? true,
    baseUrl: input.baseUrl?.trim() ?? "",
    createdAt: Date.now(),
  }
  store.profiles.push(record)
  await saveProfilesStore(advisor, store)
  if (input.apiKey?.trim() || input.oauthToken?.trim()) {
    await writeProfileSecrets(advisor, id, {
      apiKey: input.apiKey?.trim() ?? "",
      oauthToken: input.oauthToken?.trim() ?? "",
    })
  }
  if (record.isolated) {
    await prepareIsolatedProfileDir(advisor, id)
  }
  log.info(`created profile advisor=${advisor} id=${id} name=${name} isolated=${record.isolated}`)
  return record
}

export async function updateAgentProfile(
  advisor: ManagedProfileAdvisor,
  input: {
    profileID: string
    displayName?: string
    authMethod?: AgentProfileAuthMethod
    isolated?: boolean
    apiKey?: string
    clearApiKey?: boolean
    oauthToken?: string
    clearOAuthToken?: boolean
    baseUrl?: string
    setDefault?: boolean
  },
): Promise<AgentProfileConfig> {
  const store = await readAgentProfilesStore(advisor)
  const idx = store.profiles.findIndex((p) => p.id === input.profileID)
  if (idx === -1) throw new Error(`${advisor} profile not found: ${input.profileID}`)
  const current = store.profiles[idx]!
  const next: AgentProfileRecord = {
    ...current,
    displayName:
      input.displayName !== undefined && input.displayName.trim() ? input.displayName.trim() : current.displayName,
    authMethod: input.authMethod !== undefined ? normalizeAuthMethod(advisor, input.authMethod) : current.authMethod,
    isolated: input.isolated ?? current.isolated,
    baseUrl: input.baseUrl !== undefined ? input.baseUrl.trim() : current.baseUrl,
  }
  store.profiles[idx] = next
  if (input.setDefault) store.defaultProfileID = next.id
  await saveProfilesStore(advisor, store)

  const secrets = await readProfileSecrets(advisor, next.id)
  let nextApiKey = secrets.apiKey
  let nextOAuthToken = secrets.oauthToken
  if (input.clearApiKey) nextApiKey = ""
  else if (input.apiKey !== undefined && input.apiKey.trim()) nextApiKey = input.apiKey.trim()
  if (input.clearOAuthToken) nextOAuthToken = ""
  else if (input.oauthToken !== undefined && input.oauthToken.trim()) nextOAuthToken = input.oauthToken.trim()

  if (nextApiKey !== secrets.apiKey || nextOAuthToken !== secrets.oauthToken) {
    await writeProfileSecrets(advisor, next.id, { apiKey: nextApiKey, oauthToken: nextOAuthToken })
  }
  if (next.isolated) {
    await prepareIsolatedProfileDir(advisor, next.id)
  }
  invalidateProfileKeychainCache()
  return { ...next, apiKey: nextApiKey, oauthToken: nextOAuthToken }
}

export async function deleteAgentProfile(advisor: ManagedProfileAdvisor, profileID: string): Promise<void> {
  const store = await readAgentProfilesStore(advisor)
  if (store.profiles.length <= 1) {
    throw new Error("Cannot delete the last remaining profile.")
  }
  const idx = store.profiles.findIndex((p) => p.id === profileID)
  if (idx === -1) throw new Error(`${advisor} profile not found: ${profileID}`)
  store.profiles.splice(idx, 1)
  if (store.defaultProfileID === profileID) {
    store.defaultProfileID = store.profiles[0]!.id
  }
  await saveProfilesStore(advisor, store)
  await fs.rm(profileCredentialsPath(advisor, profileID), { force: true }).catch(() => {})
  await fs.rm(agentProfileDir(advisor, profileID), { recursive: true, force: true }).catch(() => {})
  invalidateProfileKeychainCache()
  log.info(`deleted profile advisor=${advisor} id=${profileID}`)
}

/**
 * Ensure an isolated profile directory exists and carries advisor-specific isolation settings.
 * - Codex: guarantees `cli_auth_credentials_store = "file"` in `<profileDir>/config.toml` so
 *   tokens stay inside `<profileDir>/auth.json` rather than colliding in OS Keychain.
 * - Claude: creates `<profileDir>` with mode 0o700.
 */
export async function prepareIsolatedProfileDir(
  advisor: ManagedProfileAdvisor,
  profileID: string,
): Promise<string> {
  const dir = agentProfileDir(advisor, profileID)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700).catch(() => {})
  }
  if (advisor === "codex") {
    const configPath = path.join(dir, "config.toml")
    let content = ""
    try {
      content = await fs.readFile(configPath, "utf8")
    } catch {
      content = ""
    }
    if (!/^\s*cli_auth_credentials_store\s*=/m.test(content)) {
      const prefix = content.trim().length > 0 ? `${content.trimEnd()}\n` : ""
      await writePrivateFile(configPath, `${prefix}cli_auth_credentials_store = "file"\n`)
    }
  }
  return dir
}

/** Write a cross-platform browser-helper shim that prints the OAuth URL to stderr instead of opening a browser. */
export async function ensureProfileBrowserHelper(
  advisor: ManagedProfileAdvisor,
  profileDir: string,
): Promise<string> {
  await fs.mkdir(profileDir, { recursive: true, mode: 0o700 })
  const helperName = process.platform === "win32" ? "browser-helper.cmd" : "browser-helper.sh"
  const helperPath = path.join(profileDir, helperName)
  const runtime = process.execPath
  const script =
    process.platform === "win32"
      ? `@echo off\r\n"${runtime}" -e "${BROWSER_HELPER_SOURCE.replaceAll('"', '""')}" "%~1"\r\n`
      : `#!/bin/sh\nexec "${runtime.replaceAll('"', '\\"')}" -e '${BROWSER_HELPER_SOURCE}' "$1"\n`
  await fs.writeFile(helperPath, script, { encoding: "utf8", mode: 0o700 })
  if (process.platform !== "win32") {
    await fs.chmod(helperPath, 0o700).catch(() => {})
  }
  log.debug(`browser helper ready advisor=${advisor} path=${helperPath}`)
  return helperPath
}

export async function buildAgentProfileEnv(input: {
  advisor: ManagedProfileAdvisor
  profile: AgentProfileConfig
  configDir: string
  baseEnv?: NodeJS.ProcessEnv
  includeBrowserHelper?: boolean
}): Promise<Record<string, string>> {
  const { advisor, profile, configDir, includeBrowserHelper } = input
  const removed = advisor === "codex" ? CODEX_REMOVED_ENV_KEYS : CLAUDE_REMOVED_ENV_KEYS
  const env: Record<string, string> = {}

  for (const [key, value] of Object.entries(input.baseEnv ?? process.env)) {
    if (value === undefined) continue
    if (profile.isolated && removed.has(key)) continue
    env[key] = value
  }

  if (advisor === "codex") {
    env.CODEX_HOME = configDir
    if (profile.authMethod === "api-key" && profile.apiKey) {
      env.OPENAI_API_KEY = profile.apiKey
    }
    if (profile.baseUrl) {
      env.OPENAI_BASE_URL = profile.baseUrl
    }
  } else {
    env.CLAUDE_CONFIG_DIR = configDir
    if (profile.authMethod === "api-key" && profile.apiKey) {
      env.ANTHROPIC_API_KEY = profile.apiKey
    } else if (profile.authMethod === "setup-token" && profile.oauthToken) {
      env.CLAUDE_CODE_OAUTH_TOKEN = profile.oauthToken
    }
    if (profile.baseUrl) {
      env.ANTHROPIC_BASE_URL = profile.baseUrl
    }
  }

  if (includeBrowserHelper) {
    const helperDir = profile.isolated ? configDir : agentProfileDir(advisor, profile.id)
    env.BROWSER = await ensureProfileBrowserHelper(advisor, helperDir)
  }

  return env
}

/**
 * Resolve runtime home + env for a CLI advisor (`codex` or `claude`) with an optional `profileID`.
 * When `profile.isolated` is false, preserves the host `fallbackHome` and base environment.
 * When `profile.isolated` is true, prepares the isolated directory and returns sanitized env.
 */
export async function resolveAgentProfileRuntime(input: {
  advisor: ManagedProfileAdvisor
  profileID?: string
  fallbackHome?: string
  baseEnv?: NodeJS.ProcessEnv
  strict?: boolean
}): Promise<{
  profile: AgentProfileConfig
  home: string
  env: Record<string, string>
  isolated: boolean
}> {
  const profile = await resolveAgentProfileConfig(input.advisor, input.profileID, { strict: input.strict })
  const home = resolveProfileConfigDir(input.advisor, profile, input.fallbackHome, input.baseEnv)
  if (profile.isolated) {
    await prepareIsolatedProfileDir(input.advisor, profile.id)
  }
  const env = await buildAgentProfileEnv({
    advisor: input.advisor,
    profile,
    configDir: home,
    baseEnv: input.baseEnv,
  })
  log.info(
    `profile runtime resolved advisor=${input.advisor} profile=${profile.id} displayName=${profile.displayName} isolated=${profile.isolated} home=${home}`,
  )
  return { profile, home, env, isolated: profile.isolated }
}

/**
 * Synchronous variant of `resolveAgentProfileRuntime` for synchronous CLI binding paths (`cliBinding`).
 * Returns an env overlay with explicit `undefined` tombstones for sanitized host keys in isolated mode.
 */
export function resolveAgentProfileRuntimeSync(input: {
  advisor: ManagedProfileAdvisor
  profileID?: string
  fallbackHome?: string
  baseEnv?: NodeJS.ProcessEnv
}): {
  profile: AgentProfileConfig
  home: string
  env: NodeJS.ProcessEnv
  isolated: boolean
} {
  let store: AgentProfilesStore = { defaultProfileID: DEFAULT_PROFILE_ID, profiles: [defaultProfileRecord()] }
  try {
    const raw = readFileSync(profilesStorePath(input.advisor), "utf8")
    const parsed = JSON.parse(raw) as Partial<AgentProfilesStore>
    if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
      const profiles: AgentProfileRecord[] = parsed.profiles
        .filter((item): item is AgentProfileRecord => Boolean(item && typeof item.id === "string" && item.id.trim()))
        .map((item) => ({
          id: item.id.trim(),
          displayName:
            typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : item.id.trim(),
          authMethod: normalizeAuthMethod(input.advisor, item.authMethod),
          isolated: typeof item.isolated === "boolean" ? item.isolated : item.id.trim() !== DEFAULT_PROFILE_ID,
          baseUrl: typeof item.baseUrl === "string" ? item.baseUrl.trim() : "",
          createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
        }))
      if (profiles.length > 0) {
        const defaultProfileID =
          typeof parsed.defaultProfileID === "string" && profiles.some((p) => p.id === parsed.defaultProfileID)
            ? parsed.defaultProfileID
            : profiles[0]!.id
        store = { defaultProfileID, profiles }
      }
    }
  } catch {}

  const target =
    (input.profileID ? store.profiles.find((p) => p.id === input.profileID) : undefined) ??
    store.profiles.find((p) => p.id === store.defaultProfileID) ??
    store.profiles[0] ??
    defaultProfileRecord()

  let apiKey = ""
  let oauthToken = ""
  try {
    const raw = readFileSync(profileCredentialsPath(input.advisor, target.id), "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.apiKey === "string") apiKey = parsed.apiKey.trim()
    if (typeof parsed.oauthToken === "string") oauthToken = parsed.oauthToken.trim()
  } catch {}

  const profile: AgentProfileConfig = { ...target, apiKey, oauthToken }
  const home = resolveProfileConfigDir(input.advisor, profile, input.fallbackHome, input.baseEnv)

  if (profile.isolated) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    if (process.platform !== "win32") {
      try {
        chmodSync(home, 0o700)
      } catch {}
    }
    if (input.advisor === "codex") {
      const configPath = path.join(home, "config.toml")
      let content = ""
      try {
        content = readFileSync(configPath, "utf8")
      } catch {}
      if (!/^\s*cli_auth_credentials_store\s*=/m.test(content)) {
        const prefix = content.trim().length > 0 ? `${content.trimEnd()}\n` : ""
        writeFileSync(configPath, `${prefix}cli_auth_credentials_store = "file"\n`, { encoding: "utf8", mode: 0o600 })
      }
    }
  }

  const env: NodeJS.ProcessEnv = {}
  if (profile.isolated) {
    const removed = input.advisor === "codex" ? CODEX_REMOVED_ENV_KEYS : CLAUDE_REMOVED_ENV_KEYS
    for (const key of removed) env[key] = undefined
  }
  if (input.advisor === "codex") {
    env.CODEX_HOME = home
    if (profile.authMethod === "api-key" && profile.apiKey) env.OPENAI_API_KEY = profile.apiKey
    if (profile.baseUrl) env.OPENAI_BASE_URL = profile.baseUrl
  } else {
    env.CLAUDE_CONFIG_DIR = home
    if (profile.authMethod === "api-key" && profile.apiKey) env.ANTHROPIC_API_KEY = profile.apiKey
    else if (profile.authMethod === "setup-token" && profile.oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = profile.oauthToken
    if (profile.baseUrl) env.ANTHROPIC_BASE_URL = profile.baseUrl
  }

  return { profile, home, env, isolated: profile.isolated }
}

/** Detect whether an ACP command belongs to codex or claude (e.g. codex-acp / claude-agent-acp). */
export function detectManagedAcpAdvisor(
  config: Pick<AcpConfig, "command">,
  explicitAdvisor?: string,
): ManagedProfileAdvisor | undefined {
  if (explicitAdvisor && isManagedProfileAdvisor(explicitAdvisor)) return explicitAdvisor
  const joined = config.command.join(" ").toLowerCase()
  if (joined.includes("codex-acp") || /(^|[/\\])codex(\.exe)?(\s|$)/.test(joined)) return "codex"
  if (joined.includes("claude-agent-acp") || /(^|[/\\])claude(\.exe)?(\s|$)/.test(joined)) return "claude"
  return undefined
}

/**
 * Apply Codex or Claude profile isolation/credentials to an ACP config before spawning.
 */
export async function applyManagedProfileToAcpConfig(
  config: AcpConfig,
  options?: { advisor?: string; profileID?: string },
): Promise<{ config: AcpConfig; env: Record<string, string>; isolated: boolean; profileID?: string }> {
  const advisor = detectManagedAcpAdvisor(config, options?.advisor)
  if (!advisor) {
    return {
      config,
      env: { ...process.env, ...config.env } as Record<string, string>,
      isolated: false,
    }
  }
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, ...config.env }
  const runtime = await resolveAgentProfileRuntime({
    advisor,
    profileID: options?.profileID,
    fallbackHome: advisor === "codex" ? config.env?.CODEX_HOME : config.env?.CLAUDE_CONFIG_DIR,
    baseEnv,
  })
  log.info(
    `resolved ACP profile advisor=${advisor} profile=${runtime.profile.id} isolated=${runtime.isolated} home=${runtime.home}`,
  )
  return {
    config: { ...config, env: runtime.env },
    env: runtime.env,
    isolated: runtime.isolated,
    profileID: runtime.profile.id,
  }
}
