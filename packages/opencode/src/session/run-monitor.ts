import { Context, Effect, Layer } from "effect"
import { Bus } from "@/bus"
import { GlobalBus } from "@/bus/global"
import { Database } from "@/storage/db"
import { desc, eq, inArray } from "drizzle-orm"
import { MessageTable, PartTable } from "./session.sql"
import { MessageV2 } from "./message-v2"
import { InstanceState } from "@/effect/instance-state"
import * as RunOwner from "./run-owner"
import * as RunScope from "./run-scope"
import { Session } from "./session"
import { SessionStatus } from "./status"
import type { SessionID } from "./schema"
import * as Submission from "./run-submission"
import type { PromptInput } from "./prompt"

// Observe other backends only while this directory is loaded. Never bootstrap
// another project or reconstruct a runner just to answer a history query.
type Deliver = (input: PromptInput) => Effect.Effect<void>

// Only mirror committed changes from the latest turn. Use indexed metadata
// first so unchanged tool output and inline attachments are not loaded on ticks.
function changes(sessionID: SessionID) {
  const revisions = new Map<string, number>()
  const recent = Database.use((db) =>
    db
      .select({ id: MessageTable.id, time: MessageTable.time_updated })
      .from(MessageTable)
      .where(eq(MessageTable.session_id, sessionID))
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(4)
      .all(),
  )
  if (!recent.length) return revisions
  const parts = Database.use((db) =>
    db
      .select({ id: PartTable.id, time: PartTable.time_updated })
      .from(PartTable)
      .where(
        inArray(
          PartTable.message_id,
          recent.map((row) => row.id),
        ),
      )
      .all(),
  )
  for (const row of [...recent, ...parts]) revisions.set(row.id, row.time)
  return revisions
}
export class Service extends Context.Service<
  Service,
  { init: () => Effect.Effect<void>; attach: (fn: Deliver) => () => void }
>()("@opencode/RunMonitor") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const consumers = new Set<Deliver>()
    const state = yield* InstanceState.make(
      Effect.fn("RunMonitor.start")(function* (ctx) {
        let previous = new Map<SessionID, Map<string, number>>()
        const observed = new Map<SessionID, { runID: string; revision?: number }>()
        const mirror = Effect.fn("RunMonitor.mirror")(function* (sessionID: SessionID) {
          const prior = previous.get(sessionID)
          const revisions = changes(sessionID)
          if (![...revisions].some(([id, time]) => prior?.get(id) !== time)) return revisions
          const page = yield* MessageV2.page({ sessionID, limit: 4 }).pipe(Effect.option)
          if (page._tag === "None") return revisions
          const workspace = yield* InstanceState.workspaceID
          // Publish directly to SSE. Re-running local projectors or plugin hooks
          // for a remote event would duplicate execution side effects.
          const emit = (type: string, properties: object) =>
            GlobalBus.emit("event", {
              directory: ctx.directory,
              project: ctx.project.id,
              workspace,
              payload: { type, properties },
            })
          for (const { info, parts } of MessageV2.stripInlineMediaAttachments(page.value.items).items) {
            if (revisions.has(info.id) && revisions.get(info.id) !== prior?.get(info.id))
              emit("message.updated", { sessionID, info })
            for (const part of parts) {
              const time = revisions.get(part.id)
              if (time !== undefined && prior?.get(part.id) !== time)
                emit("message.part.updated", { sessionID, part, time })
            }
          }
          return revisions
        })
        const observe = Effect.gen(function* () {
          const next = new Map<SessionID, Map<string, number>>()
          const workspace = yield* InstanceState.workspaceID
          for (const owner of RunOwner.runningStatusIn(ctx, workspace)) {
            if (owner.ownerID === RunOwner.localID()) continue
            const sessionID = owner.sessionID
            if (RunOwner.confirmedDead(owner)) {
              yield* Effect.logInfo("recovering exited session owner", { sessionID, pid: owner.pid, epoch: owner.epoch })
              yield* RunScope.recoverExited(
                owner,
                sessions.finalizeOrphanedAssistant(sessionID, {
                  abortSource: "orphan-finalizer",
                  abortReason: "Session owner process exited",
                }),
              )
              // A freshly restarted backend has no previous observation. Use
              // the normal completion path to recheck ownership, mirror the
              // finalized message and emit idle beyond the last busy revision.
              if (!previous.has(sessionID)) {
                previous.set(sessionID, new Map())
                observed.set(sessionID, { runID: owner.runID, revision: owner.status?.execution?.revision })
              }
              continue
            }
            if (owner.kind === "recovery") continue
            next.set(sessionID, yield* mirror(sessionID))
            if (RunOwner.active(sessionID)?.runID !== owner.runID) continue
            const status = owner.status ?? { type: "busy" as const }
            const prior = observed.get(sessionID)
            if (prior?.runID !== owner.runID || prior.revision !== status.execution?.revision) {
              const event = status.execution ? status : { ...status, execution: SessionStatus.snapshot({ queuedUserMessageIDs: [] }) }
              yield* bus.publish(SessionStatus.Event.Status, { sessionID, status: event })
              observed.set(sessionID, { runID: owner.runID, revision: status.execution?.revision })
            }
          }
          for (const sessionID of previous.keys()) {
            if (next.has(sessionID)) continue
            const prior = observed.get(sessionID)
            observed.delete(sessionID)
            if (RunOwner.active(sessionID)) continue
            yield* mirror(sessionID)
            if (RunOwner.active(sessionID)) continue
            const execution = SessionStatus.snapshot({ queuedUserMessageIDs: [] }, prior?.revision)
            yield* bus.publish(SessionStatus.Event.Status, { sessionID, status: { type: "idle", execution } })
            yield* bus.publish(SessionStatus.Event.Idle, { sessionID })
          }
          previous = next
          const deliver = consumers.values().next().value
          if (!deliver) return
          for (const row of Submission.abandoned(ctx, workspace)) {
            const input = Submission.take(row)
            if (input) yield* deliver(input)
          }
        }).pipe(Effect.catchCause((cause) => Effect.logWarning("session run observation failed", { cause })))
        yield* Effect.forever(observe.pipe(Effect.andThen(Effect.sleep("1 second")))).pipe(Effect.forkScoped)
      }),
    )
    return Service.of({
      init: () => InstanceState.get(state),
      attach(fn) {
        consumers.add(fn)
        return () => {
          consumers.delete(fn)
        }
      },
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Session.defaultLayer), Layer.provide(Bus.layer))
