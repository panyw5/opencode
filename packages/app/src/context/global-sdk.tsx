import type { GlobalEvent } from "@opencode-ai/sdk/v2/client"
import {
  batch,
  createContext,
  createEffect,
  createSignal,
  getOwner,
  onCleanup,
  untrack,
  useContext,
  type ParentProps,
} from "solid-js"
import { createGlobalEmitter, type GlobalEmitter } from "@solid-primitives/event-bus"
import z from "zod"
import { createSdkForServer } from "@/utils/server"
import { createEventQueue, type QueuedEvent } from "./global-sdk-queue"
import { permissionPerf } from "@/utils/permission-perf"
import { domainFromIntegration, mainDomain, type DomainId } from "@/pages/layout/extra-agents"
import { useLanguage } from "./language"
import { usePlatform } from "./platform"
import { pendingSessionSubmissions } from "@/components/prompt-input/pending-session"
import { useServer } from "./server"

const abortError = z.object({
  name: z.literal("AbortError"),
})

type EventMap = { [key: string]: GlobalEvent["payload"] }
type DomainEmitter = GlobalEmitter<EventMap>
type DomainEvent = { name: string; details: GlobalEvent["payload"]; domain: DomainId }
type DomainListener = (event: DomainEvent) => void

type Value = {
  url: string
  client: ReturnType<typeof createSdkForServer>
  version: number
  createClient(
    opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">,
  ): ReturnType<typeof createSdkForServer>
  forDomain(domain: DomainId): Runtime
  eventFor(domain: DomainId): DomainEmitter
  listenAll(listener: DomainListener): VoidFunction
  checkStreams(): void
}

type Runtime = {
  url: string
  client: ReturnType<typeof createSdkForServer>
  version: number
  createClient(
    opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">,
  ): ReturnType<typeof createSdkForServer>
  event: DomainEmitter
}

const GlobalSDKContext = createContext<Value>()

export function GlobalSDKProvider(props: ParentProps) {
  const language = useLanguage()
  const server = useServer()
  const platform = usePlatform()
  const owner = getOwner()
  if (!owner) throw new Error("GlobalSDK must be created within owner")
  if (!server.current) throw new Error(language.t("error.globalSDK.noServerAvailable"))

  const emitterByDomain = new Map<DomainId, DomainEmitter>()
  type ListenAllEntry = { cb: DomainListener }
  const listenAllEntries = new Set<ListenAllEntry>()

  const ensureEmitter = (domain: DomainId): DomainEmitter => {
    const existing = emitterByDomain.get(domain)
    if (existing) return existing
    const created = createGlobalEmitter<EventMap>()
    emitterByDomain.set(domain, created)
    return created
  }

  ensureEmitter(domainFromIntegration(server.current.integration))

  const currentDomain = () => server.domain
  const streams = new Map<DomainId, { url: string; stop: () => void; check: () => void }>()

  const createRuntime = (conn: NonNullable<typeof server.current>, version: number, domain: DomainId): Runtime => ({
    url: conn.http.url,
    client: createSdkForServer({
      server: conn.http,
      fetch: platform.fetch,
      locale: language.locale,
      throwOnError: true,
    }),
    version,
    createClient(opts) {
      return createSdkForServer({
        server: conn.http,
        fetch: platform.fetch,
        locale: language.locale,
        ...opts,
      })
    },
    event: ensureEmitter(domain),
  })

  const [state, setState] = createSignal<Partial<Record<DomainId, Runtime>>>({
    [currentDomain()]: createRuntime(server.current, 0, currentDomain()),
  })

  const runtimeFor = (domain: DomainId) => {
    const existing = state()[domain]
    if (existing) return existing
    const conn = server.currentFor(domain)
    if (!conn) throw new Error(language.t("error.globalSDK.serverNotAvailable"))
    return createRuntime(conn, 0, domain)
  }

  const runtime = () => runtimeFor(currentDomain())

  const value: Value = {
    get url() {
      return runtime().url
    },
    get client() {
      return runtime().client
    },
    get version() {
      return runtime().version
    },
    createClient(opts) {
      return runtime().createClient(opts)
    },
    forDomain(domain) {
      return runtimeFor(domain)
    },
    eventFor(domain) {
      return ensureEmitter(domain)
    },
    checkStreams() {
      for (const stream of streams.values()) stream.check()
    },
    listenAll(listener) {
      const entry: ListenAllEntry = { cb: listener }
      listenAllEntries.add(entry)
      return () => {
        listenAllEntries.delete(entry)
      }
    },
  }

  createEffect(() => {
    const conns = new Map<DomainId, NonNullable<ReturnType<typeof server.currentFor>>>()
    for (const item of server.list) {
      conns.set(domainFromIntegration(item.integration), item)
    }
    const current = server.current
    if (current) conns.set(currentDomain(), current)

    for (const [domain, conn] of conns) {
      const url = conn.http.url
      const existing = streams.get(domain)
      const localSidecar = conn.type === "sidecar" && conn.variant === "base"
      const backendState = localSidecar ? platform.localBackendState?.() : undefined
      if (backendState && backendState !== "ready") {
        if (existing) {
          console.info(`[global-sdk] event stream paused domain=${domain} backend=${backendState}`)
          streams.delete(domain)
          existing.stop()
        }
        continue
      }
      if (existing?.url === url) continue
      existing?.stop()

      const abort = new AbortController()
      const eventFetch = (() => {
        if (!platform.fetch) return
        if (localSidecar) return platform.fetch
        try {
          const parsed = new URL(url)
          const loopback =
            parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1"
          if (parsed.protocol === "http:" && !loopback) return platform.fetch
        } catch {
          return
        }
      })()
      const eventSdk = createSdkForServer({ signal: abort.signal, fetch: eventFetch, server: conn.http })
      const previous = untrack(state)[domain]
      if (!previous || previous.url !== url) {
        const next = (previous?.version ?? 0) + 1
        setState((prev) => ({ ...prev, [domain]: createRuntime(conn, next, domain) }))
        if (previous) pendingSessionSubmissions.invalidate(previous.url)
      } else if (localSidecar && !existing) {
        console.info(`[global-sdk] opening local sidecar event stream domain=${domain}`)
      }
      const domainEmitter = ensureEmitter(domain)

      const FLUSH_FRAME_MS = 16
      const FLUSH_BUDGET_MS = 6
      const FLUSH_EVENT_LIMIT = 12
      const STREAM_YIELD_MS = 8
      const RECONNECT_DELAY_MS = 250
      // The sidecar targets a 10s heartbeat, but a busy event stream can delay
      // individual heartbeats. Allow several missed beats before reconnecting.
      const HEARTBEAT_TIMEOUT_MS = 45_000
      const queue = createEventQueue()
      let flushing: QueuedEvent[] | undefined
      let flushIndex = 0
      let timer: ReturnType<typeof setTimeout> | undefined
      let last = 0
      let streamErrorLogged = false
      let attempt: AbortController | undefined
      let lastEventAt = Date.now()
      let heartbeat: ReturnType<typeof setTimeout> | undefined
      // Suppress error logs during the cold-start race where extra-agent
      // backends are still spawning. Once the stream has yielded at least
      // one event we know the server is reachable, so subsequent failures
      // are worth logging immediately.
      let everConnected = false
      let failedAttempts = 0
      let attemptID = 0
      let abortReason: "heartbeat-timeout" | "visibility" | "provider-stop" | undefined
      const LOG_ERROR_AFTER_FAILED_ATTEMPTS = 4

      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
      const aborted = (error: unknown) => abortError.safeParse(error).success
      const dispatch = (event: QueuedEvent) => {
        if (event.payload.type === "permission.replied") {
          permissionPerf(
            "dispatch-replied",
            `request=${(event.payload.properties as { requestID?: string }).requestID}`,
          )
        }
        // The per-domain emitter's `emit` drives `.on(key)` subscribers
        // (see `SDKProvider`, `quick-assistant.tsx`). `listenAll`
        // subscribers are dispatched directly below because the emitter's
        // global `.listen` callback was observed to go silent for
        // extra-agent domains (even though `emit` ran), which would drop
        // every message/part update for those domains.
        domainEmitter.emit(event.directory, event.payload)
        for (const entry of listenAllEntries) {
          try {
            entry.cb({ name: event.directory, details: event.payload, domain })
          } catch (err) {
            console.error(`[global-sdk] listenAll cb failed error=${err instanceof Error ? err.message : String(err)}`)
          }
        }
      }
      const flush = (drain = false) => {
        if (timer) clearTimeout(timer)
        timer = undefined
        if (!flushing) {
          if (queue.size === 0) return
          const taken = queue.take()
          if (taken.stats.merged || taken.stats.superseded || taken.stats.replaced) {
            console.debug(
              `[global-sdk] flush domain=${domain} events=${String(taken.events.length)} mergedDeltas=${String(taken.stats.merged)} superseded=${String(taken.stats.superseded)} replaced=${String(taken.stats.replaced)}`,
            )
          }
          flushing = taken.events
          flushIndex = 0
        }

        last = Date.now()
        const start = performance.now()
        let dispatched = 0
        let deferred = false
        const events = flushing
        batch(() => {
          while (flushIndex < events.length) {
            dispatch(events[flushIndex])
            flushIndex++
            dispatched++
            if (!drain && (dispatched >= FLUSH_EVENT_LIMIT || performance.now() - start >= FLUSH_BUDGET_MS)) {
              deferred = true
              return
            }
          }
        })
        if (deferred) {
          timer = setTimeout(() => flush(), 0)
          return
        }
        flushing = undefined
        flushIndex = 0
        if (queue.size > 0) schedule()
      }
      const schedule = () => {
        if (timer) return
        const elapsed = Date.now() - last
        timer = setTimeout(flush, Math.max(0, FLUSH_FRAME_MS - elapsed))
      }
      const resetHeartbeat = () => {
        lastEventAt = Date.now()
        if (heartbeat) clearTimeout(heartbeat)
        heartbeat = setTimeout(() => {
          abortReason = "heartbeat-timeout"
          console.warn(
            `[global-sdk] event stream heartbeat timeout domain=${domain} attempt=${String(attemptID)} silenceMs=${String(Date.now() - lastEventAt)} timeoutMs=${String(HEARTBEAT_TIMEOUT_MS)}`,
          )
          attempt?.abort()
        }, HEARTBEAT_TIMEOUT_MS)
      }
      const clearHeartbeat = () => {
        if (!heartbeat) return
        clearTimeout(heartbeat)
        heartbeat = undefined
      }
      const onVisibility = () => {
        if (typeof document === "undefined") return
        if (document.visibilityState !== "visible") return
        if (Date.now() - lastEventAt < HEARTBEAT_TIMEOUT_MS) return
        abortReason = "visibility"
        console.info(
          `[global-sdk] event stream visibility reconnect domain=${domain} attempt=${String(attemptID)} silenceMs=${String(Date.now() - lastEventAt)}`,
        )
        attempt?.abort()
      }
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility)
      void (async () => {
        while (!abort.signal.aborted) {
          attempt = new AbortController()
          attemptID++
          abortReason = undefined
          lastEventAt = Date.now()
          const startedAt = Date.now()
          let eventCount = 0
          let lastEventType = "none"
          const onAbort = () => {
            abortReason = "provider-stop"
            attempt?.abort()
          }
          abort.signal.addEventListener("abort", onAbort)
          console.info(`[global-sdk] event stream connecting domain=${domain} attempt=${String(attemptID)} url=${url}`)
          try {
            const events = await eventSdk.global.event({
              signal: attempt.signal,
              sseMaxRetryAttempts: localSidecar ? 1 : undefined,
              onSseError: (error) => {
                if (aborted(error) || streamErrorLogged) return
                streamErrorLogged = true
                console.warn(
                  `[global-sdk] event stream SSE error domain=${domain} attempt=${String(attemptID)} error=${error instanceof Error ? error.message : String(error)}`,
                )
              },
            })
            let yielded = Date.now()
            resetHeartbeat()
            for await (const event of events.stream) {
              if (abort.signal.aborted || attempt.signal.aborted) break
              resetHeartbeat()
              streamErrorLogged = false
              everConnected = true
              failedAttempts = 0
              eventCount++
              const directory = event.directory ?? "global"
              const payload = event.payload
              if (payload.type === "permission.replied" || payload.type === "permission.asked") {
                permissionPerf(
                  "sse-arrived",
                  `type=${payload.type} queue=${queue.size} flushing=${flushing ? flushing.length - flushIndex : 0}`,
                )
              }
              lastEventType = payload.type
              if (eventCount === 1) {
                console.info(
                  `[global-sdk] event stream connected domain=${domain} attempt=${String(attemptID)} firstType=${payload.type} connectMs=${String(Date.now() - startedAt)}`,
                )
              }
              queue.push(directory, payload)
              schedule()
              if (Date.now() - yielded < STREAM_YIELD_MS) continue
              yielded = Date.now()
              await wait(0)
            }
          } catch (error) {
            if (
              !aborted(error) &&
              !streamErrorLogged &&
              (everConnected || failedAttempts >= LOG_ERROR_AFTER_FAILED_ATTEMPTS)
            ) {
              streamErrorLogged = true
              console.warn(
                `[global-sdk] event stream failed domain=${domain} attempt=${String(attemptID)} events=${String(eventCount)} lastType=${lastEventType} durationMs=${String(Date.now() - startedAt)} error=${error instanceof Error ? error.message : String(error)}`,
              )
            }
          } finally {
            abort.signal.removeEventListener("abort", onAbort)
            attempt = undefined
            clearHeartbeat()
            failedAttempts++
            console.info(
              `[global-sdk] event stream ended domain=${domain} attempt=${String(attemptID)} reason=${abortReason ?? "stream-ended"} events=${String(eventCount)} lastType=${lastEventType} durationMs=${String(Date.now() - startedAt)} failedAttempts=${String(failedAttempts)}`,
            )
          }
          if (abort.signal.aborted) return
          await wait(localSidecar ? RECONNECT_DELAY_MS * 2 ** Math.min(failedAttempts - 1, 4) : RECONNECT_DELAY_MS)
        }
      })().finally(() => flush(true))

      streams.set(domain, {
        url,
        check: onVisibility,
        stop: () => {
          if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility)
          abort.abort()
          flush(true)
        },
      })
    }

    for (const [domain, stream] of Array.from(streams.entries())) {
      if (conns.has(domain)) continue
      stream.stop()
      streams.delete(domain)
    }
  })

  const onBackendReloaded = () => {
    const domain = mainDomain
    const conn = server.currentFor(domain)
    if (!conn) {
      console.warn(`[global-sdk] backend reload ignored: no server for domain=${domain}`)
      return
    }

    const nextVersion = (state()[domain]?.version ?? 0) + 1
    console.info(`[global-sdk] backend reload received domain=${domain} version=${nextVersion}`)
    setState((prev) => ({ ...prev, [domain]: createRuntime(conn, nextVersion, domain) }))
    pendingSessionSubmissions.invalidate(conn.http.url)
  }

  window.addEventListener("opencode:backend-reloaded", onBackendReloaded)
  onCleanup(() => window.removeEventListener("opencode:backend-reloaded", onBackendReloaded))

  onCleanup(() => {
    for (const stream of streams.values()) stream.stop()
    streams.clear()
    listenAllEntries.clear()
    for (const emitter of emitterByDomain.values()) emitter.clear()
    emitterByDomain.clear()
  })

  return <GlobalSDKContext.Provider value={value}>{props.children}</GlobalSDKContext.Provider>
}

export function useGlobalSDK() {
  const value = useContext(GlobalSDKContext)
  if (!value) throw new Error("useGlobalSDK must be used within GlobalSDKProvider")
  return value
}
