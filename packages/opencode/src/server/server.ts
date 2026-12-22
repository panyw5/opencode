import "./init-projectors"

import { NodeHttpServer } from "@effect/platform-node"
import * as Log from "@opencode-ai/core/util/log"
import { ConfigProvider, Context, Effect, Exit, Layer, Scope } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { OpenApi } from "effect/unstable/httpapi"
import { createServer } from "node:http"
import { MDNS } from "./mdns"
import { HttpApiApp } from "./routes/instance/httpapi/server"
import { startGlobalConfigWatcher } from "./global-config-watcher"
import { disposeMiddleware } from "./routes/instance/httpapi/lifecycle"
import { WebSocketTracker } from "./routes/instance/httpapi/websocket-tracker"
import { PublicApi } from "./routes/instance/httpapi/public"
import { isAllowedCorsOrigin, type CorsOptions } from "./cors"
import { lazy } from "@/util/lazy"

// @ts-ignore This global is needed to prevent ai-sdk from logging warnings to stdout https://github.com/vercel/ai/blob/2dc67e0ef538307f21368db32d5a12345d98831b/packages/ai/src/logger/log-warnings.ts#L85
globalThis.AI_SDK_LOG_WARNINGS = false

const log = Log.create({ service: "server" })

export type Listener = {
  hostname: string
  port: number
  url: URL
  stop: (close?: boolean) => Promise<void>
}

type ServerApp = {
  fetch(request: Request): Response | Promise<Response>
  request(input: string | URL | Request, init?: RequestInit): Response | Promise<Response>
}

type ListenOptions = CorsOptions & {
  port: number
  hostname: string
  mdns?: boolean
  mdnsDomain?: string
}
type ListenerState = {
  scope: Scope.Scope
  server: Context.Service.Shape<typeof HttpServer.HttpServer>
  http: ListenerServer
  websockets: WebSocketTracker.Interface
}
type EffectListener = Omit<Listener, "stop"> & {
  stop: (close?: boolean) => Effect.Effect<void>
}

interface ListenerServer {
  readonly closeAll: Effect.Effect<void>
}

class ListenerServerService extends Context.Service<ListenerServerService, ListenerServer>()(
  "@opencode/ListenerServer",
) {}

export const Default = lazy(() => {
  const handler = HttpApiApp.webHandler().handler
  const app: ServerApp = {
    fetch: (request: Request) => handler(request, HttpApiApp.context),
    request(input, init) {
      return app.fetch(input instanceof Request ? input : new Request(new URL(input, "http://localhost"), init))
    },
  }
  return { app }
})

export async function openapi() {
  return OpenApi.fromApi(PublicApi)
}

export let url: URL

export async function listen(opts: ListenOptions): Promise<Listener> {
  const listener = await Effect.runPromise(listenEffect(opts))
  // External ACP agents reach OpenCode tools through a stdio bridge that connects back here.
  const { setBridgeBaseUrl } = await import("@/agent-backend/mcp-servers")
  setBridgeBaseUrl(listener.url)
  // Start IM channel runtimes (Feishu WS, …) against this server URL.
  void startChannelRuntimes(listener.url).catch((err) => {
    log.warn("channel runtime start failed", { error: err })
  })
  // Publish `global.config.updated` when the global config files are edited
  // directly on disk (no event is emitted for hand edits otherwise).
  startGlobalConfigWatcher()
  return {
    hostname: listener.hostname,
    port: listener.port,
    url: listener.url,
    stop: async (close?: boolean) => {
      try {
        const { stopChannels } = await import("@/channel")
        await stopChannels()
      } catch {
        // ignore
      }
      await Effect.runPromiseExit(listener.stop(close)).then(() => undefined)
    },
  }
}

async function startChannelRuntimes(url: URL) {
  const { startChannels } = await import("@/channel")
  const { recoverMessagesWithRetry } = await import("@/im/dispatcher")
  const { Config } = await import("@/config/config")
  const cfg = await Effect.runPromise(
    Effect.gen(function* () {
      const config = yield* Config.Service
      return yield* config.getGlobal()
    }).pipe(Effect.provide(Config.defaultLayer)),
  )
  const channels = cfg.channels
  if (!channels || Object.keys(channels).length === 0) {
    await recoverMessagesWithRetry().catch((error) =>
      log.warn("IM durable recovery failed without channels", { error: String(error) }),
    )
    return
  }
  // Per-channel work directories come from config.directory
  // (default ~/.config/opencode/channels/{name}). Not process.cwd() / projects.
  await startChannels({
    baseUrl: url.origin,
    channels: channels as never,
  })
}

const listenEffect: (opts: ListenOptions) => Effect.Effect<EffectListener, unknown> = Effect.fn("Server.listen")(
  function* (opts: ListenOptions) {
    const state = yield* startWithPortFallback(opts)
    const address = yield* tcpAddress(state)
    const listenerUrl = makeURL(opts.hostname, address.port)
    url = listenerUrl

    const unpublishMdns = yield* setupMdns(opts, address.port, state.scope)

    return {
      hostname: opts.hostname,
      port: address.port,
      url: listenerUrl,
      stop: yield* makeStop(state, unpublishMdns),
    }
  },
)

function listenerLayer(opts: ListenOptions, port: number) {
  return HttpRouter.serve(HttpApiApp.createRoutes(opts), {
    middleware: disposeMiddleware,
    disableLogger: true,
    disableListenLog: true,
  }).pipe(
    Layer.provideMerge(WebSocketTracker.layer),
    Layer.provideMerge(serverLayer({ port, hostname: opts.hostname, cors: opts.cors })),
    // Install a fresh `ConfigProvider` per listener so `Config.string(...)`
    // reads reflect the current `process.env`. Effect's default
    // `ConfigProvider` snapshots `process.env` on first read and caches the
    // result on a module-singleton Reference; without overriding it here,
    // every later `Server.listen()` keeps observing that initial snapshot.
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
  )
}

function startWithPortFallback(opts: ListenOptions) {
  if (opts.port !== 0) return startListener(opts, opts.port)
  // Match the legacy listener port-resolution behavior: explicit `0` prefers
  // 4096 first, then any free port.
  return startListener(opts, 4096).pipe(Effect.catch(() => startListener(opts, 0)))
}

function startListener(opts: ListenOptions, port: number) {
  const scope = Scope.makeUnsafe()
  return Layer.buildWithMemoMap(listenerLayer(opts, port), Layer.makeMemoMapUnsafe(), scope).pipe(
    Effect.provide(HttpApiApp.context),
    Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)),
    Effect.map(
      (ctx): ListenerState => ({
        scope,
        server: Context.get(ctx, HttpServer.HttpServer),
        http: Context.get(ctx, ListenerServerService),
        websockets: Context.get(ctx, WebSocketTracker.Service),
      }),
    ),
  )
}

function tcpAddress(state: ListenerState) {
  return Effect.gen(function* () {
    if (state.server.address._tag === "TcpAddress") return state.server.address
    yield* Scope.close(state.scope, Exit.void).pipe(Effect.ignore)
    return yield* Effect.die(new Error(`Unexpected HttpServer address tag: ${state.server.address._tag}`))
  })
}

function makeURL(hostname: string, port: number) {
  const result = new URL("http://localhost")
  result.hostname = hostname
  result.port = String(port)
  return result
}

function setupMdns(opts: ListenOptions, port: number, scope: Scope.Scope) {
  return Effect.gen(function* () {
    const publish =
      opts.mdns && port && opts.hostname !== "127.0.0.1" && opts.hostname !== "localhost" && opts.hostname !== "::1"
    if (publish) {
      const unpublish = yield* Effect.cached(Effect.sync(() => MDNS.unpublish()))
      yield* Effect.sync(() => MDNS.publish(port, opts.mdnsDomain))
      yield* Scope.addFinalizer(scope, unpublish)
      return unpublish
    }
    if (opts.mdns) log.warn("mDNS enabled but hostname is loopback; skipping mDNS publish")
    return Effect.void
  })
}

function makeStop(state: ListenerState, unpublishMdns: Effect.Effect<void>) {
  return Effect.gen(function* () {
    const forceCloseOnce = yield* Effect.cached(forceClose(state).pipe(Effect.ignore))
    const closeScopeOnce = yield* Effect.cached(Scope.close(state.scope, Exit.void).pipe(Effect.ignore))

    return (close?: boolean) =>
      Effect.gen(function* () {
        yield* unpublishMdns
        if (close) yield* forceCloseOnce
        yield* closeScopeOnce
      })
  })
}

function forceClose(state: ListenerState) {
  return Effect.all([state.http.closeAll, state.websockets.closeAll], { concurrency: "unbounded", discard: true })
}

// NodeHttpServer binds the port before its serve layer attaches a handler, and
// detaches its request handler before server.close() drains active sockets.
// A reconnect already queued in the OS (or sent over a keep-alive socket during
// shutdown) can otherwise consume a browser connection indefinitely or fail a
// CORS preflight with a non-OK 503 status.
export function createListenerServer(corsOptions?: CorsOptions) {
  const server = createServer()
  let warned = false
  server.on("request", (request, response) => {
    if (server.listenerCount("request") > 1) return
    const origin = request.headers.origin
    const allowedOrigin = origin && isAllowedCorsOrigin(origin, corsOptions) ? origin : undefined
    const details = {
      method: request.method,
      url: request.url,
      origin: origin ?? null,
      allowedOrigin: Boolean(allowedOrigin),
    }
    if (!warned) {
      warned = true
      log.warn("closing HTTP request while routes are unavailable", details)
    } else {
      log.debug("closing HTTP request while routes are unavailable", details)
    }
    if (request.method === "OPTIONS" && allowedOrigin) {
      const requestedHeaders = request.headers["access-control-request-headers"]
      const allowHeaders = Array.isArray(requestedHeaders) ? requestedHeaders.join(", ") : requestedHeaders
      const headers: Record<string, string> = {
        Connection: "close",
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Methods": "GET, HEAD, PUT, PATCH, POST, DELETE",
        "Access-Control-Max-Age": "0",
        Vary: allowHeaders ? "Origin, Access-Control-Request-Headers" : "Origin",
      }
      if (allowHeaders) headers["Access-Control-Allow-Headers"] = allowHeaders
      response.writeHead(204, headers)
      response.end()
      return
    }
    const headers: Record<string, string> = {
      Connection: "close",
      "Retry-After": "1",
    }
    if (allowedOrigin) {
      headers["Access-Control-Allow-Origin"] = allowedOrigin
      headers.Vary = "Origin"
    }
    response.writeHead(503, headers)
    response.end()
  })
  return server
}

function serverLayer(opts: { port: number; hostname: string } & CorsOptions) {
  const server = createListenerServer(opts)
  const serverRef = { closeStarted: false, forceStop: false }
  const close = server.close.bind(server)
  // Keep shutdown owned by NodeHttpServer, but honor listener.stop(true) by
  // force-closing active HTTP sockets when its finalizer calls server.close().
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- Node's overloads don't preserve a monkey-patched method assignment.
  server.close = ((callback?: Parameters<typeof server.close>[0]) => {
    serverRef.closeStarted = true
    const result = close(callback)
    if (serverRef.forceStop) server.closeAllConnections()
    return result
  }) as typeof server.close

  return Layer.mergeAll(
    NodeHttpServer.layer(() => server, { port: opts.port, host: opts.hostname, gracefulShutdownTimeout: "1 second" }),
    Layer.succeed(ListenerServerService)(
      ListenerServerService.of({
        closeAll: Effect.sync(() => {
          serverRef.forceStop = true
          if (serverRef.closeStarted) server.closeAllConnections()
        }),
      }),
    ),
  )
}

export * as Server from "./server"
