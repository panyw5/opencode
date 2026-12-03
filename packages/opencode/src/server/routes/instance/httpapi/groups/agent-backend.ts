import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { InstallStatus, PrepareInput, PreparedInstall, ProbeInput, ProbeResult } from "@/agent-backend/install-schema"
import { Advisor } from "@/session/external-schema"
import { AgentSessionList, AgentSessionPreview, ChannelOptions } from "@/session/channel-schema"
import { Session } from "@/session/session"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { InvalidRequestError, ConflictError, UpstreamError, ForbiddenError } from "../errors"

const ToolGroupSchema = Schema.Literals(["present", "browser", "task", "consult"])
const ExposableTool = Schema.Struct({ id: Schema.String, group: ToolGroupSchema, description: Schema.String })
const BridgeTarget = Schema.Struct({
  advisor: Advisor,
  sessionID: Schema.String,
  depth: Schema.optional(Schema.Number),
})
const BridgeTool = Schema.Struct({ name: Schema.String, description: Schema.String, inputSchema: Schema.Unknown })
const BridgeResult = Schema.Struct({
  isError: Schema.Boolean,
  text: Schema.String,
  images: Schema.Array(Schema.Struct({ mimeType: Schema.String, data: Schema.String })),
})

const errors = [InvalidRequestError, ConflictError, UpstreamError, ForbiddenError] as const
export const AgentBackendApi = HttpApi.make("agent-backend").add(
  HttpApiGroup.make("agentBackend")
    .add(
      HttpApiEndpoint.get("status", "/agent-backend", {
        query: WorkspaceRoutingQuery,
        success: InstallStatus,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.status",
          summary: "Inspect managed ACP adapters on this backend",
        }),
      ),
      HttpApiEndpoint.post("prepare", "/agent-backend/prepare", {
        query: WorkspaceRoutingQuery,
        payload: PrepareInput,
        success: PreparedInstall,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.prepare",
          summary: "Prepare an explicit adapter install/removal confirmation",
        }),
      ),
      HttpApiEndpoint.post("commit", "/agent-backend/commit", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ token: Schema.String }),
        success: InstallStatus,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.commit",
          summary: "Confirm an adapter installation or removal",
        }),
      ),
      HttpApiEndpoint.post("probe", "/agent-backend/probe", {
        query: WorkspaceRoutingQuery,
        payload: ProbeInput,
        success: ProbeResult,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.probe",
          summary: "Explicitly connect, authenticate or send an ACP test message",
        }),
      ),
      HttpApiEndpoint.post("channelOptions", "/agent-backend/channel-options", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ advisor: Advisor }),
        success: ChannelOptions,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.channelOptions",
          summary: "List a channel's ACP models and modes before its session exists",
        }),
      ),
      HttpApiEndpoint.post("agentSessions", "/agent-backend/agent-sessions", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ advisor: Advisor, local: Schema.optional(Schema.Literal("kiro")) }),
        success: AgentSessionList,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentSessions",
          summary: "List existing agent sessions for this workspace",
        }),
      ),
      HttpApiEndpoint.post("agentSessionPreview", "/agent-backend/session-preview", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          advisor: Advisor,
          sessionID: Schema.String,
          local: Schema.optional(Schema.Literal("kiro")),
        }),
        success: AgentSessionPreview,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentSessionPreview",
          summary: "Replay the head of an agent session for a history preview",
        }),
      ),
      HttpApiEndpoint.post("importKiroSession", "/agent-backend/kiro/import", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ sessionID: Schema.String }),
        success: Session.Info,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.importKiroSession",
          summary: "Copy a local Kiro transcript into an OpenCode session",
        }),
      ),
      HttpApiEndpoint.get("tools", "/agent-backend/tools", {
        query: WorkspaceRoutingQuery,
        success: Schema.Array(ExposableTool),
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.tools",
          summary: "List OpenCode tools that can be exposed to external ACP agents",
        }),
      ),
      HttpApiEndpoint.post("bridgeTools", "/agent-backend/bridge/tools", {
        query: WorkspaceRoutingQuery,
        payload: BridgeTarget,
        success: Schema.Array(BridgeTool),
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.bridgeTools",
          summary: "List the OpenCode tools exposed to one external agent through the MCP bridge",
        }),
      ),
      HttpApiEndpoint.post("bridgeCall", "/agent-backend/bridge/call", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ ...BridgeTarget.fields, name: Schema.String, arguments: Schema.Unknown }),
        success: BridgeResult,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.bridgeCall",
          summary: "Run an exposed OpenCode tool on behalf of an external agent",
        }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
