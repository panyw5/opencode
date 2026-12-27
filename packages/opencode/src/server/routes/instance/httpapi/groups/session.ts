import { Permission } from "@/permission"
import { PermissionID } from "@/permission/schema"
import { LocationID } from "@/project/schema"
import { Plugin } from "@/plugin"
import { ModelID, ProviderID } from "@/provider/schema"
import { Session } from "@/session/session"
import * as GraphSchema from "@/session/graph-schema"
import { Info as ForkInfo, ForkID, Request as ForkRequest } from "@/session/fork-schema"
import { ProjectID } from "@/project/schema"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { SessionStatus } from "@/session/status"
import { SessionTransfer } from "@/session/transfer"
import { ExternalSessionState } from "@/session/external-schema"
import { ChannelOptions, ChannelUpdateInput } from "@/session/channel-schema"
import { SessionSummary } from "@/session/summary"
import { SessionQuickQA } from "@/session/quick-qa"
import { Todo } from "@/session/todo"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Snapshot } from "@/snapshot"
import { Schema, Struct } from "effect"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
  WorkspaceRoutingQueryFields,
} from "../middleware/workspace-routing"
import {
  ApiNotFoundError,
  ConflictError,
  InvalidRequestError,
  PermissionNotFoundError,
  SessionBusyError,
  SessionForkError,
} from "../errors"
import { described } from "./metadata"
import { QueryBoolean } from "./query"

const root = "/session"
export const GraphQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  focus: Schema.optional(SessionID),
  scope: Schema.optional(Schema.Literals(["directory", "location", "project"])),
  projectID: Schema.optional(ProjectID),
  locationID: Schema.optional(LocationID),
  direction: Schema.optional(Schema.Literals(["ancestors", "descendants", "both"])),
  relationTypes: Schema.optional(Schema.String),
  depth: Schema.optional(Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 32 }))),
  limit: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 1000 })),
  ),
  cursor: Schema.optional(Schema.String),
})
export const ListQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  locationID: Schema.optional(LocationID),
  scope: Schema.optional(Schema.Literals(["project"])),
  path: Schema.optional(Schema.String),
  roots: Schema.optional(QueryBoolean),
  start: Schema.optional(Schema.NumberFromString),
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
export const DiffQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  ...Struct.omit(SessionSummary.DiffInput.fields, ["sessionID"]),
})
export const MessagesQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  limit: Schema.optional(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  before: Schema.optional(Schema.String),
})
export const OverviewQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  limit: Schema.optional(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
})
export const SessionOverview = Schema.Struct({
  session: Session.Info,
  messages: Schema.Array(MessageV2.WithParts),
  nextCursor: Schema.optional(Schema.String),
  children: Schema.Array(Session.Info),
  todo: Schema.Array(Todo.Info),
  userMessageIndex: Schema.Array(MessageV2.UserIndexItem),
})
export const StatusMap = Schema.Record(Schema.String, SessionStatus.Info)
export const MathWorkerQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  project: Schema.optional(Schema.String),
})
export const MathDetailKind = Schema.Literals(["facts", "correct", "wrong", "error"])
export const MathDetailsQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  project: Schema.String,
  kind: MathDetailKind,
  offset: Schema.optional(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  limit: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
  ),
})
export const MathVerificationReport = Schema.Struct({
  summary: Schema.String,
  criticalErrors: Schema.Array(Schema.String),
  gaps: Schema.Array(Schema.String),
})
export const MathFactDetail = Schema.Struct({
  kind: Schema.Literal("fact"),
  id: Schema.String,
  factId: Schema.String,
  problemId: Schema.String,
  author: Schema.String,
  predecessors: Schema.Array(Schema.String),
  statement: Schema.String,
  proof: Schema.String,
  intuition: Schema.optional(Schema.String),
  glossaryIntroduces: Schema.Record(Schema.String, Schema.String),
})
export const MathVerificationDetail = Schema.Struct({
  kind: Schema.Literals(["correct", "wrong", "error"]),
  id: Schema.String,
  timestamp: Schema.String,
  workerSessionID: Schema.optional(Schema.String),
  statement: Schema.String,
  proof: Schema.optional(Schema.String),
  evidence: Schema.String,
  factId: Schema.optional(Schema.String),
  writeError: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  report: Schema.optional(MathVerificationReport),
})
export const MathDetailItem = Schema.Union([MathFactDetail, MathVerificationDetail])
export const MathDetailPage = Schema.Struct({
  kind: MathDetailKind,
  total: Schema.Number,
  offset: Schema.Number,
  limit: Schema.Number,
  items: Schema.Array(MathDetailItem),
})
export const MathFactGraph = Schema.Struct({
  nodes: Schema.Array(MathFactDetail),
  edges: Schema.Array(
    Schema.Struct({
      from: Schema.String,
      to: Schema.String,
    }),
  ),
})
export const MathWorkerStatus = Schema.Struct({
  sessionID: Schema.String,
  project: Schema.optional(Schema.String),
  parentSessionID: Schema.optional(Schema.String),
  alive: Schema.Boolean,
  state: Schema.Literals(["running", "stopping", "blocked", "dead", "missing"]),
  pid: Schema.optional(Schema.Number),
  round: Schema.optional(Schema.Number),
  last_fact_id: Schema.optional(Schema.String),
  last_rc: Schema.optional(Schema.NullOr(Schema.Number)),
  lastHeartbeatAt: Schema.optional(Schema.Number),
  logFile: Schema.optional(Schema.String),
  attachable: Schema.optional(Schema.Boolean),
  restartable: Schema.optional(Schema.Boolean),
  stopRequested: Schema.optional(Schema.Boolean),
  transcriptUpdatedAt: Schema.optional(Schema.Number),
  model: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  startedAt: Schema.optional(Schema.Number),
  cost: Schema.optional(Schema.Number),
  tokens: Schema.optional(Schema.Number),
  taskUpdatedAt: Schema.optional(Schema.Number),
  taskPreview: Schema.optional(Schema.String),
  factCount: Schema.optional(Schema.Number),
  verificationCorrect: Schema.optional(Schema.Number),
  verificationWrong: Schema.optional(Schema.Number),
  verificationError: Schema.optional(Schema.Number),
  latestVerification: Schema.optional(Schema.String),
  verifierModel: Schema.optional(Schema.String),
  noProgressRounds: Schema.optional(Schema.Number),
  verificationErrorStreak: Schema.optional(Schema.Number),
  blockedReason: Schema.optional(Schema.String),
  blockedAt: Schema.optional(Schema.Number),
  generation: Schema.optional(Schema.Number),
  blockedTaskFingerprint: Schema.optional(Schema.String),
  lastOutcome: Schema.optional(Schema.Literals(["completed", "blocked", "failed", "superseded"])),
  lastSummary: Schema.optional(Schema.String),
})
export const MathWorkerEnsurePayload = Schema.Struct({
  model: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  verifierModel: Schema.optional(Schema.String),
  reEnable: Schema.optional(Schema.Boolean),
})
export const MathWorkerStopPayload = Schema.Struct({ force: Schema.optional(Schema.Boolean) })
export const MathWorkerEventPayload = Schema.Struct({
  eventID: Schema.String,
  kind: Schema.Literals(["progress", "completed", "blocked", "failed"]),
  round: Schema.Number,
  factID: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  summary: Schema.String,
  generation: Schema.Number,
  taskFingerprint: Schema.String,
})
export const MathWorkerTaskInfo = Schema.Struct({
  sessionID: Schema.String,
  project: Schema.String,
  task: Schema.String,
  updatedAt: Schema.Number,
})
export const MathWorkerTaskPayload = Schema.Struct({ task: Schema.String })
export const UpdatePayload = Schema.Struct({
  title: Schema.optional(Schema.String),
  permission: Schema.optional(Permission.Ruleset),
  injectTaskContext: Schema.optional(Schema.Boolean),
  time: Schema.optional(
    Schema.Struct({
      archived: Schema.optional(Schema.NullOr(Session.ArchivedTimestamp)),
      /**
       * Pass a timestamp to mark the session as favorited; pass null to
       * clear the favorite flag.
       */
      favorited: Schema.optional(Schema.NullOr(NonNegativeInt)),
    }),
  ),
})
export const ForkPayload = Schema.Struct(Struct.omit(Session.ForkInput.fields, ["sessionID"]))
export const AbortPayload = Schema.Struct({
  mode: Schema.optional(Schema.Literals(["full", "pause"])),
})
export const InitPayload = Schema.Struct({
  modelID: ModelID,
  providerID: ProviderID,
  messageID: MessageID,
})
export const SummarizePayload = Schema.Struct({
  providerID: ProviderID,
  modelID: ModelID,
  auto: Schema.optional(Schema.Boolean),
})
const CompleteModelRef = Schema.Struct({ providerID: ProviderID, modelID: ModelID })
export const CompletePayload = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(20_000)),
  sessionID: Schema.optional(SessionID),
  model: Schema.optional(CompleteModelRef),
  sessionModel: Schema.optional(CompleteModelRef),
  avoid: Schema.optional(Schema.Array(Schema.String.check(Schema.isMaxLength(1000))).check(Schema.isMaxLength(10))),
})
export const CompleteErrorCode = Schema.Literals(["unavailable", "timeout", "failed"])
export const CompleteResult = Schema.Struct({
  text: Schema.String,
  providerID: Schema.optional(Schema.String),
  modelID: Schema.optional(Schema.String),
  error: Schema.optional(
    Schema.Struct({
      code: CompleteErrorCode,
      message: Schema.String,
    }),
  ),
}).annotate({ identifier: "SessionCompleteResult" })
export const PromptPayload = Schema.Struct(Struct.omit(SessionPrompt.PromptInput.fields, ["sessionID"]))
export const CommandPayload = Schema.Struct(Struct.omit(SessionPrompt.CommandInput.fields, ["sessionID"]))
export const ShellPayload = Schema.Struct(Struct.omit(SessionPrompt.ShellInput.fields, ["sessionID"]))
export const RevertPayload = Schema.Struct(Struct.omit(SessionRevert.RevertInput.fields, ["sessionID"]))
export const PermissionResponsePayload = Schema.Struct({
  response: Permission.Reply,
})
export const AdvisorInterventionPayload = Schema.Struct({
  callID: Schema.String,
})
export const AdvisorInterventionMessagePayload = Schema.Struct({
  callID: Schema.String,
  message: Schema.String,
})
export const HookControlPayload = Plugin.HookControlInput
export const ExternalSessionPayload = Schema.Struct({ messageID: MessageID, partID: PartID })
export const ExternalControlPayload = Schema.Struct({
  action: Schema.Literals(["status", "start", "message", "finish", "stop"]),
  message: Schema.optional(Schema.String),
  requestID: Schema.optional(Schema.String),
})
export const StopAfterStepPayload = Schema.Struct({
  messageID: Schema.optional(Schema.String),
})

export const QuickQAListQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  sessionIDs: Schema.String,
})

export const SessionPaths = {
  list: root,
  status: `${root}/status`,
  complete: `${root}/complete`,
  quickQAList: `${root}/quick-qa`,
  quickQAItem: `${root}/quick-qa/:qaID`,
  get: `${root}/:sessionID`,
  children: `${root}/:sessionID/children`,
  mathWorkers: `${root}/:sessionID/math-workers`,
  mathDetails: `${root}/:sessionID/math-details`,
  mathFactGraph: `${root}/:sessionID/math-fact-graph`,
  mathWorkerEnsure: `${root}/:sessionID/math-workers/:workerID/ensure`,
  mathWorkerStop: `${root}/:sessionID/math-workers/:workerID/stop`,
  mathWorkerEvent: `${root}/:sessionID/math-workers/:workerID/event`,
  mathWorkerTask: `${root}/:sessionID/math-workers/:workerID/task`,
  todo: `${root}/:sessionID/todo`,
  diff: `${root}/:sessionID/diff`,
  messages: `${root}/:sessionID/message`,
  userMessageIndex: `${root}/:sessionID/user-message-index`,
  overview: `${root}/:sessionID/overview`,
  message: `${root}/:sessionID/message/:messageID`,
  create: root,
  remove: `${root}/:sessionID`,
  update: `${root}/:sessionID`,
  fork: `${root}/:sessionID/fork`,
  transfer: `${root}/:sessionID/transfer`,
  abort: `${root}/:sessionID/abort`,
  channel: `${root}/:sessionID/channel`,
  flush: `${root}/:sessionID/flush`,
  stopAfterStep: `${root}/:sessionID/stop-after-step`,
  hooks: `${root}/:sessionID/hooks`,
  share: `${root}/:sessionID/share`,
  init: `${root}/:sessionID/init`,
  summarize: `${root}/:sessionID/summarize`,
  generateTitle: `${root}/:sessionID/generate_title`,
  prompt: `${root}/:sessionID/message`,
  promptAsync: `${root}/:sessionID/prompt_async`,
  command: `${root}/:sessionID/command`,
  shell: `${root}/:sessionID/shell`,
  revert: `${root}/:sessionID/revert`,
  unrevert: `${root}/:sessionID/unrevert`,
  permissions: `${root}/:sessionID/permissions/:permissionID`,
  deleteMessage: `${root}/:sessionID/message/:messageID`,
  deletePart: `${root}/:sessionID/message/:messageID/part/:partID`,
  updatePart: `${root}/:sessionID/message/:messageID/part/:partID`,
  advisorInterventionStart: `${root}/:sessionID/advisor-intervention/start`,
  advisorInterventionMessage: `${root}/:sessionID/advisor-intervention/message`,
  advisorInterventionFinish: `${root}/:sessionID/advisor-intervention/finish`,
  externalSession: `${root}/:sessionID/external-session`,
  externalControl: `${root}/:sessionID/external-control`,
} as const

export const SessionApi = HttpApi.make("session")
  .add(
    HttpApiGroup.make("session")
      .add(
        HttpApiEndpoint.get("graph", "/session/graph", {
          query: GraphQuery,
          success: GraphSchema.Page,
          error: [HttpApiError.BadRequest, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.graph",
            summary: "Query session relationship graph",
            description:
              "Metadata-only scoped graph. Comma-separated relationTypes: fork,subagent,consultation. Defaults depth=2/limit=100; maxima 32/1000. Ancestor paths take priority. A stale cursor requires reconciliation from page one.",
          }),
        ),
        HttpApiEndpoint.get("quickQAList", SessionPaths.quickQAList, {
          query: QuickQAListQuery,
          success: described(Schema.Array(SessionQuickQA.Item), "Quick Q&A items for the requested sessions"),
          error: [HttpApiError.BadRequest],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.quickQAList",
            summary: "List quick Q&A annotations",
            description: "Query persisted inline quick Q&A annotations for one or more comma-separated session IDs.",
          }),
        ),
        HttpApiEndpoint.put("quickQAUpsert", SessionPaths.quickQAItem, {
          params: { qaID: Schema.String },
          query: WorkspaceRoutingQuery,
          payload: SessionQuickQA.Item,
          success: described(SessionQuickQA.Item, "Persisted quick Q&A item"),
          error: [HttpApiError.BadRequest],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.quickQAUpsert",
            summary: "Upsert quick Q&A annotation",
            description: "Create or update an inline quick Q&A annotation in SQLite.",
          }),
        ),
        HttpApiEndpoint.delete("quickQARemove", SessionPaths.quickQAItem, {
          params: { qaID: Schema.String },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Whether the quick Q&A annotation was deleted"),
          error: [HttpApiError.BadRequest],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.quickQARemove",
            summary: "Delete quick Q&A annotation",
            description: "Delete an inline quick Q&A annotation from SQLite.",
          }),
        ),
        HttpApiEndpoint.get("forkCapabilities", "/session/:sessionID/fork-capabilities", {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: GraphSchema.Capabilities,
          error: [HttpApiError.BadRequest, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.forkCapabilities",
            summary: "Inspect fork strategies",
            description:
              "Conservative capabilities without launching adapters or loading history. check-required is not negotiated support; preview/create must validate history and ACP initialize/load/fork.",
          }),
        ),
        HttpApiEndpoint.post("forkPreview", "/session/:sessionID/fork-preview", {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: Schema.Struct(Struct.omit(ForkRequest.fields, ["sourceSessionID"])),
          success: GraphSchema.Preview,
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.forkPreview", summary: "Preview fork context and omissions" }),
        ),
        HttpApiEndpoint.get("forkOperation", "/session/fork/:forkID", {
          params: { forkID: ForkID },
          query: WorkspaceRoutingQuery,
          success: ForkInfo,
          error: [HttpApiError.BadRequest, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.forkOperation", summary: "Read a scoped fork operation" }),
        ),
        HttpApiEndpoint.post("forkRetry", "/session/fork/:forkID/retry", {
          params: { forkID: ForkID },
          query: WorkspaceRoutingQuery,
          success: Session.Info,
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.forkRetry", summary: "Explicitly retry a recoverable fork" }),
        ),
        HttpApiEndpoint.post("forkCancel", "/session/fork/:forkID/cancel", {
          params: { forkID: ForkID },
          query: WorkspaceRoutingQuery,
          success: ForkInfo,
          error: [HttpApiError.BadRequest, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.forkCancel", summary: "Cancel a preparing or failed fork" }),
        ),
        HttpApiEndpoint.get("list", SessionPaths.list, {
          query: ListQuery,
          success: described(Schema.Array(Session.ListItem), "List of sessions"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.list",
            summary: "List sessions",
            description: "Get a list of all OpenCode sessions, sorted by most recently updated.",
          }),
        ),
        HttpApiEndpoint.get("status", SessionPaths.status, {
          query: WorkspaceRoutingQuery,
          success: described(StatusMap, "Get session status"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.status",
            summary: "Get session status",
            description: "Retrieve the current status of all sessions, including active, idle, and completed states.",
          }),
        ),
        HttpApiEndpoint.post("complete", SessionPaths.complete, {
          query: WorkspaceRoutingQuery,
          payload: CompletePayload,
          success: described(CompleteResult, "Inline completion for the composer draft"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.complete",
            summary: "Complete composer draft",
            description:
              "Predict ghost text for the message composer from the draft and recent session context. An empty draft predicts the next user message.",
          }),
        ),
        HttpApiEndpoint.get("get", SessionPaths.get, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Get session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.get",
            summary: "Get session",
            description: "Retrieve detailed information about a specific OpenCode session.",
          }),
        ),
        HttpApiEndpoint.get("children", SessionPaths.children, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(Session.Info), "List of children"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.children",
            summary: "Get session children",
            description: "Retrieve all child sessions that were forked from the specified parent session.",
          }),
        ),
        HttpApiEndpoint.get("mathWorkers", SessionPaths.mathWorkers, {
          params: { sessionID: SessionID },
          query: MathWorkerQuery,
          success: described(Schema.Array(MathWorkerStatus), "List Math Mode workers"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.mathWorkers",
            summary: "Get Math Mode workers",
            description: "Reconcile durable math-worker child sessions with detached process status.",
          }),
        ),
        HttpApiEndpoint.get("mathDetails", SessionPaths.mathDetails, {
          params: { sessionID: SessionID },
          query: MathDetailsQuery,
          success: described(MathDetailPage, "Math Mode fact and verification details"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.mathDetails",
            summary: "Get Math Mode details",
            description: "List accepted facts or proof verification records for a Math Mode project.",
          }),
        ),
        HttpApiEndpoint.get("mathFactGraph", SessionPaths.mathFactGraph, {
          params: { sessionID: SessionID },
          query: MathWorkerQuery,
          success: described(MathFactGraph, "Math Mode verified fact graph"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.mathFactGraph",
            summary: "Get Math Mode fact graph",
            description: "Return all active verifier-accepted facts and their predecessor edges.",
          }),
        ),
        HttpApiEndpoint.post("mathWorkerEnsure", SessionPaths.mathWorkerEnsure, {
          params: { sessionID: SessionID, workerID: SessionID },
          query: MathWorkerQuery,
          payload: Schema.optional(MathWorkerEnsurePayload),
          success: described(MathWorkerStatus, "Ensured Math Mode worker"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.mathWorkerEnsure",
            summary: "Ensure Math Mode worker",
            description:
              "Restart an unexpectedly dead worker using its existing durable session identity. A deliberate stop requires explicit reEnable.",
          }),
        ),
        HttpApiEndpoint.post("mathWorkerStop", SessionPaths.mathWorkerStop, {
          params: { sessionID: SessionID, workerID: SessionID },
          query: MathWorkerQuery,
          payload: Schema.optional(MathWorkerStopPayload),
          success: described(MathWorkerStatus, "Stopped Math Mode worker"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.mathWorkerStop",
            summary: "Stop Math Mode worker",
            description: "Request a round-boundary stop or force-kill the detached worker process group.",
          }),
        ),
        HttpApiEndpoint.post("mathWorkerEvent", SessionPaths.mathWorkerEvent, {
          params: { sessionID: SessionID, workerID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: MathWorkerEventPayload,
          success: described(HttpApiSchema.NoContent, "Math worker event accepted"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.math_worker_event",
            summary: "Report Math Mode worker event",
            description: "Idempotently enqueue a detached Math Mode worker event for its parent session.",
          }),
        ),
        HttpApiEndpoint.get("mathWorkerTaskGet", SessionPaths.mathWorkerTask, {
          params: { sessionID: SessionID, workerID: SessionID },
          query: MathWorkerQuery,
          success: described(MathWorkerTaskInfo, "Math Mode worker task"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.mathWorkerTaskGet",
            summary: "Get Math Mode worker task",
            description: "Read the durable TASK body used at the start of each worker round.",
          }),
        ),
        HttpApiEndpoint.put("mathWorkerTaskUpdate", SessionPaths.mathWorkerTask, {
          params: { sessionID: SessionID, workerID: SessionID },
          query: MathWorkerQuery,
          payload: MathWorkerTaskPayload,
          success: described(MathWorkerTaskInfo, "Updated Math Mode worker task"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.mathWorkerTaskUpdate",
            summary: "Update Math Mode worker task",
            description: "Atomically replace the durable TASK body for the worker's next round.",
          }),
        ),
        HttpApiEndpoint.get("todo", SessionPaths.todo, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(Todo.Info), "Todo list"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.todo",
            summary: "Get session todos",
            description: "Retrieve the todo list associated with a specific session, showing tasks and action items.",
          }),
        ),
        HttpApiEndpoint.get("diff", SessionPaths.diff, {
          params: { sessionID: SessionID },
          query: DiffQuery,
          success: described(Schema.Array(Snapshot.FileDiff), "Successfully retrieved diff"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.diff",
            summary: "Get message diff",
            description: "Get the file changes (diff) that resulted from a specific user message in the session.",
          }),
        ),
        HttpApiEndpoint.get("messages", SessionPaths.messages, {
          params: { sessionID: SessionID },
          query: MessagesQuery,
          success: described(Schema.Array(MessageV2.WithParts), "List of messages"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.messages",
            summary: "Get session messages",
            description: "Retrieve all messages in a session, including user prompts and AI responses.",
          }),
        ),
        HttpApiEndpoint.get("userMessageIndex", SessionPaths.userMessageIndex, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(MessageV2.UserIndexItem), "User message navigation index"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.userMessageIndex",
            summary: "Get user message index",
            description: "Retrieve bounded user message previews for navigation without loading assistant history.",
          }),
        ),
        HttpApiEndpoint.get("overview", SessionPaths.overview, {
          params: { sessionID: SessionID },
          query: OverviewQuery,
          success: described(SessionOverview, "Session overview"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.overview",
            summary: "Get session overview",
            description:
              "Retrieve the session first-screen data in a single response: session info, latest messages page, children, todos, and user message index.",
          }),
        ),
        HttpApiEndpoint.get("message", SessionPaths.message, {
          params: { sessionID: SessionID, messageID: MessageID },
          query: WorkspaceRoutingQuery,
          success: described(MessageV2.WithParts, "Message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.message",
            summary: "Get message",
            description: "Retrieve a specific message from a session by its message ID.",
          }),
        ),
        HttpApiEndpoint.post("create", SessionPaths.create, {
          query: WorkspaceRoutingQuery,
          payload: [HttpApiSchema.NoContent, Session.CreateInput],
          success: described(Session.Info, "Successfully created session"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.create",
            summary: "Create session",
            description: "Create a new OpenCode session for interacting with AI assistants and managing conversations.",
          }),
        ),
        HttpApiEndpoint.delete("remove", SessionPaths.remove, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Successfully deleted session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.delete",
            summary: "Delete session",
            description: "Delete a session and permanently remove all associated data, including messages and history.",
          }),
        ),
        HttpApiEndpoint.patch("update", SessionPaths.update, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: UpdatePayload,
          success: described(Session.Info, "Successfully updated session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.update",
            summary: "Update session",
            description: "Update properties of an existing session, such as title or other metadata.",
          }),
        ),
        HttpApiEndpoint.post("fork", SessionPaths.fork, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: Schema.optional(ForkPayload),
          success: described(Session.Info, "200"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.fork",
            summary: "Fork session",
            description: "Create a new session by forking an existing session at a specific message point.",
          }),
        ),
        HttpApiEndpoint.post("transfer", SessionPaths.transfer, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SessionTransfer.Payload,
          success: described(Session.Info, "Transferred session"),
          error: [InvalidRequestError, ApiNotFoundError, ConflictError, SessionBusyError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.transfer",
            summary: "Transfer session",
            description: "Move or copy an idle session to a different registered local project.",
          }),
        ),
        HttpApiEndpoint.post("abort", SessionPaths.abort, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: Schema.optional(AbortPayload),
          success: described(Schema.Boolean, "Aborted session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.abort",
            summary: "Abort session",
            description:
              "Abort an active session. Mode 'full' (default) stops the session and all child background jobs and pauses automatic wake-ups; mode 'pause' stops only the foreground turn so background jobs continue and can wake the session later.",
          }),
        ),
        HttpApiEndpoint.get("channel", SessionPaths.channel, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(ChannelOptions, "Channel models and modes"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.channel",
            summary: "Get session channel options",
            description: "Return the external ACP agent models and modes available to a channel session.",
          }),
        ),
        HttpApiEndpoint.patch("channelUpdate", SessionPaths.channel, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: ChannelUpdateInput,
          success: described(Schema.Boolean, "Channel selection updated"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.channelUpdate",
            summary: "Update session channel selection",
            description: "Apply a model or mode selection to the session's external ACP agent.",
          }),
        ),
        HttpApiEndpoint.post("flush", SessionPaths.flush, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(HttpApiSchema.NoContent, "Queued prompts accepted"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.flush",
            summary: "Flush queued prompts",
            description:
              "Interrupt the active run (if any) and immediately process queued user prompts instead of waiting for the current step to finish.",
          }),
        ),
        HttpApiEndpoint.post("stopAfterStep", SessionPaths.stopAfterStep, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: Schema.optional(StopAfterStepPayload),
          success: described(Schema.Boolean, "Stop-after-step latch armed"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.stopAfterStep",
            summary: "Arm stop-after-step",
            description:
              "Arm a latch so tool calls the model emits for the given assistant message (or any tool call when no messageID is given) are blocked from executing and the current step ends the turn.",
          }),
        ),
        HttpApiEndpoint.delete("clearStopAfterStep", SessionPaths.stopAfterStep, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Stop-after-step latch cleared"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.clearStopAfterStep",
            summary: "Clear stop-after-step",
            description: "Remove a previously armed stop-after-step latch.",
          }),
        ),
        HttpApiEndpoint.get("hooks", SessionPaths.hooks, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(Plugin.HookControl), "List session hook controls"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.hooks",
            summary: "List session hook controls",
            description:
              "List temporary hook controls for a session. Controls are in-memory and only affect the current server process.",
          }),
        ),
        HttpApiEndpoint.post("hookControl", SessionPaths.hooks, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: HookControlPayload,
          success: described(Schema.Array(Plugin.HookControl), "Updated session hook controls"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.hookControl",
            summary: "Set session hook control",
            description:
              "Enable or disable a plugin hook for this session. Omitting plugin targets all plugins; event narrows event hooks to one event type.",
          }),
        ),
        HttpApiEndpoint.post("init", SessionPaths.init, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: InitPayload,
          success: described(Schema.Boolean, "200"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.init",
            summary: "Initialize session",
            description:
              "Analyze the current application and create an AGENTS.md file with project-specific agent configurations.",
          }),
        ),
        HttpApiEndpoint.post("share", SessionPaths.share, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Successfully shared session"),
          error: [HttpApiError.InternalServerError, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.share",
            summary: "Share session",
            description: "Create a shareable link for a session, allowing others to view the conversation.",
          }),
        ),
        HttpApiEndpoint.delete("unshare", SessionPaths.share, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Successfully unshared session"),
          error: [HttpApiError.InternalServerError, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.unshare",
            summary: "Unshare session",
            description: "Remove the shareable link for a session, making it private again.",
          }),
        ),
        HttpApiEndpoint.post("summarize", SessionPaths.summarize, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SummarizePayload,
          success: described(Schema.Boolean, "Summarized session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.summarize",
            summary: "Summarize session",
            description: "Generate a concise summary of the session using AI compaction to preserve key information.",
          }),
        ),
        HttpApiEndpoint.post("generateTitle", SessionPaths.generateTitle, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Generated session title"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.generate_title",
            summary: "Generate session title",
            description:
              "Generate or regenerate a session title from the session's user prompts using the title agent.",
          }),
        ),
        HttpApiEndpoint.post("prompt", SessionPaths.prompt, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: PromptPayload,
          success: described(MessageV2.WithParts, "Created message"),
          error: [HttpApiError.BadRequest, InvalidRequestError, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.prompt",
            summary: "Send message",
            description: "Create and send a new message to a session, streaming the AI response.",
          }),
        ),
        HttpApiEndpoint.post("promptAsync", SessionPaths.promptAsync, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: PromptPayload,
          success: described(HttpApiSchema.NoContent, "Prompt accepted"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.prompt_async",
            summary: "Send async message",
            description:
              "Create and send a new message to a session asynchronously, starting the session if needed and returning immediately.",
          }),
        ),
        HttpApiEndpoint.post("externalSession", SessionPaths.externalSession, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: ExternalSessionPayload,
          success: Session.Info,
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.external_session",
            summary: "Open an external CLI child session",
          }),
        ),
        HttpApiEndpoint.post("externalControl", SessionPaths.externalControl, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: ExternalControlPayload,
          success: ExternalSessionState,
          error: [InvalidRequestError, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.external_control",
            summary: "Control an external CLI child session",
          }),
        ),
        HttpApiEndpoint.post("advisorInterventionStart", SessionPaths.advisorInterventionStart, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: AdvisorInterventionPayload,
          success: described(Schema.Boolean, "Advisor intervention started"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.advisor_intervention_start",
            summary: "Start advisor intervention",
            description: "Keep an active Codex or Claude consultation open for user interaction.",
          }),
        ),
        HttpApiEndpoint.post("advisorInterventionMessage", SessionPaths.advisorInterventionMessage, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: AdvisorInterventionMessagePayload,
          success: described(Schema.Boolean, "Advisor message accepted"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.advisor_intervention_message",
            summary: "Send advisor intervention message",
            description: "Send a user message to an intervened Codex or Claude consultation.",
          }),
        ),
        HttpApiEndpoint.post("advisorInterventionFinish", SessionPaths.advisorInterventionFinish, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: AdvisorInterventionPayload,
          success: described(Schema.Boolean, "Advisor intervention finished"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.advisor_intervention_finish",
            summary: "Finish advisor intervention",
            description: "Return an intervened consultation to the OpenCode agent after its current turn completes.",
          }),
        ),
        HttpApiEndpoint.post("command", SessionPaths.command, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: CommandPayload,
          success: described(MessageV2.WithParts, "Created message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.command",
            summary: "Send command",
            description: "Send a new command to a session for execution by the AI assistant.",
          }),
        ),
        HttpApiEndpoint.post("shell", SessionPaths.shell, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: ShellPayload,
          success: described(MessageV2.WithParts, "Created message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError, SessionForkError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.shell",
            summary: "Run shell command",
            description: "Execute a shell command within the session context and return the AI's response.",
          }),
        ),
        HttpApiEndpoint.post("revert", SessionPaths.revert, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: RevertPayload,
          success: described(Session.Info, "Updated session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.revert",
            summary: "Revert message",
            description:
              "Revert a specific message in a session, undoing its effects and restoring the previous state.",
          }),
        ),
        HttpApiEndpoint.post("unrevert", SessionPaths.unrevert, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Updated session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.unrevert",
            summary: "Restore reverted messages",
            description: "Restore all previously reverted messages in a session.",
          }),
        ),
        HttpApiEndpoint.post("permissionRespond", SessionPaths.permissions, {
          params: { sessionID: SessionID, permissionID: PermissionID },
          query: WorkspaceRoutingQuery,
          payload: PermissionResponsePayload,
          success: described(Schema.Boolean, "Permission processed successfully"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, PermissionNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "permission.respond",
            summary: "Respond to permission",
            description: "Approve or deny a permission request from the AI assistant.",
            deprecated: true,
          }),
        ),
        HttpApiEndpoint.delete("deleteMessage", SessionPaths.deleteMessage, {
          params: { sessionID: SessionID, messageID: MessageID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Successfully deleted message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.deleteMessage",
            summary: "Delete message",
            description:
              "Permanently delete a specific message and all of its parts from a session without reverting file changes.",
          }),
        ),
        HttpApiEndpoint.delete("deletePart", SessionPaths.deletePart, {
          params: { sessionID: SessionID, messageID: MessageID, partID: PartID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Successfully deleted part"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "part.delete",
            description: "Delete a part from a message.",
          }),
        ),
        HttpApiEndpoint.patch("updatePart", SessionPaths.updatePart, {
          params: { sessionID: SessionID, messageID: MessageID, partID: PartID },
          query: WorkspaceRoutingQuery,
          payload: MessageV2.Part,
          success: described(MessageV2.Part, "Successfully updated part"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "part.update",
            description: "Update a part in a message.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "session",
          description: "Experimental HttpApi session routes.",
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
