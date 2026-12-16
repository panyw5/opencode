import { NotFoundError } from "@/storage/storage"
import { eq } from "drizzle-orm"
import { and } from "drizzle-orm"
import { sql } from "drizzle-orm"
import type { TxOrDb } from "@/storage/db"
import { SyncEvent } from "@/sync"
import * as Session from "./session"
import { MessageV2 } from "./message-v2"
import { SessionTable, MessageTable, PartTable } from "./session.sql"
import { WorkspaceTable } from "@/control-plane/workspace.sql"
import { Log } from "@opencode-ai/core/util/log"
import nextProjectors from "./projectors-next"
import lineageProjectors from "./lineage-projectors"
import { SessionLineage } from "./lineage"
import { SessionForkTable } from "./lineage.sql"
import { or } from "drizzle-orm"
import { SessionContentSearch } from "./content-search"
import { clearStreamingText } from "./streaming-text"

const log = Log.create({ service: "session.projector" })

// Check inside the same write transaction as the channel mutation. A native
// transcript can be shared across transports, but it must have one CLI writer.
function checkBinding(db: TxOrDb, id: Session.Info["id"], channel: Session.Info["channel"] | null) {
  if (!channel) return
  const native = channel.cliSessionID ?? channel.acpSessionID
  if (!native) return
  const owner = db.select({ id: SessionTable.id }).from(SessionTable).where(and(
    sql`${SessionTable.id} <> ${id}`,
    sql`json_extract(${SessionTable.metadata}, '$.channel.advisor') = ${channel.advisor}`,
    or(sql`json_extract(${SessionTable.metadata}, '$.channel.cliSessionID') = ${native}`,
      channel.kind === "cli" ? sql`json_extract(${SessionTable.metadata}, '$.channel.acpSessionID') = ${native}` : undefined),
  )).get()
  if (owner) throw new Error("Native session is already bound to another conversation")
}

function foreign(err: unknown) {
  if (typeof err !== "object" || err === null) return false
  if ("code" in err && err.code === "SQLITE_CONSTRAINT_FOREIGNKEY") return true
  return "message" in err && typeof err.message === "string" && err.message.includes("FOREIGN KEY constraint failed")
}

export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> | null } : T

type Usage = Pick<MessageV2.StepFinishPart, "cost" | "tokens">

function usage(part: MessageV2.Part | (typeof PartTable.$inferSelect)["data"]): Usage | undefined {
  if (part.type !== "step-finish") return undefined
  if (!("cost" in part) || !("tokens" in part)) return undefined
  return { cost: part.cost, tokens: part.tokens }
}

function applyUsage(db: TxOrDb, sessionID: Session.Info["id"], value: Usage, sign = 1) {
  db.update(SessionTable)
    .set({
      cost: sql`${SessionTable.cost} + ${value.cost * sign}`,
      tokens_input: sql`${SessionTable.tokens_input} + ${value.tokens.input * sign}`,
      tokens_output: sql`${SessionTable.tokens_output} + ${value.tokens.output * sign}`,
      tokens_reasoning: sql`${SessionTable.tokens_reasoning} + ${value.tokens.reasoning * sign}`,
      tokens_cache_read: sql`${SessionTable.tokens_cache_read} + ${value.tokens.cache.read * sign}`,
      tokens_cache_write: sql`${SessionTable.tokens_cache_write} + ${value.tokens.cache.write * sign}`,
      time_updated: sql`${SessionTable.time_updated}`,
    })
    .where(eq(SessionTable.id, sessionID))
    .run()
}

function grab<T extends object, K1 extends keyof T, X>(
  obj: T,
  field1: K1,
  cb?: (val: NonNullable<T[K1]>) => X,
): X | undefined {
  if (obj == undefined || !(field1 in obj)) return undefined

  const val = obj[field1]
  if (val && typeof val === "object" && cb) {
    return cb(val)
  }
  if (val === undefined) {
    throw new Error(
      "Session update failure: pass `null` to clear a field instead of `undefined`: " + JSON.stringify(obj),
    )
  }
  return val as X | undefined
}

export function toPartialRow(info: DeepPartial<Session.Info>) {
  const obj = {
    id: grab(info, "id"),
    project_id: grab(info, "projectID"),
    location_id: grab(info, "locationID"),
    workspace_id: grab(info, "workspaceID"),
    parent_id: grab(info, "parentID"),
    slug: grab(info, "slug"),
    directory: grab(info, "directory"),
    path: grab(info, "path"),
    title: grab(info, "title"),
    version: grab(info, "version"),
    share_url: grab(info, "share", (v) => grab(v, "url")),
    summary_additions: grab(info, "summary", (v) => grab(v, "additions")),
    summary_deletions: grab(info, "summary", (v) => grab(v, "deletions")),
    summary_files: grab(info, "summary", (v) => grab(v, "files")),
    summary_diffs: grab(info, "summary", (v) => grab(v, "diffs")),
    cost: grab(info, "cost"),
    tokens_input: grab(info, "tokens", (v) => grab(v, "input")),
    tokens_output: grab(info, "tokens", (v) => grab(v, "output")),
    tokens_reasoning: grab(info, "tokens", (v) => grab(v, "reasoning")),
    tokens_cache_read: grab(info, "tokens", (v) => grab(v, "cache", (cache) => grab(cache, "read"))),
    tokens_cache_write: grab(info, "tokens", (v) => grab(v, "cache", (cache) => grab(cache, "write"))),
    revert: grab(info, "revert"),
    permission: grab(info, "permission"),
    mounted_task_id: grab(info, "mountedTaskID"),
    inject_task_context: grab(info, "injectTaskContext"),
    time_created: grab(info, "time", (v) => grab(v, "created")),
    time_updated: grab(info, "time", (v) => grab(v, "updated")),
    time_compacting: grab(info, "time", (v) => grab(v, "compacting")),
    time_archived: grab(info, "time", (v) => grab(v, "archived")),
    time_favorited: grab(info, "time", (v) => grab(v, "favorited")),
  }

  const row = Object.fromEntries(Object.entries(obj).filter(([_, val]) => val !== undefined))
  const channel = info.channel ?? undefined
  if (info.external !== undefined || channel !== undefined) {
    row.metadata = {
      ...(info.external !== undefined ? { external: info.external } : {}),
      ...(channel !== undefined ? { channel } : {}),
    }
  }
  return row
}

export default [
  SyncEvent.project(Session.Event.Created, (db, data, _, context) => {
    if (SessionLineage.isDeleted(db, data.sessionID)) return
    checkBinding(db, data.sessionID, data.info.channel)
    // Fork reservation materializes its target before publishing Created.
    // Ordinary createNext needs the unique constraint to return the winning row.
    const insert = db.insert(SessionTable).values(Session.toRow(data.info as Session.Info))
    const reserved = context.replay || db
      .select({ id: SessionForkTable.id })
      .from(SessionForkTable)
      .where(eq(SessionForkTable.target_session_id, data.sessionID))
      .get()
    if (reserved) insert.onConflictDoNothing().run()
    else insert.run()

    if (data.info.workspaceID) {
      db.update(WorkspaceTable).set({ time_used: Date.now() }).where(eq(WorkspaceTable.id, data.info.workspaceID)).run()
    }
  }),

  SyncEvent.project(Session.Event.Updated, (db, data, _, context) => {
    if (SessionLineage.isDeleted(db, data.sessionID)) return
    const info = data.info
    checkBinding(db, data.sessionID, info.channel)
    const patch = toPartialRow(info as Session.Patch)
    const metadata = patch.metadata
    const row = db
      .update(SessionTable)
      .set({
        time_updated: sql`${SessionTable.time_updated}`,
        ...patch,
        ...(metadata !== undefined && {
          metadata: sql`CASE WHEN json_extract(${SessionTable.metadata}, '$.localTransfer') = 1
            THEN json_set(${JSON.stringify(metadata)}, '$.localTransfer', json('true'))
            ELSE ${JSON.stringify(metadata)} END`,
        }),
      })
      .where(eq(SessionTable.id, data.sessionID))
      .returning()
      .get()
    if (!row) throw new NotFoundError({ message: `Session not found: ${data.sessionID}` })
    if (!context.replay && ["project_id", "location_id", "directory", "workspace_id"].some((key) => key in patch)) {
      SessionLineage.relocate(db, data.sessionID, {
        projectID: row.project_id,
        locationID: row.location_id ?? undefined,
        workspaceID: row.workspace_id ?? undefined,
        directory: row.directory,
      })
    }
  }),

  SyncEvent.project(Session.Event.Deleted, (db, data, _, context) => {
    // Replicas replay the independently sequenced fork tombstones themselves;
    // replaying session deletion must not mint competing fork aggregate events.
    if (!context.replay)
      for (const fork of db
        .select()
        .from(SessionForkTable)
        .where(
          or(
            eq(SessionForkTable.source_session_id, data.sessionID),
            eq(SessionForkTable.target_session_id, data.sessionID),
          ),
        )
        .all()) {
        if (!SessionLineage.ownsAggregate(db, fork.id)) continue
        SessionLineage.append(db, SessionLineage.Event.EndpointDeleted, {
          forkID: fork.id,
          sessionID: data.sessionID,
          time: Date.now(),
        })
      }
    SessionContentSearch.clearSession(db, data.sessionID)
    db.delete(SessionTable).where(eq(SessionTable.id, data.sessionID)).run()
    clearStreamingText(data)
  }),

  SyncEvent.project(MessageV2.Event.Updated, (db, data) => {
    const time_created = data.info.time.created
    const { id, sessionID, ...rest } = data.info

    try {
      db.insert(MessageTable)
        .values({
          id,
          session_id: sessionID,
          time_created,
          data: rest,
        })
        .onConflictDoUpdate({ target: MessageTable.id, set: { data: rest } })
        .run()
      db.update(SessionTable)
        .set({ time_updated: sql`max(${SessionTable.time_updated}, ${time_created})` })
        .where(eq(SessionTable.id, sessionID))
        .run()
    } catch (err) {
      if (!foreign(err)) throw err
      log.warn("ignored late message update", { messageID: id, sessionID })
    }
  }),

  SyncEvent.project(MessageV2.Event.Removed, (db, data) => {
    for (const row of db
      .select()
      .from(PartTable)
      .where(and(eq(PartTable.message_id, data.messageID), eq(PartTable.session_id, data.sessionID)))
      .all()) {
      const previous = usage(row.data)
      if (previous) applyUsage(db, data.sessionID, previous, -1)
    }
    db.run(sql`DELETE FROM session_content_fts WHERE message_id = ${data.messageID}`)
    db.delete(MessageTable)
      .where(and(eq(MessageTable.id, data.messageID), eq(MessageTable.session_id, data.sessionID)))
      .run()
    clearStreamingText(data)
  }),

  SyncEvent.project(MessageV2.Event.PartRemoved, (db, data) => {
    const row = db
      .select()
      .from(PartTable)
      .where(and(eq(PartTable.id, data.partID), eq(PartTable.session_id, data.sessionID)))
      .get()
    const previous = row && usage(row.data)
    if (previous) applyUsage(db, data.sessionID, previous, -1)

    SessionContentSearch.remove(db, data.partID)
    db.delete(PartTable)
      .where(and(eq(PartTable.id, data.partID), eq(PartTable.session_id, data.sessionID)))
      .run()
    clearStreamingText(data)
  }),

  SyncEvent.project(MessageV2.Event.PartUpdated, (db, data) => {
    const { id, messageID, sessionID, ...rest } = data.part
    const row = db.select().from(PartTable).where(eq(PartTable.id, id)).get()

    try {
      db.insert(PartTable)
        .values({
          id,
          message_id: messageID,
          session_id: sessionID,
          time_created: data.time,
          data: rest,
        })
        .onConflictDoUpdate({ target: PartTable.id, set: { data: rest } })
        .run()
      clearStreamingText({ sessionID, partID: id })
      if (row) SessionContentSearch.upsert(db, data.part)
      else SessionContentSearch.insertNew(db, data.part)
      const previous = row && usage(row.data)
      const next = usage(data.part)
      if (previous) applyUsage(db, row.session_id, previous, -1)
      if (next) applyUsage(db, sessionID, next)
    } catch (err) {
      if (!foreign(err)) throw err
      log.warn("ignored late part update", { partID: id, messageID, sessionID })
    }
  }),

  ...nextProjectors,
  ...lineageProjectors,
]
