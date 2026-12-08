import { Schema } from "effect"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import { and, eq } from "drizzle-orm"
import type { Database } from "@/storage/db"
import { SessionTable } from "@/session/session.sql"
import { SessionID } from "@/session/schema"
import { Flag } from "@opencode-ai/core/flag/flag"
import { WorkspaceTable } from "@/control-plane/workspace.sql"
import type { Scope } from "@/session/graph-scope"
import { SyncEvent } from "."
import { EventSequenceTable, EventTable } from "./event.sql"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "sync.handoff" })
export const Head = Schema.Struct({ seq: NonNegativeInt, id: Schema.String })

function reject(aggregateID: string, seq: number, reason: string): never {
  log.warn("handoff fence rejected", { aggregateID, seq, reason })
  throw new SyncEvent.ReplayConflict({
    aggregateID,
    seq,
    message: "Workspace ownership or verified import history changed; replay and verify again before handoff.",
  })
}

export function scope(db: Database.TxOrDb, current: Scope, aggregateID: string) {
  const workspace =
    current.workspaceID && db.select().from(WorkspaceTable).where(eq(WorkspaceTable.id, current.workspaceID)).get()
  if (
    workspace
      ? workspace.project_id !== current.projectID
      : !current.workspaceID || Flag.OPENCODE_WORKSPACE_ID !== current.workspaceID
  )
    reject(aggregateID, 0, "workspace scope changed")
}

// Verified batches must cover the journal contiguously from zero. This durable
// witness is local protocol state, not an event to relay to another owner.
export function verified(db: Database.TxOrDb, current: Scope, events: SyncEvent.SerializedEvent[]) {
  const first = events[0]
  const last = events.at(-1)!
  scope(db, current, first.aggregateID)
  const row = db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, first.aggregateID)).get()
  const prior = row?.verified_import
  const session = db
    .select()
    .from(SessionTable)
    .where(eq(SessionTable.id, SessionID.make(first.aggregateID)))
    .get()
  if (session?.project_id !== current.projectID) reject(first.aggregateID, last.seq, "import session scope changed")
  if (row?.owner_id !== current.workspaceID) reject(first.aggregateID, last.seq, "import owner changed")
  if (
    first.seq !== 0 &&
    (!prior ||
      prior.projectID !== current.projectID ||
      prior.workspaceID !== current.workspaceID ||
      first.seq > prior.seq + 1)
  )
    reject(first.aggregateID, first.seq, "unverified prefix")
  const next = first.seq === 0 || !prior || last.seq >= prior.seq ? last : prior
  db.update(EventSequenceTable)
    .set({
      verified_import: { projectID: current.projectID, workspaceID: current.workspaceID!, seq: next.seq, id: next.id },
    })
    .where(eq(EventSequenceTable.aggregate_id, first.aggregateID))
    .run()
  log.info("verified import head persisted", {
    aggregateID: first.aggregateID,
    seq: next.seq,
    workspaceID: current.workspaceID,
  })
}

export function begin(db: Database.TxOrDb, current: Scope, events: SyncEvent.SerializedEvent[]) {
  const first = events[0]
  scope(db, current, first.aggregateID)
  if (first.seq === 0) return
  const prior = db
    .select()
    .from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, first.aggregateID))
    .get()?.verified_import
  if (
    !prior ||
    prior.projectID !== current.projectID ||
    prior.workspaceID !== current.workspaceID ||
    first.seq > prior.seq + 1
  )
    reject(first.aggregateID, first.seq, "unverified prefix before replay")
}

// Called inside the queued event's write transaction, before any projector,
// sequence increment, publication, or success acknowledgement.
export function check(db: Database.TxOrDb, current: Scope, aggregateID: SessionID, expected?: typeof Head.Type) {
  scope(db, current, aggregateID)
  const row = db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).get()
  const session = db.select().from(SessionTable).where(eq(SessionTable.id, aggregateID)).get()
  const witness = row?.verified_import
  if (
    !expected ||
    !witness ||
    row?.owner_id !== current.workspaceID ||
    session?.project_id !== current.projectID ||
    witness.projectID !== current.projectID ||
    witness.workspaceID !== current.workspaceID ||
    row.seq !== expected.seq ||
    witness.seq !== expected.seq ||
    witness.id !== expected.id
  )
    reject(aggregateID, expected?.seq ?? 0, "owner, scope or verified head changed")
  const head = db
    .select()
    .from(EventTable)
    .where(and(eq(EventTable.aggregate_id, aggregateID), eq(EventTable.seq, expected.seq)))
    .get()
  if (head?.id !== expected.id) reject(aggregateID, expected.seq, "journal head changed")
  log.info("handoff fence admitted", { aggregateID, seq: expected.seq, workspaceID: current.workspaceID })
}

export * as SyncHandoff from "./handoff"
