import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import {
  AntigravityAuthStatusSchema,
  AntigravityProfileCreateSchema,
  AntigravityProfileUpdateSchema,
} from "@/agent-backend/antigravity-auth"
import {
  AgentProfileCreateSchema,
  AgentProfilesStatusSchema,
  AgentProfileUpdateSchema,
  ManagedProfileAdvisorSchema,
} from "@/agent-backend/agent-profile-auth"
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
          profileID: Schema.optional(Schema.String),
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
      HttpApiEndpoint.get("antigravityAuthStatus", "/agent-backend/antigravity/auth", {
        query: WorkspaceRoutingQuery,
        success: AntigravityAuthStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.antigravityAuthStatus",
          summary: "List Antigravity profiles and current sign-in status",
        }),
      ),
      HttpApiEndpoint.post("antigravityProfileCreate", "/agent-backend/antigravity/profiles", {
        query: WorkspaceRoutingQuery,
        payload: AntigravityProfileCreateSchema,
        success: AntigravityAuthStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.antigravityProfileCreate",
          summary: "Create a new isolated Antigravity account profile",
        }),
      ),
      HttpApiEndpoint.put("antigravityProfileUpdate", "/agent-backend/antigravity/profiles/update", {
        query: WorkspaceRoutingQuery,
        payload: AntigravityProfileUpdateSchema,
        success: AntigravityAuthStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.antigravityProfileUpdate",
          summary: "Update an Antigravity profile's settings, credentials, or default status",
        }),
      ),
      HttpApiEndpoint.post("antigravityProfileDelete", "/agent-backend/antigravity/profiles/delete", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ profileID: Schema.String }),
        success: AntigravityAuthStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.antigravityProfileDelete",
          summary: "Delete an Antigravity account profile and its isolated data",
        }),
      ),
      HttpApiEndpoint.post("antigravityAuthStart", "/agent-backend/antigravity/auth/start", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          profileID: Schema.optional(Schema.String),
          command: Schema.optional(Schema.Array(Schema.String)),
          verifyOnly: Schema.optional(Schema.Boolean),
        }),
        success: AntigravityAuthStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.antigravityAuthStart",
          summary: "Start Antigravity sign-in flow for a profile",
        }),
      ),
      HttpApiEndpoint.post("antigravityAuthRespond", "/agent-backend/antigravity/auth/respond", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          flowID: Schema.String,
          value: Schema.String,
        }),
        success: AntigravityAuthStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.antigravityAuthRespond",
          summary: "Submit an authorization code or loopback callback URL for Antigravity sign-in",
        }),
      ),
      HttpApiEndpoint.post("antigravityAuthCancel", "/agent-backend/antigravity/auth/cancel", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          flowID: Schema.optional(Schema.String),
        }),
        success: AntigravityAuthStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.antigravityAuthCancel",
          summary: "Cancel an active Antigravity sign-in flow",
        }),
      ),
      HttpApiEndpoint.post("antigravityAuthLogout", "/agent-backend/antigravity/auth/logout", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          profileID: Schema.optional(Schema.String),
          command: Schema.optional(Schema.Array(Schema.String)),
        }),
        success: AntigravityAuthStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.antigravityAuthLogout",
          summary: "Sign out of an Antigravity profile and clear its saved credentials",
        }),
      ),
      HttpApiEndpoint.post("agentProfilesStatus", "/agent-backend/profiles/status", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ advisor: ManagedProfileAdvisorSchema }),
        success: AgentProfilesStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentProfilesStatus",
          summary: "List multi-account profiles and sign-in status for a managed external agent",
        }),
      ),
      HttpApiEndpoint.post("agentProfileCreate", "/agent-backend/profiles/create", {
        query: WorkspaceRoutingQuery,
        payload: AgentProfileCreateSchema,
        success: AgentProfilesStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentProfileCreate",
          summary: "Create an isolated account profile for an external agent account",
        }),
      ),
      HttpApiEndpoint.put("agentProfileUpdate", "/agent-backend/profiles/update", {
        query: WorkspaceRoutingQuery,
        payload: AgentProfileUpdateSchema,
        success: AgentProfilesStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentProfileUpdate",
          summary: "Update an external agent account profile",
        }),
      ),
      HttpApiEndpoint.post("agentProfileDelete", "/agent-backend/profiles/delete", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          advisor: ManagedProfileAdvisorSchema,
          profileID: Schema.String,
        }),
        success: AgentProfilesStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentProfileDelete",
          summary: "Delete an external agent account profile and its isolated data",
        }),
      ),
      HttpApiEndpoint.post("agentProfileAuthStart", "/agent-backend/profiles/auth/start", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          advisor: ManagedProfileAdvisorSchema,
          profileID: Schema.optional(Schema.String),
          verifyOnly: Schema.optional(Schema.Boolean),
        }),
        success: AgentProfilesStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentProfileAuthStart",
          summary: "Start interactive login or credential verification for an external agent account profile",
        }),
      ),
      HttpApiEndpoint.post("agentProfileAuthCancel", "/agent-backend/profiles/auth/cancel", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          advisor: ManagedProfileAdvisorSchema,
          flowID: Schema.optional(Schema.String),
        }),
        success: AgentProfilesStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentProfileAuthCancel",
          summary: "Cancel an active external agent account sign-in flow",
        }),
      ),
      HttpApiEndpoint.post("agentProfileAuthLogout", "/agent-backend/profiles/auth/logout", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({
          advisor: ManagedProfileAdvisorSchema,
          profileID: Schema.optional(Schema.String),
        }),
        success: AgentProfilesStatusSchema,
        error: errors,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "agentBackend.agentProfileAuthLogout",
          summary: "Sign out of an external agent account profile and clear its saved credentials",
        }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
