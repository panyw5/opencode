import path from "node:path"
import { Path } from "@opencode-ai/core/util/path"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import * as Log from "@opencode-ai/core/util/log"
import { and, eq, isNotNull, or, sql } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import { BackgroundJob } from "@/background/job"
import { BackgroundShell } from "@/background/shell"
import { Bus } from "@/bus"
import { InstanceRef } from "@/effect/instance-ref"
import { InstanceState } from "@/effect/instance-state"
import { IMSubscriptionTable } from "@/im/subscription.sql"
import { hasMathProblemOwnershipMarker } from "@/math/identity"
import { MathProblemTable, MathProblemWorkerTable } from "@/math/registry.sql"
import { localPathContext, type InstanceContext } from "@/project/instance-context"
import { ProjectLocation } from "@/project/location"
import { Project } from "@/project/project"
import { ProjectTable } from "@/project/project.sql"
import { ProjectID } from "@/project/schema"
import { ScheduledTaskTable, ScheduledTaskRunTable } from "@/scheduled-task/scheduled-task.sql"
import { SessionShareTable } from "@/share/share.sql"
import { Database, type TxOrDb } from "@/storage/db"
import { Storage, NotFoundError } from "@/storage/storage"
import { EventSequenceTable } from "@/sync/event.sql"
import { CodeModeInstructionTable } from "./code-mode-state.sql"
import { SessionHistory } from "./history"
import { InstructionSnapshotTable } from "./instruction-state.sql"
import { SessionRunState } from "./run-state"
import { SessionID } from "./schema"
import { Session } from "./session"
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import { SessionFork } from "./fork"
import { SessionLineage } from "./lineage"
import { ForkError } from "./fork-schema"
import { PartTable, SessionContextEpochTable, SessionInputTable, SessionTable, TodoTable } from "./session.sql"

export const Payload = Schema.Struct({
  targetDirectory: Schema.String,
  mode: Schema.Literals(["move", "copy"]),
})

export class InvalidTarget extends Schema.TaggedErrorClass<InvalidTarget>()("SessionTransfer.InvalidTarget", {
  message: Schema.String,
}) {}

export class Unsupported extends Schema.TaggedErrorClass<Unsupported>()("SessionTransfer.Unsupported", {
  message: Schema.String,
}) {}

const localTransferMetadata = { localTransfer: true }
const log = Log.create({ service: "session.transfer" })

type Input = typeof Payload.Type & { sessionID: SessionID }

export class Service extends Context.Service<
  Service,
  {
    readonly transfer: (
      input: Input,
    ) => Effect.Effect<Session.Info, NotFoundError | InvalidTarget | Unsupported | Session.BusyError>
  }
>()("@opencode/SessionTransfer") {}

const identity = (directory: string) => Path.identity(directory, localPathContext)
const sqlHistoricalPatch = sql`json_set(${PartTable.data}, '$.historical', json('true'))`
const isPatch = sql`json_extract(${PartTable.data}, '$.type') = 'patch'`

function sourceRow(db: TxOrDb, id: SessionID, source: InstanceContext) {
  const row = db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()
  if (
    row?.project_id === source.project.id &&
    identity(row.directory) === source.directoryKey &&
    (row.location_id === null || row.location_id === source.location.id)
  )
    return row
  return new NotFoundError({ message: `Session not found in the source project: ${id}` })
}

function restriction(db: TxOrDb, row: typeof SessionTable.$inferSelect, mode: Input["mode"]) {
  const id = row.id
  SessionLineage.assertNoPendingSeed(id)
  if (
    row.workspace_id ||
    db
      .select()
      .from(EventSequenceTable)
      .where(and(eq(EventSequenceTable.aggregate_id, id), isNotNull(EventSequenceTable.owner_id)))
      .get()
  )
    return "Sessions owned by a workspace cannot be transferred."
  if (row.metadata?.external || row.metadata?.channel) return "External and channel sessions cannot be transferred."
  if (
    row.parent_id ||
    db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.parent_id, id)).get()
  )
    return "Sessions with a parent or child session cannot be transferred."
  if (
    row.agent === "math-worker" ||
    row.agent === "math-orchestrator" ||
    db
      .select()
      .from(MathProblemTable)
      .where(or(eq(MathProblemTable.parent_session_id, id), eq(MathProblemTable.orchestrator_session_id, id)))
      .get() ||
    db.select().from(MathProblemWorkerTable).where(eq(MathProblemWorkerTable.worker_session_id, id)).get()
  )
    return "Math automation sessions cannot be transferred."
  if (
    db.select().from(ScheduledTaskTable).where(eq(ScheduledTaskTable.session_id, id)).get() ||
    db.select().from(ScheduledTaskRunTable).where(eq(ScheduledTaskRunTable.session_id, id)).get() ||
    db.select().from(IMSubscriptionTable).where(eq(IMSubscriptionTable.session_id, id)).get()
  )
    return "Sessions linked to scheduled tasks or messaging subscriptions cannot be transferred."
  if (
    mode === "move" &&
    (row.share_url || db.select().from(SessionShareTable).where(eq(SessionShareTable.session_id, id)).get())
  )
    return "Unshare the session before moving it."
  if (db.select({ id: SessionInputTable.id }).from(SessionInputTable).where(eq(SessionInputTable.session_id, id)).get())
    return "Finish or clear the session's queued inputs before transferring it."
  return undefined
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const history = yield* SessionHistory.Service
    const runState = yield* SessionRunState.Service
    const status = yield* SessionStatus.Service
    const jobs = yield* BackgroundJob.Service
    const shells = yield* BackgroundShell.Service
    const summary = yield* SessionSummary.Service
    const storage = yield* Storage.Service
    const bus = yield* Bus.Service

    const transfer = Effect.fn("SessionTransfer.transfer")(
      function* (input: Input) {
        const source = yield* InstanceState.context
        const workspace = yield* InstanceState.workspaceID
        const id = input.sessionID
        log.info("transfer requested", {
          sessionID: id,
          mode: input.mode,
          sourceDirectory: source.directory,
          targetDirectory: input.targetDirectory,
        })
        const found = yield* Effect.sync(() => Database.use((db) => sourceRow(db, id, source)))
        if (found instanceof NotFoundError) return yield* found
        if (workspace || source.project.kind === "math" || hasMathProblemOwnershipMarker(source.nativeDirectory))
          return yield* new Unsupported({ message: "Workspace-bound and MathProblem sessions cannot be transferred." })

        const invalidTarget = () =>
          new InvalidTarget({ message: "Choose an available directory in a different registered local project." })
        const requested = AppFileSystem.windowsPath(input.targetDirectory)
        if (!path.isAbsolute(requested)) return yield* invalidTarget()
        const real = yield* fs.realPath(requested).pipe(Effect.mapError(invalidTarget))
        if (!(yield* fs.isDir(real)) || hasMathProblemOwnershipMarker(real)) return yield* invalidTarget()
        const directory = Path.logical(real, localPathContext)
        if (identity(directory) === source.directoryKey) return yield* invalidTarget()

        return yield* history.withLock(
          id,
          Effect.gen(function* () {
            yield* runState.assertNotBusy(id)
            if (
              (yield* status.get(id)).type !== "idle" ||
              (yield* jobs.list()).some(
                (job) =>
                  job.status === "running" &&
                  (job.id === id || job.metadata?.sessionId === id || job.metadata?.parentSessionId === id),
              ) ||
              (yield* shells.list({ sessionID: id })).some((shell) => shell.status === "running")
            )
              return yield* new Session.BusyError({ sessionID: id })

            const result = yield* Effect.sync(() => {
              try {
                return Database.transaction(
                  (db) => {
                    const row = sourceRow(db, id, source)
                    if (row instanceof NotFoundError) return row
                    const reason = restriction(db, row, input.mode)
                    if (reason) return new Unsupported({ message: reason })
                    const location = ProjectLocation.getByDirectory(directory)
                    if (
                      !location ||
                      location.lifecycle.state !== "available" ||
                      location.projectID === source.project.id ||
                      location.projectID === ProjectID.global
                    )
                      return invalidTarget()
                    const project = db.select().from(ProjectTable).where(eq(ProjectTable.id, location.projectID)).get()
                    if (!project || project.visibility !== "user" || project.project_kind) return invalidTarget()

                    const targetDirectory = Path.logical(location.directory, localPathContext)
                    const target: InstanceContext = {
                      directory: targetDirectory,
                      directoryKey: identity(targetDirectory),
                      nativeDirectory: Path.native(targetDirectory, localPathContext),
                      worktree: targetDirectory,
                      project: Project.fromRow(project),
                      location,
                    }
                    const binding = {
                      project_id: project.id,
                      location_id: location.id,
                      directory: target.directory,
                      path: "",
                      workspace_id: null,
                      metadata: localTransferMetadata,
                      share_url: null,
                      revert: null,
                      permission: null,
                      agent: null,
                      model: null,
                      mounted_task_id: null,
                      inject_task_context: true,
                      task_context_inject: null,
                      time_compacting: null,
                      summary_additions: null,
                      summary_deletions: null,
                      summary_files: null,
                      summary_diffs: null,
                    }
                    if (input.mode === "move") {
                      db.update(SessionTable)
                        .set({ ...binding, time_updated: row.time_updated })
                        .where(eq(SessionTable.id, id))
                        .run()
                      db.update(PartTable)
                        .set({ data: sqlHistoricalPatch, time_updated: PartTable.time_updated })
                        .where(and(eq(PartTable.session_id, id), isPatch))
                        .run()
                      db.delete(TodoTable).where(eq(TodoTable.session_id, id)).run()
                      db.delete(InstructionSnapshotTable).where(eq(InstructionSnapshotTable.session_id, id)).run()
                      db.delete(CodeModeInstructionTable).where(eq(CodeModeInstructionTable.session_id, id)).run()
                      db.delete(SessionContextEpochTable).where(eq(SessionContextEpochTable.session_id, id)).run()
                      SessionLineage.relocate(db, id, {
                        projectID: project.id,
                        locationID: location.id,
                        directory: target.directory,
                      })
                      return { before: Session.fromRow(row), info: Session.fromRow({ ...row, ...binding }), target }
                    }
                    const info = SessionFork.transferCopy(db, row, {
                      projectID: project.id,
                      locationID: location.id,
                      directory: target.directory,
                      path: "",
                    })
                    return { info, target }
                  },
                  { behavior: "immediate", operation: "session transfer" },
                )
              } catch (error) {
                if (error instanceof ForkError) return new Unsupported({ message: error.message })
                throw error
              }
            })
            if (result instanceof Error) return yield* result
            log.info("transfer committed", {
              sourceSessionID: id,
              targetSessionID: result.info.id,
              targetProjectID: result.info.projectID,
              targetLocationID: result.info.locationID,
              mode: input.mode,
            })

            if (result.before) {
              yield* runState.invalidate(id)
              yield* summary.invalidate(id)
              yield* storage.remove(["session_diff", id]).pipe(Effect.ignore)
              // Bus notifications only: running the Deleted projector would cascade into history.
              yield* bus.publish(Session.Event.Deleted, { sessionID: id, info: result.before })
            }
            yield* bus
              .publish(Session.Event.Created, { sessionID: result.info.id, info: result.info })
              .pipe(Effect.provideService(InstanceRef, result.target))
            return result.info
          }).pipe(Effect.uninterruptible),
        )
      },
      Effect.tapError((error) => Effect.sync(() => log.info("transfer declined", { message: error.message }))),
    )
    return Service.of({ transfer })
  }),
)

export * as SessionTransfer from "./transfer"
