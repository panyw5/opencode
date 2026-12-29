import { Agent } from "@/agent/agent"
import { GlobalBus } from "@/bus/global"
import { InstanceState } from "@/effect/instance-state"
import { Identifier } from "@/id/id"
import { InstanceStore } from "@/project/instance-store"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { Project } from "@/project/project"
import type { LocationID } from "@/project/schema"
import { ProviderID, ModelID } from "@/provider/schema"
import { Session } from "@/session/session"
import { Advisor } from "@/session/external-schema"
import { SessionPrompt } from "@/session/prompt"
import { SessionID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import * as Log from "@opencode-ai/core/util/log"
import { Cause, Context, Effect, Fiber, Layer, Schema, Scope } from "effect"
import { ScheduledTaskRepository } from "./repository"
import { CreateInput, Info, NotFoundError, Run, ScheduledTaskID, ScheduledTaskRunID, UpdateInput } from "./schema"
import { ScheduledTaskCreate } from "./create"
import { Event } from "./event"
import { markScheduledSessionTitle } from "./title"
import { ScheduledTaskUnattended } from "./unattended"
import { ScheduledTaskPrompt } from "./prompt"
import { ScheduledTaskRotation } from "./rotation"

const log = Log.create({ service: "scheduled-task" })

function formatCause(cause: Cause.Cause<unknown>) {
  const squashed = Cause.squash(cause)
  if (squashed instanceof Error) return squashed.message || squashed.name
  if (typeof squashed === "string") return squashed
  if (squashed && typeof squashed === "object" && "message" in squashed) {
    const message = (squashed as { message?: unknown }).message
    if (typeof message === "string" && message) return message
  }
  return Cause.pretty(cause)
}
const POLL_INTERVAL = "1 second"
const RETRY_INTERVAL = "30 seconds"
const MAX_BUSY_RETRIES = 3
const LEASE_MS = 60_000
const LEASE_HEARTBEAT = "20 seconds"
const MISSED_GRACE_MS = 5_000

const expired = (task: Info, now: number) =>
  task.schedule.kind !== "at" && task.schedule.endAt !== undefined && now >= task.schedule.endAt
const isMissed = (task: Info, scheduledAt: number, now: number) =>
  scheduledAt < now - MISSED_GRACE_MS || expired(task, now)

export interface Interface {
  readonly list: (input?: { projectID?: string; locationID?: LocationID; enabled?: boolean }) => Effect.Effect<Info[]>
  readonly get: (id: ScheduledTaskID) => Effect.Effect<Info, NotFoundError>
  readonly create: (input: CreateInput) => Effect.Effect<Info>
  readonly update: (id: ScheduledTaskID, input: UpdateInput) => Effect.Effect<Info, NotFoundError>
  readonly remove: (id: ScheduledTaskID) => Effect.Effect<void, NotFoundError>
  readonly runs: (id: ScheduledTaskID, limit?: number) => Effect.Effect<Run[], NotFoundError>
  readonly runNow: (id: ScheduledTaskID) => Effect.Effect<Run, NotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ScheduledTask") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const lifecycle = yield* LocationLifecycle.Service
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const prompts = yield* SessionPrompt.Service
    const statuses = yield* SessionStatus.Service
    const agents = yield* Agent.Service
    const scope = yield* Scope.Scope
    const ownerID = Identifier.create("scheduled-task-owner", "ascending")

    const emit = (directory: string, payload: { type: string; properties: unknown }) =>
      Effect.sync(() =>
        GlobalBus.emit("event", {
          directory,
          payload,
        }),
      )

    const find = Effect.fn("ScheduledTask.find")(function* (id: ScheduledTaskID) {
      const task = yield* ScheduledTaskRepository.get(id)
      if (!task) return yield* new NotFoundError({ taskID: id })
      return task
    })

    const emitRun = (task: Info, run: Run) => emit(task.directory, { type: Event.RunUpdated.type, properties: run })

    const complete = Effect.fn("ScheduledTask.complete")(function* (
      task: Info,
      runID: ScheduledTaskRunID,
      status: "ok" | "error" | "skipped" | "missed",
      input?: { sessionID?: Run["sessionID"]; error?: string },
    ) {
      const finished = yield* ScheduledTaskRepository.finish({
        runID,
        ownerID,
        status,
        sessionID: input?.sessionID,
        error: input?.error,
      })
      if (!finished) return
      const run = (yield* ScheduledTaskRepository.listRuns(task.id, 1))[0]
      if (run) yield* emitRun(task, run)
    })

    const ensureScheduledTitle = Effect.fn("ScheduledTask.ensureScheduledTitle")(function* (sessionID: SessionID) {
      const session = yield* sessions.get(sessionID).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!session) return
      const marked = markScheduledSessionTitle(session.title)
      if (marked === session.title) return
      yield* sessions.setTitle({ sessionID, title: marked })
    })

    type Outcome = { status: "ok" | "skipped"; sessionID?: Run["sessionID"]; error?: string }

    const skippedAdmission = (reason: string, directory: string): Outcome => ({
      status: "skipped",
      sessionID: undefined,
      error: `location ${reason}: ${directory}`,
    })

    const executePrompt = Effect.fn("ScheduledTask.executePrompt")(function* (task: Info, run: Run) {
      log.info("scheduled task prompt execution started", {
        taskID: task.id,
        runID: run.id,
        executionMode: task.executionMode,
        advisor: task.model.providerID === "acp" ? task.agent : undefined,
        permissionMode: task.permissionMode,
        sessionID: run.sessionID,
      })
      // Hold a location lease for the complete prompt execution. A missing,
      // deleting, or deleted location is rejected at the gate without invoking
      // project discovery or instance bootstrap, and the run is skipped.
      const outcome: Outcome = yield* lifecycle
        .provide(
          { directory: task.directory, purpose: "scheduled-task" },
          Effect.gen(function* () {
            const instance = yield* InstanceState.context
            const persistedLocationID = yield* ScheduledTaskRepository.getLocationID(task.id)
            const projectMismatch = task.projectID !== instance.project.id
            const locationMismatch = persistedLocationID !== undefined && persistedLocationID !== instance.location.id
            const identity = {
              taskID: task.id,
              runID: run.id,
              directory: task.directory,
              taskProjectID: task.projectID,
              resolvedProjectID: instance.project.id,
              persistedLocationID,
              resolvedLocationID: instance.location.id,
              projectMismatch,
              locationMismatch,
            }
            if (projectMismatch || locationMismatch) log.warn("scheduled task identity mismatch", identity)
            else log.info("scheduled task project identity resolved", identity)
            return yield* Effect.gen(function* () {
              let previousSessionID: SessionID | undefined
              let sessionID = run.sessionID
              let reusedSession = sessionID !== undefined

              if (task.executionMode === "existing_session") {
                sessionID = task.sessionID
                reusedSession = sessionID !== undefined
              }

              if (task.executionMode === "automatic_session" && !sessionID && task.sessionID) {
                const current = yield* sessions.get(task.sessionID).pipe(Effect.catch(() => Effect.succeed(undefined)))
                const runs = yield* ScheduledTaskRepository.countRunsBySession(task.id, task.sessionID)
                const contextTokens = current ? yield* ScheduledTaskRepository.latestContextTokens(task.sessionID) : 0
                const rotation = ScheduledTaskRotation.evaluate({ runs, tokens: contextTokens })
                log.info("scheduled task automatic rotation evaluated", {
                  taskID: task.id,
                  runID: run.id,
                  sessionID: task.sessionID,
                  sessionFound: current !== undefined,
                  runs: rotation.runs,
                  contextTokens: rotation.tokens,
                  cumulativeTokens: ScheduledTaskRotation.cumulativeTokenCount(current?.tokens),
                  maxRuns: ScheduledTaskRotation.MAX_RUNS_PER_SESSION,
                  maxTokens: ScheduledTaskRotation.MAX_TOKENS_PER_SESSION,
                  rotate: rotation.rotate,
                  reason: rotation.reason,
                })
                if (current && !rotation.rotate) {
                  sessionID = task.sessionID
                  reusedSession = true
                } else if (current) {
                  previousSessionID = task.sessionID
                }
              } else if (
                task.executionMode === "automatic_session" &&
                sessionID &&
                task.sessionID &&
                sessionID !== task.sessionID
              ) {
                // A recovered rotation keeps the old task pointer until the new
                // session finishes, so the previous reference remains available.
                previousSessionID = task.sessionID
              }

              const acp = task.model.providerID === "acp"
              if (!sessionID) {
                if (!acp && !(yield* agents.get(task.agent))) throw new Error(`Agent not found: ${task.agent}`)
                const title =
                  task.executionMode === "existing_session"
                    ? task.name
                    : `${task.name} · ${new Date(run.scheduledAt).toLocaleString()}`
                const session = yield* sessions.create({
                  title: markScheduledSessionTitle(title),
                  channel: acp
                    ? {
                        kind: "acp",
                        advisor: Schema.decodeUnknownSync(Advisor)(task.agent),
                        model: task.model.modelID.trim() || undefined,
                      }
                    : undefined,
                  agent: acp ? undefined : task.agent,
                  model: acp
                    ? undefined
                    : {
                        id: ModelID.make(task.model.modelID),
                        providerID: ProviderID.make(task.model.providerID),
                        variant: task.model.variant,
                      },
                })
                sessionID = session.id
                log.info("scheduled task execution session created", {
                  taskID: task.id,
                  runID: run.id,
                  executionMode: task.executionMode,
                  sessionID,
                  previousSessionID,
                })
                if (task.executionMode === "existing_session") {
                  const bound = yield* ScheduledTaskRepository.bindTaskSession(task, sessionID)
                  log.info("scheduled task durable session binding", {
                    taskID: task.id,
                    runID: run.id,
                    sessionID,
                    bound,
                  })
                }
              } else {
                log.info("scheduled task execution session selected", {
                  taskID: task.id,
                  runID: run.id,
                  executionMode: task.executionMode,
                  sessionID,
                  recovered: run.sessionID !== undefined,
                })
              }

              if (reusedSession && task.executionMode !== "new_session") {
                for (let attempt = run.attempt; attempt <= MAX_BUSY_RETRIES; attempt++) {
                  const current = yield* statuses.get(sessionID)
                  log.info("scheduled task reusable session status checked", {
                    taskID: task.id,
                    runID: run.id,
                    sessionID,
                    attempt,
                    status: current.type,
                  })
                  if (current.type === "idle") break
                  if (attempt === MAX_BUSY_RETRIES) return { status: "skipped" as const, sessionID }
                  yield* ScheduledTaskRepository.retry({
                    runID: run.id,
                    ownerID,
                    attempt: attempt + 1,
                    leaseUntil: Date.now() + LEASE_MS,
                  })
                  yield* Effect.sleep(RETRY_INTERVAL)
                  yield* ScheduledTaskRepository.resume({
                    runID: run.id,
                    ownerID,
                    leaseUntil: Date.now() + LEASE_MS,
                  })
                }
              }

              if (run.sessionID !== sessionID) {
                const bound = yield* ScheduledTaskRepository.bindSession({ runID: run.id, ownerID, sessionID })
                if (!bound) throw new Error(`Lost scheduled task run ownership before binding session: ${run.id}`)
                log.info("scheduled task run session bound", { taskID: task.id, runID: run.id, sessionID })
              }

              // Mark any session written by a scheduled task (including user-owned
              // existing sessions) so the sidebar can show a clock affordance.
              yield* ensureScheduledTitle(sessionID)

              // Notify clients as soon as the target session is known so an open
              // session view can refresh before/while the prompt streams.
              yield* emitRun(task, { ...run, sessionID, status: "running" })

              // Collapsible "计划任务注入提示词" via shared InjectedPrompt UI
              // (synthetic + metadata.kind = scheduled-injection).
              const prompt = ScheduledTaskPrompt.injectedPrompt({ prompt: task.prompt, previousSessionID })
              log.info("scheduled task prompt dispatch started", {
                taskID: task.id,
                runID: run.id,
                sessionID,
                previousSessionID,
                promptLength: prompt.length,
              })
              yield* prompts.prompt({
                sessionID,
                agent: acp ? undefined : task.agent,
                model: acp
                  ? undefined
                  : {
                      providerID: ProviderID.make(task.model.providerID),
                      modelID: ModelID.make(task.model.modelID),
                    },
                variant: acp ? undefined : task.model.variant,
                parts: [
                  {
                    type: "text" as const,
                    text: prompt,
                    synthetic: !acp,
                    metadata: {
                      kind: "scheduled-injection",
                      taskID: task.id,
                      taskName: task.name,
                      previousSessionID,
                    },
                  },
                ],
              })
              log.info("scheduled task prompt dispatch completed", { taskID: task.id, runID: run.id, sessionID })
              if (task.executionMode === "automatic_session" && task.sessionID !== sessionID) {
                const bound = yield* ScheduledTaskRepository.bindTaskSession(task, sessionID)
                log.info("scheduled task automatic session binding", {
                  bound,
                  taskID: task.id,
                  runID: run.id,
                  previousSessionID: task.sessionID,
                  sessionID,
                })
              }
              return { status: "ok" as const, sessionID }
            }).pipe(
              Effect.provideService(ScheduledTaskUnattended.ModeRef, task.permissionMode),
              Effect.provideService(ScheduledTaskUnattended.ContextRef, task.permissionMode !== "user"),
            )
          }),
        )
        .pipe(
          Effect.catchTags({
            "LocationLifecycle.LocationUnavailable": (error) =>
              Effect.succeed(skippedAdmission("unavailable", error.directory)),
            "LocationLifecycle.LocationDeleting": (error) =>
              Effect.succeed(skippedAdmission("deleting", error.directory)),
            "LocationLifecycle.LocationDeleted": (error) =>
              Effect.succeed(skippedAdmission("deleted", error.directory)),
          }),
        )
      return outcome
    })

    const executeClaimed = Effect.fn("ScheduledTask.executeClaimed")(function* (task: Info, run: Run) {
      log.info("scheduled task claimed execution started", { taskID: task.id, runID: run.id, sessionID: run.sessionID })
      const heartbeat = yield* Effect.gen(function* () {
        for (;;) {
          yield* Effect.sleep(LEASE_HEARTBEAT)
          const owned = yield* ScheduledTaskRepository.renew({
            runID: run.id,
            ownerID,
            leaseUntil: Date.now() + LEASE_MS,
          })
          if (!owned) return
        }
      }).pipe(Effect.forkIn(scope))

      const exit = yield* Effect.exit(executePrompt(task, run))
      yield* Fiber.interrupt(heartbeat)
      if (exit._tag === "Success") {
        yield* complete(task, run.id, exit.value.status, { sessionID: exit.value.sessionID, error: exit.value.error })
        log.info("scheduled task claimed execution completed", {
          taskID: task.id,
          runID: run.id,
          status: exit.value.status,
          sessionID: exit.value.sessionID,
        })
        return
      }
      const error = formatCause(exit.cause)
      const persistedRun = yield* ScheduledTaskRepository.getRun(run.id)
      const sessionID = persistedRun?.sessionID ?? task.sessionID
      log.error("scheduled task execution failed", { taskID: task.id, runID: run.id, sessionID, error })
      if (task.executionMode === "automatic_session" && sessionID && task.sessionID !== sessionID) {
        const bound = yield* ScheduledTaskRepository.bindTaskSession(task, sessionID)
        log.info("scheduled task automatic session binding after failure", {
          bound,
          taskID: task.id,
          runID: run.id,
          previousSessionID: task.sessionID,
          sessionID,
        })
      }
      // Keep the run-bound session so the UI can inspect partial output and errors.
      yield* complete(task, run.id, "error", { error, sessionID })
    })

    const startOccurrence = Effect.fn("ScheduledTask.startOccurrence")(function* (
      task: Info,
      scheduledAt: number,
      source: "schedule" | "recovery" | "manual" = "schedule",
    ) {
      const claim = yield* ScheduledTaskRepository.claim({
        taskID: task.id,
        scheduledAt,
        ownerID,
        leaseUntil: Date.now() + LEASE_MS,
      })
      if (claim.type === "duplicate") return undefined
      if (source === "schedule") yield* ScheduledTaskRepository.advance(task, scheduledAt)
      if (claim.type === "overlap") {
        yield* ScheduledTaskRepository.recordStatus({ taskID: task.id, status: "skipped" })
        yield* emitRun(task, claim.run)
        return claim.run
      }
      if (source !== "manual" && expired(task, Date.now())) {
        yield* complete(task, claim.run.id, "missed", {})
        return claim.run
      }
      yield* executeClaimed(task, claim.run).pipe(Effect.forkIn(scope))
      return claim.run
    })

    const recover = Effect.fn("ScheduledTask.recover")(function* () {
      const now = Date.now()
      const runs = yield* ScheduledTaskRepository.recoverable(now)
      log.info("scheduled task recovery scan completed", { now, count: runs.length })
      const recovered = new Set<ScheduledTaskID>()
      for (const run of runs) {
        const task = yield* ScheduledTaskRepository.get(run.taskID)
        if (!task) continue
        recovered.add(task.id)
        yield* ScheduledTaskRepository.advance(task, run.scheduledAt, now)
        yield* startOccurrence(task, run.scheduledAt, "recovery")
      }

      for (const task of yield* ScheduledTaskRepository.due(now)) {
        if (recovered.has(task.id) || task.nextRunAt === undefined) continue
        const scheduledAt = task.nextRunAt
        const missed = isMissed(task, scheduledAt, now)
        log.info("scheduled task startup occurrence classified", {
          taskID: task.id,
          scheduledAt,
          now,
          latenessMs: now - scheduledAt,
          graceMs: MISSED_GRACE_MS,
          action: missed ? "missed" : "run",
        })
        if (missed) {
          const result = yield* ScheduledTaskRepository.markMissed({ taskID: task.id, scheduledAt, now })
          if (result.type === "created") yield* emitRun(task, result.run)
          yield* ScheduledTaskRepository.advance(task, scheduledAt, now)
          continue
        }
        yield* startOccurrence(task, scheduledAt)
      }
    })

    const poll = Effect.fn("ScheduledTask.poll")(function* () {
      for (;;) {
        const now = Date.now()
        for (const task of yield* ScheduledTaskRepository.due(now)) {
          if (task.nextRunAt === undefined) continue
          if (isMissed(task, task.nextRunAt, now)) {
            const missed = yield* ScheduledTaskRepository.markMissed({
              taskID: task.id,
              scheduledAt: task.nextRunAt,
              now,
            })
            if (missed.type === "created") yield* emitRun(task, missed.run)
            yield* ScheduledTaskRepository.advance(task, task.nextRunAt, now)
            continue
          }
          yield* startOccurrence(task, task.nextRunAt)
        }
        yield* Effect.sleep(POLL_INTERVAL)
      }
    })

    const claims = yield* projects.claimLegacy()
    log.info("scheduled task startup legacy claim completed", claims)
    yield* recover()
    yield* poll().pipe(Effect.forkIn(scope))

    return Service.of({
      list: (input) => ScheduledTaskRepository.list(input),
      get: find,
      create: Effect.fn("ScheduledTask.create")(function* (input) {
        const resolved = yield* projects.fromDirectory(input.directory)
        return yield* ScheduledTaskCreate.create(input, resolved.location.id)
      }),
      update: Effect.fn("ScheduledTask.update")(function* (id, input) {
        const task = yield* ScheduledTaskRepository.update(id, input)
        if (!task) return yield* new NotFoundError({ taskID: id })
        yield* emit(task.directory, { type: Event.Updated.type, properties: task })
        return task
      }),
      remove: Effect.fn("ScheduledTask.remove")(function* (id) {
        const task = yield* find(id)
        if (!(yield* ScheduledTaskRepository.remove(id))) return yield* new NotFoundError({ taskID: id })
        yield* emit(task.directory, { type: Event.Deleted.type, properties: { taskID: id } })
      }),
      runs: Effect.fn("ScheduledTask.runs")(function* (id, limit) {
        yield* find(id)
        return yield* ScheduledTaskRepository.listRuns(id, limit)
      }),
      runNow: Effect.fn("ScheduledTask.runNow")(function* (id) {
        const task = yield* find(id)
        const run = yield* startOccurrence(task, Date.now(), "manual")
        if (!run) return (yield* ScheduledTaskRepository.listRuns(id, 1))[0]!
        return run
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide([
    LocationLifecycle.layer.pipe(Layer.provide([InstanceStore.defaultLayer, AppFileSystem.defaultLayer])),
    Project.defaultLayer,
    Session.defaultLayer,
    SessionPrompt.defaultLayer,
    SessionStatus.defaultLayer,
    Agent.defaultLayer,
  ]),
)

export { Event } from "./event"

export * as ScheduledTask from "./service"
