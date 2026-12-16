import { and, desc, eq, isNull, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@/storage/db"
import * as Log from "@opencode-ai/core/util/log"
import { InstanceState } from "@/effect/instance-state"
import { MessageID, type SessionID } from "./schema"
import { RunSubmissionTable as queue } from "./run-owner.sql"
import { MessageTable, SessionTable } from "./session.sql"
import * as Owner from "./run-owner"
import type { PromptInput } from "./prompt"
import { directorySqlEq } from "@/util/directory-sql"

const log = Log.create({ service: "session.run-submission" })

// The queue orders delivery, not the entire reply. Once a user message has
// been materialized the local runner may coalesce the next user input.
function pending(sessionID: SessionID, newest = false) {
  return Database.use((db) =>
    db
      .select({ id: queue.message_id, owner: queue.owner_id })
      .from(queue)
      .leftJoin(MessageTable, eq(MessageTable.id, queue.message_id))
      .where(
        and(
          eq(queue.session_id, sessionID),
          isNull(MessageTable.id),
          sql`json_extract(${queue.input}, '$.held') IS NULL`,
        ),
      )
      .orderBy(newest ? desc(queue.seq) : queue.seq)
      .limit(1)
      .get(),
  )
}

export const deliver = Effect.fn("RunSubmission.deliver")(function* <A, E, R>(
  input: PromptInput,
  work: Effect.Effect<A, E, R>,
) {
  const { messageID } = input
  if (!messageID) return yield* work
  while (true) {
    const first = pending(input.sessionID)
    if (!first) return
    if (first.id === messageID) {
      if (first.owner !== Owner.localID()) return
      return yield* work
    }
    const waiting = Database.use((db) =>
      db
        .select({ id: queue.message_id })
        .from(queue)
        .where(and(eq(queue.message_id, messageID), eq(queue.owner_id, Owner.localID())))
        .get(),
    )
    if (!waiting) return
    yield* Effect.sleep("100 millis")
  }
})

function lastUser(sessionID: SessionID) {
  return Database.use(
    (db) =>
      db
        .select({ id: MessageTable.id })
        .from(MessageTable)
        .where(and(eq(MessageTable.session_id, sessionID), sql`json_extract(${MessageTable.data}, '$.role') = 'user'`))
        .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
        .limit(1)
        .get()?.id,
  )
}

// A 204 acknowledges a durable envelope. The caller owns delivery until the
// corresponding user message exists. An observed message is never replayed.
export const admit = Effect.fn("RunSubmission.admit")(function* (input: PromptInput) {
  const directory = yield* InstanceState.directory
  const messageID = input.messageID ?? MessageID.ascending()
  const envelope = { ...input, messageID }
  const inserted = Database.transaction(
    (db) => {
      if (db.select({ id: MessageTable.id }).from(MessageTable).where(eq(MessageTable.id, messageID)).get())
        return false
      return !!db
        .insert(queue)
        .values({
          session_id: input.sessionID,
          message_id: messageID,
          input: { prompt: envelope, previousUser: pending(input.sessionID, true)?.id ?? lastUser(input.sessionID) },
          directory,
          pid: process.pid,
          owner_id: Owner.localID(),
        })
        .onConflictDoNothing()
        .returning({ seq: queue.seq })
        .get()
    },
    { behavior: "immediate", operation: "persist prompt submission" },
  )
  log.info("submission admitted", { sessionID: input.sessionID, messageID, inserted })
  return inserted ? envelope : undefined
})

export function finish(messageID: MessageID) {
  Database.transaction(
    (db) => {
      const owned = and(eq(queue.message_id, messageID), eq(queue.owner_id, Owner.localID()))
      if (db.select({ id: MessageTable.id }).from(MessageTable).where(eq(MessageTable.id, messageID)).get()) {
        db.delete(queue).where(owned).run()
        return
      }
      const row = db.select().from(queue).where(owned).get()
      if (!row) return
      db.update(queue)
        .set({ input: { ...row.input, held: "not-materialized" } })
        .where(owned)
        .run()
      log.warn("submission ended without user message", { messageID, sessionID: row.session_id })
    },
    { behavior: "immediate", operation: "settle prompt submission" },
  )
}

export function abandoned(...scope: Parameters<typeof Owner.belongsTo>) {
  const pending = Database.use((db) =>
    db
      .select({ id: queue.message_id, ownerID: queue.owner_id, pid: queue.pid, sessionID: queue.session_id })
      .from(queue)
      .innerJoin(SessionTable, eq(SessionTable.id, queue.session_id))
      .where(
        and(
          directorySqlEq(queue.directory, scope[0].directory),
          Owner.belongsTo(...scope),
          isNull(SessionTable.time_archived),
          sql`json_extract(${queue.input}, '$.held') IS NULL`,
        ),
      )
      .orderBy(queue.seq)
      .all(),
  )
  return pending.filter((row) => Owner.confirmedDead(row))
}

export function take(row: ReturnType<typeof abandoned>[number]) {
  if (!Owner.confirmedDead(row)) return
  return Database.transaction(
    (db) => {
      const owned = and(eq(queue.message_id, row.id), eq(queue.owner_id, row.ownerID))
      if (db.select({ id: MessageTable.id }).from(MessageTable).where(eq(MessageTable.id, row.id)).get()) {
        db.delete(queue).where(owned).run()
        return
      }
      if (pending(row.sessionID)?.id !== row.id) return
      const entry = db.update(queue).set({ owner_id: Owner.localID(), pid: process.pid }).where(owned).returning().get()
      if (!entry) return
      if (entry.input.previousUser !== lastUser(entry.session_id)) {
        db.update(queue)
          .set({ input: { ...entry.input, held: "superseded" } })
          .where(eq(queue.seq, entry.seq))
          .run()
        log.warn("submission held because history moved", { messageID: row.id, sessionID: row.sessionID })
        return
      }
      log.info("submission recovered", { sessionID: row.sessionID, messageID: row.id })
      return entry.input.prompt
    },
    { behavior: "immediate", operation: "claim unmaterialized prompt" },
  )
}
