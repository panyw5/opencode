import { NonNegativeInt } from "@opencode-ai/core/schema"
import { SessionID } from "@/session/schema"
import { WorkspaceID } from "@/control-plane/schema"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { described } from "./metadata"
import { SyncCheckpoint } from "@/sync/checkpoint"
import { SyncHandoff } from "@/sync/handoff"

export class SyncCheckpointRequired extends Schema.ErrorClass<SyncCheckpointRequired>("SyncCheckpointRequired")(
  {
    code: Schema.Literal("SYNC_CHECKPOINT_REQUIRED"),
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class SyncReplayConflict extends Schema.ErrorClass<SyncReplayConflict>("SyncReplayConflict")(
  {
    code: Schema.Literal("SYNC_REPLAY_CONFLICT"),
    message: Schema.String,
    aggregateID: Schema.String,
    seq: NonNegativeInt,
  },
  { httpApiStatus: 409 },
) {}

const root = "/sync"
export const ReplayEvent = Schema.Struct({
  id: Schema.String,
  aggregateID: Schema.String,
  seq: NonNegativeInt,
  type: Schema.String,
  data: Schema.Record(Schema.String, Schema.Unknown),
})
export const ReplayPayload = Schema.Struct({
  directory: Schema.String,
  events: Schema.NonEmptyArray(ReplayEvent),
  workspaceImport: Schema.optional(Schema.Boolean),
  expectedWorkspace: Schema.optional(WorkspaceID),
})
export const ReplayResponse = Schema.Struct({
  sessionID: Schema.String,
  verified: Schema.optional(Schema.Literal(true)),
  workspaceID: Schema.optional(WorkspaceID),
  head: Schema.optional(SyncHandoff.Head),
})
export const SessionPayload = Schema.Struct({
  sessionID: SessionID,
  expectedWorkspace: Schema.optional(WorkspaceID),
  head: Schema.optional(SyncHandoff.Head),
})
export const Capabilities = Schema.Struct({
  version: Schema.Literal(1),
  projectID: Schema.String,
  workspaceID: Schema.optional(WorkspaceID),
  workspaceImport: Schema.Literal("verified-prefix-v1"),
  workspaceHandoff: Schema.Literal("checked-head-v1"),
})
export const StealResponse = Schema.Struct({ sessionID: SessionID, workspaceID: WorkspaceID })
export const HistoryPayload = Schema.Record(Schema.String, NonNegativeInt)
export const HistoryEvent = Schema.Struct({
  id: Schema.String,
  aggregate_id: Schema.String,
  seq: NonNegativeInt,
  type: Schema.String,
  data: Schema.Record(Schema.String, Schema.Unknown),
})

export const SyncPaths = {
  start: `${root}/start`,
  replay: `${root}/replay`,
  steal: `${root}/steal`,
  history: `${root}/history`,
  checkpoint: `${root}/checkpoint`,
  capabilities: `${root}/capabilities`,
} as const

export const SyncApi = HttpApi.make("sync")
  .add(
    HttpApiGroup.make("sync")
      .add(
        HttpApiEndpoint.get("capabilities", SyncPaths.capabilities, {
          query: WorkspaceRoutingQuery,
          success: Capabilities,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "sync.capabilities",
            summary: "Inspect scoped sync import capabilities",
            description:
              "Metadata-only peer negotiation. Verified workspace imports must target this exact project/workspace scope.",
          }),
        ),
        HttpApiEndpoint.post("checkpoint", SyncPaths.checkpoint, {
          query: WorkspaceRoutingQuery,
          payload: Schema.Record(Schema.String, Schema.String),
          success: SyncCheckpoint.Packet,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "sync.checkpoint",
            summary: "Reconcile authorized workspace projections",
            description:
              "Versioned authoritative manifest and changed current projections. Pull only; no replay upload. Peers must support this protocol to reconcile scope revocation.",
          }),
        ),
        HttpApiEndpoint.post("start", SyncPaths.start, {
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Workspace sync started"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "sync.start",
            summary: "Start workspace sync",
            description: "Start sync loops for workspaces in the current project that have active sessions.",
          }),
        ),
        HttpApiEndpoint.post("replay", SyncPaths.replay, {
          query: WorkspaceRoutingQuery,
          payload: ReplayPayload,
          success: described(ReplayResponse, "Replayed sync events"),
          error: [HttpApiError.BadRequest, SyncReplayConflict],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "sync.replay",
            summary: "Replay sync events",
            description:
              "Validate and replay a complete sync event history. Workspace imports require a matching stored prefix; divergent or unprovable history returns SYNC_REPLAY_CONFLICT without merging.",
          }),
        ),
        HttpApiEndpoint.post("steal", SyncPaths.steal, {
          query: WorkspaceRoutingQuery,
          payload: SessionPayload,
          success: described(StealResponse, "Session stolen into workspace"),
          error: [HttpApiError.BadRequest, SyncReplayConflict],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "sync.steal",
            summary: "Steal session into workspace",
            description:
              "Atomically finalize verified workspace import using the replay head. Missing, stale or conflicting ownership/history is rejected without writing an event.",
          }),
        ),
        HttpApiEndpoint.post("history", SyncPaths.history, {
          query: WorkspaceRoutingQuery,
          payload: HistoryPayload,
          success: described(Schema.Array(HistoryEvent), "Sync events"),
          error: [HttpApiError.BadRequest, SyncCheckpointRequired],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "sync.history.list",
            summary: "List sync events",
            description:
              "List sync events for all aggregates. Keys are aggregate IDs the client already knows about, values are the last known sequence ID. Events with seq > value are returned for those aggregates. Aggregates not listed in the input get their full history.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "sync",
          description: "Experimental HttpApi sync routes.",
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
