import { Config } from "@/config/config"
import { BusEvent } from "@/bus/bus-event"
import { SyncEvent } from "@/sync"
import "@/extension/event"
import "@/server/event"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { described } from "./metadata"

const GlobalHealth = Schema.Struct({
  healthy: Schema.Literal(true),
  version: Schema.String,
})

const GlobalActivityItem = Schema.Struct({
  kind: Schema.Literals(["session", "shell", "task"]),
  id: Schema.String,
  sessionID: Schema.optional(Schema.String),
  sessionTitle: Schema.optional(Schema.String),
  directory: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
})
const GlobalActivity = Schema.Struct({
  activeSessions: Schema.Number,
  backgroundShells: Schema.Number,
  backgroundTasks: Schema.Number,
  items: Schema.Array(GlobalActivityItem),
})

const GlobalEventSchema = Schema.Struct({
  directory: Schema.String,
  project: Schema.optional(Schema.String),
  workspace: Schema.optional(Schema.String),
  payload: Schema.Union([...BusEvent.effectPayloads(), ...SyncEvent.effectPayloads()]),
}).annotate({ identifier: "GlobalEvent" })

export const GlobalUpgradeInput = Schema.Struct({
  target: Schema.optional(Schema.String),
})

const GlobalUpgradeResult = Schema.Union([
  Schema.Struct({
    success: Schema.Literal(true),
    version: Schema.String,
  }),
  Schema.Struct({
    success: Schema.Literal(false),
    error: Schema.String,
  }),
])

export const GlobalPaths = {
  health: "/global/health",
  activity: "/global/activity",
  event: "/global/event",
  config: "/global/config",
  configProvider: "/global/config/provider/:providerID",
  configRefresh: "/global/config/refresh",
  dispose: "/global/dispose",
  upgrade: "/global/upgrade",
} as const

export const GlobalApi = HttpApi.make("global").add(
  HttpApiGroup.make("global")
    .add(
      HttpApiEndpoint.get("health", GlobalPaths.health, {
        success: described(GlobalHealth, "Health information"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.health",
          summary: "Get health",
          description: "Get health information about the OpenCode server.",
        }),
      ),
      HttpApiEndpoint.get("activity", GlobalPaths.activity, {
        success: described(GlobalActivity, "Global active workload summary"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.activity",
          summary: "Get global activity",
          description:
            "Get counts and details (project, session title) of active sessions, running background shells, and running background tasks across all workspaces.",
        }),
      ),
      HttpApiEndpoint.get("event", GlobalPaths.event, {
        success: GlobalEventSchema,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.event",
          summary: "Get global events",
          description: "Subscribe to global events from the OpenCode system using server-sent events.",
        }),
      ),
      HttpApiEndpoint.get("configGet", GlobalPaths.config, {
        success: described(Config.Info, "Get global config info"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.get",
          summary: "Get global configuration",
          description: "Retrieve the current global OpenCode configuration settings and preferences.",
        }),
      ),
      HttpApiEndpoint.patch("configUpdate", GlobalPaths.config, {
        payload: Config.Info,
        success: described(Config.Info, "Successfully updated global config"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.update",
          summary: "Update global configuration",
          description: "Update global OpenCode configuration settings and preferences.",
        }),
      ),
      HttpApiEndpoint.delete("configProviderRemove", GlobalPaths.configProvider, {
        params: { providerID: Schema.String },
        success: described(Config.Info, "Global config after removing provider"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.removeProvider",
          summary: "Remove global provider configuration",
          description: "Remove one provider entry from the global OpenCode configuration.",
        }),
      ),
      HttpApiEndpoint.post("configRefresh", GlobalPaths.configRefresh, {
        success: described(Config.Info, "Reloaded global config info"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.refresh",
          summary: "Refresh global configuration",
          description: "Invalidate cached global configuration and reload it from disk.",
        }),
      ),
      HttpApiEndpoint.post("dispose", GlobalPaths.dispose, {
        success: described(Schema.Boolean, "Global disposed"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.dispose",
          summary: "Dispose instance",
          description: "Clean up and dispose all OpenCode instances, releasing all resources.",
        }),
      ),
      HttpApiEndpoint.post("upgrade", GlobalPaths.upgrade, {
        payload: GlobalUpgradeInput,
        success: described(GlobalUpgradeResult, "Upgrade result"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.upgrade",
          summary: "Upgrade opencode",
          description: "Upgrade opencode to the specified version or latest if not specified.",
        }),
      ),
    )
    .annotateMerge(OpenApi.annotations({ title: "global", description: "Global server routes." })),
)
