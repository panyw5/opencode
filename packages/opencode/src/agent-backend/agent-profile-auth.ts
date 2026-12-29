import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import * as path from "node:path"
import { promisify } from "node:util"
import * as Log from "@opencode-ai/core/util/log"
import { Schema } from "effect"
import type { Config } from "@/config/config"
import { resolveAdvisorConfig, resolveExternalCli } from "@/tool/external-cli"
import { which } from "@/util/which"
import {
  ACCOUNT_ADVISORS,
  accountAdapter,
  accountCapabilities,
  accountTerminalCommand,
  type AccountLogin,
} from "./account-adapters"
import {
  AGENT_PROFILE_AUTH_METHODS,
  MANAGED_PROFILE_ADVISORS,
  PROFILE_AUTH_BROWSER_MARKER,
  agentProfileConfigIssue,
  buildAgentProfileEnv,
  createAgentProfile,
  defaultHostConfigDir,
  deleteAgentProfile,
  invalidateProfileKeychainCache,
  listAgentProfilesPublic,
  prepareIsolatedProfileDir,
  profileUsesOwnDir,
  resolveAgentProfileConfig,
  resolveProfileConfigDir,
  updateAgentProfile,
  type ManagedProfileAdvisor,
} from "./agent-profiles"

const execFileAsync = promisify(execFile)
const log = Log.create({ service: "agent-backend.profile-auth" })

const AUTH_TIMEOUT_MS = 300_000
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g

export const ManagedProfileAdvisorSchema = Schema.Literals(MANAGED_PROFILE_ADVISORS)
export const AgentProfileAuthMethodSchema = Schema.Literals(AGENT_PROFILE_AUTH_METHODS)

export const AgentProfileAuthPhaseSchema = Schema.Literals([
  "idle",
  "starting",
  "waiting",
  "verifying",
  "succeeded",
  "failed",
  "cancelled",
])
export type AgentProfileAuthPhase = typeof AgentProfileAuthPhaseSchema.Type

export const AgentProfilePublicSchema = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  authMethod: AgentProfileAuthMethodSchema,
  isolated: Schema.Boolean,
  hasApiKey: Schema.Boolean,
  hasOAuthToken: Schema.Boolean,
  hasToken: Schema.Boolean,
  accountEmail: Schema.optional(Schema.String),
  baseUrl: Schema.String,
  configDir: Schema.String,
  /** Shell command that signs this profile in, for agents whose login only runs in a terminal. */
  terminalCommand: Schema.optional(Schema.String),
  createdAt: Schema.Number,
})

export const AgentProfileCapabilitiesSchema = Schema.Struct({
  label: Schema.String,
  methods: Schema.Array(AgentProfileAuthMethodSchema),
  homeEnv: Schema.String,
  hostFolder: Schema.String,
  isolation: Schema.Literals(["directory", "env"]),
  apiKeyLabel: Schema.NullOr(Schema.String),
  baseUrl: Schema.Boolean,
})

export const AgentProfilesStatusSchema = Schema.Struct({
  advisor: ManagedProfileAdvisorSchema,
  capabilities: AgentProfileCapabilitiesSchema,
  defaultProfileID: Schema.String,
  profiles: Schema.Array(AgentProfilePublicSchema),
  activeProfileID: Schema.NullOr(Schema.String),
  phase: AgentProfileAuthPhaseSchema,
  flowID: Schema.NullOr(Schema.String),
  interaction: Schema.NullOr(Schema.Literals(["browser", "device"])),
  authorizationUrl: Schema.NullOr(Schema.String),
  userCode: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.Number),
  message: Schema.NullOr(Schema.String),
})
export type AgentProfilesStatus = typeof AgentProfilesStatusSchema.Type

export const AgentProfileCreateSchema = Schema.Struct({
  advisor: ManagedProfileAdvisorSchema,
  displayName: Schema.String,
  authMethod: Schema.optional(AgentProfileAuthMethodSchema),
  isolated: Schema.optional(Schema.Boolean),
  apiKey: Schema.optional(Schema.String),
  oauthToken: Schema.optional(Schema.String),
  baseUrl: Schema.optional(Schema.String),
})

export const AgentProfileUpdateSchema = Schema.Struct({
  advisor: ManagedProfileAdvisorSchema,
  profileID: Schema.String,
  displayName: Schema.optional(Schema.String),
  authMethod: Schema.optional(AgentProfileAuthMethodSchema),
  isolated: Schema.optional(Schema.Boolean),
  apiKey: Schema.optional(Schema.String),
  clearApiKey: Schema.optional(Schema.Boolean),
  oauthToken: Schema.optional(Schema.String),
  clearOAuthToken: Schema.optional(Schema.Boolean),
  baseUrl: Schema.optional(Schema.String),
  setDefault: Schema.optional(Schema.Boolean),
})

type ActiveFlow = {
  id: string
  advisor: ManagedProfileAdvisor
  profileID: string
  expiresAt: number
  phase: AgentProfileAuthPhase
  interaction: "browser" | "device" | null
  authorizationUrl: string | null
  userCode: string | null
  message: string | null
  abort: AbortController
  child?: ChildProcessWithoutNullStreams
  timers: ReturnType<typeof setTimeout>[]
}

const activeFlows = new Map<ManagedProfileAdvisor, ActiveFlow>()
const lastTerminals = new Map<
  ManagedProfileAdvisor,
  { profileID: string | null; phase: AgentProfileAuthPhase; message: string | null }
>()

function killProcess(child: ChildProcessWithoutNullStreams | undefined) {
  if (!child || child.killed) return
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM")
    else child.kill("SIGTERM")
  } catch {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
}

function clearFlowTimers(flow: ActiveFlow) {
  for (const timer of flow.timers) clearTimeout(timer)
  flow.timers = []
}

function stopActiveFlow(advisor: ManagedProfileAdvisor, phase: "cancelled" | "failed", message: string) {
  const flow = activeFlows.get(advisor)
  if (!flow) return
  activeFlows.delete(advisor)
  clearFlowTimers(flow)
  flow.abort.abort()
  killProcess(flow.child)
  lastTerminals.set(advisor, { profileID: flow.profileID, phase, message })
  log.info(`profile auth stopped advisor=${advisor} profile=${flow.profileID} phase=${phase}`)
}

const ALL_AUTH_HOSTS = [...new Set(ACCOUNT_ADVISORS.flatMap((advisor) => accountAdapter(advisor).authHosts))]

export function extractAuthUrl(line: string, hosts: readonly string[] = ALL_AUTH_HOSTS): string | undefined {
  const clean = line.replace(ANSI_ESCAPE, "").replace(/\r$/, "").trim()
  if (!clean) return undefined
  if (clean.startsWith(PROFILE_AUTH_BROWSER_MARKER)) {
    try {
      const decoded = JSON.parse(clean.slice(PROFILE_AUTH_BROWSER_MARKER.length))
      if (typeof decoded === "string" && /^https?:\/\//i.test(decoded)) return decoded
    } catch {
      return undefined
    }
  }
  const match = clean.match(/https:\/\/[^\s"'<>]+/)
  if (!match) return undefined
  const url = match[0].replace(/[.,;)]+$/, "")
  const host = (() => {
    try {
      return new URL(url).hostname
    } catch {
      return ""
    }
  })()
  if (hosts.some((item) => host === item || host.endsWith(`.${item}`)) || url.includes("oauth")) return url
  return undefined
}

export function extractDeviceUserCode(line: string): string | undefined {
  const clean = line.replace(ANSI_ESCAPE, "").trim()
  if (!clean) return undefined
  // Match formats like "ABCD-1234", "ABCD-EFGH", "code: XXXX-XXXX", etc.
  const labeled = clean.match(/(?:code|enter)[:\s]+([A-Z0-9]{4,5}-[A-Z0-9]{4,5})/i)
  if (labeled?.[1]) return labeled[1].toUpperCase()
  const standalone = clean.match(/^\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\s*$/)
  if (standalone?.[1]) return standalone[1].toUpperCase()
  return undefined
}

/** Host binary and configuration directory for an advisor; the binary is absent when the CLI is not installed. */
function hostRuntime(
  advisor: ManagedProfileAdvisor,
  info?: Pick<Config.Info, "external_agents">,
): { binary?: string; home: string; error?: string } {
  if (advisor === "pi") {
    const config = resolveAdvisorConfig("pi", info)
    const expand = (value: string) => (value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value)
    const configured = config?.configHome?.trim()
    const binary = config?.binaryPath?.trim() || process.env.OPENCODE_PI_BIN?.trim() || which("pi")
    return {
      binary: binary ? expand(binary) : undefined,
      home: configured ? path.resolve(expand(configured)) : defaultHostConfigDir("pi"),
      error: binary ? undefined : "Pi CLI not found. Install it or configure its executable in Settings > External agents.",
    }
  }
  try {
    const resolved = resolveExternalCli(advisor, info?.external_agents?.[advisor])
    return { binary: resolved.binary, home: resolved.home }
  } catch (error) {
    return { home: defaultHostConfigDir(advisor), error: error instanceof Error ? error.message : String(error) }
  }
}

export async function getAgentProfilesStatus(
  advisor: ManagedProfileAdvisor,
  info?: Pick<Config.Info, "external_agents">,
): Promise<AgentProfilesStatus> {
  const { defaultProfileID, profiles: listed } = await listAgentProfilesPublic(advisor, hostRuntime(advisor, info).home)
  const profiles = listed.map((profile) => {
    const terminalCommand =
      profile.authMethod === "terminal" ? accountTerminalCommand(advisor, profile.configDir) : undefined
    return terminalCommand ? { ...profile, terminalCommand } : profile
  })
  const base = { advisor, capabilities: accountCapabilities(advisor), defaultProfileID, profiles }
  const flow = activeFlows.get(advisor)
  if (flow) {
    return {
      ...base,
      activeProfileID: flow.profileID,
      phase: flow.phase,
      flowID: flow.id,
      interaction: flow.interaction,
      authorizationUrl: flow.authorizationUrl,
      userCode: flow.userCode,
      expiresAt: flow.expiresAt,
      message: flow.message,
    }
  }
  const term = lastTerminals.get(advisor) ?? { profileID: null, phase: "idle" as const, message: null }
  return {
    ...base,
    activeProfileID: term.profileID,
    phase: term.phase,
    flowID: null,
    interaction: null,
    authorizationUrl: null,
    userCode: null,
    expiresAt: null,
    message: term.message,
  }
}

export async function createAgentProfileAndStatus(
  input: typeof AgentProfileCreateSchema.Type,
  info?: Pick<Config.Info, "external_agents">,
): Promise<AgentProfilesStatus> {
  await createAgentProfile(input.advisor, input)
  return getAgentProfilesStatus(input.advisor, info)
}

export async function updateAgentProfileAndStatus(
  input: typeof AgentProfileUpdateSchema.Type,
  info?: Pick<Config.Info, "external_agents">,
): Promise<AgentProfilesStatus> {
  const flow = activeFlows.get(input.advisor)
  if (flow && flow.profileID === input.profileID) {
    stopActiveFlow(input.advisor, "cancelled", "Sign-in cancelled because profile settings changed.")
  }
  await updateAgentProfile(input.advisor, input)
  return getAgentProfilesStatus(input.advisor, info)
}

export async function deleteAgentProfileAndStatus(
  advisor: ManagedProfileAdvisor,
  profileID: string,
  info?: Pick<Config.Info, "external_agents">,
): Promise<AgentProfilesStatus> {
  const flow = activeFlows.get(advisor)
  if (flow && flow.profileID === profileID) {
    stopActiveFlow(advisor, "cancelled", "Sign-in cancelled because the profile was deleted.")
  }
  await deleteAgentProfile(advisor, profileID)
  return getAgentProfilesStatus(advisor, info)
}

function runInteractiveLoginProcess(input: {
  flow: ActiveFlow
  binary: string
  args: string[]
  env: Record<string, string>
  cwd: string
  interaction: "browser" | "device"
  hosts: readonly string[]
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const { flow, binary, args, env, cwd, interaction } = input
    log.info(`spawning profile login advisor=${flow.advisor} profile=${flow.profileID} bin=${binary} args=${args.join(" ")}`)
    const child = spawn(binary, args, {
      cwd,
      env,
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
    })
    flow.child = child

    let stdoutBuf = ""
    let stderrBuf = ""
    let tail = ""
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      flow.child = undefined
      if (err) reject(err)
      else resolve()
    }

    const onLine = (line: string) => {
      const url = extractAuthUrl(line, input.hosts)
      if (url && !flow.authorizationUrl) {
        flow.authorizationUrl = url
        flow.phase = "waiting"
        flow.interaction = interaction
        flow.message =
          interaction === "device"
            ? "Open the link below and enter the one-time verification code."
            : "Open the sign-in link in your browser to complete authentication."
        log.info(`captured auth URL advisor=${flow.advisor} profile=${flow.profileID} interaction=${interaction}`)
      }
      if (interaction !== "device") return
      const code = extractDeviceUserCode(line)
      if (code && !flow.userCode) {
        flow.userCode = code
        flow.phase = "waiting"
        flow.interaction = "device"
        flow.message = `Open the link below and enter code ${code}.`
        log.info(`captured device user code advisor=${flow.advisor} profile=${flow.profileID}`)
      }
    }

    const pump = (chunk: Buffer, isStderr: boolean) => {
      const text = chunk.toString("utf8")
      tail = (tail + text.replace(ANSI_ESCAPE, "")).slice(-4000)
      const lines = ((isStderr ? stderrBuf : stdoutBuf) + text).split("\n")
      const rest = lines.pop() ?? ""
      if (isStderr) stderrBuf = rest
      else stdoutBuf = rest
      for (const line of lines) onLine(line)
    }

    child.stdout.on("data", (chunk: Buffer) => pump(chunk, false))
    child.stderr.on("data", (chunk: Buffer) => pump(chunk, true))

    flow.abort.signal.addEventListener(
      "abort",
      () => {
        killProcess(child)
        finish(new Error("Sign-in was cancelled."))
      },
      { once: true },
    )

    child.on("error", (err) => finish(err))
    child.on("close", (code, sig) => {
      if (stdoutBuf.trim()) onLine(stdoutBuf)
      if (stderrBuf.trim()) onLine(stderrBuf)
      log.info(`profile login exited advisor=${flow.advisor} profile=${flow.profileID} code=${code} signal=${sig}`)
      if (flow.abort.signal.aborted) {
        finish(new Error("Sign-in was cancelled."))
        return
      }
      if (code === 0) {
        finish()
        return
      }
      const detail = tail.trim().split(/\r?\n/).filter(Boolean).at(-1)
      finish(new Error(detail || `${flow.advisor} login exited with code=${code} signal=${sig}`))
    })
  })
}

function runWithStdin(binary: string, args: string[], input: string, cwd: string, env: Record<string, string>) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    let errText = ""
    child.stderr.on("data", (d: Buffer) => {
      errText = (errText + d.toString("utf8")).slice(-2000)
    })
    child.on("error", reject)
    child.on("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(errText.trim() || `${args.join(" ")} exited with code ${code}`))
    })
    child.stdin.end(`${input}\n`)
  })
}

export async function startAgentProfileSignIn(input: {
  advisor: ManagedProfileAdvisor
  profileID?: string
  cwd: string
  info?: Pick<Config.Info, "external_agents">
  verifyOnly?: boolean
}): Promise<AgentProfilesStatus> {
  const { advisor, cwd, info } = input
  const adapter = accountAdapter(advisor)
  if (activeFlows.has(advisor)) stopActiveFlow(advisor, "cancelled", "Previous sign-in was superseded.")

  const profile = await resolveAgentProfileConfig(advisor, input.profileID, { strict: Boolean(input.profileID?.trim()) })
  const issue = agentProfileConfigIssue(advisor, profile)
  if (issue) {
    lastTerminals.set(advisor, { profileID: profile.id, phase: "failed", message: issue })
    return getAgentProfilesStatus(advisor, info)
  }

  const method = profile.authMethod
  const login: AccountLogin | undefined =
    !input.verifyOnly && (method === "oauth" || method === "device-auth") ? adapter.login?.[method] : undefined
  // Terminal-only logins cannot be driven from here; starting one checks whether the user finished it.
  const verifyOnly = !login && !(method === "api-key" && adapter.apiKeyLogin && !input.verifyOnly)
  // Checking stored credentials only reads files, so it works even when the CLI is missing or disabled.
  const needsBinary = Boolean(login) || !verifyOnly || Boolean(adapter.verify)

  const host = hostRuntime(advisor, info)
  if (needsBinary && !host.binary) {
    lastTerminals.set(advisor, { profileID: profile.id, phase: "failed", message: host.error ?? `${adapter.label} CLI not found.` })
    return getAgentProfilesStatus(advisor, info)
  }
  const binary = host.binary ?? adapter.label

  const configDir = resolveProfileConfigDir(advisor, profile, host.home)
  if (profileUsesOwnDir(advisor, profile)) await prepareIsolatedProfileDir(advisor, profile.id)

  const flow: ActiveFlow = {
    id: randomUUID(),
    advisor,
    profileID: profile.id,
    expiresAt: Date.now() + AUTH_TIMEOUT_MS,
    phase: login ? "starting" : "verifying",
    interaction: null,
    authorizationUrl: null,
    userCode: null,
    message: login
      ? `Starting ${adapter.label} sign-in for ${profile.displayName}...`
      : `Verifying ${profile.displayName} connection...`,
    abort: new AbortController(),
    timers: [],
  }
  activeFlows.set(advisor, flow)
  lastTerminals.set(advisor, { profileID: profile.id, phase: "idle", message: null })
  log.info(
    `profile auth start advisor=${advisor} profile=${profile.id} method=${method} login=${login ? login.args.join(" ") : "none"} verifyOnly=${verifyOnly} dir=${configDir}`,
  )
  flow.timers.push(
    setTimeout(() => {
      if (activeFlows.get(advisor) !== flow) return
      stopActiveFlow(advisor, "failed", "Sign-in timed out. Start sign-in again.")
    }, AUTH_TIMEOUT_MS),
  )

  void (async () => {
    try {
      const env = await buildAgentProfileEnv({
        advisor,
        profile,
        configDir,
        includeBrowserHelper: Boolean(login?.browserHelper),
      })
      const run = async (args: string[]) => {
        const { stdout, stderr } = await execFileAsync(binary, args, { cwd, env, timeout: 10_000, windowsHide: true })
        return (stdout.trim() || stderr.trim()).replace(ANSI_ESCAPE, "")
      }

      let detail = ""
      if (login) {
        await runInteractiveLoginProcess({ flow, binary, args: login.args, env, cwd, interaction: login.interaction, hosts: adapter.authHosts })
      } else if (!verifyOnly && adapter.apiKeyLogin) {
        // Persist the key through the CLI so both its CLI and ACP modes recognize it.
        await runWithStdin(binary, adapter.apiKeyLogin, profile.apiKey, cwd, env)
      } else if (adapter.verify) {
        detail = await adapter.verify(run, method)
      } else {
        const ready =
          (method === "api-key" && profile.apiKey.length > 0) ||
          (await adapter.hasCredentials({
            dir: configDir,
            isolated: profile.isolated,
            apiKey: profile.apiKey,
            oauthToken: profile.oauthToken,
            env: process.env,
          }))
        log.info(`profile credentials check advisor=${advisor} profile=${profile.id} ready=${ready}`)
        if (!ready) {
          const command = method === "terminal" ? accountTerminalCommand(advisor, configDir) : undefined
          throw new Error(
            command
              ? `${profile.displayName} is not signed in yet. Run this in a terminal, then verify again: ${command}`
              : `${profile.displayName} has no ${adapter.label} credentials yet.`,
          )
        }
        detail = "credentials found"
      }

      if (activeFlows.get(advisor) !== flow) return
      invalidateProfileKeychainCache()
      clearFlowTimers(flow)
      activeFlows.delete(advisor)
      lastTerminals.set(advisor, {
        profileID: profile.id,
        phase: "succeeded",
        message: login
          ? `Signed in to ${profile.displayName}.`
          : detail
            ? `Connection verified for ${profile.displayName}: ${detail}`
            : `Credentials verified for ${profile.displayName}.`,
      })
      log.info(`profile auth succeeded advisor=${advisor} profile=${profile.id}`)
    } catch (error) {
      if (activeFlows.get(advisor) !== flow) return
      clearFlowTimers(flow)
      activeFlows.delete(advisor)
      const msg = error instanceof Error ? error.message : String(error)
      log.warn(`profile auth failed advisor=${advisor} profile=${profile.id} error=${msg}`)
      lastTerminals.set(advisor, {
        profileID: profile.id,
        phase: "failed",
        message: msg.length > 0 && msg.length < 400 ? msg : `${adapter.label} sign-in failed.`,
      })
    }
  })()

  return getAgentProfilesStatus(advisor, info)
}

export async function cancelAgentProfileSignIn(input: {
  advisor: ManagedProfileAdvisor
  flowID?: string
  info?: Pick<Config.Info, "external_agents">
}): Promise<AgentProfilesStatus> {
  const flow = activeFlows.get(input.advisor)
  if (flow && (!input.flowID || flow.id === input.flowID)) {
    stopActiveFlow(input.advisor, "cancelled", "Sign-in cancelled.")
  }
  return getAgentProfilesStatus(input.advisor, input.info)
}

export async function logoutAgentProfile(input: {
  advisor: ManagedProfileAdvisor
  profileID?: string
  cwd: string
  info?: Pick<Config.Info, "external_agents">
}): Promise<AgentProfilesStatus> {
  const { advisor, cwd, info } = input
  const adapter = accountAdapter(advisor)
  const profile = await resolveAgentProfileConfig(advisor, input.profileID, { strict: Boolean(input.profileID?.trim()) })
  const flow = activeFlows.get(advisor)
  if (flow && flow.profileID === profile.id) stopActiveFlow(advisor, "cancelled", "Sign-in cancelled before logout.")

  const host = hostRuntime(advisor, info)
  const configDir = resolveProfileConfigDir(advisor, profile, host.home)
  const env = await buildAgentProfileEnv({ advisor, profile, configDir })
  const owned = profileUsesOwnDir(advisor, profile)
  log.info(`profile logout advisor=${advisor} profile=${profile.id} owned=${owned} dir=${configDir}`)

  if (host.binary && adapter.logout?.args) {
    await execFileAsync(host.binary, adapter.logout.args, { cwd, env, timeout: 10_000, windowsHide: true }).catch((err) => {
      log.debug(`cli logout advisor=${advisor} profile=${profile.id} err=${String(err)}`)
    })
  }
  // Never delete files from a directory OpenCode does not own unless the adapter's own logout already would.
  if (owned || adapter.logout?.hostFiles) {
    for (const file of adapter.logout?.files ?? []) {
      await fs.rm(path.join(configDir, file), { force: true }).catch(() => {})
    }
  }
  const service = adapter.logout?.keychainService?.(configDir)
  if (service && process.platform === "darwin") {
    await execFileAsync("security", ["delete-generic-password", "-s", service], { timeout: 3_000, windowsHide: true }).catch(
      () => {},
    )
  }

  await updateAgentProfile(advisor, { profileID: profile.id, clearApiKey: true, clearOAuthToken: true })
  invalidateProfileKeychainCache()
  lastTerminals.set(advisor, { profileID: profile.id, phase: "idle", message: `Signed out of ${profile.displayName}.` })
  log.info(`logged out profile advisor=${advisor} profile=${profile.id}`)
  return getAgentProfilesStatus(advisor, info)
}
