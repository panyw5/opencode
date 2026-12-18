import { Schema } from "effect"
import { ProjectID, LocationID } from "@/project/schema"
import { WorkspaceID } from "@/control-plane/schema"
import { SessionID } from "./schema"
import { Anchor, Strategy, ForkID, Info as ForkInfo } from "./fork-schema"

export const Relation = Schema.Literals(["fork", "subagent", "consultation"])
export type Relation = typeof Relation.Type
export const Capability = Schema.Struct({
  strategy: Strategy,
  availability: Schema.Literals(["available", "unavailable", "check-required"]),
  anchors: Schema.Array(Schema.Literals(["before", "after", "local-snapshot", "agent-tail"])),
  reason: Schema.optional(Schema.String),
  restart: Schema.Literals(["supported", "check-required"]),
})
export const Capabilities = Schema.Struct({
  strategies: Schema.Array(Capability),
  warnings: Schema.Array(Schema.String),
  revalidateOnCreate: Schema.Literal(true),
}).annotate({ identifier: "SessionForkCapabilities" })
export type Capabilities = typeof Capabilities.Type
export const Node = Schema.Struct({
  id: SessionID,
  kind: Schema.Literals(["native", "subagent", "acp", "cli", "consultation", "v2", "unknown"]),
  access: Schema.Literals(["live", "deleted", "missing", "restricted"]),
  title: Schema.optional(Schema.String),
  projectID: Schema.optional(ProjectID),
  locationID: Schema.optional(LocationID),
  workspaceID: Schema.optional(WorkspaceID),
  directory: Schema.optional(Schema.String),
  archived: Schema.optional(Schema.Boolean),
  runtime: Schema.Literals(["idle", "busy", "retry", "unknown"]),
  openable: Schema.Boolean,
  fork: Schema.optional(
    Schema.Struct({ id: ForkID, status: Schema.Literals(["preparing", "ready", "failed"]), phase: Schema.String }),
  ),
  capabilities: Capabilities,
  unexpanded: Schema.Struct({ incoming: Schema.Int, outgoing: Schema.Int }),
}).annotate({ identifier: "SessionGraphNode" })
export type Node = typeof Node.Type
export const Edge = Schema.Struct({
  id: Schema.String,
  source: SessionID,
  target: SessionID,
  type: Relation,
  strategy: Schema.optional(Strategy),
  anchor: Schema.optional(Anchor),
  resolvedAnchor: Schema.optional(ForkInfo.fields.resolvedAnchor),
  precision: Schema.optional(Schema.Literals(["exact-local", "agent-tail"])),
  status: Schema.optional(Schema.Literals(["preparing", "ready", "failed"])),
  revision: Schema.optional(Schema.Int),
}).annotate({ identifier: "SessionGraphEdge" })
export type Edge = typeof Edge.Type
export const Page = Schema.Struct({
  nodes: Schema.Array(Node),
  edges: Schema.Array(Edge),
  ancestors: Schema.Array(SessionID),
  ancestorEdges: Schema.Array(Edge),
  ancestorsTruncated: Schema.Boolean,
  snapshotVersion: Schema.String,
  truncated: Schema.Boolean,
  nextCursor: Schema.optional(Schema.String),
}).annotate({ identifier: "SessionGraphPage" })
export type Page = typeof Page.Type
export const Preview = Schema.Struct({
  snapshot: Schema.String,
  previewHash: Schema.optional(Schema.String),
  omissions: Schema.Array(Schema.String),
  text: Schema.optional(Schema.String),
}).annotate({ identifier: "SessionForkPreview" })
