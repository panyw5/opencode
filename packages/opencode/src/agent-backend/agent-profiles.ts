import { readFileSync } from "node:fs"
import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import * as path from "node:path"
import { createHash } from "node:crypto"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import {
  ACCOUNT_ADVISORS,
  LAUNCH_ENV,
  ACCOUNT_AUTH_METHODS,
  accountAdapter,
  invalidateProfileKeychainCache,
  prepareAccountDir,
  type AccountAdvisor,
  type AccountAuthMethod,
} from "./account-adapters"
import { applyAntigravityProfileToAcpConfig, isAntigravityCommand } from "./antigravity-profile"
import type { AcpConfig } from "./schema"

export { claudeKeychainServiceName, invalidateProfileKeychainCache } from "./account-adapters"

const log = Log.create({ service: "agent-backend.profiles" })

/**
 * Unified account service for external agents. Every advisor listed in `account-adapters.ts`
 * shares this storage, selection and launch wiring; Antigravity keeps its own login flow in
 * `antigravity-profile.ts` and joins the same launch path through `applyAccountToAcpConfig`.
 */
export const MANAGED_PROFILE_ADVISORS = ACCOUNT_ADVISORS
export type ManagedProfileAdvisor = AccountAdvisor

export const ALL_PROFILE_ADVISORS = ["antigravity", ...ACCOUNT_ADVISORS] as const
export type ProfileAdvisor = "antigravity" | AccountAdvisor

export const DEFAULT_PROFILE_ID = "default"

export const AGENT_PROFILE_AUTH_METHODS = ACCOUNT_AUTH_METHODS
export type AgentProfileAuthMethod = AccountAuthMethod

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

export function isManagedProfileAdvisor(value: string): value is ManagedProfileAdvisor {
  return (ACCOUNT_ADVISORS as readonly string[]).includes(value)
}

export function isProfileAdvisor(value: string): value is ProfileAdvisor {
  return value === "antigravity" || isManagedProfileAdvisor(value)
}

export function allowedAuthMethodsForAdvisor(advisor: ManagedProfileAdvisor): readonly AgentProfileAuthMethod[] {
  return accountAdapter(advisor).methods
}

export function normalizeAuthMethod(advisor: ManagedProfileAdvisor, method?: string): AgentProfileAuthMethod {
  const allowed = allowedAuthMethodsForAdvisor(advisor)
  if (method && (allowed as readonly string[]).includes(method)) return method as AgentProfileAuthMethod
  return allowed[0]!
}

export function agentProfileConfigIssue(
  advisor: ManagedProfileAdvisor,
  config: Pick<AgentProfileConfig, "authMethod" | "apiKey" | "oauthToken">,
): string | null {
  const adapter = accountAdapter(advisor)
  if (config.authMethod === "api-key") {
    return config.apiKey.trim() ? null : `Enter an ${adapter.apiKeyLabel ?? "API key"} for this ${adapter.label} profile.`
  }
  if (config.authMethod === "setup-token") {
    return config.oauthToken.trim() ? null : "Paste a Claude setup token (generated via `claude setup-token`)."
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

function expandHome(value: string): string {
  if (value === "~") return homedir()
  if (/^~[/\\]/.test(value)) return path.join(homedir(), value.slice(2))
  return value
}

export function defaultHostConfigDir(advisor: ManagedProfileAdvisor, env: NodeJS.ProcessEnv = process.env): string {
  const adapter = accountAdapter(advisor)
  const configured = env[adapter.homeEnv]?.trim()
  return configured ? path.resolve(expandHome(configured)) : path.join(homedir(), adapter.hostFolder)
}

/** True when the profile runs in its own configuration directory. */
export function profileUsesOwnDir(advisor: ManagedProfileAdvisor, record: Pick<AgentProfileRecord, "isolated">) {
  return record.isolated && accountAdapter(advisor).isolation === "directory"
}

export function resolveProfileConfigDir(
  advisor: ManagedProfileAdvisor,
  record: Pick<AgentProfileRecord, "id" | "isolated">,
  fallbackHostDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (profileUsesOwnDir(advisor, record)) return agentProfileDir(advisor, record.id)
  return fallbackHostDir ? path.resolve(expandHome(fallbackHostDir)) : defaultHostConfigDir(advisor, env)
}

async function writePrivateFile(filePath: string, content: string) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 })
  if (process.platform !== "win32") await fs.chmod(filePath, 0o600).catch(() => {})
}

function defaultProfileRecord(advisor: ManagedProfileAdvisor): AgentProfileRecord {
  return {
    id: DEFAULT_PROFILE_ID,
    displayName: "Default",
    authMethod: normalizeAuthMethod(advisor),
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

function parseSecrets(raw: string | undefined): AgentProfileSecrets {
  try {
    const parsed = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>
    return {
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
      oauthToken: typeof parsed.oauthToken === "string" ? parsed.oauthToken.trim() : "",
    }
  } catch {
    return { apiKey: "", oauthToken: "" }
  }
}

async function readProfileSecrets(advisor: ManagedProfileAdvisor, profileID: string): Promise<AgentProfileSecrets> {
  return parseSecrets(await fs.readFile(profileCredentialsPath(advisor, profileID), "utf8").catch(() => undefined))
}

function readProfileSecretsSync(advisor: ManagedProfileAdvisor, profileID: string): AgentProfileSecrets {
  try {
    return parseSecrets(readFileSync(profileCredentialsPath(advisor, profileID), "utf8"))
  } catch {
    return parseSecrets(undefined)
  }
}

async function writeProfileSecrets(advisor: ManagedProfileAdvisor, profileID: string, secrets: AgentProfileSecrets) {
  const file = profileCredentialsPath(advisor, profileID)
  const apiKey = secrets.apiKey.trim()
  const oauthToken = secrets.oauthToken.trim()
  if (apiKey || oauthToken) {
    await writePrivateFile(file, JSON.stringify({ apiKey, oauthToken }, null, 2) + "\n")
    return
  }
  await fs.rm(file, { force: true }).catch(() => {})
}

async function saveProfilesStore(advisor: ManagedProfileAdvisor, store: AgentProfilesStore) {
  await writePrivateFile(profilesStorePath(advisor), JSON.stringify(store, null, 2) + "\n")
}

function parseProfilesStore(advisor: ManagedProfileAdvisor, raw: string | undefined): AgentProfilesStore {
  try {
    const parsed = (raw ? JSON.parse(raw) : {}) as Partial<AgentProfilesStore>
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
    log.warn(`profile store unreadable advisor=${advisor}; using default profile`)
  }
  const def = defaultProfileRecord(advisor)
  return { defaultProfileID: def.id, profiles: [def] }
}

export async function readAgentProfilesStore(advisor: ManagedProfileAdvisor): Promise<AgentProfilesStore> {
  return parseProfilesStore(advisor, await fs.readFile(profilesStorePath(advisor), "utf8").catch(() => undefined))
}

function readAgentProfilesStoreSync(advisor: ManagedProfileAdvisor): AgentProfilesStore {
  try {
    return parseProfilesStore(advisor, readFileSync(profilesStorePath(advisor), "utf8"))
  } catch {
    return parseProfilesStore(advisor, undefined)
  }
}

/**
 * How a requested profile is matched when it must exist.
 * - `true` / `"name"`: user input (consult tools, @-mentions): exact ID, case-insensitive ID, then display name.
 * - `"id"`: a persisted binding (session channel, ACP launch): exact ID only, so a deleted account can
 *   never be replaced by another account that happens to share its name.
 */
export type ProfileMatch = boolean | "name" | "id"

function findAgentProfile(
  advisor: ManagedProfileAdvisor,
  store: AgentProfilesStore,
  requested: string,
  match: ProfileMatch,
): AgentProfileRecord {
  const query = requested.trim()
  const lower = query.toLowerCase()
  const found =
    store.profiles.find((p) => p.id === query) ??
    (match === "id"
      ? undefined
      : (store.profiles.find((p) => p.id.toLowerCase() === lower) ??
        store.profiles.find((p) => p.displayName.toLowerCase() === lower)))
  if (found) return found
  const available = store.profiles.map((p) =>
    p.displayName && p.displayName !== p.id ? `${p.id} (${p.displayName})` : p.id,
  )
  throw new Error(
    `Unknown ${accountAdapter(advisor).label} profile "${query}". Available profiles: ${available.join(", ")}`,
  )
}

/** Pick the requested profile, or the default when none is requested. A requested profile that does not exist throws when strict. */
function selectProfile(
  advisor: ManagedProfileAdvisor,
  store: AgentProfilesStore,
  profileID: string | undefined,
  strict: ProfileMatch | undefined,
): AgentProfileRecord {
  const trimmed = profileID?.trim()
  const fallback = () =>
    store.profiles.find((p) => p.id === store.defaultProfileID) ?? store.profiles[0] ?? defaultProfileRecord(advisor)
  if (!trimmed) return fallback()
  if (strict) return findAgentProfile(advisor, store, trimmed, strict)
  const match = store.profiles.find((p) => p.id === trimmed)
  if (!match) log.warn(`profile not found advisor=${advisor} requested=${trimmed}; falling back to default`)
  return match ?? fallback()
}

export async function listAgentProfilesPublic(
  advisor: ManagedProfileAdvisor,
  fallbackHostDir?: string,
): Promise<{ defaultProfileID: string; profiles: AgentProfilePublic[] }> {
  const adapter = accountAdapter(advisor)
  const store = await readAgentProfilesStore(advisor)
  const profiles = await Promise.all(
    store.profiles.map(async (record): Promise<AgentProfilePublic> => {
      const configDir = resolveProfileConfigDir(advisor, record, fallbackHostDir)
      const secrets = await readProfileSecrets(advisor, record.id)
      const [stored, accountEmail] = await Promise.all([
        adapter.hasCredentials({ dir: configDir, isolated: record.isolated, ...secrets, env: process.env }),
        adapter.accountEmail?.({ dir: configDir, isolated: record.isolated }),
      ])
      // A profile whose sign-in method is a stored key is ready once the key is saved.
      const hasToken = stored || (record.authMethod === "api-key" && secrets.apiKey.length > 0)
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

export async function resolveAgentProfileConfig(
  advisor: ManagedProfileAdvisor,
  profileID?: string,
  options?: { strict?: ProfileMatch },
): Promise<AgentProfileConfig> {
  const target = selectProfile(advisor, await readAgentProfilesStore(advisor), profileID, options?.strict)
  return { ...target, ...(await readProfileSecrets(advisor, target.id)) }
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
  const id = sanitizeProfileID(name, new Set(store.profiles.map((p) => p.id)))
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
    await writeProfileSecrets(advisor, id, { apiKey: input.apiKey?.trim() ?? "", oauthToken: input.oauthToken?.trim() ?? "" })
  }
  if (profileUsesOwnDir(advisor, record)) await prepareIsolatedProfileDir(advisor, id)
  log.info(`created profile advisor=${advisor} id=${id} isolated=${record.isolated} method=${record.authMethod}`)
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
    displayName: input.displayName?.trim() ? input.displayName.trim() : current.displayName,
    authMethod: input.authMethod !== undefined ? normalizeAuthMethod(advisor, input.authMethod) : current.authMethod,
    isolated: input.isolated ?? current.isolated,
    baseUrl: input.baseUrl !== undefined ? input.baseUrl.trim() : current.baseUrl,
  }
  store.profiles[idx] = next
  if (input.setDefault) store.defaultProfileID = next.id
  await saveProfilesStore(advisor, store)

  const secrets = await readProfileSecrets(advisor, next.id)
  const apiKey = input.clearApiKey ? "" : input.apiKey?.trim() || secrets.apiKey
  const oauthToken = input.clearOAuthToken ? "" : input.oauthToken?.trim() || secrets.oauthToken
  if (apiKey !== secrets.apiKey || oauthToken !== secrets.oauthToken) {
    await writeProfileSecrets(advisor, next.id, { apiKey, oauthToken })
  }
  if (profileUsesOwnDir(advisor, next)) await prepareIsolatedProfileDir(advisor, next.id)
  invalidateProfileKeychainCache()
  log.info(`updated profile advisor=${advisor} id=${next.id} isolated=${next.isolated} default=${store.defaultProfileID === next.id}`)
  return { ...next, apiKey, oauthToken }
}

export async function deleteAgentProfile(advisor: ManagedProfileAdvisor, profileID: string): Promise<void> {
  const store = await readAgentProfilesStore(advisor)
  if (store.profiles.length <= 1) throw new Error("Cannot delete the last remaining profile.")
  const idx = store.profiles.findIndex((p) => p.id === profileID)
  if (idx === -1) throw new Error(`${advisor} profile not found: ${profileID}`)
  store.profiles.splice(idx, 1)
  if (store.defaultProfileID === profileID) store.defaultProfileID = store.profiles[0]!.id
  await saveProfilesStore(advisor, store)
  await fs.rm(profileCredentialsPath(advisor, profileID), { force: true }).catch(() => {})
  await fs.rm(agentProfileDir(advisor, profileID), { recursive: true, force: true }).catch(() => {})
  invalidateProfileKeychainCache()
  log.info(`deleted profile advisor=${advisor} id=${profileID}`)
}

/** Ensure an isolated profile directory exists with mode 0o700 and the adapter's isolation settings. */
export async function prepareIsolatedProfileDir(advisor: ManagedProfileAdvisor, profileID: string): Promise<string> {
  const dir = agentProfileDir(advisor, profileID)
  prepareAccountDir(advisor, dir)
  return dir
}

/** Write a cross-platform browser-helper shim that prints the OAuth URL to stderr instead of opening a browser. */
export async function ensureProfileBrowserHelper(advisor: ManagedProfileAdvisor, profileDir: string): Promise<string> {
  await fs.mkdir(profileDir, { recursive: true, mode: 0o700 })
  const helperPath = path.join(profileDir, process.platform === "win32" ? "browser-helper.cmd" : "browser-helper.sh")
  const runtime = process.execPath
  const script =
    process.platform === "win32"
      ? `@echo off\r\n"${runtime}" -e "${BROWSER_HELPER_SOURCE.replaceAll('"', '""')}" "%~1"\r\n`
      : `#!/bin/sh\nexec "${runtime.replaceAll('"', '\\"')}" -e '${BROWSER_HELPER_SOURCE}' "$1"\n`
  await fs.writeFile(helperPath, script, { encoding: "utf8", mode: 0o700 })
  if (process.platform !== "win32") await fs.chmod(helperPath, 0o700).catch(() => {})
  log.debug(`browser helper ready advisor=${advisor} path=${helperPath}`)
  return helperPath
}

/**
 * An isolated account that shares the host directory relies entirely on its own key. Launching it
 * without one would silently fall back to the host sign-in, so refuse instead.
 */
function assertLaunchable(advisor: ManagedProfileAdvisor, profile: AgentProfileConfig) {
  if (!profile.isolated || accountAdapter(advisor).isolation !== "env") return
  const issue = agentProfileConfigIssue(advisor, profile)
  if (!issue) return
  log.warn(`refusing to launch account without credentials advisor=${advisor} profile=${profile.id}`)
  throw new Error(`${issue} (profile "${profile.displayName}")`)
}

/**
 * Variables a profile sets on top of the base environment. Removed host variables map to
 * `undefined` so sync callers can merge the overlay as tombstones.
 */
function profileEnvOverlay(advisor: ManagedProfileAdvisor, profile: AgentProfileConfig, configDir: string) {
  const adapter = accountAdapter(advisor)
  const env: NodeJS.ProcessEnv = {}
  // Desktop launch variables must never reach an agent CLI, whatever the account.
  for (const key of LAUNCH_ENV) env[key] = undefined
  if (profile.isolated) for (const key of adapter.removedEnv) env[key] = undefined
  env[adapter.homeEnv] = configDir
  if (profile.authMethod === "api-key" && profile.apiKey && adapter.apiKeyEnv) env[adapter.apiKeyEnv] = profile.apiKey
  if (profile.authMethod === "setup-token" && profile.oauthToken && adapter.setupTokenEnv)
    env[adapter.setupTokenEnv] = profile.oauthToken
  if (profile.baseUrl && adapter.baseUrlEnv) env[adapter.baseUrlEnv] = profile.baseUrl
  return env
}

export async function buildAgentProfileEnv(input: {
  advisor: ManagedProfileAdvisor
  profile: AgentProfileConfig
  configDir: string
  baseEnv?: NodeJS.ProcessEnv
  includeBrowserHelper?: boolean
}): Promise<Record<string, string>> {
  const merged = { ...(input.baseEnv ?? process.env), ...profileEnvOverlay(input.advisor, input.profile, input.configDir) }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(merged)) if (value !== undefined) env[key] = value
  if (input.includeBrowserHelper) {
    const helperDir = profileUsesOwnDir(input.advisor, input.profile)
      ? input.configDir
      : agentProfileDir(input.advisor, input.profile.id)
    env.BROWSER = await ensureProfileBrowserHelper(input.advisor, helperDir)
  }
  return env
}

export type AgentProfileRuntime = {
  profile: AgentProfileConfig
  home: string
  env: Record<string, string>
  isolated: boolean
}

/**
 * Resolve runtime home + env for an advisor with an optional `profileID`.
 * A non-isolated profile keeps the host `fallbackHome` and base environment; an isolated one
 * gets its prepared profile directory and a sanitized environment.
 */
export async function resolveAgentProfileRuntime(input: {
  advisor: ManagedProfileAdvisor
  profileID?: string
  fallbackHome?: string
  baseEnv?: NodeJS.ProcessEnv
  strict?: ProfileMatch
}): Promise<AgentProfileRuntime> {
  const profile = await resolveAgentProfileConfig(input.advisor, input.profileID, { strict: input.strict })
  assertLaunchable(input.advisor, profile)
  const home = resolveProfileConfigDir(input.advisor, profile, input.fallbackHome, input.baseEnv)
  if (profileUsesOwnDir(input.advisor, profile)) await prepareIsolatedProfileDir(input.advisor, profile.id)
  const env = await buildAgentProfileEnv({ advisor: input.advisor, profile, configDir: home, baseEnv: input.baseEnv })
  log.info(
    `profile runtime resolved advisor=${input.advisor} requested=${input.profileID ?? "default"} profile=${profile.id} isolated=${profile.isolated} home=${home}`,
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
  strict?: ProfileMatch
}): {
  profile: AgentProfileConfig
  home: string
  env: NodeJS.ProcessEnv
  isolated: boolean
} {
  const target = selectProfile(input.advisor, readAgentProfilesStoreSync(input.advisor), input.profileID, input.strict)
  const profile: AgentProfileConfig = { ...target, ...readProfileSecretsSync(input.advisor, target.id) }
  assertLaunchable(input.advisor, profile)
  const home = resolveProfileConfigDir(input.advisor, profile, input.fallbackHome, input.baseEnv)
  if (profileUsesOwnDir(input.advisor, profile)) prepareAccountDir(input.advisor, home)
  log.info(
    `profile runtime resolved (sync) advisor=${input.advisor} requested=${input.profileID ?? "default"} profile=${profile.id} isolated=${profile.isolated} home=${home}`,
  )
  return { profile, home, env: profileEnvOverlay(input.advisor, profile, home), isolated: profile.isolated }
}

/**
 * Bind a consult/CLI runtime (`resolveExternalCli` result) to an account. The returned `env` is an
 * overlay: removed host variables are `undefined` tombstones, which `spawn` drops after merging
 * with `process.env`.
 */
export function withAccount<T extends { home: string; env: NodeJS.ProcessEnv }>(
  advisor: ManagedProfileAdvisor,
  runtime: T,
  profileID: string | undefined,
): T & { profile: AgentProfileConfig; isolated: boolean } {
  const account = resolveAgentProfileRuntimeSync({
    advisor,
    profileID,
    fallbackHome: runtime.home,
    strict: Boolean(profileID?.trim()),
  })
  return {
    ...runtime,
    home: account.home,
    env: { ...runtime.env, ...account.env },
    profile: account.profile,
    isolated: account.isolated,
  }
}

/** Description for a consult tool's account parameter. */
export function accountParameterDescription(advisor: ManagedProfileAdvisor) {
  return `Optional ${accountAdapter(advisor).label} account profile ID or display name configured in Settings > External agents. Defaults to the configured default profile.`
}

/** Detect the account advisor for an ACP command (explicit advisor first, then known Codex/Claude adapters). */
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
 * Single launch entry for every ACP agent: resolves the bound account (or the default one) and
 * returns the command and full environment to spawn with. Agents without accounts get the
 * host environment unchanged.
 */
export async function applyAccountToAcpConfig(
  config: AcpConfig,
  options: { advisor?: string; profileID?: string },
): Promise<{ config: AcpConfig; env: Record<string, string>; isolated: boolean; profileID?: string }> {
  if (detectManagedAcpAdvisor(config, options.advisor)) return applyManagedProfileToAcpConfig(config, options)
  if (options.advisor === "antigravity" || isAntigravityCommand(config.command))
    return applyAntigravityProfileToAcpConfig(config, { profileID: options.profileID })
  if (options.profileID?.trim())
    log.warn(`ignoring profile for advisor without accounts advisor=${options.advisor} profile=${options.profileID}`)
  return { config, env: { ...process.env, ...config.env } as Record<string, string>, isolated: false }
}

/** Apply a managed account's directory and credentials to an ACP config before spawning. */
export async function applyManagedProfileToAcpConfig(
  config: AcpConfig,
  options?: { advisor?: string; profileID?: string },
): Promise<{ config: AcpConfig; env: Record<string, string>; isolated: boolean; profileID?: string }> {
  const advisor = detectManagedAcpAdvisor(config, options?.advisor)
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, ...config.env }
  if (!advisor) {
    return { config, env: baseEnv as Record<string, string>, isolated: false }
  }
  const runtime = await resolveAgentProfileRuntime({
    advisor,
    profileID: options?.profileID,
    fallbackHome: config.env?.[accountAdapter(advisor).homeEnv],
    baseEnv,
    // A session bound to a deleted account must fail instead of silently using another account.
    strict: options?.profileID?.trim() ? "id" : undefined,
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
