import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { Writable, Readable } from "node:stream"
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import * as Log from "@opencode-ai/core/util/log"
import { Schema } from "effect"
import {
  ANTIGRAVITY_APP_DATA_DIR,
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_METHODS,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_TOKEN_FILES,
  antigravityAcpDir,
  antigravityAuthConfigIssue,
  antigravityAuthUsesBrowser,
  buildAntigravityEnv,
  createAntigravityProfile,
  deleteAntigravityProfile,
  forwardLoopbackCallback,
  listAntigravityProfilesPublic,
  parseAntigravityAuthorizationUrl,
  parseAntigravityCodeResponse,
  prepareAntigravityProfile,
  resolveAntigravityAuthConfig,
  updateAntigravityProfile,
  validateLoopbackCallbackUrl,
  type AntigravityAuthMethod,
  type AntigravityAuthorizationUrl,
} from "./antigravity-profile"
import { AcpAgentClient } from "./acp-client"
import type { AcpConfig } from "./schema"

const log = Log.create({ service: "agent-backend.antigravity-auth" })

const AUTH_TIMEOUT_MS = 300_000
const STARTUP_HINT_MS = 90_000
const NO_RESPONSE_HINT_MS = 30_000

export const AntigravityAuthPhase = Schema.Literals([
  "idle",
  "starting",
  "waiting",
  "verifying",
  "succeeded",
  "failed",
  "cancelled",
])
export type AntigravityAuthPhase = typeof AntigravityAuthPhase.Type

export const AntigravityAuthMethodSchema = Schema.Literals(ANTIGRAVITY_AUTH_METHODS)

export const AntigravityProfilePublicSchema = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  authMethod: AntigravityAuthMethodSchema,
  isolated: Schema.Boolean,
  hasApiKey: Schema.Boolean,
  hasToken: Schema.Boolean,
  accountEmail: Schema.optional(Schema.String),
  gcpProject: Schema.String,
  gcpLocation: Schema.String,
  createdAt: Schema.Number,
})

export const AntigravityAuthStatusSchema = Schema.Struct({
  defaultProfileID: Schema.String,
  profiles: Schema.Array(AntigravityProfilePublicSchema),
  activeProfileID: Schema.NullOr(Schema.String),
  phase: AntigravityAuthPhase,
  flowID: Schema.NullOr(Schema.String),
  interaction: Schema.NullOr(Schema.Literals(["code", "loopback"])),
  authorizationUrl: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.Number),
  message: Schema.NullOr(Schema.String),
})
export type AntigravityAuthStatus = typeof AntigravityAuthStatusSchema.Type

export const AntigravityProfileCreateSchema = Schema.Struct({
  displayName: Schema.String,
  authMethod: Schema.optional(AntigravityAuthMethodSchema),
  isolated: Schema.optional(Schema.Boolean),
  apiKey: Schema.optional(Schema.String),
  gcpProject: Schema.optional(Schema.String),
  gcpLocation: Schema.optional(Schema.String),
})

export const AntigravityProfileUpdateSchema = Schema.Struct({
  profileID: Schema.String,
  displayName: Schema.optional(Schema.String),
  authMethod: Schema.optional(AntigravityAuthMethodSchema),
  isolated: Schema.optional(Schema.Boolean),
  apiKey: Schema.optional(Schema.String),
  clearApiKey: Schema.optional(Schema.Boolean),
  gcpProject: Schema.optional(Schema.String),
  gcpLocation: Schema.optional(Schema.String),
  setDefault: Schema.optional(Schema.Boolean),
})

type ActiveFlow = {
  id: string
  profileID: string
  expiresAt: number
  phase: AntigravityAuthPhase
  interaction: "code" | "loopback" | null
  authorizationUrl: string | null
  pending: AntigravityAuthorizationUrl | undefined
  message: string | null
  submitted: boolean
  abort: AbortController
  submitCode?: (value: string) => void
  child?: ChildProcessWithoutNullStreams
  timers: ReturnType<typeof setTimeout>[]
}

let activeFlow: ActiveFlow | undefined
let lastTerminal: {
  profileID: string | null
  phase: AntigravityAuthPhase
  message: string | null
} = { profileID: null, phase: "idle", message: null }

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

function stopActiveFlow(phase: "cancelled" | "failed", message: string) {
  const flow = activeFlow
  if (!flow) return
  activeFlow = undefined
  clearFlowTimers(flow)
  flow.abort.abort()
  killProcess(flow.child)
  lastTerminal = { profileID: flow.profileID, phase, message }
}

function formatAuthError(error: unknown, usesBrowser: boolean): string {
  const text = error instanceof Error ? error.message : String(error)
  if (text.includes("SUBSCRIPTION_REQUIRED")) {
    return "Google requires an eligible Antigravity subscription for this account."
  }
  if (/access_denied|denied access|cancelled/i.test(text)) {
    return "Google sign-in was not approved. Start sign-in again."
  }
  if (error instanceof RequestError && !usesBrowser && error.code === -32602) {
    return "Antigravity rejected the configured credentials. Check your API key or GCP settings."
  }
  if (text.includes("ENOENT")) {
    return "Antigravity CLI (agy) was not found on PATH. Install agy or configure its binary path."
  }
  return text.length > 0 && text.length < 300
    ? text
    : usesBrowser
      ? "Google sign-in failed. Start sign-in again."
      : "Antigravity could not authenticate with the configured credentials."
}

function resolveBaseCommand(command?: readonly string[]): [string, ...string[]] {
  if (command && command.length > 0 && command[0]?.trim()) {
    return [command[0].trim(), ...command.slice(1)]
  }
  return ["agy", "acp"]
}

function buildSpawnCommand(
  base: [string, ...string[]],
  profileDir: string | undefined,
  extra: string[],
): [string, ...string[]] {
  const args = base.slice(1)
  if (profileDir && !args.some((a) => a === "--gemini-dir" || a.startsWith("--gemini-dir="))) {
    args.push("--gemini-dir", profileDir)
  }
  if (profileDir && !args.some((a) => a === "--app-data-dir" || a.startsWith("--app-data-dir="))) {
    args.push("--app-data-dir", ANTIGRAVITY_APP_DATA_DIR)
  }
  args.push(...extra)
  return [base[0], ...args]
}

function extractAuthUrlFromLine(line: string, kind: "code" | "loopback"): AntigravityAuthorizationUrl | undefined {
  const clean = line.replace(/\r$/, "").trim()
  if (!clean) return undefined
  if (clean.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)) {
    try {
      const decoded = JSON.parse(clean.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
      if (typeof decoded === "string") return parseAntigravityAuthorizationUrl(decoded, kind)
    } catch {
      return undefined
    }
  }
  if (clean.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)) {
    return parseAntigravityAuthorizationUrl(clean.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length).trim(), kind)
  }
  const match = clean.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>]+/)
  if (match) {
    return parseAntigravityAuthorizationUrl(match[0], kind)
  }
  return undefined
}

async function verifyAcpSession(input: {
  profileID: string
  command: [string, ...string[]]
  env: Record<string, string>
  cwd: string
  signal: AbortSignal
  authMethod?: string
}) {
  const client = new AcpAgentClient({
    config: {
      type: "acp",
      command: input.command,
      env: input.env,
    } satisfies AcpConfig,
    cwd: input.cwd,
    profileID: input.profileID,
    onEvent: () => {},
    requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  })
  try {
    await client.start(input.signal, { authMethod: input.authMethod })
    log.info(`verified antigravity ACP session profile=${input.profileID} id=${client.sessionID} model=${client.model ?? "default"}`)
  } finally {
    await client.stop()
  }
}

function runCodeLoginProcess(input: {
  flow: ActiveFlow
  command: [string, ...string[]]
  env: Record<string, string>
  cwd: string
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const { flow, command, cwd } = input
    const { DISPLAY: _d, WAYLAND_DISPLAY: _w, ...env } = input.env
    const [bin, ...args] = command
    log.info(`spawning antigravity code login profile=${flow.profileID} bin=${bin}`)
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
    })
    flow.child = child

    let stdoutBuf = ""
    let stderrBuf = ""
    let stderrTail = ""
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      flow.child = undefined
      if (err) reject(err)
      else resolve()
    }

    const onLine = (line: string) => {
      if (flow.pending) return
      const parsed = extractAuthUrlFromLine(line, "code")
      if (!parsed) return
      flow.pending = parsed
      flow.phase = "waiting"
      flow.interaction = "code"
      flow.authorizationUrl = parsed.authorizationUrl
      flow.message = "Open the Google sign-in link, then paste the code from the Antigravity page here."
      log.info(`antigravity code login URL captured profile=${flow.profileID} flow=${flow.id}`)
    }

    const pump = (chunk: Buffer, isStderr: boolean) => {
      const text = chunk.toString("utf8")
      if (isStderr) {
        stderrTail = (stderrTail + text).slice(-4000)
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

    flow.submitCode = (value: string) => {
      if (child.stdin.writable) {
        child.stdin.write(`${value}\n`)
      }
    }

    flow.abort.signal.addEventListener(
      "abort",
      () => {
        killProcess(child)
        finish(new Error("Google sign-in was cancelled."))
      },
      { once: true },
    )

    child.on("error", (err) => finish(err))
    child.on("close", (code, sig) => {
      if (stdoutBuf.trim()) onLine(stdoutBuf)
      if (stderrBuf.trim()) onLine(stderrBuf)
      if (flow.abort.signal.aborted) {
        finish(new Error("Google sign-in was cancelled."))
        return
      }
      if (code === 0) {
        finish()
        return
      }
      const detail = stderrTail.trim().split(/\r?\n/).at(-1)
      finish(new Error(detail || `Antigravity login exited with code=${code} signal=${sig}`))
    })
  })
}

function runBusinessBrowserLogin(input: {
  flow: ActiveFlow
  command: [string, ...string[]]
  env: Record<string, string>
  cwd: string
}): Promise<void> {
  return new Promise((resolve, reject) => {
    const { flow, command, env, cwd } = input
    const [bin, ...args] = command
    log.info(`spawning antigravity business login profile=${flow.profileID} bin=${bin}`)
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
    })
    flow.child = child

    let stderrBuf = ""
    let stderrTail = ""
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8")
      stderrTail = (stderrTail + text).slice(-4000)
      stderrBuf += text
      const lines = stderrBuf.split("\n")
      stderrBuf = lines.pop() ?? ""
      for (const line of lines) {
        if (flow.pending) continue
        const parsed = extractAuthUrlFromLine(line, "loopback")
        if (!parsed) continue
        flow.pending = parsed
        flow.phase = "waiting"
        flow.interaction = "loopback"
        flow.authorizationUrl = parsed.authorizationUrl
        flow.message = "Open the Google sign-in link. If signing in remotely, paste the localhost redirect URL here."
        log.info(`antigravity business loopback URL captured profile=${flow.profileID} flow=${flow.id}`)
      }
    })

    const connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async () => {},
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      }),
      ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>),
    )

    flow.abort.signal.addEventListener(
      "abort",
      () => {
        killProcess(child)
        reject(new Error("Google sign-in was cancelled."))
      },
      { once: true },
    )

    void (async () => {
      try {
        const init = await connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "opencode", version: InstallationVersion },
          clientCapabilities: {},
        })
        const authMethod = init.authMethods?.find((m) => m.id === "oauth-business")?.id ?? init.authMethods?.[0]?.id
        if (authMethod) {
          await connection.authenticate({ methodId: authMethod })
        }
        await connection.newSession({ cwd, mcpServers: [] })
        killProcess(child)
        flow.child = undefined
        resolve()
      } catch (err) {
        killProcess(child)
        flow.child = undefined
        reject(err instanceof Error ? err : new Error(stderrTail || String(err)))
      }
    })()
  })
}

export async function getAntigravityAuthStatus(): Promise<AntigravityAuthStatus> {
  const { defaultProfileID, profiles } = await listAntigravityProfilesPublic()
  if (activeFlow) {
    return {
      defaultProfileID,
      profiles,
      activeProfileID: activeFlow.profileID,
      phase: activeFlow.phase,
      flowID: activeFlow.id,
      interaction: activeFlow.interaction,
      authorizationUrl: activeFlow.authorizationUrl,
      expiresAt: activeFlow.expiresAt,
      message: activeFlow.message,
    }
  }
  return {
    defaultProfileID,
    profiles,
    activeProfileID: lastTerminal.profileID,
    phase: lastTerminal.phase,
    flowID: null,
    interaction: null,
    authorizationUrl: null,
    expiresAt: null,
    message: lastTerminal.message,
  }
}

export async function createAntigravityProfileAndStatus(input: {
  displayName: string
  authMethod?: AntigravityAuthMethod
  isolated?: boolean
  apiKey?: string
  gcpProject?: string
  gcpLocation?: string
}): Promise<AntigravityAuthStatus> {
  const created = await createAntigravityProfile(input)
  lastTerminal = { profileID: created.id, phase: "idle", message: null }
  return getAntigravityAuthStatus()
}

export async function updateAntigravityProfileAndStatus(input: {
  profileID: string
  displayName?: string
  authMethod?: AntigravityAuthMethod
  isolated?: boolean
  apiKey?: string
  clearApiKey?: boolean
  gcpProject?: string
  gcpLocation?: string
  setDefault?: boolean
}): Promise<AntigravityAuthStatus> {
  await updateAntigravityProfile(input)
  if (!activeFlow && lastTerminal.profileID === input.profileID && (lastTerminal.phase === "failed" || lastTerminal.phase === "cancelled")) {
    lastTerminal = { profileID: input.profileID, phase: "idle", message: null }
  }
  return getAntigravityAuthStatus()
}

export async function deleteAntigravityProfileAndStatus(profileID: string): Promise<AntigravityAuthStatus> {
  if (activeFlow?.profileID === profileID) {
    stopActiveFlow("cancelled", "Profile was deleted.")
  }
  await deleteAntigravityProfile(profileID)
  if (lastTerminal.profileID === profileID) {
    lastTerminal = { profileID: null, phase: "idle", message: null }
  }
  return getAntigravityAuthStatus()
}

export async function startAntigravitySignIn(input: {
  profileID?: string
  command?: readonly string[]
  cwd: string
  verifyOnly?: boolean
}): Promise<AntigravityAuthStatus> {
  const auth = await resolveAntigravityAuthConfig(input.profileID)
  const verifyOnly = Boolean(input.verifyOnly)
  if (!verifyOnly && auth.isolated) {
    const issue = antigravityAuthConfigIssue(auth)
    if (issue) {
      lastTerminal = { profileID: auth.id, phase: "failed", message: issue }
      return getAntigravityAuthStatus()
    }
  }

  if (activeFlow) {
    stopActiveFlow("cancelled", "Replaced by a new sign-in request.")
  }

  const usesBrowser = !verifyOnly && antigravityAuthUsesBrowser(auth.authMethod)
  const flow: ActiveFlow = {
    id: randomUUID(),
    profileID: auth.id,
    expiresAt: Date.now() + AUTH_TIMEOUT_MS,
    phase: verifyOnly ? "verifying" : "starting",
    interaction: null,
    authorizationUrl: null,
    pending: undefined,
    message: verifyOnly
      ? `Checking Antigravity connection for ${auth.displayName}…`
      : usesBrowser
        ? `Starting Google sign-in for ${auth.displayName}…`
        : `Verifying credentials for ${auth.displayName}…`,
    submitted: false,
    abort: new AbortController(),
    timers: [],
  }
  activeFlow = flow

  flow.timers.push(
    setTimeout(() => {
      if (activeFlow === flow && flow.phase === "starting") {
        flow.message =
          "Antigravity has not reached Google after 30 seconds. Check this machine's network connection (broken IPv6 is a common cause)."
      }
    }, NO_RESPONSE_HINT_MS),
    setTimeout(() => {
      if (activeFlow === flow && flow.phase === "starting") {
        flow.message = "Antigravity is still starting after 90 seconds. Its runtime may be unpacking or stuck."
      }
    }, STARTUP_HINT_MS),
    setTimeout(() => {
      if (activeFlow === flow) {
        stopActiveFlow("failed", "Google sign-in expired after 5 minutes. Start sign-in again.")
      }
    }, AUTH_TIMEOUT_MS),
  )

  void (async () => {
    try {
      const baseCommand = resolveBaseCommand(input.command)
      let profileDir: string | undefined
      let env: Record<string, string>
      if (auth.isolated) {
        const prepared = await prepareAntigravityProfile({ auth })
        profileDir = prepared.profileDir
        env = await buildAntigravityEnv({
          auth,
          profileDir,
          includeBrowserHelper: !verifyOnly && auth.authMethod === "oauth-business",
        })
      } else {
        env = { ...process.env } as Record<string, string>
        if (auth.authMethod === "gemini-api-key" && auth.apiKey) env.GEMINI_API_KEY = auth.apiKey
        if (auth.authMethod === "agent-platform" && auth.apiKey) env.GOOGLE_API_KEY = auth.apiKey
      }

      if (verifyOnly) {
        flow.phase = "verifying"
        flow.message = `Checking Antigravity connection for ${auth.displayName}…`
        const acpCommand = buildSpawnCommand(baseCommand, profileDir, [])
        await verifyAcpSession({ profileID: auth.id, command: acpCommand, env, cwd: input.cwd, signal: flow.abort.signal })
      } else if (auth.authMethod === "oauth-personal") {
        const loginCommand = buildSpawnCommand(baseCommand, profileDir, ["--login"])
        await runCodeLoginProcess({ flow, command: loginCommand, env, cwd: input.cwd })
        if (activeFlow !== flow) return
        flow.phase = "verifying"
        flow.authorizationUrl = null
        flow.interaction = null
        flow.message = "Checking Antigravity access and loading models…"
        const acpCommand = buildSpawnCommand(baseCommand, profileDir, [])
        await verifyAcpSession({ profileID: auth.id, command: acpCommand, env, cwd: input.cwd, signal: flow.abort.signal })
      } else if (auth.authMethod === "oauth-business") {
        const acpCommand = buildSpawnCommand(baseCommand, profileDir, [])
        await runBusinessBrowserLogin({ flow, command: acpCommand, env, cwd: input.cwd })
      } else {
        flow.phase = "verifying"
        flow.message = "Checking Antigravity access and loading models…"
        const acpCommand = buildSpawnCommand(baseCommand, profileDir, [])
        await verifyAcpSession({ profileID: auth.id, command: acpCommand, env, cwd: input.cwd, signal: flow.abort.signal })
      }

      if (activeFlow !== flow) return
      activeFlow = undefined
      clearFlowTimers(flow)
      lastTerminal = {
        profileID: auth.id,
        phase: "succeeded",
        message: verifyOnly
          ? `Verified Antigravity (${auth.displayName}) — ready to use.`
          : usesBrowser
            ? `Signed in to Antigravity (${auth.displayName}).`
            : `Connected to Antigravity (${auth.displayName}).`,
      }
      log.info(`antigravity ${verifyOnly ? "verify" : "sign-in"} succeeded profile=${auth.id} method=${auth.authMethod}`)
    } catch (error) {
      if (activeFlow !== flow) return
      activeFlow = undefined
      clearFlowTimers(flow)
      const message = formatAuthError(error, usesBrowser)
      lastTerminal = { profileID: auth.id, phase: "failed", message }
      log.warn(`antigravity ${verifyOnly ? "verify" : "sign-in"} failed profile=${auth.id} method=${auth.authMethod} error=${message}`)
    }
  })()

  return getAntigravityAuthStatus()
}

export async function respondAntigravitySignIn(input: { flowID: string; value: string }): Promise<AntigravityAuthStatus> {
  const flow = activeFlow
  if (!flow || flow.id !== input.flowID) {
    throw new Error("This sign-in flow is no longer active. Start sign-in again.")
  }
  if (Date.now() >= flow.expiresAt) {
    stopActiveFlow("failed", "Google sign-in expired. Start sign-in again.")
    throw new Error("Google sign-in expired. Start sign-in again.")
  }
  if (!flow.pending || flow.submitted) {
    throw new Error(
      flow.submitted
        ? "The sign-in response was already submitted. Waiting for Google to finish…"
        : "Wait for the Google sign-in link before submitting a response.",
    )
  }

  if (flow.interaction === "code") {
    const code = parseAntigravityCodeResponse(flow.pending, input.value)
    if (!code) {
      throw new Error("Paste the code shown on the Antigravity page, or that page's full callback URL.")
    }
    flow.submitted = true
    flow.phase = "verifying"
    flow.authorizationUrl = null
    flow.interaction = null
    flow.message = "Waiting for Google to finish sign-in…"
    flow.submitCode?.(code)
    return getAntigravityAuthStatus()
  }

  if (flow.interaction === "loopback") {
    const callback = validateLoopbackCallbackUrl(flow.pending, input.value)
    flow.submitted = true
    flow.phase = "verifying"
    flow.authorizationUrl = null
    flow.interaction = null
    flow.message = "Delivering sign-in response to Antigravity…"
    await forwardLoopbackCallback(callback)
    return getAntigravityAuthStatus()
  }

  throw new Error("Current sign-in does not accept a manual response.")
}

export async function cancelAntigravitySignIn(input?: { flowID?: string }): Promise<AntigravityAuthStatus> {
  if (activeFlow && (!input?.flowID || activeFlow.id === input.flowID)) {
    stopActiveFlow("cancelled", "Google sign-in was cancelled.")
  }
  return getAntigravityAuthStatus()
}

export async function logoutAntigravity(input: {
  profileID?: string
  command?: readonly string[]
  cwd: string
}): Promise<AntigravityAuthStatus> {
  const auth = await resolveAntigravityAuthConfig(input.profileID)
  if (activeFlow?.profileID === auth.id) {
    stopActiveFlow("cancelled", "Google sign-in was cancelled by sign-out.")
  }
  const baseCommand = resolveBaseCommand(input.command)
  let profileDir: string | undefined
  let env: Record<string, string>
  if (auth.isolated) {
    const prepared = await prepareAntigravityProfile({ auth })
    profileDir = prepared.profileDir
    env = await buildAntigravityEnv({ auth, profileDir })
  } else {
    env = { ...process.env } as Record<string, string>
  }

  const command = buildSpawnCommand(baseCommand, profileDir, [])
  const [bin, ...args] = command
  let rpcLoggedOut = false
  let child: ChildProcessWithoutNullStreams | undefined
  try {
    child = spawn(bin, args, {
      cwd: input.cwd,
      env,
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
    })
    const connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async () => {},
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      }),
      ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>),
    )
    const init = await Promise.race([
      connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "opencode", version: InstallationVersion },
        clientCapabilities: {},
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Sign-out initialize timed out")), 30_000)),
    ])
    const caps = init.agentCapabilities as { auth?: { logout?: boolean } } | undefined
    if (caps?.auth?.logout) {
      await Promise.race([
        connection.extMethod("logout", {}),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Sign-out request timed out")), 30_000)),
      ])
      rpcLoggedOut = true
    }
  } catch (error) {
    log.warn(`antigravity RPC logout fallback profile=${auth.id} error=${String(error)}`)
  } finally {
    killProcess(child)
  }

  if (auth.isolated) {
    const acpDir = antigravityAcpDir(auth.id)
    for (const tokenFile of ANTIGRAVITY_TOKEN_FILES) {
      await fs.rm(path.join(acpDir, tokenFile), { force: true }).catch(() => {})
    }
  } else if (!rpcLoggedOut) {
    lastTerminal = {
      profileID: auth.id,
      phase: "failed",
      message: "This Antigravity version does not support ACP logout in shared mode. Run `agy logout` in terminal.",
    }
    return getAntigravityAuthStatus()
  }

  lastTerminal = { profileID: auth.id, phase: "idle", message: `Signed out of ${auth.displayName}.` }
  log.info(`antigravity sign-out completed profile=${auth.id} rpc=${rpcLoggedOut} isolated=${auth.isolated}`)
  return getAntigravityAuthStatus()
}
