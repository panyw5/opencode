import { InstanceState } from "@/effect/instance-state"
import { Runner } from "@/effect/runner"
import { BackgroundJob } from "@/background/job"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { Cause, Context, Deferred, Effect, Latch, Layer, Scope } from "effect"
import * as Session from "./session"
import { MessageV2 } from "./message-v2"
import { MessageID, SessionID } from "./schema"
import * as RunScope from "./run-scope"
import * as RunOwner from "./run-owner"
import { SessionStatus } from "./status"
import { SessionHistory } from "./history"
import { SessionLineage } from "./lineage"
import * as EffectLogger from "@opencode-ai/core/effect/logger"

const elog = EffectLogger.create({ service: "session.run-state" })

export type StopMode = "full" | "pause"
export type StopReason = "none" | "user-cancel" | "user-pause" | "graceful-restart" | "stop-after-step"
export type DrainPolicy = "auto" | "paused"
export type RetryState = Omit<Extract<SessionStatus.Info, { type: "retry" }>, "type" | "stopAfterStep" | "stopping" | "execution">

export interface CancelOptions {
  readonly mode?: StopMode
  readonly cleanup?: Effect.Effect<void>
}

export type DrainHandler = (sessionID: SessionID, source: string) => Effect.Effect<void>

interface SessionEntry {
  execution?: SessionStatus.Execution
  readonly runner: Runner.Runner<MessageV2.WithParts>
  interruptHandler?: Effect.Effect<MessageV2.WithParts>
  stopReason: StopReason
  stopAfterStep?: { messageID?: string; armedAt: number }
  retry?: RetryState
  stopping: boolean
  drainPolicy: DrainPolicy
  draining: boolean
  drainRequested: boolean
  drainDone?: Deferred.Deferred<void>
}

export interface Interface {
  readonly enqueue: (sessionID: SessionID, id: MessageID) => Effect.Effect<void>
  readonly selectTurn: (sessionID: SessionID, id: MessageID) => Effect.Effect<void>
  readonly startStep: (message: MessageV2.Assistant) => Effect.Effect<void>
  readonly deleteMessage: (sessionID: SessionID, id: MessageID, remove: Effect.Effect<MessageID>) => Effect.Effect<void, Session.BusyError>
  readonly assertNotBusy: (sessionID: SessionID) => Effect.Effect<void, Session.BusyError>
  readonly isBusy: (sessionID: SessionID) => Effect.Effect<boolean>
  readonly invalidate: (sessionID: SessionID) => Effect.Effect<void, Session.BusyError>
  readonly cancel: (sessionID: SessionID, cleanupOrOptions?: Effect.Effect<void> | CancelOptions) => Effect.Effect<void>
  readonly dispose: (sessionID: SessionID) => Effect.Effect<void>
  readonly revision: (sessionID: SessionID, onInterrupt: Effect.Effect<MessageV2.WithParts>) => Effect.Effect<number>
  readonly ensureRunning: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<MessageV2.WithParts>,
    work: Effect.Effect<MessageV2.WithParts>,
    revision?: number,
  ) => Effect.Effect<MessageV2.WithParts>
  /**
   * Interrupt the in-flight run and start replacement work while keeping
   * callers coalesced on the interrupted run attached to the replacement —
   * they receive its final result instead of unwinding with a cancellation.
   */
  readonly gracefulRestart: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<MessageV2.WithParts>,
    work: Effect.Effect<MessageV2.WithParts>,
  ) => Effect.Effect<MessageV2.WithParts>
  readonly startShell: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<MessageV2.WithParts>,
    work: Effect.Effect<MessageV2.WithParts>,
    ready?: Latch.Latch,
  ) => Effect.Effect<MessageV2.WithParts, Session.BusyError>

  // Unified lifecycle latches & retry status projection (single source of truth)
  readonly prepareGracefulAbort: (sessionID: SessionID) => Effect.Effect<void>
  readonly consumeGracefulAbort: (sessionID: SessionID) => Effect.Effect<boolean>
  readonly armStopAfterStep: (sessionID: SessionID, messageID?: string) => Effect.Effect<void>
  readonly clearStopAfterStep: (sessionID: SessionID) => Effect.Effect<void>
  readonly isStopAfterStepArmed: (sessionID: SessionID, messageID?: string) => Effect.Effect<boolean>
  readonly pruneStaleStopAfterStep: (sessionID: SessionID, activeMessageID: string) => Effect.Effect<void>
  readonly consumeStopAfterStep: (sessionID: SessionID, messageID?: string) => Effect.Effect<boolean>
  readonly setRetry: (sessionID: SessionID, retry: RetryState) => Effect.Effect<void>
  readonly clearRetry: (sessionID: SessionID) => Effect.Effect<void>
  readonly markProcessorBusy: (sessionID: SessionID) => Effect.Effect<void>
  readonly markProcessorSettled: (sessionID: SessionID) => Effect.Effect<void>

  // Unified per-session drain policy & serialized inbox drain scheduler
  readonly setDrainPolicy: (sessionID: SessionID, policy: DrainPolicy) => Effect.Effect<void>
  readonly getDrainPolicy: (sessionID: SessionID) => Effect.Effect<DrainPolicy>
  readonly registerDrain: (handler: DrainHandler) => Effect.Effect<void>
  readonly scheduleDrain: (sessionID: SessionID, source: string) => Effect.Effect<void>
  readonly drainNow: (sessionID: SessionID, source: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunState") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const status = yield* SessionStatus.Service
    const history = yield* SessionHistory.Service

    const state = yield* InstanceState.make(
      Effect.fn("SessionRunState.state")(function* () {
        const scope = yield* Scope.Scope
        const sessions = new Map<SessionID, SessionEntry>()
        let drainHandler: DrainHandler | undefined
        yield* Effect.addFinalizer(
          Effect.fnUntraced(function* () {
            yield* Effect.forEach(sessions.values(), (entry) => entry.runner.cancel, {
              concurrency: "unbounded",
              discard: true,
            })
            sessions.clear()
            drainHandler = undefined
          }),
        )
        return {
          sessions,
          scope,
          get drainHandler() {
            return drainHandler
          },
          set drainHandler(next: DrainHandler | undefined) {
            drainHandler = next
          },
        }
      }),
    )

    const projectStatus = (entry: SessionEntry): SessionStatus.Info => {
      if (entry.stopping) {
        return { type: "busy", stopping: true }
      }
      if (entry.retry) {
        return {
          type: "retry",
          ...entry.retry,
          ...(entry.stopAfterStep ? { stopAfterStep: true } : {}),
        }
      }
      if (entry.runner.busy) {
        return {
          type: "busy",
          ...(entry.stopAfterStep ? { stopAfterStep: true } : {}),
        }
      }
      return { type: "idle" }
    }

    const publishProjected = (sessionID: SessionID, entry: SessionEntry) =>
      status.set(sessionID, projectStatus(entry), entry.execution).pipe(
        Effect.catchCause((cause) =>
          elog.error("lifecycle status projection failed", {
            sessionID,
            source: "lifecycle",
            reason: cause,
          }),
        ),
      )

    const runDrainLoop = (sessionID: SessionID, source: string, awaitExisting: boolean): Effect.Effect<void> =>
      Effect.gen(function* () {
        const data = yield* InstanceState.get(state)
        const handler = data.drainHandler
        if (!handler) return
        const entry = yield* ensureEntry(sessionID)
        if (entry.draining) {
          entry.drainRequested = true
          yield* elog.debug("inbox drain coalesced", { sessionID, source, reason: "already-draining" })
          if (awaitExisting && entry.drainDone) {
            yield* Deferred.await(entry.drainDone)
          }
          return
        }
        entry.draining = true
        entry.drainRequested = false
        const done = yield* Deferred.make<void>()
        entry.drainDone = done
        yield* Effect.gen(function* () {
          let currentSource = source
          while (true) {
            yield* handler(sessionID, currentSource)
            if (!entry.drainRequested) break
            entry.drainRequested = false
            currentSource = "coalesced"
            yield* elog.debug("inbox drain rerunning after coalesced request", {
              sessionID,
              source: currentSource,
            })
          }
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              entry.draining = false
              entry.drainRequested = false
              if (entry.drainDone === done) entry.drainDone = undefined
              yield* Deferred.succeed(done, undefined).pipe(Effect.asVoid)
            }),
          ),
        )
      })

    const scheduleDrain = Effect.fn("SessionRunState.scheduleDrain")(function* (sessionID: SessionID, source: string) {
      const data = yield* InstanceState.get(state)
      if (!data.drainHandler) return
      yield* elog.debug("inbox drain scheduled", { sessionID, source })
      yield* runDrainLoop(sessionID, source, false).pipe(
        Effect.catchCause((cause) =>
          elog.error("scheduled inbox drain failed", {
            sessionID,
            source,
            reason: Cause.pretty(cause),
          }),
        ),
        Effect.forkIn(data.scope),
        Effect.asVoid,
      )
    })

    const drainNow = Effect.fn("SessionRunState.drainNow")(function* (sessionID: SessionID, source: string) {
      yield* runDrainLoop(sessionID, source, true)
    })

    const ensureEntry = Effect.fn("SessionRunState.ensureEntry")(function* (
      sessionID: SessionID,
      onInterrupt?: Effect.Effect<MessageV2.WithParts>,
    ) {
      const data = yield* InstanceState.get(state)
      const existing = data.sessions.get(sessionID)
      if (existing) {
        if (onInterrupt) existing.interruptHandler = onInterrupt
        return existing
      }
      const entry: SessionEntry = {
        runner: undefined as unknown as Runner.Runner<MessageV2.WithParts>,
        interruptHandler: onInterrupt,
        stopReason: "none",
        stopAfterStep: undefined,
        retry: undefined,
        stopping: false,
        drainPolicy: "auto",
        draining: false,
        drainRequested: false,
      }
      const next = Runner.make<MessageV2.WithParts>(data.scope, {
        admit: (work) =>
          history.withLock(
            sessionID,
            Effect.sync(() => SessionLineage.assertReady(sessionID)).pipe(Effect.andThen(work)),
          ),
        onBusy: Effect.gen(function* () {
          entry.stopping = false
          entry.retry = undefined
          if (entry.stopReason !== "graceful-restart") entry.stopReason = "none"
          yield* status
            .set(sessionID, {
              type: "busy",
              ...(entry.stopAfterStep ? { stopAfterStep: true } : {}),
            }, entry.execution)
            .pipe(
              Effect.catchCause((cause) =>
                elog.error("runner busy status update failed", {
                  sessionID,
                  source: "runner",
                  reason: cause,
                }),
              ),
            )
        }),
        onStopping: Effect.gen(function* () {
          entry.stopping = true
          entry.stopAfterStep = undefined
          entry.retry = undefined
          yield* status.set(sessionID, { type: "busy", stopping: true }, entry.execution).pipe(
            Effect.catchCause((cause) =>
              elog.error("runner stopping status update failed", {
                sessionID,
                source: "runner",
                reason: cause,
              }),
            ),
          )
        }),
        onIdle: Effect.gen(function* () {
          const policy = entry.drainPolicy
          entry.execution = undefined
          entry.stopping = false
          entry.retry = undefined
          entry.stopAfterStep = undefined
          entry.stopReason = "none"
          yield* status.set(sessionID, { type: "idle" }).pipe(
            Effect.catchCause((cause) =>
              elog.error("runner idle status update failed", {
                sessionID,
                source: "runner",
                reason: cause,
              }),
            ),
          )
          if (policy === "auto" && data.drainHandler) {
            yield* runDrainLoop(sessionID, "run-idle", false).pipe(
              Effect.catchCause((cause) =>
                elog.error("post-idle inbox drain failed", {
                  sessionID,
                  source: "run-idle",
                  reason: Cause.pretty(cause),
                }),
              ),
              Effect.forkIn(data.scope),
              Effect.asVoid,
            )
          }
        }),
        onInterrupt: Effect.suspend(() => entry.interruptHandler ?? Effect.interrupt),
      })
      ;(entry as { runner: Runner.Runner<MessageV2.WithParts> }).runner = next
      data.sessions.set(sessionID, entry)
      return entry
    })

    const assertNotBusy = Effect.fn("SessionRunState.assertNotBusy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const existing = data.sessions.get(sessionID)
      if (existing?.runner.busy || RunOwner.active(sessionID)) yield* busyError(sessionID)
    })

    const isBusy = Effect.fn("SessionRunState.isBusy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      return data.sessions.get(sessionID)?.runner.busy ?? false
    })

    // Prompt materialization, turn selection and deletion share the history lock.
    // Multiple steer inputs can be consumed together in the same model context.
    const enqueue = Effect.fn("SessionRunState.enqueue")(function* (sessionID: SessionID, id: MessageID) {
      const entry = yield* ensureEntry(sessionID)
      const current = entry.execution
      if (current?.activeUserMessageID === id || current?.queuedUserMessageIDs.includes(id)) return
      entry.execution = entry.runner.busy
        ? { ...current, queuedUserMessageIDs: [...(current?.queuedUserMessageIDs ?? []), id] }
        : { activeUserMessageID: id, queuedUserMessageIDs: [] }
      if (entry.runner.busy) yield* publishProjected(sessionID, entry)
      yield* elog.info("prompt registered", { sessionID, id, queued: entry.execution.queuedUserMessageIDs.length })
    })

    const selectTurn = Effect.fn("SessionRunState.selectTurn")(function* (sessionID: SessionID, id: MessageID) {
      const entry = yield* ensureEntry(sessionID)
      if (entry.stopping || entry.execution?.activeUserMessageID === id && !entry.execution.queuedUserMessageIDs.length) return
      entry.execution = { activeUserMessageID: id, queuedUserMessageIDs: [] }
      yield* publishProjected(sessionID, entry)
      yield* elog.info("turn selected", { sessionID, id })
    })

    const startStep = Effect.fn("SessionRunState.startStep")(function* (message: MessageV2.Assistant) {
      const { sessionID, parentID, id } = message
      const entry = yield* ensureEntry(sessionID)
      if (entry.stopping) return
      entry.execution = {
        activeUserMessageID: parentID,
        activeAssistantMessageID: id,
        queuedUserMessageIDs: (entry.execution?.queuedUserMessageIDs ?? []).filter((user) => user !== parentID),
      }
      yield* publishProjected(sessionID, entry)
      yield* elog.info("step started", { sessionID, parentID, id })
    })

    const deleteMessage: Interface["deleteMessage"] = (sessionID, id, remove) =>
      history.withLock(sessionID, Effect.gen(function* () {
        const entry = (yield* InstanceState.get(state)).sessions.get(sessionID)
        const current = entry?.execution
        if (!entry?.runner.busy || entry.stopping || !current?.queuedUserMessageIDs.includes(id)) {
          if ((yield* status.get(sessionID)).type !== "idle") return yield* busyError(sessionID)
          yield* assertNotBusy(sessionID)
          yield* remove
          return
        }
        const removed = yield* RunScope.withCurrentNative(sessionID, Effect.gen(function* () {
          yield* remove
          if (!entry.execution) return
          entry.execution = { ...entry.execution, queuedUserMessageIDs: entry.execution.queuedUserMessageIDs.filter((user) => user !== id) }
          if (entry.runner.busy) yield* publishProjected(sessionID, entry)
          yield* elog.info("queued prompt removed", { sessionID, id })
        }))
        if (!removed) return yield* busyError(sessionID)
      }))

    const cancel = Effect.fn("SessionRunState.cancel")(function* (
      sessionID: SessionID,
      cleanupOrOptions?: Effect.Effect<void> | CancelOptions,
    ) {
      const opts: CancelOptions =
        cleanupOrOptions && Effect.isEffect(cleanupOrOptions)
          ? { mode: "full", cleanup: cleanupOrOptions }
          : (cleanupOrOptions ?? { mode: "full" })
      const mode: StopMode = opts.mode ?? "full"
      const cleanup = opts.cleanup ?? Effect.void
      const entry = yield* ensureEntry(sessionID)

      // Full stop pauses auto-wake of pending notifications and stops all child
      // background jobs; pause stop interrupts only the foreground turn so
      // running background tasks keep running and can wake the session later.
      if (mode === "full") {
        entry.drainPolicy = "paused"
      } else {
        entry.drainPolicy = "auto"
      }
      entry.stopAfterStep = undefined
      entry.retry = undefined

      yield* elog.info("lifecycle cancel start", { sessionID, mode, drainPolicy: entry.drainPolicy })

      if (mode === "full") {
        // A task's wrapper re-enters session cancellation from its onInterrupt.
        // Cancel that wrapper before moving the runner to Stopping, or its
        // finalizer and the runner's cleanup will wait on each other.
        const task = yield* background.get(sessionID)
        if (task?.type === "task" && task.status === "running") {
          yield* elog.info("cancel stopping task wrapper", { sessionID })
          yield* background.cancel(sessionID)
          yield* elog.info("cancel task wrapper stopped", { sessionID })
        }
      }

      // Stop the session runner first so the agent loop cannot keep producing
      // turns while background-job teardown (or a re-entrant cancel) is in flight.
      yield* entry.runner.cancelWith(
        Effect.gen(function* () {
          if (mode === "full") {
            yield* elog.info("cancel stopping background jobs", { sessionID })
            yield* cancelBackgroundJobs(background, sessionID)
          }
          yield* elog.info("cancel finalizing messages", { sessionID, mode })
          yield* cleanup
        }),
        {
          onStopping: Effect.sync(() => {
            entry.stopReason = mode === "full" ? "user-cancel" : "user-pause"
          }),
        },
      )

      entry.stopReason = "none"
      entry.stopAfterStep = undefined
      entry.retry = undefined
      entry.stopping = false

      if (mode === "pause") {
        yield* scheduleDrain(sessionID, "pause-cancel")
      }
    })

    const dispose = Effect.fn("SessionRunState.dispose")(function* (sessionID: SessionID) {
      yield* cancel(sessionID, { mode: "full" })
      const data = yield* InstanceState.get(state)
      data.sessions.delete(sessionID)
      yield* status.set(sessionID, { type: "idle" }).pipe(Effect.ignore)
      yield* elog.info("lifecycle disposed", { sessionID })
    })

    const invalidate = (sessionID: SessionID) =>
      history.withLock(
        sessionID,
        Effect.gen(function* () {
          yield* assertNotBusy(sessionID)
          const entry = yield* ensureEntry(sessionID)
          yield* entry.runner.cancel
          yield* elog.info("history mutation invalidated prepared prompts", { sessionID })
        }),
      )

    // Hold a location lease for the complete run, not only admission: the
    // runner fiber outlives the HTTP request that started it, and a renderer
    // disconnect must not release backend work. The lease is released exactly
    // once by the gate's finalizer on success, failure, interruption, or
    // instance teardown. Resolution is soft so bare unit-test layers without
    // the lifecycle service keep running unleased.
    const leased = (sessionID: SessionID, work: Effect.Effect<MessageV2.WithParts>) =>
      InstanceState.context.pipe(
        Effect.flatMap((ctx) =>
          LocationLifecycle.lease(
            { directory: ctx.directory, purpose: "session-run" },
            RunScope.execute(sessionID, "native", work),
          ),
        ),
      )

    const ensureRunning = Effect.fn("SessionRunState.ensureRunning")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
      work: Effect.Effect<MessageV2.WithParts>,
      revision?: number,
    ) {
      const entry = yield* ensureEntry(sessionID, onInterrupt)
      return yield* entry.runner.ensureRunning(leased(sessionID, work), revision)
    })

    const gracefulRestart = Effect.fn("SessionRunState.gracefulRestart")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
      work: Effect.Effect<MessageV2.WithParts>,
    ) {
      const entry = yield* ensureEntry(sessionID, onInterrupt)
      entry.drainPolicy = "auto"
      return yield* entry.runner.gracefulRestart(leased(sessionID, work), undefined, {
        onInterrupting: Effect.sync(() => {
          entry.stopReason = "graceful-restart"
          entry.stopAfterStep = undefined
          entry.retry = undefined
        }),
      })
    })

    const startShell = Effect.fn("SessionRunState.startShell")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
      work: Effect.Effect<MessageV2.WithParts>,
      ready?: Latch.Latch,
    ) {
      const entry = yield* ensureEntry(sessionID, onInterrupt)
      entry.drainPolicy = "auto"
      return yield* entry.runner
        .startShell(leased(sessionID, work), ready)
        .pipe(Effect.catchTag("RunnerBusy", () => Effect.fail(busyError(sessionID))))
    })

    const revision = Effect.fn("SessionRunState.revision")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
    ) {
      return (yield* ensureEntry(sessionID, onInterrupt)).runner.revision
    })

    const prepareGracefulAbort = Effect.fn("SessionRunState.prepareGracefulAbort")(function* (sessionID: SessionID) {
      const entry = yield* ensureEntry(sessionID)
      entry.stopReason = "graceful-restart"
      yield* elog.info("graceful abort armed", { sessionID })
    })

    const consumeGracefulAbort = Effect.fn("SessionRunState.consumeGracefulAbort")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const entry = data.sessions.get(sessionID)
      if (!entry || entry.stopReason !== "graceful-restart") return false
      entry.stopReason = "none"
      return true
    })

    const armStopAfterStep = Effect.fn("SessionRunState.armStopAfterStep")(function* (
      sessionID: SessionID,
      messageID?: string,
    ) {
      const entry = yield* ensureEntry(sessionID)
      entry.stopAfterStep = { messageID, armedAt: Date.now() }
      // Stop-after-step allows background tasks to remain alive and wake the session later.
      entry.drainPolicy = "auto"
      yield* elog.info("stop-after-step armed", { sessionID, messageID: messageID ?? "" })
      if (entry.runner.busy && !entry.stopping) {
        yield* publishProjected(sessionID, entry)
      }
    })

    const clearStopAfterStep = Effect.fn("SessionRunState.clearStopAfterStep")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const entry = data.sessions.get(sessionID)
      if (!entry) return
      const hadLatch = entry.stopAfterStep !== undefined
      entry.stopAfterStep = undefined
      yield* elog.info("stop-after-step cleared", { sessionID, hadLatch })
      if (hadLatch && entry.runner.busy && !entry.stopping) {
        yield* publishProjected(sessionID, entry)
      }
    })

    const isStopAfterStepArmed = Effect.fn("SessionRunState.isStopAfterStepArmed")(function* (
      sessionID: SessionID,
      messageID?: string,
    ) {
      const data = yield* InstanceState.get(state)
      const latch = data.sessions.get(sessionID)?.stopAfterStep
      if (!latch) return false
      if (latch.messageID && messageID && latch.messageID !== messageID) return false
      return true
    })

    const pruneStaleStopAfterStep = Effect.fn("SessionRunState.pruneStaleStopAfterStep")(function* (
      sessionID: SessionID,
      activeMessageID: string,
    ) {
      const data = yield* InstanceState.get(state)
      const entry = data.sessions.get(sessionID)
      if (!entry?.stopAfterStep?.messageID) return
      if (entry.stopAfterStep.messageID === activeMessageID) return
      const armedFor = entry.stopAfterStep.messageID
      entry.stopAfterStep = undefined
      yield* elog.info("stale stop-after-step latch dropped", { sessionID, armedFor, activeMessageID })
      if (entry.runner.busy && !entry.stopping) {
        yield* publishProjected(sessionID, entry)
      }
    })

    const consumeStopAfterStep = Effect.fn("SessionRunState.consumeStopAfterStep")(function* (
      sessionID: SessionID,
      messageID?: string,
    ) {
      const data = yield* InstanceState.get(state)
      const entry = data.sessions.get(sessionID)
      const latch = entry?.stopAfterStep
      if (!entry || !latch) return false
      if (latch.messageID && messageID && latch.messageID !== messageID) return false
      entry.stopAfterStep = undefined
      entry.stopReason = "stop-after-step"
      yield* elog.info("stop-after-step consumed at step boundary", {
        sessionID,
        messageID: messageID ?? "",
      })
      return true
    })

    const setRetry = Effect.fn("SessionRunState.setRetry")(function* (sessionID: SessionID, retry: RetryState) {
      const entry = yield* ensureEntry(sessionID)
      if (entry.stopping) return
      entry.retry = retry
      yield* status
        .set(sessionID, {
          type: "retry",
          ...retry,
          ...(entry.stopAfterStep ? { stopAfterStep: true } : {}),
        }, entry.execution)
        .pipe(
          Effect.catchCause((cause) =>
            elog.error("lifecycle retry status update failed", { sessionID, reason: cause }),
          ),
        )
    })

    const clearRetry = Effect.fn("SessionRunState.clearRetry")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const entry = data.sessions.get(sessionID)
      if (!entry?.retry) return
      entry.retry = undefined
      if (entry.runner.busy && !entry.stopping) {
        yield* publishProjected(sessionID, entry)
      }
    })

    const markProcessorBusy = Effect.fn("SessionRunState.markProcessorBusy")(function* (sessionID: SessionID) {
      const entry = yield* ensureEntry(sessionID)
      if (entry.stopping) return
      if (entry.runner.busy && !entry.retry) return
      entry.retry = undefined
      if (entry.runner.busy) {
        yield* publishProjected(sessionID, entry)
        return
      }
      // Standalone SessionProcessor execution (e.g. direct unit tests without a Runner).
      yield* status
        .set(sessionID, {
          type: "busy",
          ...(entry.stopAfterStep ? { stopAfterStep: true } : {}),
        })
        .pipe(
          Effect.catchCause((cause) =>
            elog.error("standalone processor busy status update failed", { sessionID, reason: cause }),
          ),
        )
    })

    const markProcessorSettled = Effect.fn("SessionRunState.markProcessorSettled")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const entry = data.sessions.get(sessionID)
      // When managed by a Runner, the Runner owns the atomic Running -> Idle
      // transition after runLoop exits. Only standalone processor runs settle directly.
      if (entry?.runner.busy) return
      if (entry) {
        entry.retry = undefined
        entry.stopAfterStep = undefined
      }
      yield* status
        .set(sessionID, { type: "idle" })
        .pipe(
          Effect.catchCause((cause) =>
            elog.error("standalone processor idle status update failed", { sessionID, reason: cause }),
          ),
        )
    })

    const setDrainPolicy = Effect.fn("SessionRunState.setDrainPolicy")(function* (
      sessionID: SessionID,
      policy: DrainPolicy,
    ) {
      const entry = yield* ensureEntry(sessionID)
      entry.drainPolicy = policy
      yield* elog.debug("lifecycle drain policy updated", { sessionID, policy })
    })

    const getDrainPolicy = Effect.fn("SessionRunState.getDrainPolicy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      return data.sessions.get(sessionID)?.drainPolicy ?? "auto"
    })

    const registerDrain = Effect.fn("SessionRunState.registerDrain")(function* (handler: DrainHandler) {
      const data = yield* InstanceState.get(state)
      data.drainHandler = handler
    })

    return Service.of({
      enqueue,
      selectTurn,
      startStep,
      deleteMessage,
      assertNotBusy,
      isBusy,
      invalidate,
      cancel,
      dispose,
      revision,
      ensureRunning,
      gracefulRestart,
      startShell,
      prepareGracefulAbort,
      consumeGracefulAbort,
      armStopAfterStep,
      clearStopAfterStep,
      isStopAfterStepArmed,
      pruneStaleStopAfterStep,
      consumeStopAfterStep,
      setRetry,
      clearRetry,
      markProcessorBusy,
      markProcessorSettled,
      setDrainPolicy,
      getDrainPolicy,
      registerDrain,
      scheduleDrain,
      drainNow,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(BackgroundJob.defaultLayer),
  Layer.provide(SessionStatus.defaultLayer),
  Layer.provide(SessionHistory.defaultLayer),
)

const cancelBackgroundJobs = Effect.fn("SessionRunState.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface,
  sessionID: SessionID,
) {
  const jobs = yield* background.list()
  const pending = new Set<string>([sessionID])
  const cancelled = new Set<string>()
  const matches = (job: BackgroundJob.Info) => {
    if (job.status !== "running") return false
    if (cancelled.has(job.id)) return false
    if (pending.has(job.id)) return true
    if (typeof job.metadata?.sessionId === "string" && pending.has(job.metadata.sessionId)) return true
    return typeof job.metadata?.parentSessionId === "string" && pending.has(job.metadata.parentSessionId)
  }
  let batch = jobs.filter(matches)
  while (batch.length > 0) {
    yield* Effect.forEach(
      batch,
      (job) =>
        background.cancel(job.id).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              cancelled.add(job.id)
              pending.add(job.id)
              if (typeof job.metadata?.sessionId === "string") pending.add(job.metadata.sessionId)
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    )
    batch = jobs.filter(matches)
  }
})

function busyError(sessionID: SessionID) {
  return new Session.BusyError({ sessionID })
}

export * as SessionRunState from "./run-state"
