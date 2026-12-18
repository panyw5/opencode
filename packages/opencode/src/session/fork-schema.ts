import { Schema, type Types } from "effect"
import { SessionID, MessageID } from "./schema"
import { Advisor } from "./external-schema"
import { ProjectID, LocationID } from "@/project/schema"
import { WorkspaceID } from "@/control-plane/schema"

export const ForkID = Schema.String.check(Schema.isStartsWith("fork_")).pipe(Schema.brand("ForkID"))
export type ForkID = typeof ForkID.Type
export const RequestID = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand("ForkRequestID"),
)
export const Anchor = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("message"),
    store: Schema.Literals(["legacy", "v2"]),
    messageID: Schema.String,
    side: Schema.Literals(["before", "after"]),
  }),
  Schema.Struct({ kind: Schema.Literal("end"), basis: Schema.Literals(["local-snapshot", "agent-tail"]) }),
])
export type Anchor = typeof Anchor.Type
export const Strategy = Schema.Literals(["native-copy", "acp-native", "cli-native", "context-seed"])
export const Target = Schema.Struct({
  backend: Schema.Literals(["native", "acp", "cli"]),
  advisor: Schema.optional(Advisor),
  model: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
})
export const Request = Schema.Struct({
  requestID: RequestID,
  sourceSessionID: SessionID,
  anchor: Anchor,
  strategy: Strategy,
  target: Target,
  expectedSnapshot: Schema.optional(Schema.String),
  seedConsent: Schema.optional(Schema.Struct({ previewHash: Schema.String, acceptOmissions: Schema.Boolean })),
})
export type Request = typeof Request.Type
export const LegacyInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  requestID: Schema.optional(RequestID),
  anchor: Schema.optional(Anchor),
  strategy: Schema.optional(Strategy),
  target: Schema.optional(Target),
  expectedSnapshot: Schema.optional(Schema.String),
  seedConsent: Schema.optional(Schema.Struct({ previewHash: Schema.String, acceptOmissions: Schema.Boolean })),
})
export type LegacyInput = typeof LegacyInput.Type
export const Endpoint = Schema.Struct({
  timeCreated: Schema.optional(Schema.Number),
  projectID: ProjectID,
  locationID: Schema.optional(LocationID),
  workspaceID: Schema.optional(WorkspaceID),
  directory: Schema.String,
})
export const Failure = Schema.Struct({ code: Schema.String, message: Schema.String, retryable: Schema.Boolean })
export const Info = Schema.Struct({
  id: ForkID,
  requestID: RequestID,
  requestScope: Schema.String,
  requestHash: Schema.String,
  sourceSessionID: SessionID,
  targetSessionID: SessionID,
  source: Endpoint,
  target: Endpoint,
  sourceKind: Schema.Literals(["native", "subagent", "acp", "cli", "consultation", "v2"]),
  targetBackend: Target,
  strategy: Strategy,
  origin: Schema.Literals(["fork", "transfer-copy"]),
  requestedAnchor: Anchor,
  resolvedAnchor: Schema.Struct({
    store: Schema.Literals(["legacy", "v2", "remote"]),
    cutoffID: Schema.NullOr(Schema.String),
    count: Schema.Int,
    digest: Schema.String,
    precision: Schema.Literals(["exact-local", "agent-tail"]),
    time: Schema.Number,
  }),
  status: Schema.Literals(["preparing", "ready", "failed"]),
  phase: Schema.String,
  attempt: Schema.Int,
  ownerPID: Schema.optional(Schema.Int),
  ownerHost: Schema.optional(Schema.String),
  revision: Schema.Int,
  timeCreated: Schema.Number,
  timeUpdated: Schema.Number,
  sourceDeleted: Schema.optional(Schema.Number),
  targetDeleted: Schema.optional(Schema.Number),
  remoteSessionID: Schema.optional(Schema.String),
  remoteOutcome: Schema.optional(Schema.Literals(["not-requested", "unknown", "known"])),
  adapter: Schema.optional(Schema.String),
  sdk: Schema.optional(Schema.String),
  capabilities: Schema.optional(Schema.Struct({ loadSession: Schema.Boolean, fork: Schema.Boolean })),
  seed: Schema.optional(
    Schema.Struct({
      version: Schema.Int,
      hash: Schema.String,
      omissions: Schema.Array(Schema.String),
      delivery: Schema.Literals(["pending", "admitted", "unknown"]),
      messageID: Schema.optional(MessageID),
    }),
  ),
  error: Schema.optional(Failure),
}).annotate({ identifier: "SessionFork" })
export type Info = Types.DeepMutable<typeof Info.Type>

export class ForkError extends Schema.TaggedErrorClass<ForkError>()("ForkError", {
  code: Schema.String,
  message: Schema.String,
  forkID: Schema.optional(ForkID),
}) {}
