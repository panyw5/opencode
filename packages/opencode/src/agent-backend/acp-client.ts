import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { Readable, Transform, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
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
import { AcpPermission } from "./acp-permission"
import type { AcpConfig } from "./schema"
import { isRecord } from "@/util/record"

const log = Log.create({ service: "agent-backend.acp" })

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
  private permissionAbort = new AbortController()
  private readonly permissionTools = new AcpPermission.ToolCalls()
  private refreshPromptDeadline?: () => void
  sessionID?: string
  model?: string
  mode?: string
  capabilities?: AgentCapabilities
  authMethods: AuthMethod[] = []
  configOptions?: Array<SessionConfigOption>
  models?: SessionModelState
  modes?: SessionModeState

  get alive() {
    return !!this.child && !this.exited && !this.failure && !this.stopping
  }

  constructor(
    private readonly options: {
      config: AcpConfig
      cwd: string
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
  ): Promise<T> {
    if (signal.aborted) throw new Error("ACP operation aborted")
    if (this.failure) throw this.failure
    const operation = new AbortController()
    this.permissionAbort = operation
    let timer: ReturnType<typeof setTimeout> | undefined
    let refresh: (() => void) | undefined
    let abort = () => {}
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          abort = () => {
            operation.abort()
            if (this.options.keepAlive) void this.cancel()
            else void this.cancel().finally(() => this.stop())
            reject(new Error("ACP operation aborted"))
          }
          signal.addEventListener("abort", abort, { once: true })
          if (timeout !== undefined && timeout > 0) {
            const arm = () => {
              if (operation.signal.aborted) return
              clearTimeout(timer)
              timer = setTimeout(() => {
                operation.abort()
                log.warn(`timeout session=${this.sessionID ?? "initializing"} kind=${timeoutKind} ms=${timeout}`)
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
        work(),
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
    const [command, ...args] = this.options.config.command
    log.info(`spawn command=${command} argc=${args.length} cwd=${this.options.cwd}`)
    const child = spawn(command, args, {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.config.env },
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
    })
    this.child = child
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
          if (this.sessionID && event.sessionId !== this.sessionID) {
            log.warn(`ignored foreign session update session=${event.sessionId}`)
            return
          }
          log.debug(`update session=${event.sessionId} type=${event.update.sessionUpdate}`)
          if (event.sessionId === this.sessionID) this.permissionTools.update(event)
          switch (event.update.sessionUpdate) {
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
          log.info(`initialized protocol=${init.protocolVersion} agent=${init.agentInfo?.name ?? "unknown"}`)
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

          const model = this.options.model ?? this.options.config.model
          if (model && !(await this.selectConfigOption("model", model))) {
            if (!this.models?.availableModels.some((item) => item.modelId === model))
              throw new Error(`ACP agent does not advertise requested model ${model}`)
            if (this.models.currentModelId !== model)
              await connection.unstable_setSessionModel({ sessionId: this.sessionID, modelId: model })
          }
          this.model = model ?? this.defaultModel()
          const mode = this.options.config.mode
          if (mode && !(await this.selectConfigOption("mode", mode))) {
            if (!this.modes?.availableModes.some((item) => item.id === mode))
              throw new Error(`ACP agent does not advertise requested mode ${mode}`)
            if (this.modes.currentModeId !== mode)
              await connection.setSessionMode({ sessionId: this.sessionID, modeId: mode })
          }
          this.mode = mode ?? this.modes?.currentModeId ?? this.mode
          log.info(`ready session=${this.sessionID} model=${this.model ?? "default"} mode=${this.mode ?? "default"}`)
        },
        signal,
        options.authMethod ? 300000 : 30000,
      )
    } catch (error) {
      await this.stop()
      if (error instanceof AcpSessionNotFound || error instanceof AcpSessionBusy) throw error
      if (error instanceof RequestError && error.code === -32000) throw new AcpAuthenticationRequired(this.authMethods)
      throw new Error(`ACP startup failed: ${String(error)}${this.stderr ? `; stderr: ${this.stderr}` : ""}`)
    }
  }

  private defaultModel() {
    const option = this.configOptions?.find((item) => item.category === "model" && item.type === "select")
    return this.models?.currentModelId ?? (typeof option?.currentValue === "string" ? option.currentValue : undefined)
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
    if (option.currentValue !== value)
      await connection.setSessionConfigOption({ sessionId: this.sessionID, configId: option.id, value })
    return true
  }

  async setModel(model: string) {
    if (await this.selectConfigOption("model", model)) {
      this.model = model
      return
    }
    const connection = this.connection
    if (!connection || !this.sessionID) throw new Error("ACP client is not ready")
    if (!this.models?.availableModels.some((item) => item.modelId === model))
      throw new Error(`ACP agent does not advertise requested model ${model}`)
    if (this.models.currentModelId !== model)
      await connection.unstable_setSessionModel({ sessionId: this.sessionID, modelId: model })
    this.models = { ...this.models, currentModelId: model }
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
    this.permissionTools.clear()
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

  /** Only SDK 0.21's remote tail; there is deliberately no historical anchor. */
  async forkSession(sourceSessionID: string, signal: AbortSignal) {
    const connection = this.connection
    if (!connection || !this.canForkSession) throw new Error("ACP agent does not advertise session/fork")
    if (!this.capabilities?.loadSession) throw new Error("ACP fork requires restart-safe session/load")
    const mcpServers =
      typeof this.options.mcpServers === "function"
        ? this.options.mcpServers(this.capabilities)
        : (this.options.mcpServers ?? [])
    const result = await this.bounded(
      () => connection.unstable_forkSession({ sessionId: sourceSessionID, cwd: this.options.cwd, mcpServers }),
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

  async cancel() {
    log.info(`cancel session=${this.sessionID ?? "initializing"}`)
    if (this.connection && this.sessionID)
      await Promise.race([
        this.connection.cancel({ sessionId: this.sessionID }).catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 250)
          timer.unref()
        }),
      ])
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
