import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { promisify } from "node:util"
import * as Log from "@opencode-ai/core/util/log"
import { Schema } from "effect"
import type { Config } from "@/config/config"
import { resolveExternalCli } from "@/tool/external-cli"
import {
  AGENT_PROFILE_AUTH_METHODS,
  MANAGED_PROFILE_ADVISORS,
  PROFILE_AUTH_BROWSER_MARKER,
  agentProfileConfigIssue,
  buildAgentProfileEnv,
  claudeKeychainServiceName,
  createAgentProfile,
  deleteAgentProfile,
  invalidateProfileKeychainCache,
  listAgentProfilesPublic,
  prepareIsolatedProfileDir,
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
  createdAt: Schema.Number,
})

export const AgentProfilesStatusSchema = Schema.Struct({
  advisor: ManagedProfileAdvisorSchema,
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
}

export function extractAuthUrl(line: string): string | undefined {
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
  if (match) {
    const url = match[0].replace(/[.,;)]+$/, "")
    if (
      url.includes("auth.openai.com") ||
      url.includes("openai.com") ||
      url.includes("claude.ai") ||
      url.includes("anthropic.com") ||
      url.includes("oauth")
    ) {
      return url
    }
  }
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

function resolveBinary(advisor: ManagedProfileAdvisor, info?: Pick<Config.Info, "external_agents">): {
  binary: string
  hostHome: string
} {
  const resolved = resolveExternalCli(advisor, info?.external_agents?.[advisor])
  return { binary: resolved.binary, hostHome: resolved.home }
}

export async function getAgentProfilesStatus(
  advisor: ManagedProfileAdvisor,
  info?: Pick<Config.Info, "external_agents">,
): Promise<AgentProfilesStatus> {
  let hostHome: string | undefined
  try {
    hostHome = resolveExternalCli(advisor, info?.external_agents?.[advisor]).home
  } catch {
    // CLI binary may not be installed yet; still return profiles list.
  }
  const { defaultProfileID, profiles } = await listAgentProfilesPublic(advisor, hostHome)
  const flow = activeFlows.get(advisor)
  if (flow) {
    return {
      advisor,
      defaultProfileID,
      profiles,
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
    advisor,
    defaultProfileID,
    profiles,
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
      const url = extractAuthUrl(line)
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
      if (interaction === "device") {
        const code = extractDeviceUserCode(line)
        if (code && !flow.userCode) {
          flow.userCode = code
          flow.phase = "waiting"
          flow.interaction = "device"
          flow.message = `Open the link below and enter code ${code}.`
          log.info(`captured device user code advisor=${flow.advisor} profile=${flow.profileID}`)
        }
      }
    }

    const pump = (chunk: Buffer, isStderr: boolean) => {
      const text = chunk.toString("utf8")
      tail = (tail + text.replace(ANSI_ESCAPE, "")).slice(-4000)
      if (isStderr) {
        stderrBuf += text
        const lines = stderrBuf.split("\n")
        stderrBuf = lines.pop() ?? ""
        for (const line of lines) onLine(line)
      } else {
        stdoutBuf += text
        const lines = stdoutBuf.split("\n")
        stdoutBuf = lines.pop() ?? ""
        for (const line of lines) onLine(line)
      }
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

export async function startAgentProfileSignIn(input: {
  advisor: ManagedProfileAdvisor
  profileID?: string
  cwd: string
  info?: Pick<Config.Info, "external_agents">
  verifyOnly?: boolean
}): Promise<AgentProfilesStatus> {
  const { advisor, cwd, info, verifyOnly = false } = input
  const existing = activeFlows.get(advisor)
  if (existing) {
    stopActiveFlow(advisor, "cancelled", "Previous sign-in was superseded.")
  }

  const profile = await resolveAgentProfileConfig(advisor, input.profileID)
  const issue = agentProfileConfigIssue(advisor, profile)
  if (issue) {
    lastTerminals.set(advisor, { profileID: profile.id, phase: "failed", message: issue })
    return getAgentProfilesStatus(advisor, info)
  }

  let binary: string
  let hostHome: string
  try {
    const resolved = resolveBinary(advisor, info)
    binary = resolved.binary
    hostHome = resolved.hostHome
  } catch (err) {
    lastTerminals.set(advisor, {
      profileID: profile.id,
      phase: "failed",
      message: err instanceof Error ? err.message : String(err),
    })
    return getAgentProfilesStatus(advisor, info)
  }

  const configDir = resolveProfileConfigDir(advisor, profile, hostHome)
  if (profile.isolated) {
    await prepareIsolatedProfileDir(advisor, profile.id)
  }

  const flow: ActiveFlow = {
    id: randomUUID(),
    advisor,
    profileID: profile.id,
    expiresAt: Date.now() + AUTH_TIMEOUT_MS,
    phase: verifyOnly ? "verifying" : "starting",
    interaction: null,
    authorizationUrl: null,
    userCode: null,
    message:
      verifyOnly || profile.authMethod === "api-key" || profile.authMethod === "setup-token"
        ? `Verifying ${profile.displayName} connection...`
        : `Starting ${advisor} sign-in for ${profile.displayName}...`,
    abort: new AbortController(),
    timers: [],
  }
  activeFlows.set(advisor, flow)
  lastTerminals.set(advisor, { profileID: profile.id, phase: "idle", message: null })

  const timeoutTimer = setTimeout(() => {
    if (activeFlows.get(advisor) !== flow) return
    stopActiveFlow(advisor, "failed", "Sign-in timed out. Start sign-in again.")
  }, AUTH_TIMEOUT_MS)
  flow.timers.push(timeoutTimer)

  void (async () => {
    try {
      const usesBrowser = !verifyOnly && (profile.authMethod === "oauth" || profile.authMethod === "device-auth")
      const env = await buildAgentProfileEnv({
        advisor,
        profile,
        configDir,
        includeBrowserHelper: !verifyOnly && profile.authMethod === "oauth",
      })

      let verifiedDetail = ""
      if (verifyOnly) {
        flow.phase = "verifying"
        if (advisor === "codex") {
          const { stdout, stderr } = await execFileAsync(binary, ["login", "status"], {
            cwd,
            env,
            timeout: 10_000,
            windowsHide: true,
          })
          const summary = (stdout.trim() || stderr.trim()).split(/\r?\n/).filter(Boolean).at(-1) ?? ""
          if (/not logged in/i.test(summary)) {
            throw new Error(summary || "Codex is not logged in for this profile.")
          }
          verifiedDetail = summary
        } else {
          // Claude: `claude auth status` reports JSON or text login state for the active CLAUDE_CONFIG_DIR.
          if (profile.authMethod === "api-key" || profile.authMethod === "setup-token") {
            await execFileAsync(binary, ["--version"], { cwd, env, timeout: 8_000, windowsHide: true })
            verifiedDetail = profile.authMethod === "api-key" ? "API key configured" : "Setup token configured"
          } else {
            const { stdout, stderr } = await execFileAsync(binary, ["auth", "status"], {
              cwd,
              env,
              timeout: 10_000,
              windowsHide: true,
            })
            const raw = (stdout.trim() || stderr.trim()).replace(ANSI_ESCAPE, "")
            try {
              const parsed = JSON.parse(raw) as { loggedIn?: boolean; email?: string; authMethod?: string }
              if (parsed.loggedIn === false) {
                throw new Error("Claude is not logged in for this profile.")
              }
              verifiedDetail = [parsed.authMethod, parsed.email].filter(Boolean).join(" · ")
            } catch (parseErr) {
              if (parseErr instanceof Error && parseErr.message.includes("not logged in")) throw parseErr
              if (/not logged in|unauthenticated/i.test(raw)) {
                throw new Error(raw || "Claude is not logged in for this profile.")
              }
              verifiedDetail = raw.split(/\r?\n/).filter(Boolean)[0] ?? ""
            }
          }
        }
      } else if (advisor === "codex" && profile.authMethod === "api-key") {
        flow.phase = "verifying"
        // Also write into isolated Codex auth.json via `codex login --with-api-key` so CLI & ACP both recognize it.
        await new Promise<void>((resolve, reject) => {
          const child = spawn(binary, ["login", "--with-api-key"], {
            cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
          let errText = ""
          child.stderr.on("data", (d: Buffer) => {
            errText = (errText + d.toString("utf8")).slice(-2000)
          })
          child.on("error", reject)
          child.on("close", (code) => {
            if (code === 0) resolve()
            else reject(new Error(errText.trim() || `codex login --with-api-key exited with code ${code}`))
          })
          child.stdin.end(`${profile.apiKey}\n`)
        })
      } else if (advisor === "claude" && (profile.authMethod === "api-key" || profile.authMethod === "setup-token")) {
        flow.phase = "verifying"
        await execFileAsync(binary, ["--version"], { cwd, env, timeout: 5_000, windowsHide: true })
      } else if (advisor === "codex" && profile.authMethod === "device-auth") {
        await runInteractiveLoginProcess({
          flow,
          binary,
          args: ["login", "--device-auth"],
          env,
          cwd,
          interaction: "device",
        })
      } else if (advisor === "codex" && profile.authMethod === "oauth") {
        await runInteractiveLoginProcess({
          flow,
          binary,
          args: ["login"],
          env,
          cwd,
          interaction: "browser",
        })
      } else if (advisor === "claude" && profile.authMethod === "oauth") {
        await runInteractiveLoginProcess({
          flow,
          binary,
          args: ["auth", "login"],
          env,
          cwd,
          interaction: "browser",
        })
      }

      if (activeFlows.get(advisor) !== flow) return
      invalidateProfileKeychainCache()
      clearFlowTimers(flow)
      activeFlows.delete(advisor)
      lastTerminals.set(advisor, {
        profileID: profile.id,
        phase: "succeeded",
        message: verifyOnly
          ? verifiedDetail
            ? `Connection verified for ${profile.displayName}: ${verifiedDetail}`
            : `Connection verified for ${profile.displayName}.`
          : usesBrowser
            ? `Signed in to ${profile.displayName}.`
            : `Credentials verified for ${profile.displayName}.`,
      })
      log.info(`profile auth succeeded advisor=${advisor} profile=${profile.id} verifyOnly=${verifyOnly}`)
    } catch (error) {
      if (activeFlows.get(advisor) !== flow) return
      clearFlowTimers(flow)
      activeFlows.delete(advisor)
      const msg = error instanceof Error ? error.message : String(error)
      log.warn(`profile auth failed advisor=${advisor} profile=${profile.id} error=${msg}`)
      lastTerminals.set(advisor, {
        profileID: profile.id,
        phase: "failed",
        message: msg.length > 0 && msg.length < 300 ? msg : `${advisor} sign-in failed.`,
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
  const profile = await resolveAgentProfileConfig(advisor, input.profileID)
  const flow = activeFlows.get(advisor)
  if (flow && flow.profileID === profile.id) {
    stopActiveFlow(advisor, "cancelled", "Sign-in cancelled before logout.")
  }

  let binary: string | undefined
  let hostHome: string | undefined
  try {
    const resolved = resolveBinary(advisor, info)
    binary = resolved.binary
    hostHome = resolved.hostHome
  } catch {}

  const configDir = resolveProfileConfigDir(advisor, profile, hostHome)
  const env = await buildAgentProfileEnv({ advisor, profile, configDir })

  if (binary) {
    const logoutArgs = advisor === "codex" ? ["logout"] : ["auth", "logout"]
    await execFileAsync(binary, logoutArgs, { cwd, env, timeout: 10_000, windowsHide: true }).catch((err) => {
      log.debug(`cli logout advisor=${advisor} profile=${profile.id} err=${String(err)}`)
    })
  }

  if (advisor === "codex") {
    await fs.rm(path.join(configDir, "auth.json"), { force: true }).catch(() => {})
  } else {
    await fs.rm(path.join(configDir, ".credentials.json"), { force: true }).catch(() => {})
    if (process.platform === "darwin") {
      const service = claudeKeychainServiceName(configDir)
      await execFileAsync("security", ["delete-generic-password", "-s", service], {
        timeout: 3_000,
        windowsHide: true,
      }).catch(() => {})
    }
  }

  await updateAgentProfile(advisor, {
    profileID: profile.id,
    clearApiKey: true,
    clearOAuthToken: true,
  })
  invalidateProfileKeychainCache()
  lastTerminals.set(advisor, {
    profileID: profile.id,
    phase: "idle",
    message: `Signed out of ${profile.displayName}.`,
  })
  log.info(`logged out profile advisor=${advisor} profile=${profile.id}`)
  return getAgentProfilesStatus(advisor, info)
}
