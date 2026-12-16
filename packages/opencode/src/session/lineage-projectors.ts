import { Schema } from "effect"
import { and, eq, ne, sql } from "drizzle-orm"
import { SyncEvent } from "@/sync"
import { Session } from "./session"
import { SessionTable } from "./session.sql"
import { SessionForkTable } from "./lineage.sql"
import { SessionLineage } from "./lineage"
import { ForkError } from "./fork-schema"
import { ProjectLocationTable } from "@/project/location.sql"
import { EventTable, EventSequenceTable } from "@/sync/event.sql"
import { SessionContentSearch } from "./content-search"
import { clearStreamingText } from "./streaming-text"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "session.lineage.projector" })

export default [
  SyncEvent.project(SessionLineage.Event.Prepared, (db, data) => {
    const info = data.info
    if (
      info.id !== data.forkID ||
      info.sourceSessionID === info.targetSessionID ||
      info.revision !== 0 ||
      info.status !== "preparing"
    )
      throw new Error("Invalid prepared fork")
    if (db.select().from(SessionForkTable).where(eq(SessionForkTable.id, data.forkID)).get()) return
    const target = Schema.decodeUnknownSync(Session.Info)(JSON.parse(JSON.stringify(data.target))) as Session.Info
    if (target.id !== info.targetSessionID || target.parentID || target.external || target.channel?.acpSessionID || target.channel?.cliSessionID ||
      (target.channel?.kind === "cli" || info.targetBackend.backend === "cli") &&
        (info.targetBackend.backend !== "cli" || !["context-seed", "cli-native"].includes(info.strategy) || target.channel?.kind !== "cli" || target.channel.advisor !== info.targetBackend.advisor ||
          (target.channel.mode ?? "restricted") !== "restricted" || (info.targetBackend.mode ?? "restricted") !== "restricted"))
      throw new Error("Invalid independent fork target")
    db.insert(SessionForkTable).values(SessionLineage.row(info)).run()
    const location =
      info.target.locationID &&
      db
        .select({ id: ProjectLocationTable.id })
        .from(ProjectLocationTable)
        .where(
          and(
            eq(ProjectLocationTable.id, info.target.locationID),
            eq(ProjectLocationTable.project_id, info.target.projectID),
          ),
        )
        .get()
    if (!SessionLineage.isDeleted(db, target.id))
      db.insert(SessionTable)
        // A remote location belongs to its server namespace, not this SQLite
        // location registry. Retain it on the endpoint without inventing a FK.
        .values({ ...Session.toRow(target), location_id: location ? info.target.locationID : undefined })
        .onConflictDoNothing()
        .run()
  }),
  SyncEvent.project(SessionLineage.Event.Changed, (db, data) => {
    const existing = db.select().from(SessionForkTable).where(eq(SessionForkTable.id, data.forkID)).get()?.data
    if (!existing || existing.revision !== data.previousRevision || existing.targetDeleted)
      throw new ForkError({ code: "STALE_FORK", message: "Fork changed while preparing", forkID: data.forkID })
    const next = data.info
    if (
      existing.phase === "cancelled" ||
      (existing.status === "failed" &&
        next.phase !== "cancelled" &&
        (next.status !== "preparing" || next.attempt !== existing.attempt + 1)) ||
      (existing.status === "ready" && next.status !== "ready")
    )
      throw new ForkError({ code: "STALE_FORK", message: "Invalid fork state transition", forkID: data.forkID })
    if (
      next.id !== existing.id ||
      next.sourceSessionID !== existing.sourceSessionID ||
      next.targetSessionID !== existing.targetSessionID ||
      next.requestHash !== existing.requestHash ||
      next.requestID !== existing.requestID ||
      next.requestScope !== existing.requestScope ||
      JSON.stringify(next.requestedAnchor) !== JSON.stringify(existing.requestedAnchor) ||
      JSON.stringify(next.resolvedAnchor) !== JSON.stringify(existing.resolvedAnchor) ||
      next.strategy !== existing.strategy ||
      next.origin !== existing.origin ||
      next.sourceKind !== existing.sourceKind ||
      JSON.stringify(next.source) !== JSON.stringify(existing.source) ||
      JSON.stringify(next.target) !== JSON.stringify(existing.target) ||
      JSON.stringify(next.targetBackend) !== JSON.stringify(existing.targetBackend) ||
      (existing.remoteSessionID !== undefined && next.remoteSessionID !== existing.remoteSessionID) ||
      (existing.status !== "failed" && next.attempt !== existing.attempt) ||
      next.revision !== existing.revision + 1
    )
      throw new Error("Fork origin is immutable")
    db.update(SessionForkTable)
      .set(SessionLineage.row({ ...next, sourceDeleted: existing.sourceDeleted }))
      .where(and(eq(SessionForkTable.id, data.forkID), eq(SessionForkTable.revision, data.previousRevision)))
      .run()
    if (next.remoteSessionID && next.targetBackend.backend !== "native") {
      const collision = db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(
          and(
            ne(SessionTable.id, next.targetSessionID),
            sql`json_extract(${SessionTable.metadata}, '$.channel.advisor') = ${next.targetBackend.advisor}`,
            sql`coalesce(json_extract(${SessionTable.metadata}, '$.channel.acpSessionID'), json_extract(${SessionTable.metadata}, '$.channel.cliSessionID')) = ${next.remoteSessionID}`,
          ),
        )
        .get()
      if (collision)
        throw new ForkError({
          code: "REMOTE_ID_COLLISION",
          message: "Native identity belongs to another local session",
          forkID: data.forkID,
        })
      if (next.targetBackend.backend === "cli") return
      const target = db.select().from(SessionTable).where(eq(SessionTable.id, next.targetSessionID)).get()
      if (target)
        db.update(SessionTable)
          .set({
            metadata: {
              ...target.metadata,
              channel: {
                kind: "acp",
                advisor: next.targetBackend.advisor,
                model: next.targetBackend.model,
                mode: next.targetBackend.mode,
                acpSessionID: next.remoteSessionID,
              },
            },
          })
          .where(eq(SessionTable.id, target.id))
          .run()
    }
  }),
  SyncEvent.project(SessionLineage.Event.EndpointDeleted, (db, data) => {
    const existing = db.select().from(SessionForkTable).where(eq(SessionForkTable.id, data.forkID)).get()?.data
    if (!existing) throw new Error("Fork endpoint event arrived before preparation")
    if (existing.sourceSessionID !== data.sessionID && existing.targetSessionID !== data.sessionID)
      throw new Error("Session does not belong to this fork")
    const info = {
      ...existing,
      revision: existing.revision + 1,
      timeUpdated: data.time,
      ...(existing.sourceSessionID === data.sessionID ? { sourceDeleted: data.time } : {}),
      ...(existing.targetSessionID === data.sessionID ? { targetDeleted: data.time } : {}),
    }
    db.update(SessionForkTable).set(SessionLineage.row(info)).where(eq(SessionForkTable.id, data.forkID)).run()
    // session.deleted is removed with its session aggregate. A disconnected
    // replica must therefore apply the durable tombstone to either endpoint,
    // including its old content/log, without touching independent fork targets.
    SessionContentSearch.clearSession(db, data.sessionID)
    db.delete(SessionTable).where(eq(SessionTable.id, data.sessionID)).run()
    db.delete(EventTable).where(eq(EventTable.aggregate_id, data.sessionID)).run()
    db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, data.sessionID)).run()
    clearStreamingText({ sessionID: data.sessionID })
    log.debug("deleted endpoint projection reconciled", { forkID: data.forkID, sessionID: data.sessionID })
  }),
  SyncEvent.project(SessionLineage.Event.EndpointLocated, (db, data) => {
    const existing = db.select().from(SessionForkTable).where(eq(SessionForkTable.id, data.forkID)).get()?.data
    if (!existing) throw new Error("Fork endpoint event arrived before preparation")
    if (existing.sourceSessionID !== data.sessionID && existing.targetSessionID !== data.sessionID)
      throw new Error("Session does not belong to this fork")
    const info = {
      ...existing,
      revision: existing.revision + 1,
      timeUpdated: data.time,
      ...(existing.sourceSessionID === data.sessionID ? { source: { ...existing.source, ...data.endpoint } } : {}),
      ...(existing.targetSessionID === data.sessionID ? { target: { ...existing.target, ...data.endpoint } } : {}),
    }
    db.update(SessionForkTable).set(SessionLineage.row(info)).where(eq(SessionForkTable.id, data.forkID)).run()
  }),
]
