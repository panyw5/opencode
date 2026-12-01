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
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
