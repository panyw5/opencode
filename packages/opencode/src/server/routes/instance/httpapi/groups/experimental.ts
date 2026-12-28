import { AccountID, OrgID } from "@/account/schema"
import { MCP } from "@/mcp"
import { ProviderID, ModelID } from "@/provider/schema"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { RecentInfo } from "@/project-task/schema"
import { Worktree } from "@/worktree"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
  WorkspaceRoutingQueryFields,
} from "../middleware/workspace-routing"
import { described } from "./metadata"
import { QueryBoolean } from "./query"

const ConsoleStateResponse = Schema.Struct({
  consoleManagedProviders: Schema.mutable(Schema.Array(Schema.String)),
  activeOrgName: Schema.optionalKey(Schema.String),
  switchableOrgCount: NonNegativeInt,
}).annotate({ identifier: "ConsoleState" })

const ConsoleOrgOption = Schema.Struct({
  accountID: Schema.String,
  accountEmail: Schema.String,
  accountUrl: Schema.String,
  orgID: Schema.String,
  orgName: Schema.String,
  active: Schema.Boolean,
})

const ConsoleOrgList = Schema.Struct({
  orgs: Schema.Array(ConsoleOrgOption),
})

export const ConsoleSwitchPayload = Schema.Struct({
  accountID: AccountID,
  orgID: OrgID,
})

const ToolIDs = Schema.Array(Schema.String).annotate({ identifier: "ToolIDs" })
const ToolListItem = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  parameters: Schema.Unknown,
}).annotate({ identifier: "ToolListItem" })
const ToolList = Schema.Array(ToolListItem).annotate({ identifier: "ToolList" })
export const ToolListQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  provider: ProviderID,
  model: ModelID,
})

const WorktreeList = Schema.Array(Schema.String)
const WorktreeErrorName = Schema.Union([
  Schema.Literal("WorktreeNotGitError"),
  Schema.Literal("WorktreeNameGenerationFailedError"),
  Schema.Literal("WorktreeCreateFailedError"),
  Schema.Literal("WorktreeStartCommandFailedError"),
  Schema.Literal("WorktreeRemoveFailedError"),
  Schema.Literal("WorktreeResetFailedError"),
  Schema.Literal("WorktreeListFailedError"),
])
export class WorktreeApiError extends Schema.ErrorClass<WorktreeApiError>("WorktreeError")(
  {
    name: WorktreeErrorName,
    data: Schema.Struct({ message: Schema.String }),
  },
  { httpApiStatus: 400 },
) {}
export const SessionListQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  roots: Schema.optional(QueryBoolean),
  start: Schema.optional(Schema.NumberFromString),
  cursor: Schema.optional(Schema.NumberFromString),
  search: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.NumberFromString),
  archived: Schema.optional(QueryBoolean),
  /**
   * When true, only favorited sessions are returned; when false, only
   * non-favorited sessions are returned; when undefined, no favorite
   * filter is applied.
   */
  favorited: Schema.optional(QueryBoolean),
})
export const SessionContentSearchQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  q: Schema.String,
  directories: Schema.optional(Schema.String),
  cursor: Schema.optional(Schema.NumberFromString),
  offset: Schema.optional(Schema.NumberFromString),
  limit: Schema.optional(Schema.NumberFromString),
  sort: Schema.optional(Schema.Literals(["relevance", "recent", "created"])),
  archived: Schema.optional(QueryBoolean),
})
const SessionContentSearchMatch = Schema.Struct({
  messageID: Schema.String,
  partID: Schema.String,
  snippet: Schema.String,
  time: Schema.Number,
  created: Schema.optionalKey(Schema.Number),
  role: Schema.optionalKey(Schema.String),
})
const SessionContentSearchResult = Schema.Struct({
  sessionID: Schema.String,
  messageID: Schema.String,
  partID: Schema.String,
  projectID: Schema.String,
  directory: Schema.String,
  sessionTitle: Schema.String,
  snippet: Schema.String,
  time: Schema.Number,
  created: Schema.optionalKey(Schema.Number),
  role: Schema.optionalKey(Schema.String),
  hits: Schema.optionalKey(Schema.Number),
  matchSource: Schema.optionalKey(Schema.Literals(["title", "content"])),
  channelKind: Schema.optionalKey(Schema.String),
  channelAdvisor: Schema.optionalKey(Schema.String),
  matches: Schema.optionalKey(Schema.Array(SessionContentSearchMatch)),
})
const SessionContentSearchResponse = Schema.Struct({
  results: Schema.Array(SessionContentSearchResult),
  nextCursor: Schema.optionalKey(Schema.Number),
  nextOffset: Schema.optionalKey(Schema.Number),
  total: Schema.optionalKey(Schema.Number),
  index: Schema.Struct({
    enabled: Schema.Boolean,
    state: Schema.Literals(["disabled", "running", "paused", "complete"]),
    indexed: Schema.Number,
    total: Schema.Number,
    complete: Schema.Boolean,
    known: Schema.Boolean,
  }),
})
export const SessionContentSearchAction = Schema.Struct({
  action: Schema.Literals(["enable", "pause", "resume", "rebuild", "clear"]),
})

export const ExperimentalPaths = {
  projectTasks: "/experimental/project-task",
  projectTask: "/experimental/project-task/recent",
  console: "/experimental/console",
  consoleOrgs: "/experimental/console/orgs",
  consoleSwitch: "/experimental/console/switch",
  tool: "/experimental/tool",
  toolIDs: "/experimental/tool/ids",
  worktree: "/experimental/worktree",
  worktreeReset: "/experimental/worktree/reset",
  session: "/experimental/session",
  sessionBackground: "/experimental/session/:sessionID/background",
  sessionSearch: "/experimental/session/search",
  sessionSearchStatus: "/experimental/session/search/status",
  resource: "/experimental/resource",
} as const

export const ExperimentalApi = HttpApi.make("experimental")
  .add(
    HttpApiGroup.make("experimental")
      .add(
        HttpApiEndpoint.get("projectTasks", ExperimentalPaths.projectTasks, {
          query: Schema.Struct({ includeArchived: Schema.optional(QueryBoolean) }),
          success: described(Schema.Array(RecentInfo), "Project task summaries across projects"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.projectTasks",
            summary: "List project tasks across projects",
            description:
              "List all user project task summaries, optionally including archived tasks. Description bodies are empty in these summaries.",
          }),
        ),
        HttpApiEndpoint.get("recentProjectTasks", ExperimentalPaths.projectTask, {
          query: Schema.Struct({
            limit: Schema.optional(
              Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
            ),
          }),
          success: described(Schema.Array(RecentInfo), "Recent project tasks"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.recentProjectTasks",
            summary: "List recent project tasks",
            description:
              "List unarchived tasks across projects, ordered by creation or latest linked session activity. Description bodies are empty in these summaries.",
          }),
        ),
        HttpApiEndpoint.get("console", ExperimentalPaths.console, {
          query: WorkspaceRoutingQuery,
          success: described(ConsoleStateResponse, "Active Console provider metadata"),
          error: HttpApiError.InternalServerError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.console.get",
            summary: "Get active Console provider metadata",
            description: "Get the active Console org name and the set of provider IDs managed by that Console org.",
          }),
        ),
        HttpApiEndpoint.get("consoleOrgs", ExperimentalPaths.consoleOrgs, {
          query: WorkspaceRoutingQuery,
          success: described(ConsoleOrgList, "Switchable Console orgs"),
          error: HttpApiError.InternalServerError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.console.listOrgs",
            summary: "List switchable Console orgs",
            description: "Get the available Console orgs across logged-in accounts, including the current active org.",
          }),
        ),
        HttpApiEndpoint.post("consoleSwitch", ExperimentalPaths.consoleSwitch, {
          query: WorkspaceRoutingQuery,
          payload: ConsoleSwitchPayload,
          success: described(Schema.Boolean, "Switch success"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.console.switchOrg",
            summary: "Switch active Console org",
            description: "Persist a new active Console account/org selection for the current local OpenCode state.",
          }),
        ),
        HttpApiEndpoint.get("tool", ExperimentalPaths.tool, {
          query: ToolListQuery,
          success: described(ToolList, "Tools"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "tool.list",
            summary: "List tools",
            description:
              "Get a list of available tools with their JSON schema parameters for a specific provider and model combination.",
          }),
        ),
        HttpApiEndpoint.get("toolIDs", ExperimentalPaths.toolIDs, {
          query: WorkspaceRoutingQuery,
          success: described(ToolIDs, "Tool IDs"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "tool.ids",
            summary: "List tool IDs",
            description:
              "Get a list of all available tool IDs, including both built-in tools and dynamically registered tools.",
          }),
        ),
        HttpApiEndpoint.get("worktree", ExperimentalPaths.worktree, {
          query: WorkspaceRoutingQuery,
          success: described(WorktreeList, "List of worktree directories"),
          error: WorktreeApiError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "worktree.list",
            summary: "List worktrees",
            description: "List all sandbox worktrees for the current project.",
          }),
        ),
        HttpApiEndpoint.post("worktreeCreate", ExperimentalPaths.worktree, {
          disableCodecs: true,
          query: WorkspaceRoutingQuery,
          payload: Schema.UndefinedOr(Worktree.CreateInput),
          success: described(Worktree.Info, "Worktree created"),
          error: WorktreeApiError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "worktree.create",
            summary: "Create worktree",
            description: "Create a new git worktree for the current project and run any configured startup scripts.",
          }),
        ),
        HttpApiEndpoint.delete("worktreeRemove", ExperimentalPaths.worktree, {
          query: WorkspaceRoutingQuery,
          payload: Worktree.RemoveInput,
          success: described(Schema.Boolean, "Worktree removed"),
          error: WorktreeApiError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "worktree.remove",
            summary: "Remove worktree",
            description: "Remove a git worktree and delete its branch.",
          }),
        ),
        HttpApiEndpoint.post("worktreeReset", ExperimentalPaths.worktreeReset, {
          query: WorkspaceRoutingQuery,
          payload: Worktree.ResetInput,
          success: described(Schema.Boolean, "Worktree reset"),
          error: WorktreeApiError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "worktree.reset",
            summary: "Reset worktree",
            description: "Reset a worktree branch to the primary default branch.",
          }),
        ),
        HttpApiEndpoint.get("session", ExperimentalPaths.session, {
          query: SessionListQuery,
          success: described(Schema.Array(Session.GlobalInfo), "List of sessions"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.session.list",
            summary: "List sessions",
            description:
              "Get a list of all OpenCode sessions across projects, sorted by most recently updated. Archived sessions are excluded by default.",
          }),
        ),
        HttpApiEndpoint.post("sessionBackground", ExperimentalPaths.sessionBackground, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Backgrounded subagents"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.session.background",
            summary: "Background subagents",
            description:
              "Detach any synchronous subagents currently blocking the session and continue them in the background.",
          }),
        ),
        HttpApiEndpoint.get("sessionContentSearch", ExperimentalPaths.sessionSearch, {
          query: SessionContentSearchQuery,
          success: described(SessionContentSearchResponse, "Session content search results"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.session.contentSearch",
            summary: "Search session content",
            description: "Search visible text parts across projects. Archived sessions are excluded by default.",
          }),
        ),
        HttpApiEndpoint.get("sessionContentSearchStatus", ExperimentalPaths.sessionSearchStatus, {
          query: WorkspaceRoutingQuery,
          success: described(SessionContentSearchResponse.fields.index, "Session content search index status"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.session.contentSearchStatus",
            summary: "Get session content search index status",
          }),
        ),
        HttpApiEndpoint.post("sessionContentSearchAction", ExperimentalPaths.sessionSearchStatus, {
          query: WorkspaceRoutingQuery,
          payload: SessionContentSearchAction,
          success: described(SessionContentSearchResponse.fields.index, "Updated session content search index status"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.session.contentSearchAction",
            summary: "Manage session content search index",
          }),
        ),
        HttpApiEndpoint.get("resource", ExperimentalPaths.resource, {
          query: WorkspaceRoutingQuery,
          success: described(Schema.Record(Schema.String, MCP.Resource), "MCP resources"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.resource.list",
            summary: "Get MCP resources",
            description: "Get all available MCP resources from connected servers. Optionally filter by name.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "experimental",
          description: "Experimental HttpApi read-only routes.",
        }),
      )
      .middleware(InstanceContextMiddleware)
      .middleware(WorkspaceRoutingMiddleware)
      .middleware(Authorization),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "opencode experimental HttpApi",
      version: "0.0.1",
      description: "Experimental HttpApi surface for selected instance routes.",
    }),
  )
