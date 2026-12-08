import path from "node:path"
import { Slug } from "@opencode-ai/core/util/slug"
import { Path } from "@opencode-ai/core/util/path"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { SessionMessage } from "@opencode-ai/core/session-message"
import * as Log from "@opencode-ai/core/util/log"
import { and, asc, eq, isNotNull, or, sql } from "drizzle-orm"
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
import { SessionContentSearch } from "./content-search"
import { SessionHistory } from "./history"
import { InstructionSnapshotTable } from "./instruction-state.sql"
import { SessionRunState } from "./run-state"
import { MessageID, PartID, SessionID } from "./schema"
import { Session } from "./session"
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import { SessionFork } from "./fork"
import { SessionLineage } from "./lineage"
import { clone } from "./fork-history"
import { mirror } from "./fork-mirror"
import { CodeModeState } from "./code-mode-state"
import { SessionInstructionState } from "./instruction-state"
import type { MessageV2 } from "./message-v2"
import {
  MessageTable,
  PartTable,
  SessionContextEpochTable,
  SessionInputTable,
  SessionMessageTable,
  SessionTable,
  TodoTable,
} from "./session.sql"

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
  if (mode === "copy") {
    const messages = db
      .select()
      .from(MessageTable)
      .where(eq(MessageTable.session_id, id))
      .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
      .all()
    if (!messages.length && db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, id)).get())
      return "V2-only history requires an explicit context-seed fork before copying."
    if (
      messages.at(-1)?.data.role === "user" ||
      messages.some((m) => m.data.role === "assistant" && !m.data.time.completed)
    )
      return "Finish the current turn before copying this session."
  }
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

function copyHistory(db: TxOrDb, source: SessionID, target: SessionID, info: Session.Info) {
  const messages = db
    .select()
    .from(MessageTable)
    .where(eq(MessageTable.session_id, source))
    .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
    .all()
  const parts = db.select().from(PartTable).where(eq(PartTable.session_id, source)).orderBy(asc(PartTable.id)).all()
  const history: MessageV2.WithParts[] = messages.map((m) => ({
    info: { ...m.data, id: m.id, sessionID: source },
    parts: parts
      .filter((p) => p.message_id === m.id)
      .map((p) => ({ ...p.data, id: p.id, sessionID: source, messageID: m.id }) as MessageV2.Part),
  }))
  const frozen = SessionFork.resolve(history, { kind: "end", basis: "local-snapshot" }, info)
  const copied = clone(frozen, target)
  for (const message of copied.messages) {
    const { id, sessionID, ...data } = message.info
    db.insert(MessageTable).values({ id, session_id: sessionID, time_created: data.time.created, data }).run()
    for (const part of message.parts) {
      const { id, messageID, sessionID, ...data } = part
      db.insert(PartTable).values({ id, session_id: sessionID, message_id: messageID, data }).run()
      if (part.type === "text") SessionContentSearch.insertNew(db, part)
    }
  }
  mirror(target, copied.messages)
  CodeModeState.copy(source, target, copied.ids)
  SessionInstructionState.copy(source, target, copied.ids)
  return frozen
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

            const result = yield* Effect.sync(() =>
              Database.transaction(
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
                  const copy = {
                    ...row,
                    ...binding,
                    id: SessionID.descending(),
                    slug: Slug.create(),
                    time_favorited: null,
                    cost: 0,
                    tokens_input: 0,
                    tokens_output: 0,
                    tokens_reasoning: 0,
                    tokens_cache_read: 0,
                    tokens_cache_write: 0,
                    time_archived: null,
                  }
                  db.insert(SessionTable).values(copy).run()
                  const messages = copyHistory(db, id, copy.id, Session.fromRow(row))
                  SessionFork.recordTransferCopy(db, Session.fromRow(row), Session.fromRow(copy), messages)
                  return { info: Session.fromRow(copy), target }
                },
                { behavior: "immediate", operation: "session transfer" },
              ),
            )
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
