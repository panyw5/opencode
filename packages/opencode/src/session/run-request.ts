import { and, eq, isNull, ne } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Scope } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { Database } from "@/storage/db"
import { InstanceState } from "@/effect/instance-state"
import * as Owner from "./run-owner"
import { control as retainControl, Writer } from "./run-scope"
import { RunRequestTable as requests } from "./run-owner.sql"
import type { SessionID } from "./schema"
import { SessionTable } from "./session.sql"
import { directorySqlEq } from "@/util/directory-sql"

type Kind = "permission" | "question"
const hasDeadline = Schema.is(Schema.Struct({ expiresAt: Schema.Number }))
const log = Log.create({ service: "session.run-request" })

const Control = Schema.Struct({
  action: Schema.Literals(["full", "pause", "after-step", "clear-step"]),
  messageID: Schema.optional(Schema.String),
})
type Control = typeof Control.Type

export const forward = Effect.fn("RunRequest.forward")(function* (sessionID: SessionID, input: Control) {
  const ctx = yield* InstanceState.context
  const directory = ctx.directory
  const workspace = yield* InstanceState.workspaceID
  return Database.transaction(
    (db) => {
      const owner = Owner.active(sessionID)
      if (!owner || owner.ownerID === Owner.localID()) return false
      if (owner.kind === "recovery" || owner.kind === "external") return false
      if (!Owner.runningIn(ctx, workspace).some((row) => row.runID === owner.runID))
        throw new Error("Run directory mismatch")
      const id = `control:${owner.runID}`
      const prior = db.select().from(requests).where(eq(requests.id, id)).get()
      if (prior) {
        const previous = Schema.decodeUnknownSync(Control)(prior.request)
        if (previous.action === "full" || (previous.action === "pause" && input.action !== "full")) return true
      }
      db.insert(requests)
        .values({
          id,
          session_id: sessionID,
          run_id: owner.runID,
          epoch: owner.epoch,
          owner_id: owner.ownerID,
          directory,
          kind: "control",
          request: input,
        })
        .onConflictDoUpdate({ target: requests.id, set: { request: input } })
        .run()
      log.info("forwarded", { sessionID, runID: owner.runID, epoch: owner.epoch, action: input.action })
      return true
    },
    { behavior: "immediate", operation: "forward session control" },
  )
})

// Run independently of the worker being stopped. Waiting for this consumer
// from that worker's finalizer would deadlock the cancellation join.
export const listen = Effect.fn("RunRequest.listen")(function* (
  scope: Scope.Scope,
  dispatch: (input: Control) => Effect.Effect<void>,
) {
  const token = (yield* Writer).current
  if (!token) return
  const id = `control:${token.runID}`
  const watch = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep("200 millis")
      if (Owner.active(token.sessionID)?.runID !== token.runID) return
      if (!Database.use((db) => db.select({ id: requests.id }).from(requests).where(eq(requests.id, id)).get()))
        continue
      const row = Database.transaction(
        (db) => {
          Owner.assertCurrent(token)
          return db
            .delete(requests)
            .where(and(eq(requests.id, id), eq(requests.owner_id, token.ownerID), eq(requests.epoch, token.epoch)))
            .returning()
            .get()
        },
        { behavior: "immediate", operation: "consume session control" },
      )
      if (!row) continue
      const control = Schema.decodeUnknownSync(Control)(row.request)
      log.info("dispatch", { sessionID: token.sessionID, runID: token.runID, action: control.action })
      const action = dispatch(control)
      yield* token.kind === "native" ? retainControl(token, action) : action
      if (control.action === "full") return
    }
  })
  yield* watch.pipe(
    Effect.catchCause((cause) => Effect.logWarning("control listener stopped", { cause })),
    Effect.forkIn(scope),
  )
})

export const canRecover = Effect.fn("RunRequest.canRecover")(function* (sessionID: SessionID) {
  const ctx = yield* InstanceState.context
  const workspace = yield* InstanceState.workspaceID
  return Database.use(
    (db) =>
      !!db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(and(eq(SessionTable.id, sessionID), Owner.belongsTo(ctx, workspace)))
        .get(),
  )
})

export const register = Effect.fn("RunRequest.register")(function* (
  kind: Kind,
  info: { id: string; sessionID: SessionID },
) {
  const token = (yield* Writer).tokens.get(info.sessionID)
  if (!token) return
  const ctx = yield* InstanceState.context
  const workspace = yield* InstanceState.workspaceID
  Database.transaction(
    (db) => {
      Owner.assertCurrent(token)
      if (
        !db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(and(eq(SessionTable.id, info.sessionID), Owner.belongsTo(ctx, workspace)))
          .get()
      )
        throw new Error("Run directory mismatch")
      db.insert(requests)
        .values({
          id: info.id,
          session_id: info.sessionID,
          run_id: token.runID,
          epoch: token.epoch,
          owner_id: token.ownerID,
          directory: ctx.directory,
          kind,
          request: info,
        })
        .run()
    },
    { behavior: "immediate", operation: "register run request" },
  )
  return token
})

function matching(id: string, token: Owner.Token) {
  return and(
    eq(requests.id, id),
    eq(requests.session_id, token.sessionID),
    eq(requests.run_id, token.runID),
    eq(requests.owner_id, token.ownerID),
    eq(requests.epoch, token.epoch),
  )
}

// The owner closes admission before touching the local map or doing any IO.
// Keep the row until cleanup so another process cannot fall back to recovery.
export function finish(id: string, token: Owner.Token | undefined) {
  if (!token) return
  return Database.transaction(
    (db) => {
      const row = db.select({ decision: requests.decision }).from(requests).where(matching(id, token)).get()
      if (!row || row.decision === "closed") return
      Owner.assertCurrent(token)
      db.update(requests).set({ decision: "closed" }).where(matching(id, token)).run()
      log.info("closed approval", { id, runID: token.runID, decided: row.decision != null })
      return row.decision ?? undefined
    },
    { behavior: "immediate", operation: "close run approval" },
  )
}

export function cascade(id: string, token: Owner.Token | undefined) {
  if (!token) return true
  return Database.use(
    (db) =>
      !!db
        .update(requests)
        .set({ decision: "closed" })
        .where(and(matching(id, token), isNull(requests.decision)))
        .returning({ id: requests.id })
        .get(),
  )
}

export function refresh(info: { id: string }, token: Owner.Token | undefined) {
  if (!token) return true
  return Database.use(
    (db) =>
      !!db
        .update(requests)
        .set({ request: info })
        .where(and(matching(info.id, token), isNull(requests.decision)))
        .returning({ id: requests.id })
        .get(),
  )
}

export function withdraw(id: string, token: Owner.Token | undefined) {
  if (!token) return
  Database.use((db) => db.delete(requests).where(matching(id, token)).run())
}

export const foreign = Effect.fn("RunRequest.foreign")(function* (kind: Kind) {
  const ctx = yield* InstanceState.context
  const workspace = yield* InstanceState.workspaceID
  return Database.use((db) =>
    db
      .select({ request: requests.request })
      .from(requests)
      .innerJoin(SessionTable, eq(SessionTable.id, requests.session_id))
      .where(
        and(
          eq(requests.kind, kind),
          directorySqlEq(requests.directory, ctx.directory),
          Owner.belongsTo(ctx, workspace),
          ne(requests.owner_id, Owner.localID()),
          isNull(requests.decision),
        ),
      )
      .all(),
  ).map((row) => row.request)
})

// The same conditional update arbitrates local and remote UI replies. A local
// reply can be delivered immediately. The owner observes remote ones below.
export const decide = Effect.fn("RunRequest.decide")(function* (kind: Kind, id: string, decision: object | "reject") {
  const ctx = yield* InstanceState.context
  const workspace = yield* InstanceState.workspaceID
  return Database.transaction(
    (db) => {
      const row = db
        .select()
        .from(requests)
        .where(and(eq(requests.id, id), eq(requests.kind, kind)))
        .get()
      if (!row) return "absent" as const
      if (
        !db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(
            and(
              eq(SessionTable.id, row.session_id),
              Owner.belongsTo(ctx, workspace),
              directorySqlEq(requests.directory, ctx.directory),
            ),
          )
          .innerJoin(requests, eq(requests.id, id))
          .get()
      )
        return "stale" as const
      const owner = Owner.active(row.session_id)
      if (
        !owner ||
        owner.runID !== row.run_id ||
        owner.epoch !== row.epoch ||
        owner.ownerID !== row.owner_id ||
        row.decision != null
      )
        return "stale" as const
      if (kind === "question" && hasDeadline(row.request) && row.request.expiresAt <= Date.now())
        return "stale" as const
      const local = owner.ownerID === Owner.localID()
      db.update(requests).set({ decision }).where(eq(requests.id, id)).run()
      log.info("claimed approval", { id, kind, local, runID: owner.runID })
      return local ? ("local" as const) : ("remote" as const)
    },
    { behavior: "immediate", operation: "claim run decision" },
  )
})

export function observe<A, E>(
  id: string,
  token: Owner.Token | undefined,
  waiting: Effect.Effect<A, E>,
  deliver: () => Effect.Effect<void>,
) {
  if (!token) return waiting
  const watch = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep("150 millis")
      const row = Database.use((db) =>
        db.select({ decision: requests.decision }).from(requests).where(matching(id, token)).get(),
      )
      if (!row || row.decision != null) return yield* deliver()
    }
  })
  // Propagate polling defects to the asker's cleanup instead of leaving a
  // Deferred with no consumer. Only the Deferred carries the actual outcome.
  return Effect.raceFirst(waiting, watch.pipe(Effect.andThen(Effect.never)))
}
