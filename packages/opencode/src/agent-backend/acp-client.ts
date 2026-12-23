import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { Readable, Transform, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { Global } from "@opencode-ai/core/global"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentCapabilities,
  type AuthMethod,
  type McpServer,
  type ListSessionsResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ContentBlock,
  type SessionConfigOption,
  type SessionModeState,
  type SessionModelState,
  type SessionNotification,
} from "@agentclientprotocol/sdk"
import * as Log from "@opencode-ai/core/util/log"
import { relinkAntigravitySession } from "./antigravity-stores"
import { applyAntigravityProfileToAcpConfig } from "./antigravity-profile"
import { applyManagedProfileToAcpConfig, detectManagedAcpAdvisor } from "./agent-profiles"
import { AcpPermission } from "./acp-permission"
import { modelOptions } from "./options"
import type { AcpConfig } from "./schema"
import { isRecord } from "@/util/record"

const log = Log.create({ service: "agent-backend.acp" })

const rawCounts = new Map<string, number>()

/**
 * Diagnostic: appends every ACP session update verbatim to
 * `<log dir>/acp-raw/<acp session id>.jsonl`, so streamed text can be compared with
 * what the transcript stored. Write failures are logged and never affect the stream.
 */
function recordRawUpdate(event: SessionNotification) {
  const dir = path.join(Global.Path.log, "acp-raw")
  const file = path.join(dir, `${event.sessionId}.jsonl`)
  try {
    if (!rawCounts.has(file)) {
      mkdirSync(dir, { recursive: true })
      rawCounts.set(file, 0)
      log.info(`recording raw ACP updates session=${event.sessionId} file=${file}`)
    }
    const index = rawCounts.get(file)! + 1
    rawCounts.set(file, index)
    appendFileSync(file, JSON.stringify({ index, at: new Date().toISOString(), update: event.update }) + "\n")
  } catch (error) {
    log.warn(`raw ACP record failed session=${event.sessionId} error=${String(error)}`)
  }
}

/**
 * Kiro can answer session/new before its model list loads, then send the models
 * in config_option_update. Across 30 real Kiro starts the gap was at most 471ms.
 */
const MODEL_OPTIONS_WAIT_MS = 500
/** Before a prompt, how much longer to wait for options when the requested model could not be selected at startup. */
const DEFERRED_MODEL_WAIT_MS = 5000

/**
 * Tunables shared by every client. `cancelSettleMs` bounds how long a cancelled
 * keep-alive prompt may take to answer session/prompt; past it the client is
 * retired so its late output cannot reach the next turn. Mutable for tests.
 */
export const config = { cancelSettleMs: 5000 }

/** The prompt was cancelled by the caller; the agent answered (or was retired). */
export class AcpPromptAborted extends Error {
  constructor(readonly settled: boolean) {
    super("ACP operation aborted")
    this.name = "AcpPromptAborted"
  }
}

export class AcpAuthenticationRequired extends Error {
  constructor(readonly methods: AuthMethod[]) {
    super("Authentication is required on the backend machine")
  }
}

/** session/list advertised a session that session/load refuses to open. */
export class AcpSessionNotFound extends Error {
  constructor(
    readonly sessionID: string,
    reason?: string,
  ) {
    super(reason ?? `Session not found: ${sessionID}`)
    this.name = "AcpSessionNotFound"
  }
}

/** session/load refused because another process already holds the session open (e.g. Devin's single-owner store). */
export class AcpSessionBusy extends Error {
  constructor(
    readonly sessionID: string,
    reason?: string,
    readonly reasonCode = "session_busy",
  ) {
    super(reason ?? `Session already open in another process: ${sessionID}`)
    this.name = "AcpSessionBusy"
  }
}

export function sessionBusy(error: unknown) {
  return (
    error instanceof RequestError &&
    ((isRecord(error.data) && error.data.reason === "thread_active_writer") ||
      /already open in another process|session is in use by another (?:Codex )?client/i.test(error.message))
  )
}

export class AcpAgentClient {
  private child?: ChildProcessWithoutNullStreams
  private connection?: ClientSideConnection
  private stopping?: Promise<void>
  private releasing?: Promise<void>
  private readonly ownedSessions = new Set<string>()
  private stderr = ""
  private failure?: Error
  private exited = false
  /** Set once this client must never serve another turn (cancel never settled, or timeout). */
  private retired?: string
  /** session/cancel already sent for the current prompt; reset when a new prompt starts. */
  private cancelling?: Promise<void>
  private permissionAbort = new AbortController()
  private readonly permissionTools = new AcpPermission.ToolCalls()
  private refreshPromptDeadline?: () => void
  private readonly optionListeners = new Set<() => void>()
  /** Requested model held back because the agent had not advertised any models yet. */
  private pendingModel?: string
  sessionID?: string
  model?: string
  mode?: string
  capabilities?: AgentCapabilities
  private adapter?: string
  authMethods: AuthMethod[] = []
  configOptions?: Array<SessionConfigOption>
  models?: SessionModelState
  modes?: SessionModeState

  get alive() {
    return !!this.child && !this.exited && !this.failure && !this.stopping && !this.retired
  }

  /** Permanently stops this client from serving turns and kills its process. */
  private retire(reason: string) {
    if (this.retired) return this.stop()
    this.retired = reason
    log.warn(`retire session=${this.sessionID ?? "initializing"} reason=${reason}`)
    return this.stop()
  }

  constructor(
    private readonly options: {
      config: AcpConfig
      cwd: string
      advisor?: string
      profileID?: string
      model?: string
      mcpServers?: Array<McpServer> | ((capabilities: AgentCapabilities | null | undefined) => Array<McpServer>)
      /** Keep the process alive when a single turn is aborted (session channels). */
      keepAlive?: boolean
      onEvent: (event: SessionNotification) => void
      requestPermission: (
        request: RequestPermissionRequest,
        signal: AbortSignal,
        details: RequestPermissionRequest["toolCall"],
      ) => Promise<RequestPermissionResponse>
    },
  ) {}

  private async bounded<T>(
    work: () => Promise<T>,
    signal: AbortSignal,
    timeout?: number,
    timeoutKind: "fixed" | "idle" = "fixed",
    /** On abort, keep the request owned until the agent answers it (keep-alive prompts only). */
    settle = false,
  ): Promise<T> {
    if (signal.aborted) throw new AcpPromptAborted(true)
    if (this.failure) throw this.failure
    if (this.retired) throw new Error(`ACP client retired: ${this.retired}`)
    const operation = new AbortController()
    this.permissionAbort = operation
    let timer: ReturnType<typeof setTimeout> | undefined
    let refresh: (() => void) | undefined
    let abort = () => {}
    const task = work()
    // The losing branch of the race below must not surface as unhandled.
    task.catch(() => {})
    let cancelled = false
    // Once the caller aborts, the abort branch alone decides the outcome, so a
    // cancelled prompt always rejects with AcpPromptAborted even when the agent
    // answers (stopReason "cancelled") before the settle wait observes it.
    const never = new Promise<never>(() => {})
    const owned = task.then(
      (value) => (cancelled ? never : value),
      (error) => {
        if (cancelled) return never
        throw error
      },
    )
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          abort = () => {
            if (operation.signal.aborted) return
            cancelled = true
            clearTimeout(timer)
            // Ends any pending permission prompt for this operation and makes
            // later permission requests answer "cancelled" immediately.
            operation.abort()
            if (!this.options.keepAlive) {
              void this.cancel().finally(() => this.stop())
              reject(new AcpPromptAborted(false))
              return
            }
            if (!settle) {
              void this.cancel()
              reject(new AcpPromptAborted(false))
              return
            }
            // A keep-alive connection is reused for the next turn, so wait for
            // the agent to answer this request before releasing it.
            void this.cancel()
            const limit = config.cancelSettleMs
            log.info(`cancel settle wait session=${this.sessionID ?? "initializing"} ms=${limit}`)
            const started = Date.now()
            let wait: ReturnType<typeof setTimeout> | undefined
            void Promise.race([
              task.then(
                () => true,
                () => true,
              ),
              new Promise<false>((resolve) => {
                wait = setTimeout(() => resolve(false), limit)
              }),
            ]).then(async (settled) => {
              clearTimeout(wait)
              if (settled) {
                log.info(`cancel settled session=${this.sessionID} ms=${Date.now() - started}`)
              } else {
                await this.retire(`prompt did not settle ${limit}ms after cancel`)
              }
              reject(new AcpPromptAborted(settled))
            })
          }
          signal.addEventListener("abort", abort, { once: true })
          if (timeout !== undefined && timeout > 0) {
            const arm = () => {
              if (operation.signal.aborted) return
              clearTimeout(timer)
              timer = setTimeout(() => {
                operation.abort()
                log.warn(`timeout session=${this.sessionID ?? "initializing"} kind=${timeoutKind} ms=${timeout}`)
                // The request is abandoned while the agent may still answer it;
                // retire synchronously so no queued turn picks this client up.
                this.retired ??= `timeout ${timeoutKind} ${timeout}ms`
                void this.cancel().finally(() => this.stop())
                reject(
                  new Error(
                    `ACP operation timed out after ${timeout}ms${timeoutKind === "idle" ? " without activity" : ""}`,
                  ),
                )
              }, timeout)
            }
            if (timeoutKind === "idle") this.refreshPromptDeadline = refresh = arm
            arm()
          }
        }),
        owned,
      ])
    } finally {
      if (refresh && this.refreshPromptDeadline === refresh) this.refreshPromptDeadline = undefined
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      operation.abort()
    }
  }

  async start(
    signal: AbortSignal,
    options: {
      initializeOnly?: boolean
      authMethod?: string
      resumeSessionID?: string
      /** Stop right after session/load — used by history previews that must not
         select models or fall back to session/new. */
      loadOnly?: boolean
      strictResume?: boolean
    } = {},
  ) {
    if (signal.aborted) throw new Error("ACP startup aborted")
    if (this.child) throw new Error("ACP client already started")
    const managedAdvisor = detectManagedAcpAdvisor(this.options.config, this.options.advisor)
    const resolved = managedAdvisor
      ? await applyManagedProfileToAcpConfig(this.options.config, {
          advisor: managedAdvisor,
          profileID: this.options.profileID,
        })
      : await applyAntigravityProfileToAcpConfig(this.options.config, {
          profileID: this.options.profileID,
        })
    const [command, ...args] = resolved.config.command
    log.info(
      `spawn command=${command} argc=${args.length} cwd=${this.options.cwd} isolated=${resolved.isolated} profile=${resolved.profileID ?? "none"}`,
    )
    const child = spawn(command, args, {
      cwd: this.options.cwd,
      env: resolved.isolated ? resolved.env : { ...process.env, ...resolved.config.env },
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
    })
    this.child = child
    // Updates can arrive before session/new returns the session id.
    const pendingOptions = new Map<string, SessionConfigOption[]>()
    child.on("error", (error) => {
      this.failure = new Error(`ACP process failed: ${error.message}`)
      log.warn(this.failure.message)
      child.stdout.destroy(this.failure)
    })
    child.stdin.on("error", (error) => {
      this.failure = new Error(`ACP stdin failed: ${error.message}`)
      log.warn(this.failure.message)
    })
    child.on("close", (code, signal) => {
      this.exited = true
      if (!this.stopping) this.failure = new Error(`ACP process exited code=${code} signal=${signal}: ${this.stderr}`)
      log.info(`exit pid=${child.pid} code=${code} signal=${signal} stopping=${!!this.stopping}`)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8000)
      log.debug(`stderr pid=${child.pid} text=${chunk.toString("utf8").slice(0, 1000)}`)
    })
    const decoder = new StringDecoder("utf8")
    let buffered = ""
    const frames = new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        try {
          buffered += decoder.write(chunk)
          let end: number
          while ((end = buffered.indexOf("\n")) !== -1) {
            const line = buffered.slice(0, end)
            buffered = buffered.slice(end + 1)
            if (Buffer.byteLength(line) > 16 * 1024 * 1024) throw new Error("ACP record exceeds 16 MiB")
            if (line.trim()) JSON.parse(line)
          }
          if (Buffer.byteLength(buffered) > 16 * 1024 * 1024) throw new Error("ACP record exceeds 16 MiB")
          done(null, chunk)
        } catch (error) {
          this.failure = new Error(`Invalid ACP output: ${String(error)}`)
          log.warn(this.failure.message)
          done(this.failure)
          void this.stop()
        }
      },
    })
    child.stdout.on("error", (error) => frames.destroy(error))
    const connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async (event) => {
          if (this.retired) {
            log.debug(
              `dropped update from retired client session=${event.sessionId} type=${event.update.sessionUpdate}`,
            )
            return
          }
          if (this.sessionID && event.sessionId !== this.sessionID) {
            log.warn(`ignored foreign session update session=${event.sessionId}`)
            return
          }
          log.debug(`update session=${event.sessionId} type=${event.update.sessionUpdate}`)
          recordRawUpdate(event)
          if (event.sessionId === this.sessionID) this.permissionTools.update(event)
          switch (event.update.sessionUpdate) {
            case "config_option_update":
              if (!this.sessionID) pendingOptions.set(event.sessionId, event.update.configOptions)
              else if (event.sessionId === this.sessionID) {
                this.configOptions = event.update.configOptions
                this.mode = this.configuredMode() ?? this.mode
                log.info(`config options updated session=${this.sessionID} models=${modelOptions(this).length}`)
                for (const listener of this.optionListeners) listener()
              }
              break
            case "agent_thought_chunk":
            case "agent_message_chunk":
            case "tool_call":
            case "tool_call_update":
            case "plan":
              this.refreshPromptDeadline?.()
              break
          }
          this.options.onEvent(event)
        },
        requestPermission: (request) => {
          if (request.sessionId !== this.sessionID) return Promise.resolve({ outcome: { outcome: "cancelled" } })
          if (this.retired) {
            log.info(`permission request cancelled on retired client session=${request.sessionId}`)
            return Promise.resolve({ outcome: { outcome: "cancelled" } })
          }
          this.refreshPromptDeadline?.()
          return this.options.requestPermission(
            request,
            this.permissionAbort.signal,
            this.permissionTools.details(request.toolCall),
          )
        },
      }),
      ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout.pipe(frames)) as unknown as ReadableStream<Uint8Array>,
      ),
    )
    this.connection = connection
    try {
      await this.bounded(
        async () => {
          const init = await connection.initialize({
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "opencode", version: InstallationVersion },
            // The agent owns its filesystem. Do not expose unrestricted host callbacks.
            clientCapabilities: {},
          })
          if (init.protocolVersion !== PROTOCOL_VERSION)
            throw new Error(`Unsupported ACP protocol version ${init.protocolVersion}`)
          this.capabilities = init.agentCapabilities
          this.authMethods = init.authMethods ?? []
          this.adapter = init.agentInfo ? `${init.agentInfo.name}@${init.agentInfo.version}` : undefined
          log.info(`initialized protocol=${init.protocolVersion} agent=${this.adapter ?? "unknown"}`)
          if (options.initializeOnly) return
          if (options.authMethod) {
            const method = this.authMethods.find((method) => method.id === options.authMethod)
            if (!method) throw new Error("The requested authentication method is not advertised by this adapter")
            const kind = (method as { type?: string }).type
            if (kind && kind !== "agent")
              throw new Error(
                "This authentication method requires environment credentials or an interactive terminal on the backend machine. Complete it there, then test again.",
              )
            log.info(`authenticate method=${options.authMethod}`)
            await connection.authenticate({ methodId: options.authMethod })
          }
          const mcpServers =
            typeof this.options.mcpServers === "function"
              ? this.options.mcpServers(init.agentCapabilities)
              : (this.options.mcpServers ?? [])
          const resumable = Boolean(options.resumeSessionID && init.agentCapabilities?.loadSession)
          if (options.resumeSessionID && !resumable) {
            if (options.loadOnly || options.strictResume)
              throw new Error("The agent does not support loading existing sessions")
            log.warn(`agent does not support loadSession; starting a new session requested=${options.resumeSessionID}`)
          }
          const loadSession = () =>
            connection
              .loadSession({
                sessionId: options.resumeSessionID!,
                cwd: this.options.cwd,
                mcpServers,
              })
              .catch((error) => {
                if (error instanceof RequestError && error.code === -32002)
                  throw new AcpSessionNotFound(options.resumeSessionID!, error.message)
                if (sessionBusy(error))
                  throw new AcpSessionBusy(
                    options.resumeSessionID!,
                    error.message,
                    isRecord(error.data) && typeof error.data.reason === "string" ? error.data.reason : "session_busy",
                  )
                throw error
              })
          const session = resumable
            ? await loadSession().catch(async (error) => {
                // agy's session/list aggregates every app-data store while
                // session/load only opens its own — link the conversation file
                // into the active store and retry once before giving up.
                if (!(error instanceof AcpSessionNotFound)) throw error
                if (!(await relinkAntigravitySession(this.options.config, options.resumeSessionID!))) throw error
                log.info(`relinked agent session; retrying load session=${options.resumeSessionID}`)
                return loadSession()
              })
            : await connection.newSession({ cwd: this.options.cwd, mcpServers })
          this.sessionID = resumable ? options.resumeSessionID! : (session as { sessionId: string }).sessionId
          this.ownedSessions.add(this.sessionID)
          this.configOptions = session.configOptions ?? undefined
          this.models = session.models ?? undefined
          this.modes = session.modes ?? undefined
          log.info(`session ready id=${this.sessionID} resumed=${resumable} mcp=${mcpServers.length}`)
          if (options.loadOnly) return

          const early = pendingOptions.get(this.sessionID)
          pendingOptions.clear()
          if (early && !modelOptions(this).length) this.configOptions = early
          await this.waitForModelOptions(MODEL_OPTIONS_WAIT_MS, signal)

          const model = this.options.model ?? this.options.config.model
          if (model) await this.applyModel(model, true)
          this.model = model ?? this.defaultModel()
          const mode = this.options.config.mode
          if (mode) await this.setMode(mode)
          else this.mode = this.configuredMode() ?? this.modes?.currentModeId
          log.info(`ready session=${this.sessionID} model=${this.model ?? "default"} mode=${this.mode ?? "default"}`)
        },
        signal,
        options.authMethod ? 300000 : 30000,
      )
    } catch (error) {
      await this.stop()
      if (error instanceof AcpSessionNotFound || error instanceof AcpSessionBusy) throw error
      if (error instanceof RequestError && error.code === -32000) throw new AcpAuthenticationRequired(this.authMethods)
      if (error instanceof RequestError) throw error
      throw new Error(`ACP startup failed: ${String(error)}${this.stderr ? `; stderr: ${this.stderr}` : ""}`)
    }
  }

  private defaultModel() {
    const option = this.configOptions?.find((item) => item.category === "model" && item.type === "select")
    return this.models?.currentModelId ?? (typeof option?.currentValue === "string" ? option.currentValue : undefined)
  }

  private configuredMode() {
    const mode = this.configOptions?.find(item => item.category === "mode" || item.id === "mode")
    return mode?.type === "select" ? mode.currentValue : undefined
  }

  private async selectConfigOption(category: "model" | "mode", value: string) {
    const connection = this.connection
    if (!connection || !this.sessionID) throw new Error("ACP client is not ready")
    const option = this.configOptions?.find((item) => item.category === category || item.id === category)
    if (!option || option.type !== "select") return false
    const values = option.options.flatMap((item) => ("options" in item ? item.options : [item]))
    // A coarse select (e.g. model family) can coexist with a fine-grained
    // models/modes list; fall through so the caller can try that namespace.
    if (!values.some((item) => item.value === value)) return false
    if (option.currentValue !== value) {
      const result = await connection.setSessionConfigOption({ sessionId: this.sessionID, configId: option.id, value })
      const confirmed = result.configOptions?.find(item => item.id === option.id)
      if (confirmed?.type === "select" && confirmed.currentValue !== value)
        throw new Error(`ACP agent did not accept requested ${category}`)
      this.configOptions = confirmed ? result.configOptions : this.configOptions?.map(item =>
        item.id === option.id ? { ...option, currentValue: value } : item)
    }
    return true
  }

  /** Resolves once model options are known, or after `ms`, abort, or process exit. */
  private waitForModelOptions(ms: number, signal: AbortSignal) {
    const child = this.child
    if (modelOptions(this).length || !child || !this.alive || signal.aborted) return Promise.resolve()
    log.info(`waiting for ACP model options session=${this.sessionID} ms=${ms}`)
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", done)
        child.off("close", done)
        this.optionListeners.delete(check)
        resolve()
      }
      const check = () => {
        if (modelOptions(this).length) done()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener("abort", done, { once: true })
      child.once("close", done)
      this.optionListeners.add(check)
    }).then(() => log.info(`ACP model option wait ended session=${this.sessionID} models=${modelOptions(this).length}`))
  }

  /** Selects `model`; with `defer`, holds it until the first prompt if the agent has not advertised any models yet. */
  private async applyModel(model: string, defer: boolean) {
    const connection = this.connection
    if (!connection || !this.sessionID) throw new Error("ACP client is not ready")
    this.pendingModel = undefined
    if (await this.selectConfigOption("model", model)) return
    if (this.models?.availableModels.some((item) => item.modelId === model)) {
      if (this.models.currentModelId !== model)
        await connection.unstable_setSessionModel({ sessionId: this.sessionID, modelId: model })
      this.models = { ...this.models, currentModelId: model }
      return
    }
    const advertised = modelOptions(this).length
    if (defer && !advertised) {
      this.pendingModel = model
      log.warn(`model options not advertised yet; deferring model session=${this.sessionID} model=${model}`)
      return
    }
    log.warn(`requested model not advertised session=${this.sessionID} model=${model} options=${advertised}`)
    throw new Error(`ACP agent does not advertise requested model ${model}`)
  }

  async setModel(model: string) {
    await this.applyModel(model, true)
    this.model = model
  }

  async setMode(mode: string) {
    if (await this.selectConfigOption("mode", mode)) {
      this.mode = mode
      return
    }
    const connection = this.connection
    if (!connection || !this.sessionID) throw new Error("ACP client is not ready")
    if (!this.modes?.availableModes.some((item) => item.id === mode))
      throw new Error(`ACP agent does not advertise requested mode ${mode}`)
    if (this.modes.currentModeId !== mode) await connection.setSessionMode({ sessionId: this.sessionID, modeId: mode })
    this.modes = { ...this.modes, currentModeId: mode }
    this.mode = mode
  }

  async prompt(
    content: string | ContentBlock[],
    signal: AbortSignal,
    timeout?: number,
    timeoutKind: "fixed" | "idle" = "fixed",
  ) {
    const connection = this.connection
    const sessionId = this.sessionID
    if (!connection || !sessionId) throw new Error("ACP client is not ready")
    const deferred = this.pendingModel
    if (deferred) {
      await this.waitForModelOptions(DEFERRED_MODEL_WAIT_MS, signal)
      await this.applyModel(deferred, false)
      log.info(`deferred model applied session=${sessionId} model=${deferred}`)
    }
    this.permissionTools.clear()
    this.cancelling = undefined
    const blocks: ContentBlock[] = typeof content === "string" ? [{ type: "text", text: content }] : content
    const kinds = blocks.map((block) => block.type).join("+")
    const chars = blocks.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0)
    log.info(
      `prompt session=${sessionId} blocks=${blocks.length} kinds=${kinds} chars=${chars} timeoutKind=${timeoutKind} timeoutMs=${timeout ?? "none"}`,
    )
    const result = await this.bounded(
      () =>
        connection.prompt({
          sessionId,
          prompt: blocks,
        }),
      signal,
      timeout,
      timeoutKind,
      true,
    )
      .catch((error) => {
        throw this.failure ?? error
      })
      .finally(() => this.permissionTools.clear())
    log.info(`completed session=${sessionId} reason=${result.stopReason}`)
    return result
  }

  get canListSessions() {
    return Boolean(this.capabilities?.sessionCapabilities?.list)
  }

  get canForkSession() {
    return (
      this.capabilities?.sessionCapabilities?.fork != null &&
      typeof this.connection?.unstable_forkSession === "function"
    )
  }

  supportsCut(advisor: string) {
    return (advisor === "codex" && this.adapter === "@agentclientprotocol/codex-acp@2.2.2") ||
      (advisor === "claude" && this.adapter === "@agentclientprotocol/claude-agent-acp@0.94.0")
  }

  async forkSession(sourceSessionID: string, signal: AbortSignal, cut?: string) {
    const connection = this.connection
    if (!connection || !this.canForkSession) throw new Error("ACP agent does not advertise session/fork")
    if (!this.capabilities?.loadSession) throw new Error("ACP fork requires restart-safe session/load")
    const mcpServers =
      typeof this.options.mcpServers === "function"
        ? this.options.mcpServers(this.capabilities)
        : (this.options.mcpServers ?? [])
    const result = await this.bounded(
      () => connection.unstable_forkSession({
        sessionId: sourceSessionID, cwd: this.options.cwd, mcpServers,
        ...(cut ? { _meta: { jetbrains: { air: { fork: { version: 1, messageId: cut } } } } } : {}),
      }),
      signal,
      30000,
    )
    if (result.sessionId?.trim() && result.sessionId.trim() !== sourceSessionID.trim())
      this.ownedSessions.add(result.sessionId)
    return result
  }

  async createSession(signal: AbortSignal) {
    const connection = this.connection
    if (!connection) throw new Error("ACP client is not initialized")
    if (!this.capabilities?.loadSession) throw new Error("ACP seed target requires restart-safe session/load")
    const mcpServers =
      typeof this.options.mcpServers === "function"
        ? this.options.mcpServers(this.capabilities)
        : (this.options.mcpServers ?? [])
    const result = await this.bounded(() => connection.newSession({ cwd: this.options.cwd, mcpServers }), signal, 30000)
    if (result.sessionId?.trim()) this.ownedSessions.add(result.sessionId)
    return result
  }

  /** A rejected/reused identity is not ours to close. */
  forgetSession(id: string) {
    for (const owned of this.ownedSessions) if (owned.trim() === id.trim()) this.ownedSessions.delete(owned)
  }

  /** Wait for the negotiated protocol release, not merely adapter pipe closure. */
  releaseSessions(): Promise<void> {
    if (this.releasing) return this.releasing
    if (this.capabilities?.sessionCapabilities?.close == null || !this.connection) return Promise.resolve()
    const connection = this.connection
    this.releasing = (async () => {
      for (const id of this.ownedSessions) {
        log.info(`release requested pid=${this.child?.pid} session=${id}`)
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            connection.closeSession({ sessionId: id }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("ACP session release was not acknowledged")), 5000)
            }),
          ])
          this.ownedSessions.delete(id)
          log.info(`release acknowledged pid=${this.child?.pid} session=${id}`)
        } finally {
          clearTimeout(timer)
        }
      }
    })().then(() => {
      this.releasing = undefined
    })
    return this.releasing
  }

  /** Lists the agent's own sessions. Call after start({ initializeOnly: true }); no session is required. */
  async listSessions(cwd: string, cursor?: string | null): Promise<ListSessionsResponse> {
    const connection = this.connection
    if (!connection) throw new Error("ACP client is not ready")
    return connection.listSessions({ cwd, cursor: cursor ?? null })
  }

  /** Sends session/cancel at most once per prompt; repeated calls share the first send. */
  cancel() {
    if (this.cancelling) {
      log.debug(`cancel deduplicated session=${this.sessionID ?? "initializing"}`)
      return this.cancelling
    }
    log.info(`cancel session=${this.sessionID ?? "initializing"}`)
    const connection = this.connection
    const sessionId = this.sessionID
    if (!connection || !sessionId || this.exited) return Promise.resolve()
    this.cancelling = Promise.race([
      connection.cancel({ sessionId }).catch(() => {}),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250)
        timer.unref()
      }),
    ])
    return this.cancelling
  }

  stop(): Promise<void> {
    this.permissionAbort.abort()
    if (this.stopping) return this.stopping
    const child = this.child
    if (!child || this.exited) return Promise.resolve()
    this.stopping = (async () => {
      await this.releaseSessions().catch((error) => log.warn(`release failed pid=${child.pid} error=${String(error)}`))
      if (this.exited) return
      await new Promise<void>((resolve) => {
        log.info(`stop pid=${child.pid} session=${this.sessionID ?? "initializing"}`)
        const kill = (signal: NodeJS.Signals) => {
          try {
            if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal)
            else child.kill(signal)
          } catch {}
        }
        const timer = setTimeout(() => {
          kill("SIGKILL")
        }, 1000)
        child.once("close", () => {
          clearTimeout(timer)
          resolve()
        })
        kill("SIGTERM")
      })
    })()
    return this.stopping
  }
}
