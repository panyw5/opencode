import { createHash } from "node:crypto"
import { Schema } from "effect"
import { and, eq, or, inArray } from "drizzle-orm"
import { BusEvent } from "@/bus/bus-event"
import { GlobalBus } from "@/bus/global"
import { SessionID } from "@/session/schema"
import { Database } from "@/storage/db"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { SessionTable, MessageTable, PartTable, SessionMessageTable } from "@/session/session.sql"
import { SessionForkTable } from "@/session/lineage.sql"
import * as Fork from "@/session/fork-schema"
import { SessionLineage } from "@/session/lineage"
import { sessionScope, forkScope, endpointScope, type Scope } from "@/session/graph-scope"
import { SessionContentSearch } from "@/session/content-search"
import { clearStreamingText } from "@/session/streaming-text"
import { SessionMessage } from "@opencode-ai/core/session-message"
import { ProjectLocationTable } from "@/project/location.sql"
import { EventSequenceTable, EventTable, SyncReplicaTable } from "./event.sql"
import { SyncScope } from "./scope"
import { SyncEvent } from "."
import * as Log from "@opencode-ai/core/util/log"
import { isRecord } from "@/util/record"

const log = Log.create({ service: "sync.checkpoint" })
export const Revoked = BusEvent.define("session.revoked", Schema.Struct({ sessionID: SessionID }))
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, canonical(value)]),
    )
  return value
}
const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex")
const Stamp = Schema.Struct({ hash: Schema.String, seq: Schema.Int })
const NextRow = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  seq: Schema.Int,
  time_created: Schema.Number,
  time_updated: Schema.Number,
  data: Schema.Record(Schema.String, Schema.Unknown),
})
const JournalEvent = Schema.Struct({
  id: Schema.String,
  aggregateID: Schema.String,
  seq: Schema.Int,
  type: Schema.String,
  data: Schema.Record(Schema.String, Schema.Unknown),
})
export const Packet = Schema.Struct({
  version: Schema.Literal(1),
  projectID: Schema.String,
  workspaceID: Schema.optional(Schema.String),
  manifest: Schema.Record(Schema.String, Stamp),
  sessions: Schema.Array(
    Schema.Struct({
      info: Session.Info,
      messages: Schema.Array(Schema.Struct({ info: MessageV2.Info, parts: Schema.Array(MessageV2.Part) })),
      next: Schema.Array(NextRow),
      events: Schema.optional(Schema.Array(JournalEvent)),
    }),
  ),
  forks: Schema.Array(Fork.Info),
  boundaries: Schema.Array(
    Schema.Struct({ id: Schema.String, source: Schema.String, target: Schema.String, type: Schema.Literal("fork") }),
  ),
})

// Current authorized projections, not rewritten historical events. Request
// scope/worker ownership are execution internals and never cross this boundary.
export function produce(scope: Scope, known: Record<string, string>) {
  return Database.transaction((db) => {
    const manifest: Record<string, typeof Stamp.Type> = {}
    const sessions: (typeof Packet.Type.sessions)[number][] = []
    const forks: Fork.Info[] = []
    const nodes = new Set<string>()
    const stamp = (id: string, value: unknown) => {
      const seq = db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).get()?.seq ?? -1
      const hash = digest(value)
      manifest[id] = { hash, seq }
      return known[id] !== hash
    }
    for (const row of db.select().from(SessionTable).where(sessionScope(scope)).orderBy(SessionTable.id).all()) {
      nodes.add(row.id)
      const messages = db
        .select()
        .from(MessageTable)
        .where(eq(MessageTable.session_id, row.id))
        .orderBy(MessageTable.id)
        .all()
        .map((message) => ({
          info: { ...message.data, id: message.id, sessionID: row.id },
          parts: db
            .select()
            .from(PartTable)
            .where(eq(PartTable.message_id, message.id))
            .orderBy(PartTable.id)
            .all()
            .map((part) =>
              Schema.decodeUnknownSync(MessageV2.Part)({
                ...part.data,
                id: part.id,
                messageID: message.id,
                sessionID: row.id,
              }),
            ),
        }))
      const info = Session.fromRow(row)
      // Task handles belong to the remote executor, not the replica's registry.
      delete info.mountedTaskID
      let events: (typeof JournalEvent.Type)[] | undefined
      const journal = db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, row.id))
        .orderBy(EventTable.seq)
        .all()
        .map((event) => ({
          id: event.id!,
          aggregateID: row.id,
          seq: event.seq,
          type: event.type,
          data: event.type.startsWith("session.next.")
            ? SyncEvent.encodeData(SyncEvent.registry.get(event.type)!, SyncEvent.decodeData(event.type, event.data))
            : event.data,
        }))
      try {
        SyncScope.authorizeReplay(scope, journal)
        if (journal.length && journal.every((event, index) => event.seq === index))
          events = journal.map((event) => Schema.decodeUnknownSync(JournalEvent)(event))
      } catch {
        /* Old positioning events stay on their authority, not this grant. */
      }
      const value = {
        info,
        messages,
        // An explicit undefined is encoded as null by the HTTP response codec,
        // but an unavailable journal must be absent, not an invalid journal.
        ...(events ? { events } : {}),
        next: db
          .select({
            id: SessionMessageTable.id,
            type: SessionMessageTable.type,
            seq: SessionMessageTable.seq,
            time_created: SessionMessageTable.time_created,
            time_updated: SessionMessageTable.time_updated,
            data: SessionMessageTable.data,
          })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, row.id))
          .orderBy(SessionMessageTable.seq)
          .all(),
      }
      if (stamp(row.id, value)) sessions.push(value)
    }
    for (const row of db.select().from(SessionForkTable).where(forkScope(scope)).orderBy(SessionForkTable.id).all()) {
      nodes.add(row.source_session_id)
      nodes.add(row.target_session_id)
      const info = SessionLineage.publicInfo(row.data)
      if (stamp(row.id, info)) forks.push(info)
    }
    const boundaries = db
      .select({
        id: SessionForkTable.id,
        source: SessionForkTable.source_session_id,
        target: SessionForkTable.target_session_id,
      })
      .from(SessionForkTable)
      .where(or(endpointScope(scope, "source"), endpointScope(scope, "target")))
      .all()
      .filter((edge) => !manifest[edge.id] && (nodes.has(edge.source) || nodes.has(edge.target)))
      .map((edge) => ({ ...edge, type: "fork" as const }))
    return {
      version: 1 as const,
      projectID: scope.projectID,
      workspaceID: scope.workspaceID,
      manifest,
      sessions,
      forks,
      boundaries,
    }
  })
}

export function known(ownerID: string) {
  return Database.transaction((db) => {
    const replica = handedOff(db, ownerID)
    const hashes = replica?.hashes ?? {}
    return Object.fromEntries(
      Object.entries(hashes).filter(([id]) => {
        const sequence = db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).get()
        if (sequence?.owner_id !== ownerID) return false
        return id.startsWith("fork_")
          ? !!db
              .select({ id: SessionForkTable.id })
              .from(SessionForkTable)
              .where(eq(SessionForkTable.id, id as Fork.ForkID))
              .get()
          : !!db
              .select({ id: SessionTable.id })
              .from(SessionTable)
              .where(eq(SessionTable.id, id as Session.Info["id"]))
              .get()
      }),
    )
  })
}

export function contains(ownerID: string, aggregateID: string) {
  return Database.use(
    (db) =>
      db
        .select()
        .from(SyncReplicaTable)
        .where(eq(SyncReplicaTable.owner_id, ownerID))
        .get()
        ?.aggregates.includes(aggregateID) === true &&
      db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).get()?.owner_id ===
        ownerID,
  )
}

export function handoff(db: Database.TxOrDb, ownerID: string, aggregateID: string) {
  const row = db.select().from(SyncReplicaTable).where(eq(SyncReplicaTable.owner_id, ownerID)).get()
  if (!row) return false
  const { [aggregateID]: _, ...hashes } = row.hashes
  db.update(SyncReplicaTable)
    .set({
      excluded: [...new Set([...row.excluded, aggregateID])],
      aggregates: row.aggregates.filter((id) => id !== aggregateID),
      hashes,
    })
    .where(eq(SyncReplicaTable.owner_id, ownerID))
    .run()
  log.info("workspace aggregate handed off", { workspaceID: ownerID, aggregateID })
  return true
}

// Upgrade replicas detached before the explicit handoff ledger existed. Only a
// previously granted identity with a matching durable local owner qualifies.
function handedOff(db: Database.TxOrDb, ownerID: string) {
  const row = db.select().from(SyncReplicaTable).where(eq(SyncReplicaTable.owner_id, ownerID)).get()
  for (const id of row?.aggregates ?? []) {
    const sequence = db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).get()
    if (!sequence?.owner_id || sequence.owner_id === ownerID) continue
    const session = db
      .select()
      .from(SessionTable)
      .where(eq(SessionTable.id, id as Session.Info["id"]))
      .get()
    const lineage = db
      .select({ id: SessionForkTable.id })
      .from(SessionForkTable)
      .where(
        or(
          eq(SessionForkTable.source_session_id, id as Session.Info["id"]),
          eq(SessionForkTable.target_session_id, id as Session.Info["id"]),
        ),
      )
      .limit(1)
      .get()
    const boundary = row!.boundaries.some((edge) => edge.source === id || edge.target === id)
    if (
      !lineage &&
      !boundary &&
      session?.project_id === row!.project_id &&
      session.workspace_id !== ownerID &&
      sequence.owner_id === (session.workspace_id ?? session.project_id)
    )
      handoff(db, ownerID, id)
  }
  return db.select().from(SyncReplicaTable).where(eq(SyncReplicaTable.owner_id, ownerID)).get()
}

export function isExcluded(ownerID: string, aggregateID: string) {
  return Database.use((db) => {
    const row = db.select().from(SyncReplicaTable).where(eq(SyncReplicaTable.owner_id, ownerID)).get()
    return (
      !!row &&
      (row.excluded.includes(aggregateID) ||
        row.boundaries.some(
          (edge) =>
            edge.id === aggregateID && (row.excluded.includes(edge.source) || row.excluded.includes(edge.target)),
        ))
    )
  })
}

export function resume(ownerID: string, aggregateID: string) {
  Database.use((db) => {
    const row = db.select().from(SyncReplicaTable).where(eq(SyncReplicaTable.owner_id, ownerID)).get()
    if (row)
      db.update(SyncReplicaTable)
        .set({ excluded: row.excluded.filter((id) => id !== aggregateID) })
        .where(eq(SyncReplicaTable.owner_id, ownerID))
        .run()
  })
}

export function admitsMetadata(ownerID: string, payload: { type?: unknown; properties?: unknown }) {
  const type = typeof payload.type === "string" ? payload.type : ""
  // Durable fork changes are relayed only through the sanitized checkpoint.
  if (type.startsWith("session.fork.")) return false
  const data = isRecord(payload.properties) ? payload.properties : {}
  const info = isRecord(data.info) ? data.info : {}
  const part = isRecord(data.part) ? data.part : {}
  const id = data.sessionID ?? info.sessionID ?? part.sessionID ?? (type.startsWith("session.") ? info.id : undefined)
  if (typeof id === "string") return contains(ownerID, id)
  return !type.startsWith("session.") && !type.startsWith("message.")
}

// Called only by a pull from a configured authenticated workspace target. This
// is intentionally NOT exposed as a replay/upload endpoint. Validate the whole
// packet and identity ownership before committing pruning or new projections.
export function apply(scope: Scope & { workspaceID: NonNullable<Scope["workspaceID"]> }, input: unknown) {
  const packet = Schema.decodeUnknownSync(Packet)(input)
  if (packet.projectID !== scope.projectID || packet.workspaceID !== scope.workspaceID)
    throw new Error("Checkpoint scope mismatch")
  return Database.transaction((db) => {
    const previous = handedOff(db, scope.workspaceID)
    const excluded = new Set(previous?.excluded ?? [])
    const excludedForks = new Set(
      packet.forks
        .filter((fork) => excluded.has(fork.sourceSessionID) || excluded.has(fork.targetSessionID))
        .map((fork) => fork.id as string),
    )
    const excludedIDs = [...excluded] as Session.Info["id"][]
    if (excludedIDs.length)
      for (const fork of db
        .select()
        .from(SessionForkTable)
        .where(
          or(
            inArray(SessionForkTable.source_session_id, excludedIDs),
            inArray(SessionForkTable.target_session_id, excludedIDs),
          ),
        )
        .all())
        excludedForks.add(fork.id)
    const sessions = packet.sessions.filter((item) => !excluded.has(item.info.id))
    const forks = packet.forks.filter((info) => !excludedForks.has(info.id))
    const manifest = Object.fromEntries(
      Object.entries(packet.manifest).filter(([id]) => !excluded.has(id) && !excludedForks.has(id)),
    )
    const boundaries = [
      ...new Map(
        [
          ...packet.boundaries,
          ...packet.forks
            .filter((info) => excludedForks.has(info.id))
            .map((info) => ({
              id: info.id,
              source: info.sourceSessionID,
              target: info.targetSessionID,
              type: "fork" as const,
            })),
        ]
          .filter(
            (edge) =>
              !!manifest[edge.source] ||
              !!manifest[edge.target] ||
              (!excluded.has(edge.source) && !excluded.has(edge.target)),
          )
          .map((edge) => [edge.id, edge]),
      ).values(),
    ]
    const owned = db.select().from(EventSequenceTable).where(eq(EventSequenceTable.owner_id, scope.workspaceID)).all()
    const allowed = new Set(Object.keys(manifest))
    const nodes = new Set(Object.keys(manifest).filter((id) => id.startsWith("ses_")))
    const incoming = new Map<string, unknown>()
    const endpoint = (value: { projectID: string; workspaceID?: string }) =>
      value.projectID === scope.projectID && value.workspaceID === scope.workspaceID
    for (const item of sessions) {
      if (!endpoint(item.info) || !allowed.has(item.info.id) || incoming.has(item.info.id))
        throw new Error("Invalid checkpoint session")
      const messageIDs = new Set(item.messages.map((message) => message.info.id))
      if (messageIDs.size !== item.messages.length) throw new Error("Duplicate checkpoint message")
      for (const message of item.messages) {
        if (
          message.info.sessionID !== item.info.id ||
          message.parts.some((part) => part.sessionID !== item.info.id || part.messageID !== message.info.id)
        )
          throw new Error("Checkpoint content ownership mismatch")
      }
      for (const row of item.next)
        Schema.decodeUnknownSync(SessionMessage.Message)({ ...row.data, id: row.id, type: row.type })
      if (item.events) {
        if (
          item.events.some((event, index) => event.aggregateID !== item.info.id || event.seq !== index) ||
          item.events.at(-1)?.seq !== manifest[item.info.id].seq
        )
          throw new Error("Invalid checkpoint journal")
        SyncScope.authorizeReplay(
          scope,
          item.events.map((event) => ({ ...event, data: { ...event.data } })),
        )
      }
      incoming.set(item.info.id, item)
    }
    for (const info of forks) {
      if (!endpoint(info.source) || !endpoint(info.target) || !allowed.has(info.id) || incoming.has(info.id))
        throw new Error("Invalid checkpoint fork")
      incoming.set(info.id, info)
    }
    for (const id of allowed) {
      const fork =
        forks.find((fork) => fork.id === id) ??
        db
          .select()
          .from(SessionForkTable)
          .where(eq(SessionForkTable.id, id as Fork.ForkID))
          .get()?.data
      if (fork && endpoint(fork.source) && endpoint(fork.target)) {
        nodes.add(fork.sourceSessionID)
        nodes.add(fork.targetSessionID)
      }
    }
    for (const [id, stamp] of Object.entries(manifest)) {
      if (incoming.has(id) ? digest(incoming.get(id)) !== stamp.hash : previous?.hashes[id] !== stamp.hash)
        throw new Error("Incomplete checkpoint")
      const sequence = db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).get()
      const exists =
        db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.id, id as Session.Info["id"]))
          .get() ??
        db
          .select({ id: SessionForkTable.id })
          .from(SessionForkTable)
          .where(eq(SessionForkTable.id, id as Fork.ForkID))
          .get()
      if (exists && sequence?.owner_id !== scope.workspaceID) throw new Error("Checkpoint identity is locally owned")
    }
    for (const edge of boundaries) {
      if (allowed.has(edge.id) || (!nodes.has(edge.source) && !nodes.has(edge.target)))
        throw new Error("Invalid checkpoint boundary")
    }
    let revoked = 0
    for (const row of owned) {
      if (allowed.has(row.aggregate_id)) continue
      const id = row.aggregate_id as Session.Info["id"]
      const revokedSession = db
        .select({ directory: SessionTable.directory })
        .from(SessionTable)
        .where(eq(SessionTable.id, id))
        .get()
      SessionContentSearch.clearSession(db, id)
      db.delete(SessionTable).where(eq(SessionTable.id, id)).run()
      db.delete(SessionForkTable)
        .where(eq(SessionForkTable.id, id as unknown as Fork.ForkID))
        .run()
      db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).run()
      clearStreamingText({ sessionID: id })
      if (revokedSession)
        Database.effect(() =>
          GlobalBus.emit("event", {
            directory: revokedSession.directory,
            project: scope.projectID,
            workspace: scope.workspaceID,
            payload: { type: Revoked.type, properties: { sessionID: id } },
          }),
        )
      revoked++
    }
    for (const item of sessions) {
      const id = item.info.id
      SessionContentSearch.clearSession(db, id)
      // Direct projection replacement has no recursive child-delete semantics.
      db.delete(SessionTable).where(eq(SessionTable.id, id)).run()
      const location =
        item.info.locationID &&
        db
          .select()
          .from(ProjectLocationTable)
          .where(
            and(
              eq(ProjectLocationTable.id, item.info.locationID),
              eq(ProjectLocationTable.project_id, scope.projectID),
            ),
          )
          .get()
      db.insert(SessionTable)
        .values({ ...Session.toRow(item.info as Session.Info), location_id: location ? item.info.locationID : null })
        .run()
      for (const message of item.messages) {
        const { id: messageID, sessionID: _, ...data } = message.info
        db.insert(MessageTable)
          .values({
            id: messageID,
            session_id: id,
            time_created: message.info.time.created,
            time_updated: message.info.time.created,
            data: data as typeof MessageTable.$inferInsert.data,
          })
          .run()
        for (const part of message.parts) {
          const { id: partID, sessionID: _, messageID: __, ...data } = part
          db.insert(PartTable)
            .values({
              id: partID,
              session_id: id,
              message_id: messageID,
              data: data as typeof PartTable.$inferInsert.data,
            })
            .run()
          SessionContentSearch.upsert(db, part as MessageV2.Part)
        }
      }
      for (const row of item.next)
        db.insert(SessionMessageTable)
          .values({
            ...row,
            id: row.id as typeof SessionMessageTable.$inferInsert.id,
            type: row.type as typeof SessionMessageTable.$inferInsert.type,
            session_id: id,
            data: row.data as typeof SessionMessageTable.$inferInsert.data,
          })
          .run()
      Database.effect(() =>
        GlobalBus.emit("event", {
          directory: item.info.directory,
          project: scope.projectID,
          workspace: scope.workspaceID,
          payload: { type: "session.updated", properties: { info: item.info } },
        }),
      )
    }
    for (const info of forks) {
      db.insert(SessionForkTable)
        .values(SessionLineage.row(info as Fork.Info))
        .onConflictDoUpdate({ target: SessionForkTable.id, set: SessionLineage.row(info as Fork.Info) })
        .run()
      Database.effect(() =>
        GlobalBus.emit("event", {
          directory: info.target.directory,
          project: scope.projectID,
          workspace: scope.workspaceID,
          payload: {
            type: "session.fork.changed",
            properties: { forkID: info.id, previousRevision: info.revision, info },
          },
        }),
      )
    }
    for (const [id, stamp] of Object.entries(manifest)) {
      if (incoming.has(id)) db.delete(EventTable).where(eq(EventTable.aggregate_id, id)).run()
      db.insert(EventSequenceTable)
        .values({ aggregate_id: id, seq: stamp.seq, owner_id: scope.workspaceID })
        .onConflictDoUpdate({
          target: EventSequenceTable.aggregate_id,
          set: { seq: stamp.seq, owner_id: scope.workspaceID, verified_import: null },
        })
        .run()
    }
    for (const item of sessions)
      for (const event of item.events ?? [])
        db.insert(EventTable)
          .values({
            id: event.id,
            aggregate_id: item.info.id,
            seq: event.seq,
            type: event.type,
            data: { ...event.data },
          })
          .run()
    const value = {
      owner_id: scope.workspaceID,
      project_id: scope.projectID,
      workspace_id: scope.workspaceID,
      aggregates: [...allowed],
      excluded: [...excluded],
      hashes: Object.fromEntries(Object.entries(manifest).map(([id, value]) => [id, value.hash])),
      boundaries: boundaries.map((edge) => ({ ...edge })),
    }
    db.insert(SyncReplicaTable)
      .values(value)
      .onConflictDoUpdate({ target: SyncReplicaTable.owner_id, set: value })
      .run()
    log.info("authoritative workspace reconciled", {
      workspaceID: scope.workspaceID,
      aggregates: allowed.size,
      revoked,
      sessions: sessions.length,
      forks: forks.length,
      boundaries: boundaries.length,
    })
    return { revoked, sessions: sessions.length, forks: forks.length }
  })
}

export * as SyncCheckpoint from "./checkpoint"
