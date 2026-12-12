import { dynamicTool, type Tool as AITool, jsonSchema, type JSONSchema7 } from "ai"
import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
import { serviceUse } from "@/effect/service-use"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import {
  CallToolResultSchema,
  ListToolsResultSchema,
  ToolSchema,
  type Tool as MCPToolDef,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { Config } from "@/config/config"
import { ConfigMCP } from "../config/mcp"
import * as Log from "@opencode-ai/core/util/log"
import { NamedError } from "@opencode-ai/core/util/error"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { withTimeout } from "@/util/timeout"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { McpOAuthProvider, OAUTH_CALLBACK_PATH } from "./oauth-provider"
import { McpOAuthCallback } from "./oauth-callback"
import { McpAuth } from "./auth"
import { BusEvent } from "../bus/bus-event"
import { Bus } from "@/bus"
import open from "open"
import { Effect, Exit, Layer, Option, Context, Schema, Semaphore, Stream } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"

const log = Log.create({ service: "mcp" })
const DEFAULT_TIMEOUT = 30_000
const DRAIN_TIMEOUT = 2_000
const CLOSE_TIMEOUT = 5_000

const TolerantListToolsResultSchema = ListToolsResultSchema.extend({
  tools: ToolSchema.omit({ outputSchema: true }).array(),
})

export const Resource = Schema.Struct({
  name: Schema.String,
  uri: Schema.String,
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
  client: Schema.String,
}).annotate({ identifier: "McpResource" })
export type Resource = Schema.Schema.Type<typeof Resource>

export const ToolsChanged = BusEvent.define(
  "mcp.tools.changed",
  Schema.Struct({
    server: Schema.String,
  }),
)

export const BrowserOpenFailed = BusEvent.define(
  "mcp.browser.open.failed",
  Schema.Struct({
    mcpName: Schema.String,
    url: Schema.String,
  }),
)

export const Failed = NamedError.create("MCPFailed", {
  name: Schema.String,
})

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("MCP.NotFoundError", {
  name: Schema.String,
}) {}

type MCPClient = Client

const StatusConnected = Schema.Struct({ status: Schema.Literal("connected") }).annotate({
  identifier: "MCPStatusConnected",
})
const StatusDisabled = Schema.Struct({ status: Schema.Literal("disabled") }).annotate({
  identifier: "MCPStatusDisabled",
})
const StatusFailed = Schema.Struct({ status: Schema.Literal("failed"), error: Schema.String }).annotate({
  identifier: "MCPStatusFailed",
})
const StatusNeedsAuth = Schema.Struct({ status: Schema.Literal("needs_auth") }).annotate({
  identifier: "MCPStatusNeedsAuth",
})
const StatusNeedsClientRegistration = Schema.Struct({
  status: Schema.Literal("needs_client_registration"),
  error: Schema.String,
}).annotate({ identifier: "MCPStatusNeedsClientRegistration" })

export const Status = Schema.Union([
  StatusConnected,
  StatusDisabled,
  StatusFailed,
  StatusNeedsAuth,
  StatusNeedsClientRegistration,
]).annotate({ identifier: "MCPStatus", discriminator: "status" })
export type Status = Schema.Schema.Type<typeof Status>

type TransportWithAuth = StreamableHTTPClientTransport | SSEClientTransport

// Prompt cache types
type PromptInfo = Awaited<ReturnType<MCPClient["listPrompts"]>>["prompts"][number]
type ResourceInfo = Awaited<ReturnType<MCPClient["listResources"]>>["resources"][number]
type McpEntry = NonNullable<Config.Info["mcp"]>[string]

function isMcpConfigured(entry: McpEntry): entry is ConfigMCP.Info {
  return typeof entry === "object" && entry !== null && "type" in entry
}

const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_")

export type Tool = AITool & {
  mcp?: { server: string; name: string; codemode: boolean }
}

function remoteURL(key: string, value: string) {
  if (URL.canParse(value)) return new URL(value)
  log.warn("invalid remote mcp url", { key })
}

function credentialIdentity(config: ConfigMCP.Remote) {
  const oauth = config.oauth || undefined
  const headers = Object.entries(config.headers ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const settings = [
    oauth?.clientId,
    oauth?.clientSecret,
    oauth?.scope,
    oauth?.callbackPort,
    oauth?.redirectUri,
    headers,
  ]
  if (!settings.slice(0, -1).some((value) => value !== undefined) && !headers.length) return config.url
  // Keep the existing URL binding for default OAuth; custom credentials must
  // not be read back by a different OAuth client or header configuration.
  return `mcp:v1:${createHash("sha256")
    .update(JSON.stringify([config.url, ...settings]))
    .digest("hex")}`
}

function isOutputSchemaValidationError(error: Error) {
  return /can't resolve reference|resolves to more than one schema|outputSchema|schema.*reference|reference.*schema/i.test(
    error.message,
  )
}

function listTools(key: string, client: MCPClient, timeout: number) {
  return Effect.tryPromise({
    try: () => client.listTools(undefined, { timeout }),
    catch: (err) => (err instanceof Error ? err : new Error(String(err))),
  }).pipe(
    Effect.map((result) => result.tools),
    Effect.catch((error) => {
      if (!isOutputSchemaValidationError(error)) return Effect.fail(error)

      log.warn("failed to validate MCP tool output schemas, retrying without output schema validation", { key, error })
      return Effect.tryPromise({
        try: () =>
          client.request({ method: "tools/list" }, TolerantListToolsResultSchema, {
            timeout,
          }),
        catch: (err) => (err instanceof Error ? err : new Error(String(err))),
      }).pipe(
        Effect.map((result) =>
          result.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        ),
      )
    }),
  )
}

// Convert MCP tool definition to AI SDK Tool type
function convertMcpTool(mcpTool: MCPToolDef, live: LiveClient, timeout?: number): Tool {
  const inputSchema = mcpTool.inputSchema

  // Spread first, then override type to ensure it's always "object"
  const schema: JSONSchema7 = {
    ...(inputSchema as JSONSchema7),
    type: "object",
    properties: (inputSchema.properties ?? {}) as JSONSchema7["properties"],
    additionalProperties: false,
  }

  return dynamicTool({
    description: mcpTool.description ?? "",
    inputSchema: jsonSchema(schema),
    execute: async (args: unknown, options) =>
      live.run((client) =>
        client.callTool(
          {
            name: mcpTool.name,
            arguments: (args || {}) as Record<string, unknown>,
          },
          CallToolResultSchema,
          {
            resetTimeoutOnProgress: true,
            signal: options.abortSignal,
            timeout,
          },
        ),
      ),
  })
}

function defs(key: string, client: MCPClient, timeout?: number) {
  return listTools(key, client, timeout ?? DEFAULT_TIMEOUT).pipe(
    Effect.catch((err) => {
      log.error("failed to get tools from client", { key, error: err })
      return Effect.succeed(undefined)
    }),
  )
}

function fetchFromClient<T extends { name: string }>(
  clientName: string,
  client: Client,
  listFn: (c: Client) => Promise<T[]>,
  label: string,
) {
  return Effect.tryPromise({
    try: () => listFn(client),
    catch: (e: any) => {
      log.error(`failed to get ${label}`, { clientName, error: e.message })
      return e
    },
  }).pipe(
    Effect.map((items) => {
      const out: Record<string, T & { client: string }> = {}
      const sanitizedClient = sanitize(clientName)
      for (const item of items) {
        out[sanitizedClient + ":" + sanitize(item.name)] = { ...item, client: clientName }
      }
      return out
    }),
    Effect.orElseSucceed(() => undefined),
  )
}

interface CreateResult {
  mcpClient?: MCPClient
  status: Status
  defs?: MCPToolDef[]
}

interface AuthResult {
  authorizationUrl: string
  oauthState: string
}

// A closure belongs to exactly one client generation. Check and acquire the
// lease synchronously, before calling into the SDK.
class LiveClient {
  private retired = false
  private active = 0
  private readonly drained = Promise.withResolvers<void>()

  constructor(
    readonly client: MCPClient,
    readonly timeout?: number,
  ) {}

  async run<A>(use: (client: MCPClient) => Promise<A>): Promise<A> {
    if (this.retired) throw new Error("MCP client is no longer available; refresh the tool list")
    this.active++
    try {
      return await use(this.client)
    } finally {
      if (--this.active === 0 && this.retired) this.drained.resolve()
    }
  }

  retire() {
    this.retired = true
    if (!this.active) this.drained.resolve()
    return this.drained.promise
  }
}

interface Generation {
  active: boolean
  authLock: Semaphore.Semaphore
  pending?: { transport: StreamableHTTPClientTransport; config: ConfigMCP.Remote; state: string; flow: Generation }
}

const staleConnection = { status: "failed", error: "MCP configuration changed during connection" } satisfies Status

// --- Effect Service ---

interface State {
  status: Record<string, Status>
  clients: Record<string, LiveClient>
  defs: Record<string, MCPToolDef[]>
  codemode: Map<string, boolean>
  config: Map<string, ConfigMCP.Info>
  generations: Map<string, Generation>
  lock: Semaphore.Semaphore
  bridge: EffectBridge.Shape
  disposed: boolean
}

export interface Interface {
  readonly reconcile: () => Effect.Effect<void>
  readonly status: () => Effect.Effect<Record<string, Status>>
  readonly clients: () => Effect.Effect<Record<string, MCPClient>>
  readonly tools: () => Effect.Effect<Record<string, Tool>>
  readonly prompts: () => Effect.Effect<Record<string, PromptInfo & { client: string }>>
  readonly resources: () => Effect.Effect<Record<string, ResourceInfo & { client: string }>>
  readonly add: (name: string, mcp: ConfigMCP.Info) => Effect.Effect<{ status: Record<string, Status> | Status }>
  readonly connect: (name: string) => Effect.Effect<void, NotFoundError>
  readonly disconnect: (name: string) => Effect.Effect<void, NotFoundError>
  readonly getPrompt: (
    clientName: string,
    name: string,
    args?: Record<string, string>,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["getPrompt"]>> | undefined>
  readonly readResource: (
    clientName: string,
    resourceUri: string,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["readResource"]>> | undefined>
  readonly startAuth: (
    mcpName: string,
  ) => Effect.Effect<{ authorizationUrl: string; oauthState: string }, NotFoundError>
  readonly authenticate: (mcpName: string) => Effect.Effect<Status, NotFoundError>
  readonly finishAuth: (mcpName: string, authorizationCode: string) => Effect.Effect<Status, NotFoundError>
  readonly removeAuth: (mcpName: string) => Effect.Effect<void>
  readonly supportsOAuth: (mcpName: string) => Effect.Effect<boolean, NotFoundError>
  readonly hasStoredTokens: (mcpName: string) => Effect.Effect<boolean>
  readonly getAuthStatus: (mcpName: string) => Effect.Effect<AuthStatus>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MCP") {}

export const use = serviceUse(Service)
export const reconcile = use.reconcile

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const auth = yield* McpAuth.Service
    const bus = yield* Bus.Service

    type Transport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport

    /**
     * Connect a client via the given transport with resource safety:
     * on failure the transport is closed; on success the caller owns it.
     */
    const connectTransport = (transport: Transport, timeout: number) =>
      Effect.acquireUseRelease(
        Effect.succeed(transport),
        (t) =>
          Effect.tryPromise({
            try: () => {
              const client = new Client({ name: "opencode", version: InstallationVersion })
              return withTimeout(client.connect(t), timeout).then(() => client)
            },
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }),
        (t, exit) => (Exit.isFailure(exit) ? closeTransport(t) : Effect.void),
      )

    const DISABLED_RESULT: CreateResult = { status: { status: "disabled" } }

    function providerOptions(generation: Generation, config: ConfigMCP.Remote, state?: string) {
      return {
        state,
        credentialIdentity: credentialIdentity(config),
        run: <A>(effect: Effect.Effect<A>) =>
          Effect.runPromise(
            generation.authLock.withPermit(
              Effect.suspend(() => {
                if (!generation.active) return Effect.die(new Error("MCP OAuth flow is no longer active"))
                return effect
              }),
            ),
          ),
      }
    }

    const connectRemote = Effect.fn("MCP.connectRemote")(function* (
      key: string,
      mcp: ConfigMCP.Info & { type: "remote" },
      generation: Generation,
    ) {
      const oauthDisabled = mcp.oauth === false
      const oauthConfig = typeof mcp.oauth === "object" ? mcp.oauth : undefined
      const url = remoteURL(key, mcp.url)
      if (!url) {
        return {
          client: undefined as MCPClient | undefined,
          status: { status: "failed" as const, error: `Invalid MCP URL for "${key}"` },
        }
      }
      let authProvider: McpOAuthProvider | undefined

      if (!oauthDisabled) {
        authProvider = new McpOAuthProvider(
          key,
          mcp.url,
          {
            clientId: oauthConfig?.clientId,
            clientSecret: oauthConfig?.clientSecret,
            scope: oauthConfig?.scope,
            callbackPort: oauthConfig?.callbackPort,
            redirectUri: oauthConfig?.redirectUri,
          },
          {
            onRedirect: async (url) => {
              log.info("oauth redirect requested", { key, url: url.toString() })
            },
          },
          auth,
          providerOptions(generation, mcp),
        )
      }

      const transports: Array<{ name: string; transport: TransportWithAuth }> = [
        {
          name: "StreamableHTTP",
          transport: new StreamableHTTPClientTransport(url, {
            authProvider,
            requestInit: mcp.headers ? { headers: mcp.headers } : undefined,
          }),
        },
        {
          name: "SSE",
          transport: new SSEClientTransport(url, {
            authProvider,
            requestInit: mcp.headers ? { headers: mcp.headers } : undefined,
          }),
        },
      ]

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      let lastStatus: Status | undefined

      for (const { name, transport } of transports) {
        const result = yield* connectTransport(transport, connectTimeout).pipe(
          Effect.map((client) => ({ client, transportName: name })),
          Effect.catch((error) => {
            const lastError = error instanceof Error ? error : new Error(String(error))
            const isAuthError =
              error instanceof UnauthorizedError || (authProvider && lastError.message.includes("OAuth"))

            if (isAuthError) {
              log.info("mcp server requires authentication", { key, transport: name })

              if (lastError.message.includes("registration") || lastError.message.includes("client_id")) {
                lastStatus = {
                  status: "needs_client_registration" as const,
                  error: "Server does not support dynamic client registration. Please provide clientId in config.",
                }
                return Effect.void
              } else {
                lastStatus = { status: "needs_auth" as const }
                return Effect.void
              }
            }

            log.debug("transport connection failed", {
              key,
              transport: name,
              url: mcp.url,
              error: lastError.message,
            })
            lastStatus = { status: "failed" as const, error: lastError.message }
            return Effect.succeed(undefined)
          }),
        )
        if (result) {
          log.info("connected", { key, transport: result.transportName })
          return { client: result.client as MCPClient | undefined, status: { status: "connected" } as Status }
        }
        // If this was an auth error, stop trying other transports
        if (lastStatus?.status === "needs_auth" || lastStatus?.status === "needs_client_registration") break
      }

      return {
        client: undefined as MCPClient | undefined,
        status: (lastStatus ?? { status: "failed", error: "Unknown error" }) as Status,
      }
    })

    const connectLocal = Effect.fn("MCP.connectLocal")(function* (
      key: string,
      mcp: ConfigMCP.Info & { type: "local" },
    ) {
      const [cmd, ...args] = mcp.command
      const cwd = yield* InstanceState.directory
      const transport = new StdioClientTransport({
        stderr: "pipe",
        command: cmd,
        args,
        cwd,
        env: {
          ...process.env,
          ...(cmd === "opencode" ? { BUN_BE_BUN: "1" } : {}),
          ...mcp.environment,
        },
      })
      transport.stderr?.on("data", (chunk: Buffer) => {
        log.info(`mcp stderr: ${chunk.toString()}`, { key })
      })

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      return yield* connectTransport(transport, connectTimeout).pipe(
        Effect.map((client): { client: MCPClient | undefined; status: Status } => ({
          client,
          status: { status: "connected" },
        })),
        Effect.catch((error): Effect.Effect<{ client: MCPClient | undefined; status: Status }> => {
          const msg = error instanceof Error ? error.message : String(error)
          log.error("local mcp startup failed", { key, command: mcp.command, cwd, error: msg })
          return Effect.succeed({ client: undefined, status: { status: "failed", error: msg } })
        }),
      )
    })

    const create = Effect.fn("MCP.create")(function* (key: string, mcp: ConfigMCP.Info, generation: Generation) {
      if (mcp.enabled === false) {
        log.info("mcp server disabled", { key })
        return DISABLED_RESULT
      }

      log.info("found", { key, type: mcp.type })

      const { client: mcpClient, status } =
        mcp.type === "remote" ? yield* connectRemote(key, mcp, generation) : yield* connectLocal(key, mcp)

      if (!mcpClient) {
        return { status } satisfies CreateResult
      }

      const listed = yield* defs(key, mcpClient, mcp.timeout)
      if (!listed) {
        yield* close(mcpClient)
        return { status: { status: "failed", error: "Failed to get tools" } } satisfies CreateResult
      }

      log.info("create() successfully created client", { key, toolCount: listed.length })
      return { mcpClient, status, defs: listed } satisfies CreateResult
    })
    const cfgSvc = yield* Config.Service

    const descendants = Effect.fnUntraced(
      function* (pid: number) {
        if (process.platform === "win32") return [] as number[]
        const pids: number[] = []
        const queue = [pid]
        while (queue.length > 0) {
          const current = queue.shift()!
          const handle = yield* spawner.spawn(ChildProcess.make("pgrep", ["-P", String(current)], { stdin: "ignore" }))
          const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          yield* handle.exitCode
          for (const tok of text.split("\n")) {
            const cpid = parseInt(tok, 10)
            if (!isNaN(cpid) && !pids.includes(cpid)) {
              pids.push(cpid)
              queue.push(cpid)
            }
          }
        }
        return pids
      },
      Effect.scoped,
      Effect.catch(() => Effect.succeed([] as number[])),
    )

    function watch(s: State, name: string, live: LiveClient) {
      live.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        log.info("tools list changed notification received", { server: name })
        if (s.clients[name] !== live) return

        const listed = await s.bridge.promise(defs(name, live.client, live.timeout))
        if (!listed) return
        if (s.clients[name] !== live) return

        s.defs[name] = listed
        await s.bridge.promise(bus.publish(ToolsChanged, { server: name }).pipe(Effect.ignore))
      })
    }

    const close = Effect.fnUntraced(function* (client: MCPClient) {
      const pid = client.transport instanceof StdioClientTransport ? client.transport.pid : null
      if (typeof pid === "number") {
        const pids = yield* descendants(pid).pipe(
          Effect.interruptible,
          Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed([]) }),
        )
        for (const dpid of pids) {
          try {
            process.kill(dpid, "SIGTERM")
          } catch {}
        }
      }
      yield* closeTransport(client)
    })

    function closeTransport(transport: { close(): Promise<void> }) {
      return Effect.tryPromise(() => withTimeout(transport.close(), CLOSE_TIMEOUT)).pipe(Effect.ignore)
    }

    function dropPending(generation: Generation) {
      const pending = generation.pending
      delete generation.pending
      if (!pending) return Effect.void
      McpOAuthCallback.cancelPending(pending.state)
      pending.flow.active = false
      return Effect.gen(function* () {
        yield* pending.flow.authLock.withPermit(Effect.void)
        yield* closeTransport(pending.transport)
      })
    }

    // Detach synchronously. Cleanup can then wait without admitting any more calls.
    function retire(s: State, name: string) {
      const live = s.clients[name]
      const generation = s.generations.get(name)
      delete s.clients[name]
      delete s.defs[name]
      delete s.status[name]
      s.codemode.delete(name)
      s.generations.delete(name)
      if (generation) generation.active = false
      const drained = live?.retire()
      const closeLive = Effect.gen(function* () {
        if (live && drained) {
          yield* Effect.tryPromise(() => withTimeout(drained, DRAIN_TIMEOUT)).pipe(Effect.ignore)
          yield* close(live.client)
        }
      })
      const pending = generation ? dropPending(generation) : Effect.void
      const closeAuth = generation ? generation.authLock.withPermit(Effect.void).pipe(Effect.andThen(pending)) : pending
      return Effect.all([closeLive, closeAuth], { concurrency: "unbounded", discard: true })
    }

    function begin(s: State, name: string) {
      const generation: Generation = { active: true, authLock: Semaphore.makeUnsafe(1) }
      s.generations.set(name, generation)
      return generation
    }

    function currentConfig(mcp: McpEntry | undefined) {
      return mcp && isMcpConfigured(mcp) ? mcp : undefined
    }

    const install = Effect.fnUntraced(function* (
      s: State,
      name: string,
      mcp: ConfigMCP.Info,
      expected: ConfigMCP.Info | undefined,
    ) {
      if (s.disposed || !isDeepStrictEqual(expected, yield* getMcpConfig(name))) return staleConnection
      const generation = begin(s, name)
      const result = yield* create(name, mcp, generation)
      return yield* publish(s, name, mcp, expected, result)
    })

    const publish = Effect.fnUntraced(function* (
      s: State,
      name: string,
      mcp: ConfigMCP.Info,
      expected: ConfigMCP.Info | undefined,
      result: CreateResult,
    ) {
      const cleanup = Effect.suspend(() =>
        Effect.all([retire(s, name), result.mcpClient ? close(result.mcpClient) : Effect.void], {
          concurrency: "unbounded",
          discard: true,
        }),
      )
      const current = yield* getMcpConfig(name).pipe(Effect.onError(() => cleanup))
      if (s.disposed || !isDeepStrictEqual(expected, current)) {
        log.info("discarding superseded MCP connection", { name })
        yield* cleanup
        return staleConnection
      }
      s.status[name] = result.status
      s.codemode.set(name, mcp.codemode !== false)
      if (result.mcpClient && result.defs) {
        const live = new LiveClient(result.mcpClient, mcp.timeout)
        s.clients[name] = live
        s.defs[name] = result.defs
        watch(s, name, live)
      }
      return result.status
    })

    const applyConfig = Effect.fnUntraced(function* (s: State, notify: boolean) {
      // Validate again on publication. A newer config can be loaded while MCP
      // is connecting, even though MCP mutations themselves are serialized.
      while (!s.disposed) {
        const cfg = yield* cfgSvc.get()
        const next = new Map(
          Object.entries(cfg.mcp ?? {}).filter((entry): entry is [string, ConfigMCP.Info] => isMcpConfigured(entry[1])),
        )
        const changed = [...new Set([...s.config.keys(), ...next.keys()])].filter(
          (name) => !isDeepStrictEqual(s.config.get(name), next.get(name)),
        )
        if (!changed.length) return
        // Stop routing to all changed servers before the first asynchronous cleanup.
        const retired = changed.map((name) => retire(s, name))
        log.info("reconciling MCP servers", { servers: changed })
        yield* Effect.forEach(
          changed,
          (name, i) =>
            Effect.gen(function* () {
              s.config.delete(name)
              yield* retired[i]
              const mcp = next.get(name)
              if (mcp && !s.disposed) {
                const snapshot = structuredClone(mcp)
                if ((yield* install(s, name, snapshot, snapshot)) !== staleConnection) s.config.set(name, snapshot)
              }
              if (notify && !s.disposed) yield* bus.publish(ToolsChanged, { server: name }).pipe(Effect.ignore)
            }),
          { concurrency: "unbounded", discard: true },
        )
      }
    })

    const state = yield* InstanceState.make<State>(
      Effect.fn("MCP.state")(function* () {
        const s: State = {
          status: Object.create(null),
          clients: Object.create(null),
          defs: Object.create(null),
          codemode: new Map(),
          config: new Map(),
          generations: new Map(),
          lock: yield* Semaphore.make(1),
          bridge: yield* EffectBridge.make(),
          disposed: false,
        }
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            s.disposed = true
            return s.lock.withPermit(
              Effect.suspend(() =>
                Effect.forEach(
                  [...s.generations.keys()].map((name) => retire(s, name)),
                  (cleanup) => cleanup,
                  { concurrency: "unbounded", discard: true },
                ),
              ),
            )
          }),
        )
        yield* s.lock.withPermit(Effect.uninterruptible(applyConfig(s, false)))
        return s
      }),
    )

    function mutate<A, E>(f: (s: State) => Effect.Effect<A, E>) {
      return InstanceState.useEffect(state, (s) =>
        s.lock.withPermit(
          Effect.uninterruptible(
            Effect.suspend(() => {
              if (s.disposed) return Effect.die(new Error("MCP instance disposed"))
              return f(s)
            }),
          ),
        ),
      )
    }

    const reconcile = Effect.fn("MCP.reconcile")(() => mutate((s) => applyConfig(s, true)))

    // Global edits invalidate effective configuration without creating or
    // restarting projects. Reconcile at the next use of each loaded project.
    const currentState = Effect.fnUntraced(function* () {
      const s = yield* InstanceState.get(state)
      const cfg = yield* cfgSvc.get()
      const desired = new Map(Object.entries(cfg.mcp ?? {}).filter(([, entry]) => isMcpConfigured(entry)))
      if (!isDeepStrictEqual(s.config, desired)) yield* reconcile()
      return s
    })

    const status = Effect.fn("MCP.status")(function* () {
      const s = yield* currentState()

      const cfg = yield* cfgSvc.get()
      const config = cfg.mcp ?? {}
      return Object.fromEntries<Status>(
        Object.entries(config).flatMap(([name, mcp]) =>
          isMcpConfigured(mcp) ? [[name, s.status[name] ?? { status: "disabled" }]] : [],
        ),
      )
    })

    const clients = Effect.fn("MCP.clients")(function* () {
      const s = yield* InstanceState.get(state)
      return Object.fromEntries(Object.entries(s.clients).map(([name, live]) => [name, live.client]))
    })

    const add = Effect.fn("MCP.add")((name: string, mcp: ConfigMCP.Info) =>
      mutate((s) =>
        Effect.gen(function* () {
          const expected = structuredClone(yield* getMcpConfig(name))
          yield* retire(s, name)
          const status = yield* install(s, name, mcp, expected)
          return { status: { ...s.status, [name]: status } }
        }),
      ),
    )

    const connect = Effect.fn("MCP.connect")((name: string) =>
      mutate((s) =>
        Effect.gen(function* () {
          const mcp = structuredClone(yield* requireMcpConfig(name))
          yield* retire(s, name)
          yield* install(s, name, { ...mcp, enabled: true }, mcp)
        }),
      ),
    )

    const disconnect = Effect.fn("MCP.disconnect")((name: string) =>
      mutate((s) =>
        Effect.gen(function* () {
          yield* requireMcpConfig(name)
          yield* retire(s, name)
          s.status[name] = { status: "disabled" }
        }),
      ),
    )

    const tools = Effect.fn("MCP.tools")(function* () {
      const result: Record<string, Tool> = {}
      const s = yield* currentState()

      const cfg = yield* cfgSvc.get()
      const config = cfg.mcp ?? {}
      const defaultTimeout = cfg.experimental?.mcp_timeout

      const connectedClients = Object.entries(s.clients).filter(
        ([clientName]) => s.status[clientName]?.status === "connected",
      )

      yield* Effect.forEach(
        connectedClients,
        ([clientName, live]) =>
          Effect.gen(function* () {
            if (s.clients[clientName] !== live) return
            const mcpConfig = config[clientName]
            const entry = mcpConfig && isMcpConfigured(mcpConfig) ? mcpConfig : undefined

            const listed = s.defs[clientName]
            if (!listed) {
              log.warn("missing cached tools for connected server", { clientName })
              return
            }

            const timeout = live.timeout ?? defaultTimeout
            for (const mcpTool of listed) {
              result[sanitize(clientName) + "_" + sanitize(mcpTool.name)] = {
                ...convertMcpTool(mcpTool, live, timeout),
                mcp: {
                  server: clientName,
                  name: mcpTool.name,
                  codemode: s.codemode.get(clientName) ?? entry?.codemode !== false,
                },
              }
            }
          }),
        { concurrency: "unbounded" },
      )
      return result
    })

    function collectFromConnected<T extends { name: string }>(
      s: State,
      listFn: (c: Client) => Promise<T[]>,
      label: string,
    ) {
      return Effect.forEach(
        Object.entries(s.clients).filter(([name]) => s.status[name]?.status === "connected"),
        ([clientName, live]) =>
          fetchFromClient(clientName, live.client, () => live.run(listFn), label).pipe(
            Effect.map((items) => Object.entries(items ?? {})),
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((results) => Object.fromEntries<T & { client: string }>(results.flat())))
    }

    const prompts = Effect.fn("MCP.prompts")(function* () {
      const s = yield* InstanceState.get(state)
      return yield* collectFromConnected(s, (c) => c.listPrompts().then((r) => r.prompts), "prompts")
    })

    const resources = Effect.fn("MCP.resources")(function* () {
      const s = yield* InstanceState.get(state)
      return yield* collectFromConnected(s, (c) => c.listResources().then((r) => r.resources), "resources")
    })

    const withClient = Effect.fnUntraced(function* <A>(
      clientName: string,
      fn: (client: MCPClient) => Promise<A>,
      label: string,
      meta?: Record<string, unknown>,
    ) {
      const s = yield* InstanceState.get(state)
      const live = s.clients[clientName]
      if (!live) {
        log.warn(`client not found for ${label}`, { clientName })
        return undefined
      }
      return yield* Effect.tryPromise({
        try: () => live.run(fn),
        catch: (e: any) => {
          log.error(`failed to ${label}`, { clientName, ...meta, error: e?.message })
          return e
        },
      }).pipe(Effect.orElseSucceed(() => undefined))
    })

    const getPrompt = Effect.fn("MCP.getPrompt")(function* (
      clientName: string,
      name: string,
      args?: Record<string, string>,
    ) {
      return yield* withClient(clientName, (client) => client.getPrompt({ name, arguments: args }), "getPrompt", {
        promptName: name,
      })
    })

    const readResource = Effect.fn("MCP.readResource")(function* (clientName: string, resourceUri: string) {
      return yield* withClient(clientName, (client) => client.readResource({ uri: resourceUri }), "readResource", {
        resourceUri,
      })
    })

    const getMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const cfg = yield* cfgSvc.get()
      return currentConfig(cfg.mcp?.[mcpName])
    })

    const requireMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const mcpConfig = yield* getMcpConfig(mcpName)
      if (!mcpConfig) return yield* new NotFoundError({ name: mcpName })
      return mcpConfig
    })

    const prepareAuth = Effect.fn("MCP.prepareAuth")(function* (s: State, mcpName: string, wait: boolean) {
      const mcpConfig = structuredClone(yield* requireMcpConfig(mcpName))
      if (mcpConfig.type !== "remote") throw new Error(`MCP server ${mcpName} is not a remote server`)
      if (mcpConfig.oauth === false) throw new Error(`MCP server ${mcpName} has OAuth explicitly disabled`)
      const url = remoteURL(mcpName, mcpConfig.url)
      if (!url) throw new Error(`Invalid MCP URL for "${mcpName}"`)

      // OAuth config is optional - if not provided, we'll use auto-discovery
      const oauthConfig = typeof mcpConfig.oauth === "object" ? mcpConfig.oauth : undefined

      // Resolve effective redirect URI: explicit redirectUri > callbackPort shorthand > default
      const effectiveRedirectUri =
        oauthConfig?.redirectUri ??
        (oauthConfig?.callbackPort ? `http://127.0.0.1:${oauthConfig.callbackPort}${OAUTH_CALLBACK_PATH}` : undefined)

      // Start the callback server with custom redirectUri if configured
      yield* Effect.promise(() => McpOAuthCallback.ensureRunning(effectiveRedirectUri))

      const oauthState = Array.from(crypto.getRandomValues(new Uint8Array(32)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
      const generation = s.generations.get(mcpName) ?? begin(s, mcpName)
      yield* dropPending(generation)
      // The browser flow is separate from an already connected client's provider.
      const flow: Generation = { active: true, authLock: Semaphore.makeUnsafe(1) }
      let capturedUrl: URL | undefined
      const authProvider = new McpOAuthProvider(
        mcpName,
        mcpConfig.url,
        {
          clientId: oauthConfig?.clientId,
          clientSecret: oauthConfig?.clientSecret,
          scope: oauthConfig?.scope,
          redirectUri: effectiveRedirectUri,
        },
        {
          onRedirect: async (url) => {
            capturedUrl = url
          },
        },
        auth,
        providerOptions(flow, mcpConfig, oauthState),
      )

      const transport = new StreamableHTTPClientTransport(url, {
        authProvider,
        requestInit: mcpConfig.headers ? { headers: mcpConfig.headers } : undefined,
      })

      const result = yield* connectTransport(transport, mcpConfig.timeout ?? DEFAULT_TIMEOUT).pipe(Effect.result)
      const latest = yield* getMcpConfig(mcpName)
      if (s.disposed || !isDeepStrictEqual(latest, mcpConfig)) {
        flow.active = false
        yield* flow.authLock.withPermit(Effect.void)
        if (result._tag === "Success") yield* close(result.success)
        return { authorizationUrl: "", oauthState, status: staleConnection } as const
      }
      if (result._tag === "Failure") {
        if (result.failure instanceof UnauthorizedError && capturedUrl) {
          generation.pending = { transport, config: mcpConfig, state: oauthState, flow }
          const callback = wait ? McpOAuthCallback.waitForCallback(oauthState) : undefined
          // Cancellation can happen while the browser opener is still running.
          void callback?.catch(() => {})
          return { authorizationUrl: capturedUrl.toString(), oauthState, callback }
        }
        flow.active = false
        yield* flow.authLock.withPermit(Effect.void)
        return yield* Effect.die(result.failure)
      }

      if (!wait) {
        flow.active = false
        yield* flow.authLock.withPermit(Effect.void)
        yield* close(result.success)
        return { authorizationUrl: "", oauthState }
      }
      const listed = yield* defs(mcpName, result.success, mcpConfig.timeout)
      if (!listed) {
        flow.active = false
        yield* flow.authLock.withPermit(Effect.void)
        yield* close(result.success)
        return {
          authorizationUrl: "",
          oauthState,
          status: { status: "failed", error: "Failed to get tools" } satisfies Status,
        }
      }
      yield* retire(s, mcpName)
      s.generations.set(mcpName, flow)
      const status = yield* publish(s, mcpName, mcpConfig, mcpConfig, {
        status: { status: "connected" },
        mcpClient: result.success,
        defs: listed,
      })
      return { authorizationUrl: "", oauthState, status }
    })

    const startAuth = Effect.fn("MCP.startAuth")(function* (mcpName: string) {
      const { authorizationUrl, oauthState } = yield* mutate((s) => prepareAuth(s, mcpName, false))
      return { authorizationUrl, oauthState } satisfies AuthResult
    })

    const authenticate = Effect.fn("MCP.authenticate")(function* (mcpName: string) {
      const result = yield* mutate((s) => prepareAuth(s, mcpName, true))
      if ("status" in result && result.status) return result.status
      if (!("callback" in result) || !result.callback)
        return { status: "failed", error: "No OAuth callback" } satisfies Status

      log.info("opening browser for oauth", { mcpName, url: result.authorizationUrl, state: result.oauthState })

      const callbackPromise = result.callback

      yield* Effect.tryPromise(() => open(result.authorizationUrl)).pipe(
        Effect.flatMap((subprocess) =>
          Effect.callback<void, Error>((resume) => {
            const timer = setTimeout(() => resume(Effect.void), 500)
            subprocess.on("error", (err) => {
              clearTimeout(timer)
              resume(Effect.fail(err))
            })
            subprocess.on("exit", (code) => {
              if (code !== null && code !== 0) {
                clearTimeout(timer)
                resume(Effect.fail(new Error(`Browser open failed with exit code ${code}`)))
              }
            })
          }),
        ),
        Effect.catch(() => {
          log.warn("failed to open browser, user must open URL manually", { mcpName })
          return bus.publish(BrowserOpenFailed, { mcpName, url: result.authorizationUrl }).pipe(Effect.ignore)
        }),
      )

      const code = yield* Effect.tryPromise(() => callbackPromise).pipe(Effect.option)
      if (Option.isNone(code))
        return { status: "failed", error: "OAuth callback cancelled or expired" } satisfies Status
      return yield* finishAuth(mcpName, code.value, result.oauthState)
    })

    const finishAuth = Effect.fn("MCP.finishAuth")((mcpName: string, authorizationCode: string, oauthState?: string) =>
      mutate((s) =>
        Effect.gen(function* () {
          const mcpConfig = yield* requireMcpConfig(mcpName)
          const generation = s.generations.get(mcpName)
          const pending = generation?.pending
          if (!generation || !pending || (oauthState && pending.state !== oauthState)) {
            return { status: "failed", error: "No matching pending OAuth flow" } satisfies Status
          }
          if (!isDeepStrictEqual(mcpConfig, pending.config)) {
            yield* dropPending(generation)
            return staleConnection
          }

          const result = yield* Effect.tryPromise({
            try: () =>
              withTimeout(pending.transport.finishAuth(authorizationCode), pending.config.timeout ?? DEFAULT_TIMEOUT),
            catch: (error) => {
              log.error("failed to finish oauth", { mcpName, error })
              return error
            },
          }).pipe(Effect.option)
          yield* dropPending(generation)

          if (Option.isNone(result)) {
            return { status: "failed", error: "OAuth completion failed" } as Status
          }

          const latest = yield* getMcpConfig(mcpName)
          if (s.disposed || !isDeepStrictEqual(latest, pending.config)) return staleConnection
          yield* retire(s, mcpName)
          return yield* install(s, mcpName, { ...pending.config, enabled: true }, pending.config)
        }),
      ),
    )

    const removeAuth = Effect.fn("MCP.removeAuth")((mcpName: string) =>
      mutate((s) =>
        Effect.gen(function* () {
          const configured = yield* getMcpConfig(mcpName)
          const hadStatus = Object.hasOwn(s.status, mcpName)
          yield* retire(s, mcpName)
          if (hadStatus) s.status[mcpName] = configured ? { status: "disabled" } : { status: "needs_auth" }
          yield* auth.remove(mcpName)
          log.info("removed oauth credentials", { mcpName })
        }),
      ),
    )

    const supportsOAuth = Effect.fn("MCP.supportsOAuth")(function* (mcpName: string) {
      const mcpConfig = yield* requireMcpConfig(mcpName)
      return mcpConfig.type === "remote" && mcpConfig.oauth !== false
    })

    const currentAuth = Effect.fnUntraced(function* (name: string) {
      const config = yield* getMcpConfig(name)
      if (config?.type !== "remote" || config.oauth === false) return undefined
      return yield* auth.getForUrl(name, credentialIdentity(config))
    })

    const hasStoredTokens = Effect.fn("MCP.hasStoredTokens")(function* (mcpName: string) {
      const entry = yield* currentAuth(mcpName)
      return !!entry?.tokens
    })

    const getAuthStatus = Effect.fn("MCP.getAuthStatus")(function* (mcpName: string) {
      const entry = yield* currentAuth(mcpName)
      if (!entry?.tokens) return "not_authenticated" as AuthStatus
      const expired = entry.tokens.expiresAt !== undefined && entry.tokens.expiresAt < Date.now() / 1000
      return (expired ? "expired" : "authenticated") as AuthStatus
    })

    return Service.of({
      reconcile,
      status,
      clients,
      tools,
      prompts,
      resources,
      add,
      connect,
      disconnect,
      getPrompt,
      readResource,
      startAuth,
      authenticate,
      finishAuth,
      removeAuth,
      supportsOAuth,
      hasStoredTokens,
      getAuthStatus,
    })
  }),
)

export type AuthStatus = "authenticated" | "expired" | "not_authenticated"

// --- Per-service runtime ---

export const defaultLayer = layer.pipe(
  Layer.provide(McpAuth.layer),
  Layer.provide(Bus.layer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(CrossSpawnSpawner.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
)

export * as MCP from "."
