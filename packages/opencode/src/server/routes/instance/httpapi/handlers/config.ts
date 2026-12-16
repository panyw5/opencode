import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { MCP } from "@/mcp"
import { Agent } from "@/agent/agent"
import { Command } from "@/command"
import * as ConfigDiagnostics from "@/effect/config-diagnostics"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"

export const configHandlers = HttpApiBuilder.group(InstanceHttpApi, "config", (handlers) =>
  Effect.gen(function* () {
    const providerSvc = yield* Provider.Service
    const configSvc = yield* Config.Service
    const mcp = yield* MCP.Service
    const agent = yield* Agent.Service
    const command = yield* Command.Service

    const apply = Effect.fn("ConfigHttpApi.apply")(function* (patch?: Config.Info) {
      if (!patch || "agent" in patch || "mode" in patch || "permission" in patch || "tools" in patch) {
        yield* agent.invalidateDirectory()
      }
      if (!patch || "command" in patch) yield* command.invalidateDirectory()
      if (!patch || "mcp" in patch) yield* mcp.reconcile()
    })

    const get = Effect.fn("ConfigHttpApi.get")(function* () {
      return yield* ConfigDiagnostics.time("configHandler", configSvc.get())
    })

    const update = Effect.fn("ConfigHttpApi.update")(function* (ctx) {
      return yield* configSvc
        .update(ctx.payload)
        .pipe(
          Effect.tap(() => apply(ctx.payload)),
          Effect.catchTag("ProjectConfigDisabled", () => Effect.fail(new HttpApiError.BadRequest())),
        )
    })

    const reload = Effect.fn("ConfigHttpApi.reload")(function* () {
      const info = yield* configSvc.reload()
      yield* apply()
      return info
    })

    const providers = Effect.fn("ConfigHttpApi.providers")(function* () {
      const providers = yield* providerSvc.list()
      return {
        providers: Object.values(providers).map(Provider.toPublicInfo),
        default: Provider.defaultModelIDs(providers),
      }
    })

    return handlers
      .handle("get", get)
      .handle("update", update)
      .handle("reload", reload)
      .handle("providers", providers)
  }),
)
