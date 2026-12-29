import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs/promises"
import * as http from "node:http"
import { homedir } from "node:os"
import * as path from "node:path"
import { promisify } from "node:util"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import type { AcpConfig } from "./schema"

const execFileAsync = promisify(execFile)
const log = Log.create({ service: "agent-backend.antigravity-profile" })

export const ANTIGRAVITY_AUTH_METHODS = [
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
] as const
export type AntigravityAuthMethod = (typeof ANTIGRAVITY_AUTH_METHODS)[number]

export const DEFAULT_ANTIGRAVITY_PROFILE_ID = "default"

export type AntigravityProfileRecord = {
  id: string
  displayName: string
  authMethod: AntigravityAuthMethod
  isolated: boolean
  gcpProject: string
  gcpLocation: string
  createdAt: number
}

export type AntigravityAuthConfig = AntigravityProfileRecord & {
  apiKey: string
}

export type AntigravityProfilePublic = AntigravityProfileRecord & {
  hasApiKey: boolean
  hasToken: boolean
  accountEmail?: string
}

/** Mask an email address for UI display, keeping leading/trailing local chars and full domain (e.g. `fb***02@gmail.com`). */
export function maskAccountEmail(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const at = value.indexOf("@")
  if (at <= 0 || at === value.length - 1) return undefined
  const local = value.slice(0, at)
  const domain = value.slice(at + 1)
  if (!domain.includes(".")) return undefined
  if (local.length <= 2) return `${local[0]}***@${domain}`
  if (local.length <= 4) return `${local[0]}***${local.slice(-1)}@${domain}`
  return `${local.slice(0, 2)}***${local.slice(-2)}@${domain}`
}

export type AntigravityProfilesStore = {
  defaultProfileID: string
  profiles: AntigravityProfileRecord[]
}

export type AntigravityAuthorizationUrl = {
  authorizationUrl: string
  redirectUri: string
  state: string
}

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX = "Open the following link to authenticate the ACP server: "
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__OPENCODE_ANTIGRAVITY_AUTH_URL__"
export const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback"
export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp"

const MAX_AUTH_URL_LENGTH = 16_384
export const ANTIGRAVITY_TOKEN_FILES = [
  "antigravity-oauth-token",
  "acp_token.json",
  "oauth_creds.json",
  "token.json",
] as const

const REMOVED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "ANTIGRAVITY_GEMINI_DIR",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
])

const BROWSER_HELPER_SOURCE =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`

export function antigravityAuthUsesBrowser(method: AntigravityAuthMethod): boolean {
  return method === "oauth-personal" || method === "oauth-business"
}

export function antigravityAuthConfigIssue(config: Pick<AntigravityAuthConfig, "authMethod" | "apiKey" | "gcpProject" | "gcpLocation">): string | null {
  switch (config.authMethod) {
    case "oauth-personal":
      return null
    case "oauth-business":
      return config.gcpProject && config.gcpLocation
        ? null
        : "Gemini Enterprise requires both a GCP project and a GCP location."
    case "gemini-api-key":
      return config.apiKey ? null : "Enter a Gemini API key in Antigravity settings."
    case "agent-platform":
      return config.apiKey || (config.gcpProject && config.gcpLocation)
        ? null
        : "Agent Platform / Vertex AI requires an API key, or a GCP project and location."
  }
}

export function antigravityStorageRoot(): string {
  return path.join(Global.Path.data, "agent-backends", "antigravity")
}

function profileHash(profileID: string): string {
  return createHash("sha256").update(profileID).digest("hex").slice(0, 24)
}

export function antigravityProfileDir(profileID = DEFAULT_ANTIGRAVITY_PROFILE_ID): string {
  return path.join(antigravityStorageRoot(), "profiles", profileHash(profileID))
}

export function antigravityAcpDir(profileID = DEFAULT_ANTIGRAVITY_PROFILE_ID): string {
  return path.join(antigravityProfileDir(profileID), ANTIGRAVITY_APP_DATA_DIR)
}

function profilesStorePath(): string {
  return path.join(antigravityStorageRoot(), "profiles.json")
}

function profileCredentialsPath(profileID: string): string {
  return path.join(antigravityStorageRoot(), "credentials", `${profileHash(profileID)}.json`)
}

function legacyAuthConfigPath(): string {
  return path.join(antigravityStorageRoot(), "auth-config.json")
}

function legacyCredentialsPath(): string {
  return path.join(antigravityStorageRoot(), "credentials.json")
}

async function exists(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(
    () => true,
    () => false,
  )
}

async function writePrivateFile(filePath: string, content: string) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, content, { encoding: "utf8", mode: 0o600 })
  if (process.platform !== "win32") {
    await fs.chmod(filePath, 0o600).catch(() => {})
  }
}

function defaultProfileRecord(): AntigravityProfileRecord {
  return {
    id: DEFAULT_ANTIGRAVITY_PROFILE_ID,
    displayName: "Default",
    authMethod: "oauth-personal",
    isolated: false,
    gcpProject: "",
    gcpLocation: "",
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

async function readProfileApiKey(profileID: string): Promise<string> {
  try {
    const raw = await fs.readFile(profileCredentialsPath(profileID), "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : ""
  } catch {
    return ""
  }
}

async function writeProfileApiKey(profileID: string, apiKey: string) {
  const file = profileCredentialsPath(profileID)
  if (apiKey.trim()) {
    await writePrivateFile(file, JSON.stringify({ apiKey: apiKey.trim() }, null, 2) + "\n")
  } else {
    await fs.rm(file, { force: true }).catch(() => {})
  }
}

let cachedKeychainCheck: { value: boolean; checkedAt: number } | undefined
const KEYCHAIN_CACHE_TTL_MS = 5_000

async function hasDarwinAgyKeychainEntry(): Promise<boolean> {
  if (process.platform !== "darwin") return false
  const now = Date.now()
  if (cachedKeychainCheck && now - cachedKeychainCheck.checkedAt < KEYCHAIN_CACHE_TTL_MS) {
    return cachedKeychainCheck.value
  }
  try {
    // Metadata-only lookup (no -w): never exposes secret and never prompts Keychain UI.
    await execFileAsync("security", ["find-generic-password", "-s", "gemini", "-a", "antigravity-unified"], {
      timeout: 2_000,
      windowsHide: true,
    })
    cachedKeychainCheck = { value: true, checkedAt: now }
    return true
  } catch {
    cachedKeychainCheck = { value: false, checkedAt: now }
    return false
  }
}

async function hasStoredToken(record: AntigravityProfileRecord): Promise<boolean> {
  if (!record.isolated) {
    const geminiRoot = process.env.ANTIGRAVITY_GEMINI_DIR?.trim() || path.join(homedir(), ".gemini")
    for (const sub of [ANTIGRAVITY_APP_DATA_DIR, "antigravity-cli"]) {
      for (const name of ANTIGRAVITY_TOKEN_FILES) {
        try {
          const stat = await fs.stat(path.join(geminiRoot, sub, name))
          if (stat.isFile() && stat.size > 2) return true
        } catch {}
      }
    }
    if (await hasDarwinAgyKeychainEntry()) return true
    if (await exists(path.join(geminiRoot, "antigravity-unified-session"))) return true
    return false
  }
  const acpDir = antigravityAcpDir(record.id)
  for (const name of ANTIGRAVITY_TOKEN_FILES) {
    try {
      const stat = await fs.stat(path.join(acpDir, name))
      if (stat.isFile() && stat.size > 2) return true
    } catch {
      // Missing token file.
    }
  }
  return false
}

async function saveProfilesStore(store: AntigravityProfilesStore) {
  await writePrivateFile(profilesStorePath(), JSON.stringify(store, null, 2) + "\n")
}

/** Read multi-profile store, automatically migrating legacy single-profile files if present. */
export async function readAntigravityProfilesStore(): Promise<AntigravityProfilesStore> {
  try {
    const raw = await fs.readFile(profilesStorePath(), "utf8")
    const parsed = JSON.parse(raw) as Partial<AntigravityProfilesStore>
    if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
      const profiles: AntigravityProfileRecord[] = parsed.profiles
        .filter((item): item is AntigravityProfileRecord => Boolean(item && typeof item.id === "string" && item.id.trim()))
        .map((item) => ({
          id: item.id.trim(),
          displayName: typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : item.id.trim(),
          authMethod: (ANTIGRAVITY_AUTH_METHODS as readonly string[]).includes(item.authMethod)
            ? item.authMethod
            : "oauth-personal",
          isolated: typeof item.isolated === "boolean" ? item.isolated : true,
          gcpProject: typeof item.gcpProject === "string" ? item.gcpProject.trim() : "",
          gcpLocation: typeof item.gcpLocation === "string" ? item.gcpLocation.trim() : "",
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
    // Store not created yet; check for legacy single-profile config.
  }

  const def = defaultProfileRecord()
  try {
    const raw = await fs.readFile(legacyAuthConfigPath(), "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      typeof parsed.authMethod === "string" &&
      (ANTIGRAVITY_AUTH_METHODS as readonly string[]).includes(parsed.authMethod)
    ) {
      def.authMethod = parsed.authMethod as AntigravityAuthMethod
    }
    if (typeof parsed.isolated === "boolean") def.isolated = parsed.isolated
    if (typeof parsed.gcpProject === "string") def.gcpProject = parsed.gcpProject.trim()
    if (typeof parsed.gcpLocation === "string") def.gcpLocation = parsed.gcpLocation.trim()
    try {
      const legacyCreds = await fs.readFile(legacyCredentialsPath(), "utf8")
      const creds = JSON.parse(legacyCreds) as Record<string, unknown>
      if (typeof creds.apiKey === "string" && creds.apiKey.trim()) {
        await writeProfileApiKey(def.id, creds.apiKey.trim())
      }
    } catch {}
  } catch {}

  return { defaultProfileID: def.id, profiles: [def] }
}

async function readTokenFileEmail(filePath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(filePath, "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.id_token_email === "string" && parsed.id_token_email.trim()) {
      return parsed.id_token_email.trim()
    }
    if (typeof parsed.email === "string" && parsed.email.trim()) {
      return parsed.email.trim()
    }
  } catch {
    // Missing or non-JSON token file.
  }
  return undefined
}

async function readSharedAgyLogEmail(geminiRoot: string): Promise<string | undefined> {
  const logPath = path.join(geminiRoot, "antigravity-cli", "cli.log")
  try {
    const handle = await fs.open(logPath, "r")
    try {
      const stat = await handle.stat()
      const maxBytes = 65_536
      const length = Math.min(stat.size, maxBytes)
      if (length <= 0) return undefined
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, stat.size - length)
      const text = buffer.toString("utf8")
      const matches = [
        ...text.matchAll(
          /(?:applyAuthResult:\s*email=|authenticated successfully as\s+)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g,
        ),
      ]
      return matches.at(-1)?.[1]
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

async function readAntigravityAccountEmail(record: AntigravityProfileRecord): Promise<string | undefined> {
  if (!record.isolated) {
    const geminiRoot = process.env.ANTIGRAVITY_GEMINI_DIR?.trim() || path.join(homedir(), ".gemini")
    for (const sub of [ANTIGRAVITY_APP_DATA_DIR, "antigravity-cli"]) {
      for (const name of ANTIGRAVITY_TOKEN_FILES) {
        const email = await readTokenFileEmail(path.join(geminiRoot, sub, name))
        if (email) return maskAccountEmail(email)
      }
    }
    return maskAccountEmail(await readSharedAgyLogEmail(geminiRoot))
  }
  const acpDir = antigravityAcpDir(record.id)
  for (const name of ANTIGRAVITY_TOKEN_FILES) {
    const email = await readTokenFileEmail(path.join(acpDir, name))
    if (email) return maskAccountEmail(email)
  }
  return undefined
}

export async function listAntigravityProfilesPublic(): Promise<{
  defaultProfileID: string
  profiles: AntigravityProfilePublic[]
}> {
  const store = await readAntigravityProfilesStore()
  const profiles = await Promise.all(
    store.profiles.map(async (record): Promise<AntigravityProfilePublic> => {
      const [apiKey, token, accountEmail] = await Promise.all([
        readProfileApiKey(record.id),
        hasStoredToken(record),
        readAntigravityAccountEmail(record),
      ])
      return {
        ...record,
        hasApiKey: apiKey.length > 0,
        hasToken: token,
        ...(accountEmail ? { accountEmail } : {}),
      }
    }),
  )
  return { defaultProfileID: store.defaultProfileID, profiles }
}

function findAntigravityProfile(
  store: AntigravityProfilesStore,
  requested: string,
): AntigravityProfileRecord {
  const query = requested.trim()
  const lower = query.toLowerCase()
  const match =
    store.profiles.find((p) => p.id === query) ??
    store.profiles.find((p) => p.id.toLowerCase() === lower) ??
    store.profiles.find((p) => p.displayName.toLowerCase() === lower)
  if (match) return match
  const available = store.profiles.map((p) => (p.displayName && p.displayName !== p.id ? `${p.id} (${p.displayName})` : p.id))
  throw new Error(`Unknown Antigravity profile "${query}". Available profiles: ${available.join(", ")}`)
}

export async function resolveAntigravityAuthConfig(
  profileID?: string,
  options?: { strict?: boolean },
): Promise<AntigravityAuthConfig> {
  const store = await readAntigravityProfilesStore()
  const trimmed = profileID?.trim()
  const target = trimmed
    ? options?.strict
      ? findAntigravityProfile(store, trimmed)
      : (store.profiles.find((p) => p.id === trimmed) ??
        store.profiles.find((p) => p.id === store.defaultProfileID) ??
        store.profiles[0] ??
        defaultProfileRecord())
    : (store.profiles.find((p) => p.id === store.defaultProfileID) ?? store.profiles[0] ?? defaultProfileRecord())
  const apiKey = await readProfileApiKey(target.id)
  return { ...target, apiKey }
}

export async function createAntigravityProfile(input: {
  displayName: string
  authMethod?: AntigravityAuthMethod
  isolated?: boolean
  gcpProject?: string
  gcpLocation?: string
  apiKey?: string
}): Promise<AntigravityProfileRecord> {
  const name = input.displayName.trim()
  if (!name) throw new Error("Profile name cannot be empty.")
  const store = await readAntigravityProfilesStore()
  const existingIDs = new Set(store.profiles.map((p) => p.id))
  const id = sanitizeProfileID(name, existingIDs)
  const record: AntigravityProfileRecord = {
    id,
    displayName: name,
    authMethod: input.authMethod ?? "oauth-personal",
    isolated: input.isolated ?? true,
    gcpProject: input.gcpProject?.trim() ?? "",
    gcpLocation: input.gcpLocation?.trim() ?? "",
    createdAt: Date.now(),
  }
  store.profiles.push(record)
  await saveProfilesStore(store)
  if (input.apiKey?.trim()) {
    await writeProfileApiKey(id, input.apiKey.trim())
  }
  log.info(`created antigravity profile id=${id} name=${name}`)
  return record
}

export async function updateAntigravityProfile(input: {
  profileID: string
  displayName?: string
  authMethod?: AntigravityAuthMethod
  isolated?: boolean
  apiKey?: string
  clearApiKey?: boolean
  gcpProject?: string
  gcpLocation?: string
  setDefault?: boolean
}): Promise<AntigravityAuthConfig> {
  const store = await readAntigravityProfilesStore()
  const idx = store.profiles.findIndex((p) => p.id === input.profileID)
  if (idx === -1) throw new Error(`Antigravity profile not found: ${input.profileID}`)
  const current = store.profiles[idx]!
  const next: AntigravityProfileRecord = {
    ...current,
    displayName: input.displayName !== undefined && input.displayName.trim() ? input.displayName.trim() : current.displayName,
    authMethod: input.authMethod ?? current.authMethod,
    isolated: input.isolated ?? current.isolated,
    gcpProject: input.gcpProject !== undefined ? input.gcpProject.trim() : current.gcpProject,
    gcpLocation: input.gcpLocation !== undefined ? input.gcpLocation.trim() : current.gcpLocation,
  }
  store.profiles[idx] = next
  if (input.setDefault) store.defaultProfileID = next.id
  await saveProfilesStore(store)

  let apiKey = await readProfileApiKey(next.id)
  if (input.clearApiKey) {
    apiKey = ""
    await writeProfileApiKey(next.id, "")
  } else if (input.apiKey !== undefined && input.apiKey.trim() !== "") {
    apiKey = input.apiKey.trim()
    await writeProfileApiKey(next.id, apiKey)
  }
  log.info(`updated antigravity profile id=${next.id} method=${next.authMethod} isolated=${next.isolated}`)
  return { ...next, apiKey }
}

export async function deleteAntigravityProfile(profileID: string): Promise<void> {
  const store = await readAntigravityProfilesStore()
  if (store.profiles.length <= 1) {
    throw new Error("Cannot delete the last remaining Antigravity profile.")
  }
  const idx = store.profiles.findIndex((p) => p.id === profileID)
  if (idx === -1) throw new Error(`Antigravity profile not found: ${profileID}`)
  store.profiles.splice(idx, 1)
  if (store.defaultProfileID === profileID) {
    store.defaultProfileID = store.profiles[0]!.id
  }
  await saveProfilesStore(store)
  await fs.rm(profileCredentialsPath(profileID), { force: true }).catch(() => {})
  await fs.rm(antigravityProfileDir(profileID), { recursive: true, force: true }).catch(() => {})
  log.info(`deleted antigravity profile id=${profileID}`)
}

function quoteBrowserArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

export function buildBrowserHelperCommand(runtimeExecutable = process.execPath): string {
  const exec = process.platform === "win32" ? runtimeExecutable.replaceAll("\\", "/") : runtimeExecutable
  return [exec, "-e", BROWSER_HELPER_SOURCE, "--", "%s"].map(quoteBrowserArg).join(" ")
}

async function resolveLinuxCaBundle(baseEnv: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined
  if (baseEnv.SSL_CERT_FILE || baseEnv.SSL_CERT_DIR) return undefined
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (candidate && path.isAbsolute(candidate) && (await exists(candidate))) {
      return candidate
    }
  }
  return undefined
}

export async function buildAntigravityEnv(input: {
  auth: Pick<AntigravityAuthConfig, "authMethod" | "apiKey" | "gcpProject" | "gcpLocation">
  profileDir: string
  baseEnv?: NodeJS.ProcessEnv
  extraEnv?: Record<string, string>
  includeBrowserHelper?: boolean
}): Promise<Record<string, string>> {
  const source = input.baseEnv ?? process.env
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) env[key] = value
  }
  if (input.extraEnv) {
    for (const [key, value] of Object.entries(input.extraEnv)) {
      env[key] = value
    }
  }

  if (input.auth.authMethod === "gemini-api-key" && input.auth.apiKey) {
    env.GEMINI_API_KEY = input.auth.apiKey
  } else if (input.auth.authMethod === "agent-platform" && input.auth.apiKey) {
    env.GOOGLE_API_KEY = input.auth.apiKey
  }

  const caBundle = await resolveLinuxCaBundle(source)
  if (caBundle) env.SSL_CERT_FILE = caBundle

  if (input.auth.authMethod === "oauth-personal") {
    env.SSH_CONNECTION = source.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0"
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1"
  }

  env.GEMINI_HOME = input.profileDir
  env.ANTIGRAVITY_GEMINI_DIR = input.profileDir
  env.AGY_ACP_FORCE_FILE_STORAGE = "1"
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true"
  env.PYTHONUNBUFFERED = "1"
  if (input.includeBrowserHelper) {
    env.BROWSER = buildBrowserHelperCommand()
  }
  return env
}

/**
 * Reference ~/.gemini global skills via skills.json and link global rules / MCP config
 * into the isolated GEMINI_HOME so credentials stay isolated while user setup is preserved.
 */
async function syncUserGeminiConfig(profileDir: string, userHome = homedir()) {
  const userGemini = path.join(userHome, ".gemini")
  const configDir = path.join(profileDir, "config")
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 })

  const skillDirs = [path.join(userGemini, "config", "skills"), path.join(userGemini, "antigravity-cli", "skills")]
  const entries: Array<{ path: string }> = []
  for (const dir of skillDirs) {
    if (await exists(dir)) entries.push({ path: dir })
  }
  const userSkillsJson = path.join(userGemini, "config", "skills.json")
  const inherits = (await exists(userSkillsJson)) ? [{ path: userSkillsJson }] : []
  const profileSkillsJson = path.join(configDir, "skills.json")
  if (entries.length > 0 || inherits.length > 0) {
    const desired =
      JSON.stringify(
        {
          ...(inherits.length > 0 ? { inherits } : {}),
          ...(entries.length > 0 ? { entries } : {}),
        },
        null,
        2,
      ) + "\n"
    await fs.writeFile(profileSkillsJson, desired, "utf8").catch((err) => {
      log.warn(`failed writing skills.json error=${String(err)}`)
    })
  }

  const dirType = process.platform === "win32" ? "junction" : "dir"
  const links: Array<{ link: string; target: string; type: "file" | "dir" | "junction" }> = [
    { link: path.join(configDir, "rules"), target: path.join(userGemini, "config", "rules"), type: dirType },
    { link: path.join(profileDir, "AGENTS.md"), target: path.join(userGemini, "AGENTS.md"), type: "file" },
    { link: path.join(profileDir, "GEMINI.md"), target: path.join(userGemini, "GEMINI.md"), type: "file" },
    {
      link: path.join(configDir, "mcp_config.json"),
      target: path.join(userGemini, "config", "mcp_config.json"),
      type: "file",
    },
  ]
  for (const item of links) {
    try {
      if (!(await exists(item.target))) continue
      const existing = await fs.lstat(item.link).catch(() => undefined)
      if (existing) continue
      if (process.platform === "win32" && item.type === "file") {
        await fs.copyFile(item.target, item.link)
      } else {
        await fs.symlink(item.target, item.link, item.type)
      }
    } catch (err) {
      log.debug(`skipped linking ${item.link} -> ${item.target}: ${String(err)}`)
    }
  }
}

export async function prepareAntigravityProfile(input?: {
  profileID?: string
  auth?: AntigravityAuthConfig
}): Promise<{
  auth: AntigravityAuthConfig
  profileDir: string
  acpDir: string
}> {
  const resolved = input?.auth ?? (await resolveAntigravityAuthConfig(input?.profileID))
  const profileDir = antigravityProfileDir(resolved.id)
  const acpDir = antigravityAcpDir(resolved.id)
  for (const dir of [antigravityStorageRoot(), path.dirname(profileDir), profileDir, acpDir]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== "win32") {
      await fs.chmod(dir, 0o700).catch(() => {})
    }
  }

  const gcp = {
    ...(resolved.gcpProject ? { project: resolved.gcpProject } : {}),
    ...(resolved.gcpLocation ? { location: resolved.gcpLocation } : {}),
  }
  const settingsJson =
    JSON.stringify(
      {
        auth: { type: resolved.authMethod },
        ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
      },
      null,
      2,
    ) + "\n"
  await fs.writeFile(path.join(acpDir, "settings.json"), settingsJson, "utf8")
  await syncUserGeminiConfig(profileDir)
  return { auth: resolved, profileDir, acpDir }
}

function hasFlag(command: readonly string[], name: string): boolean {
  const variants = [`--${name}`, `--${name.replaceAll("-", "_")}`]
  return command.some((arg) => variants.some((v) => arg === v || arg.startsWith(`${v}=`)))
}

export function isAntigravityCommand(command: readonly string[]): boolean {
  const base = command[0]?.split(/[\\/]/).pop()?.toLowerCase()
  return base === "agy" || base === "agy.exe" || base === "antigravity" || base === "antigravity.exe"
}

/**
 * Rewrites an Antigravity ACP config to run inside the selected (or default) isolated profile
 * with sanitized env, unless the profile is configured in shared mode or `--gemini-dir` is explicit.
 */
export async function applyAntigravityProfileToAcpConfig(
  config: AcpConfig,
  options?: { profileID?: string; includeBrowserHelper?: boolean },
): Promise<{ config: AcpConfig; env: Record<string, string>; isolated: boolean; profileID?: string }> {
  if (!isAntigravityCommand(config.command)) {
    return { config, env: { ...process.env, ...config.env } as Record<string, string>, isolated: false }
  }
  const requested = options?.profileID?.trim()
  const auth = await resolveAntigravityAuthConfig(requested || undefined, { strict: Boolean(requested) })
  log.info(`resolved ACP profile advisor=antigravity requested=${requested ?? "default"} profile=${auth.id}`)
  if (!auth.isolated || hasFlag(config.command, "gemini-dir")) {
    return {
      config,
      env: { ...process.env, ...config.env } as Record<string, string>,
      isolated: false,
      profileID: auth.id,
    }
  }
  const { profileDir } = await prepareAntigravityProfile({ auth })
  const nextCommand: [string, ...string[]] = [
    config.command[0],
    ...config.command.slice(1),
    "--gemini-dir",
    profileDir,
    ...(hasFlag(config.command, "app-data-dir") ? [] : ["--app-data-dir", ANTIGRAVITY_APP_DATA_DIR]),
  ]
  const env = await buildAntigravityEnv({
    auth,
    profileDir,
    extraEnv: config.env,
    includeBrowserHelper: options?.includeBrowserHelper,
  })
  return {
    config: { ...config, command: nextCommand, env },
    env,
    isolated: true,
    profileID: auth.id,
  }
}

/**
 * Resolve Antigravity CLI (`agy -p`) runtime env and flags for a selected (or default) profile.
 * In isolated mode, prepares `<profileDir>/cli-home/.gemini -> <profileDir>` and links file-backed
 * OAuth tokens from `antigravity-acp/` into `antigravity-cli/` because `agy -p` reads `$HOME/.gemini/antigravity-cli/`.
 */
export async function resolveAntigravityConsultRuntime(input?: {
  profileID?: string
  fallbackHome?: string
  baseEnv?: NodeJS.ProcessEnv
  strict?: boolean
}): Promise<{
  profile: AntigravityAuthConfig
  home: string
  env: Record<string, string>
  isolated: boolean
  extraArgs: string[]
}> {
  const baseEnv = input?.baseEnv ?? process.env
  const requested = input?.profileID?.trim()
  const auth = await resolveAntigravityAuthConfig(requested || undefined, {
    strict: input?.strict ?? Boolean(requested),
  })

  if (!auth.isolated) {
    const home = input?.fallbackHome || baseEnv.ANTIGRAVITY_GEMINI_DIR?.trim() || path.join(homedir(), ".gemini")
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined) env[key] = value
    }
    env.ANTIGRAVITY_GEMINI_DIR = home
    if (auth.authMethod === "gemini-api-key" && auth.apiKey) {
      env.GEMINI_API_KEY = auth.apiKey
    } else if (auth.authMethod === "agent-platform" && auth.apiKey) {
      env.GOOGLE_API_KEY = auth.apiKey
    }
    log.info(`consult runtime resolved advisor=antigravity profile=${auth.id} isolated=false home=${home}`)
    return { profile: auth, home, env, isolated: false, extraArgs: [] }
  }

  const { profileDir, acpDir } = await prepareAntigravityProfile({ auth })
  const cliDir = path.join(profileDir, "antigravity-cli")
  const cliHome = path.join(profileDir, "cli-home")
  for (const dir of [cliDir, cliHome]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== "win32") {
      await fs.chmod(dir, 0o700).catch(() => {})
    }
  }

  // Link/copy file-backed OAuth tokens from antigravity-acp/ into antigravity-cli/ so `agy -p` sees them.
  for (const name of ANTIGRAVITY_TOKEN_FILES) {
    const source = path.join(acpDir, name)
    const target = path.join(cliDir, name)
    const hasSource = await fs
      .stat(source)
      .then((s) => s.isFile() && s.size > 2)
      .catch(() => false)
    if (!hasSource) continue
    if (process.platform === "win32") {
      await fs.copyFile(source, target).catch((err) => {
        log.warn(`failed copying antigravity token ${name}: ${String(err)}`)
      })
    } else {
      const currentLink = await fs.readlink(target).catch(() => undefined)
      if (currentLink !== source) {
        await fs.rm(target, { force: true }).catch(() => {})
        await fs.symlink(source, target).catch((err) => {
          log.warn(`failed linking antigravity token ${name}: ${String(err)}`)
        })
      }
    }
  }

  // Point `<cliHome>/.gemini` at `<profileDir>` so `$HOME/.gemini` resolves to this isolated profile.
  const geminiLink = path.join(cliHome, ".gemini")
  const existingGemini = await fs.lstat(geminiLink).catch(() => undefined)
  if (!existingGemini) {
    await fs.symlink(profileDir, geminiLink, process.platform === "win32" ? "junction" : "dir")
  } else if (existingGemini.isSymbolicLink()) {
    const currentTarget = await fs.readlink(geminiLink).catch(() => undefined)
    if (currentTarget !== profileDir) {
      await fs.rm(geminiLink, { force: true }).catch(() => {})
      await fs.symlink(profileDir, geminiLink, process.platform === "win32" ? "junction" : "dir")
    }
  }

  const env = await buildAntigravityEnv({
    auth,
    profileDir,
    baseEnv,
  })
  const origHome = baseEnv.HOME?.trim() || homedir()
  if (!env.GIT_CONFIG_GLOBAL && origHome) {
    const gitConfig = path.join(origHome, ".gitconfig")
    if (await exists(gitConfig)) env.GIT_CONFIG_GLOBAL = gitConfig
  }
  env.HOME = cliHome
  if (process.platform === "win32") env.USERPROFILE = cliHome

  log.info(
    `consult runtime resolved advisor=antigravity profile=${auth.id} displayName=${auth.displayName} isolated=true home=${profileDir} cliHome=${cliHome}`,
  )
  return {
    profile: auth,
    home: profileDir,
    env,
    isolated: true,
    extraArgs: ["--no-server"],
  }
}

export function parseAntigravityAuthorizationUrl(
  rawUrl: string,
  kind: "loopback" | "code" = "loopback",
): AntigravityAuthorizationUrl | undefined {
  if (rawUrl.length > MAX_AUTH_URL_LENGTH || /\s/.test(rawUrl)) return undefined
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return undefined
  }
  const state = url.searchParams.get("state")
  const redirectUri = url.searchParams.get("redirect_uri")
  if (
    url.origin !== "https://accounts.google.com" ||
    url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.getAll("redirect_uri").length !== 1 ||
    url.searchParams.getAll("response_type").length !== 1 ||
    url.searchParams.get("response_type") !== "code" ||
    !state ||
    state.length > 512 ||
    /\s/.test(state) ||
    !redirectUri
  ) {
    return undefined
  }
  if (kind === "code") {
    if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) return undefined
    return { authorizationUrl: rawUrl, redirectUri, state }
  }
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)) return undefined
  try {
    const redirect = new URL(redirectUri)
    if (Number(redirect.port) < 1_024) return undefined
  } catch {
    return undefined
  }
  return { authorizationUrl: rawUrl, redirectUri, state }
}

export function parseAntigravityCodeResponse(pending: AntigravityAuthorizationUrl, raw: string): string | undefined {
  const value = raw.trim()
  if (/^[\w./~-]{1,2048}$/.test(value)) return value
  if (value.length > MAX_AUTH_URL_LENGTH || /\s/.test(value)) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined
  }
  return value
}

export function validateLoopbackCallbackUrl(pending: AntigravityAuthorizationUrl, rawUrl: string): URL {
  if (rawUrl.length > MAX_AUTH_URL_LENGTH) {
    throw new Error("The sign-in response URL is too long.")
  }
  let callback: URL
  try {
    callback = new URL(rawUrl.trim())
  } catch {
    throw new Error("Paste the complete redirect URL from the Google sign-in page.")
  }
  const expected = new URL(pending.redirectUri)
  if (
    callback.protocol !== "http:" ||
    callback.hostname !== "127.0.0.1" ||
    callback.origin !== expected.origin ||
    callback.pathname !== expected.pathname ||
    callback.username !== "" ||
    callback.password !== "" ||
    callback.hash !== ""
  ) {
    throw new Error("This redirect URL does not belong to the current sign-in.")
  }
  const states = callback.searchParams.getAll("state")
  if (states.length !== 1 || states[0] !== pending.state) {
    throw new Error("This redirect URL does not belong to the current sign-in.")
  }
  const codes = callback.searchParams.getAll("code")
  const errors = callback.searchParams.getAll("error")
  const hasCode = codes.length === 1 && Boolean(codes[0]) && errors.length === 0
  const hasError = errors.length === 1 && Boolean(errors[0]) && codes.length === 0
  if (!hasCode && !hasError) {
    throw new Error("The redirect URL must contain one Google sign-in response.")
  }
  const issuers = callback.searchParams.getAll("iss")
  if (issuers.length > 1 || (issuers.length === 1 && issuers[0] !== "https://accounts.google.com")) {
    throw new Error("The redirect URL is not a Google sign-in response.")
  }
  return callback
}

export function forwardLoopbackCallback(callback: URL): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      request.destroy()
      reject(new Error("The sign-in response timed out. Start sign-in again."))
    }, 10_000)
    const request = http.request(
      {
        protocol: "http:",
        hostname: callback.hostname,
        port: callback.port,
        path: `${callback.pathname}${callback.search}`,
        method: "GET",
        agent: false,
      },
      (res) => {
        res.once("error", () => {
          clearTimeout(timer)
          reject(new Error("Could not deliver the sign-in response. Start sign-in again."))
        })
        res.once("end", () => {
          clearTimeout(timer)
          const status = res.statusCode ?? 0
          if (status >= 200 && status < 300) resolve()
          else reject(new Error("Could not deliver the sign-in response. Start sign-in again."))
        })
        res.resume()
      },
    )
    request.once("error", () => {
      clearTimeout(timer)
      reject(new Error("Could not deliver the sign-in response. Start sign-in again."))
    })
    request.end()
  })
}
