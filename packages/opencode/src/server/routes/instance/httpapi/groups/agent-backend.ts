import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { InstallStatus, PrepareInput, PreparedInstall, ProbeInput, ProbeResult } from "@/agent-backend/install-schema"
import { BackendConfig } from "@/agent-backend/schema"
import { TOOL_GROUPS } from "@/agent-backend/tool-exposure"
import { Advisor } from "@/session/external-schema"
import { AgentQuota, AgentSessionList, AgentSessionPreview, ChannelOptions } from "@/session/channel-schema"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { InvalidRequestError, ConflictError, UpstreamError, ForbiddenError } from "../errors"

const ToolGroupSchema = Schema.Literals(TOOL_GROUPS)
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
      HttpApiEndpoint.post("recommendCommand", "/agent-backend/recommend-command", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ advisor: Advisor }),
        success: Schema.Struct({
          command: Schema.optional(Schema.Array(Schema.String)),
          list: Schema.Boolean,
          load: Schema.Boolean,
        }),
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.recommendCommand",
          summary: "Detect the best built-in ACP command for the installed CLI",
        }),
      ),
      HttpApiEndpoint.post("channelOptions", "/agent-backend/channel-options", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ advisor: Advisor, config: Schema.optional(BackendConfig) }),
        success: ChannelOptions,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.channelOptions",
          summary: "List a channel's ACP models and modes before its session exists",
        }),
      ),
      HttpApiEndpoint.post("quota", "/agent-backend/quota", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          advisor: Advisor,
          force: Schema.optional(Schema.Boolean),
        }),
        success: AgentQuota,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.quota",
          summary: "Inspect account quota or balance status for an external ACP agent",
        }),
      ),
      HttpApiEndpoint.post("agentSessions", "/agent-backend/agent-sessions", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ advisor: Advisor }),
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
        }),
        success: AgentSessionPreview,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentSessionPreview",
          summary: "Replay the head of an agent session for a history preview",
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
        payload: Schema.Struct({
          ...BridgeTarget.fields,
          connection: Schema.optional(Schema.String),
          startedAt: Schema.optional(Schema.Int),
          name: Schema.String,
          arguments: Schema.Unknown,
        }),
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
