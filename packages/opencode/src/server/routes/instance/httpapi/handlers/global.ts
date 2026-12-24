import { Config } from "@/config/config"
import { Command } from "@/command"
import { GlobalBus, type GlobalEvent as GlobalBusEvent } from "@/bus/global"
import { Bus } from "@/bus"
import { mergePartDeltas } from "@/server/event-merge"
import { Installation } from "@/installation"
import { disposeAllInstancesAndEmitGlobalDisposed } from "@/server/global-lifecycle"
import { markGlobalConfigEmitted } from "@/server/global-config-watcher"
import { Event } from "@/server/event"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import * as Log from "@opencode-ai/core/util/log"
import { Effect, Queue, Schema } from "effect"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import * as Sse from "effect/unstable/encoding/Sse"
import { RootHttpApi } from "../api"
import { GlobalUpgradeInput } from "../groups/global"
import { isRecord } from "@/util/record"
import { Agent } from "@/agent/agent"
import { SessionStatus } from "@/session/status"
import { BackgroundShell } from "@/background/shell"
import { BackgroundJob } from "@/background/job"

const log = Log.create({ service: "server" })

function eventData(data: unknown): Sse.Event {
  return {
    _tag: "Event",
    event: "message",
    id: undefined,
    data: JSON.stringify(data),
  }
}

function parseBody(body: string) {
  try {
    return JSON.parse(body || "{}") as unknown
  } catch {
    return undefined
  }
}

function eventResponse() {
  log.info("global event connected")
  const events = Stream.callback<GlobalBusEvent>((queue) => {
    const handler = (event: GlobalBusEvent) => Queue.offerUnsafe(queue, event)
    return Effect.acquireRelease(
      Effect.sync(() => GlobalBus.on("event", handler)),
      () => Effect.sync(() => GlobalBus.off("event", handler)),
    )
  })
  const heartbeat = Stream.tick("10 seconds").pipe(
    Stream.drop(1),
    Stream.map(() => ({ payload: { id: Bus.createID(), type: "server.heartbeat", properties: {} } })),
  )

  return HttpServerResponse.stream(
    Stream.make({ payload: { id: Bus.createID(), type: "server.connected", properties: {} } }).pipe(
      Stream.concat(
        events.pipe(
          Stream.merge(heartbeat, { haltStrategy: "left" }),
          Stream.groupedWithin(1024, "32 millis"),
          Stream.map((chunk) =>
            mergePartDeltas(
              chunk,
              (e) => e.payload,
              (e, payload) => ({ ...e, payload }),
              (a, b) => (a as GlobalBusEvent).directory === (b as GlobalBusEvent).directory,
            ),
          ),
          Stream.flattenIterable,
        ),
      ),
      Stream.map(eventData),
      Stream.pipeThroughChannel(Sse.encode()),
      Stream.encodeText,
      Stream.ensuring(Effect.sync(() => log.info("global event disconnected"))),
    ),
    {
      contentType: "text/event-stream",
      headers: {
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
      },
    },
  )
}

export const globalHandlers = HttpApiBuilder.group(RootHttpApi, "global", (handlers) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const command = yield* Command.Service
    const agent = yield* Agent.Service
    const installation = yield* Installation.Service
    const sessionStatus = yield* SessionStatus.Service
    const backgroundShell = yield* BackgroundShell.Service
    const backgroundJob = yield* BackgroundJob.Service
    const health = Effect.fn("GlobalHttpApi.health")(function* () {
      return { healthy: true as const, version: InstallationVersion }
    })

    const activity = Effect.fn("GlobalHttpApi.activity")(function* () {
      const [runningJobs, runningShells, activeSessionEntries] = yield* Effect.all([
        backgroundJob.listAllRunning(),
        backgroundShell.listAllRunning(),
        sessionStatus.listAll(),
      ])
      const backgroundJobs = runningJobs.filter(
        (job) => job.type !== "session-content-search" && job.metadata?.background === true,
      )
      const backgroundTaskIDs = new Set(backgroundJobs.map((job) => job.id))
      const activeSessions = activeSessionEntries.filter(
        (entry) => entry.status.type !== "idle" && !backgroundTaskIDs.has(entry.sessionID),
      ).length
      const result = {
        activeSessions,
        backgroundShells: runningShells.length,
        backgroundTasks: backgroundJobs.length,
      }
      log.info("global activity queried", result)
      return result
    })

    const event = Effect.fn("GlobalHttpApi.event")(function* () {
      return eventResponse()
    })

    const configGet = Effect.fn("GlobalHttpApi.configGet")(function* () {
      return yield* config.getGlobal()
    })

    const configUpdate = Effect.fn("GlobalHttpApi.configUpdate")(function* (ctx) {
      log.info("global config update received", { fields: Object.keys(ctx.payload).sort().join(",") })
      const providerDeletes = Object.entries(ctx.payload.provider ?? {})
        .filter(([, provider]) => isRecord(provider) && Object.keys(provider).length === 0)
        .map(([providerID]) => providerID)
      if (providerDeletes.length > 0) {
        log.info("global config provider deletion received", { providerIDs: providerDeletes.join(",") })
      }
      const result = yield* config.updateGlobal(ctx.payload)
      markGlobalConfigEmitted(result.info)
      if (providerDeletes.length > 0) {
        log.info("global config provider deletion completed", {
          providerIDs: providerDeletes.join(","),
          remainingProviderIDs: providerDeletes
            .filter((providerID) => providerID in (result.info.provider ?? {}))
            .join(","),
        })
      }
      if (result.changed) {
        if (ctx.payload.agent || ctx.payload.permission || ctx.payload.mode || ctx.payload.tools) {
          yield* agent.invalidate()
        }
        GlobalBus.emit("event", {
          directory: "global",
          payload: {
            type: Event.ConfigUpdated.type,
            properties: result.info,
          },
        })
      }
      return result.info
    })

    const configProviderRemove = Effect.fn("GlobalHttpApi.configProviderRemove")(function* (ctx: {
      params: { providerID: string }
    }) {
      log.info("global provider config remove requested", { providerID: ctx.params.providerID })
      const result = yield* config.removeGlobalProvider(ctx.params.providerID)
      markGlobalConfigEmitted(result.info)
      log.info("global provider config remove completed", {
        providerID: ctx.params.providerID,
        changed: result.changed,
      })
      if (result.changed) {
        GlobalBus.emit("event", {
          directory: "global",
          payload: {
            type: Event.ConfigUpdated.type,
            properties: result.info,
          },
        })
      }
      return result.info
    })

    const configRefresh = Effect.fn("GlobalHttpApi.configRefresh")(function* () {
      log.info("global config runtime refresh requested")
      const result = yield* config.refreshGlobal()
      markGlobalConfigEmitted(result)
      // Command/MCP/skill listings are cached per-instance from config; drop them so
      // a config refresh also makes newly written command files visible without a restart.
      yield* command.invalidate()
      yield* agent.invalidate()
      log.info("global config runtime refresh completed", { agentCount: Object.keys(result.agent ?? {}).length })
      GlobalBus.emit("event", {
        directory: "global",
        payload: {
          type: Event.ConfigUpdated.type,
          properties: result,
        },
      })
      return result
    })

    const dispose = Effect.fn("GlobalHttpApi.dispose")(function* () {
      yield* disposeAllInstancesAndEmitGlobalDisposed()
      return true
    })

    const upgrade = Effect.fn("GlobalHttpApi.upgrade")(function* (ctx: { payload: typeof GlobalUpgradeInput.Type }) {
      const method = yield* installation.method()
      if (method === "unknown") {
        return {
          status: 400,
          body: { success: false as const, error: "Unknown installation method" },
        }
      }
      const target = ctx.payload.target || (yield* installation.latest(method))
      const result = yield* installation.upgrade(method, target).pipe(
        Effect.as({ status: 200, body: { success: true as const, version: target } }),
        Effect.catch((err) =>
          Effect.succeed({
            status: 500,
            body: {
              success: false as const,
              error: err instanceof Error ? err.message : String(err),
            },
          }),
        ),
      )
      if (!result.body.success) return result
      GlobalBus.emit("event", {
        directory: "global",
        payload: {
          type: Installation.Event.Updated.type,
          properties: { version: target },
        },
      })
      return result
    })

    const upgradeRaw = Effect.fn("GlobalHttpApi.upgradeRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      const json = parseBody(body)
      if (json === undefined) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const payload = yield* Schema.decodeUnknownEffect(GlobalUpgradeInput)(json).pipe(
        Effect.map((payload) => ({ valid: true as const, payload })),
        Effect.catch(() => Effect.succeed({ valid: false as const })),
      )
      if (!payload.valid) {
        return HttpServerResponse.jsonUnsafe({ success: false, error: "Invalid request body" }, { status: 400 })
      }
      const result = yield* upgrade({ payload: payload.payload })
      return HttpServerResponse.jsonUnsafe(result.body, { status: result.status })
    })

    return handlers
      .handle("health", health)
      .handle("activity", activity)
      .handleRaw("event", event)
      .handle("configGet", configGet)
      .handle("configUpdate", configUpdate)
      .handle("configProviderRemove", configProviderRemove)
      .handle("configRefresh", configRefresh)
      .handle("dispose", dispose)
      .handleRaw("upgrade", upgradeRaw)
  }),
)
