import { describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Ref } from "effect"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { ModelID, ProviderID } from "@/provider/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { SessionHistory } from "@/session/history"
import { Bus } from "@/bus"
import { BackgroundJob } from "@/background/job"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { LocationLifecycle } from "@/project/location-lifecycle"
import * as Session from "@/session/session"
import { requireInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    SessionRunState.defaultLayer,
    SessionStatus.defaultLayer,
    SessionHistory.defaultLayer,
    BackgroundJob.defaultLayer,
    Bus.layer,
  ),
)

const lifecycleIt = testEffect(
  Layer.mergeAll(SessionRunState.defaultLayer, LocationLifecycle.defaultLayer).pipe(
    Layer.provide(Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))),
  ),
)

function reply(sessionID: SessionID, text: string): MessageV2.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      sessionID,
      role: "assistant",
      parentID: MessageID.ascending(),
      modelID: ModelID.make("test-model"),
      providerID: ProviderID.make("test-provider"),
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now() },
      finish: "stop",
    },
    parts: [{ id: PartID.ascending(), sessionID, messageID: id, type: "text", text }],
  }
}

describe("SessionRunState", () => {
  it.instance("owns queued IDs through retry, cancellation, step selection and idle", () =>
    Effect.gen(function* () {
      const service = yield* SessionRunState.Service
      const status = yield* SessionStatus.Service
      const sessionID = SessionID.descending()
      const step = reply(sessionID, "first")
      if (step.info.role !== "assistant") throw new Error("expected an assistant")
      const assistant = step.info
      const first = assistant.parentID
      const next = MessageID.ascending()
      const cancelled = MessageID.ascending()
      yield* service.enqueue(sessionID, first)
      const work = Effect.gen(function* () {
        const initial = (yield* status.get(sessionID)).execution
        expect(initial?.activeUserMessageID).toBe(first)
        yield* service.startStep(assistant)
        yield* service.enqueue(sessionID, next)
        yield* service.enqueue(sessionID, cancelled)
        yield* service.setRetry(sessionID, { attempt: 1, next: 123, message: "retry" })
        const retry = yield* status.get(sessionID)
        expect(retry.execution?.revision).toBeGreaterThan(initial?.revision ?? 0)
        expect(retry).toMatchObject({ type: "retry", execution: {
          activeUserMessageID: first, activeAssistantMessageID: step.info.id, queuedUserMessageIDs: [next, cancelled],
        } })
        yield* service.deleteMessage(sessionID, cancelled, Effect.succeed(cancelled))
        yield* service.clearRetry(sessionID)
        expect((yield* status.get(sessionID)).execution?.queuedUserMessageIDs).toEqual([next])
        yield* service.selectTurn(sessionID, next)
        expect((yield* status.get(sessionID)).execution).toMatchObject({ activeUserMessageID: next, queuedUserMessageIDs: [] })
        expect(Exit.isFailure(yield* Effect.exit(service.deleteMessage(sessionID, next, Effect.succeed(next))))).toBe(true)
        return step
      })
      yield* service.ensureRunning(sessionID, Effect.succeed(step), work)
      expect(yield* status.get(sessionID)).toEqual({ type: "idle" })
    }),
  )

  it.instance("history edits fence queued runner admission and invalidate prepared work", () =>
    Effect.gen(function* () {
      const service = yield* SessionRunState.Service
      const history = yield* SessionHistory.Service
      const sessionID = SessionID.descending()
      const interrupted = reply(sessionID, "interrupted")
      const revision = yield* service.revision(sessionID, Effect.succeed(interrupted))
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const edit = yield* history
        .withLock(
          sessionID,
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            yield* service.invalidate(sessionID)
          }),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const calls = yield* Ref.make(0)
      const run = yield* service
        .ensureRunning(
          sessionID,
          Effect.succeed(interrupted),
          Ref.update(calls, (n) => n + 1).pipe(Effect.as(interrupted)),
          revision,
        )
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(yield* Ref.get(calls)).toBe(0)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(edit)
      expect(yield* Fiber.join(run)).toBe(interrupted)
      expect(yield* Ref.get(calls)).toBe(0)
    }),
  )

  it.instance("shares one runner owner across concurrent callers", () =>
    Effect.gen(function* () {
      const service = yield* SessionRunState.Service
      const sessionID = SessionID.descending()
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const calls = yield* Ref.make<string[]>([])
      const interrupted = reply(sessionID, "interrupted")

      const first = yield* service
        .ensureRunning(
          sessionID,
          Effect.succeed(interrupted),
          Effect.gen(function* () {
            yield* Ref.update(calls, (items) => [...items, "first"])
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return reply(sessionID, "first")
          }),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)

      const second = yield* service
        .ensureRunning(
          sessionID,
          Effect.succeed(interrupted),
          Ref.update(calls, (items) => [...items, "second"]).pipe(Effect.as(reply(sessionID, "second"))),
        )
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(release, undefined)

      const [a, b] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(a.parts[0]?.type === "text" ? a.parts[0].text : undefined).toBe("first")
      expect(b.parts[0]?.type === "text" ? b.parts[0].text : undefined).toBe("first")
      expect(yield* Ref.get(calls)).toEqual(["first"])
    }),
  )

  it.instance("translates a second shell owner into BusyError", () =>
    Effect.gen(function* () {
      const service = yield* SessionRunState.Service
      const sessionID = SessionID.descending()
      const started = yield* Deferred.make<void>()
      const fallback = reply(sessionID, "interrupted")
      const shell = yield* service
        .startShell(
          sessionID,
          Effect.succeed(fallback),
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.as(fallback)),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)

      const exit = yield* service
        .startShell(sessionID, Effect.succeed(fallback), Effect.succeed(reply(sessionID, "second")))
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)

      yield* service.cancel(sessionID)
      expect(yield* Fiber.join(shell)).toEqual(fallback)
    }),
  )

  it.instance("runs the interrupt fallback and allows a later owner", () =>
    Effect.gen(function* () {
      const service = yield* SessionRunState.Service
      const sessionID = SessionID.descending()
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      const fallback = reply(sessionID, "interrupted")
      const active = yield* service
        .ensureRunning(
          sessionID,
          Effect.succeed(fallback),
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(interrupted, undefined)),
            Effect.as(reply(sessionID, "never")),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)

      yield* service.cancel(sessionID)
      yield* Deferred.await(interrupted).pipe(Effect.timeout("1 second"))
      expect(yield* Fiber.join(active)).toEqual(fallback)

      const next = yield* service.ensureRunning(
        sessionID,
        Effect.succeed(fallback),
        Effect.succeed(reply(sessionID, "next")),
      )
      expect(next.parts[0]?.type === "text" ? next.parts[0].text : undefined).toBe("next")
    }),
  )

  it.instance("projects stopAfterStep and stopping on SessionStatus and never emits transient idle on gracefulRestart", () =>
    Effect.gen(function* () {
      const service = yield* SessionRunState.Service
      const status = yield* SessionStatus.Service
      const bus = yield* Bus.Service
      const sessionID = SessionID.descending()
      const events: SessionStatus.Info[] = []
      const unsub = yield* bus.subscribeCallback(SessionStatus.Event.Status, (evt) => {
        if (evt.properties.sessionID === sessionID) events.push(evt.properties.status)
      })
      try {
        const started = yield* Deferred.make<void>()
        const releaseSecond = yield* Deferred.make<void>()
        const first = yield* service
          .ensureRunning(
            sessionID,
            Effect.succeed(reply(sessionID, "interrupted")),
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.as(reply(sessionID, "first")),
            ),
          )
          .pipe(Effect.forkChild)

        yield* Deferred.await(started)
        expect(yield* status.get(sessionID)).toEqual({ type: "busy" })

        yield* service.armStopAfterStep(sessionID)
        expect(yield* status.get(sessionID)).toEqual({ type: "busy", stopAfterStep: true })

        yield* service.clearStopAfterStep(sessionID)
        expect(yield* status.get(sessionID)).toEqual({ type: "busy" })

        // gracefulRestart transitions Running -> Running without emitting a transient idle.
        const secondStarted = yield* Deferred.make<void>()
        const restarted = yield* service
          .gracefulRestart(
            sessionID,
            Effect.succeed(reply(sessionID, "interrupted")),
            Effect.gen(function* () {
              yield* Deferred.succeed(secondStarted, undefined)
              yield* Deferred.await(releaseSecond)
              return reply(sessionID, "second")
            }),
          )
          .pipe(Effect.forkChild)

        yield* Deferred.await(secondStarted)
        expect(yield* status.get(sessionID)).toEqual({ type: "busy" })
        yield* pollWithTimeout(
          Effect.sync(() => (events.some((item) => item.type === "busy" && item.stopAfterStep) ? true : undefined)),
          "stopAfterStep status event was not published on bus",
        )
        expect(events.some((item) => item.type === "idle")).toBe(false)
        // Graceful abort latch does not leak once consumed/restarted.
        expect(yield* service.consumeGracefulAbort(sessionID)).toBe(true)
        expect(yield* service.consumeGracefulAbort(sessionID)).toBe(false)

        yield* Deferred.succeed(releaseSecond, undefined)
        const [firstResult, secondResult] = yield* Effect.all([Fiber.join(first), Fiber.join(restarted)])
        expect(firstResult.parts[0]?.type === "text" ? firstResult.parts[0].text : undefined).toBe("second")
        expect(secondResult.parts[0]?.type === "text" ? secondResult.parts[0].text : undefined).toBe("second")
        expect(yield* status.get(sessionID)).toEqual({ type: "idle" })
        yield* pollWithTimeout(
          Effect.sync(() => (events.at(-1)?.type === "idle" ? true : undefined)),
          "idle status event was not published on bus",
        )
      } finally {
        unsub()
      }
    }),
  )

  it.instance("runs cleanup from concurrent cancel callers and supports pause vs full stop modes", () =>
    Effect.gen(function* () {
      const service = yield* SessionRunState.Service
      const background = yield* BackgroundJob.Service
      const sessionID = SessionID.descending()
      const started = yield* Deferred.make<void>()
      const bgStarted = yield* Deferred.make<void>()

      const bgJob = yield* background.start({
        id: `bg_${sessionID}`,
        type: "task",
        metadata: { parentSessionId: sessionID },
        run: Deferred.succeed(bgStarted, undefined).pipe(Effect.andThen(Effect.never)),
      })
      yield* Deferred.await(bgStarted)

      const run = yield* service
        .ensureRunning(
          sessionID,
          Effect.succeed(reply(sessionID, "interrupted")),
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.as(reply(sessionID, "never")),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)

      // Pause stop interrupts only the foreground turn and keeps background jobs running.
      const cleanups: string[] = []
      const gate = yield* Deferred.make<void>()
      const cancelA = yield* service
        .cancel(sessionID, {
          mode: "pause",
          cleanup: Effect.gen(function* () {
            yield* Deferred.await(gate)
            cleanups.push("A")
          }),
        })
        .pipe(Effect.forkChild)
      yield* Effect.sleep("20 millis")
      const cancelB = yield* service
        .cancel(sessionID, {
          mode: "pause",
          cleanup: Effect.sync(() => {
            cleanups.push("B")
          }),
        })
        .pipe(Effect.forkChild)
      yield* Effect.sleep("20 millis")
      yield* Deferred.succeed(gate, undefined)
      yield* Effect.all([Fiber.join(cancelA), Fiber.join(cancelB), Fiber.join(run)])
      expect(cleanups).toEqual(["A", "B"])
      expect((yield* background.get(bgJob.id))?.status).toBe("running")
      expect(yield* service.getDrainPolicy(sessionID)).toBe("auto")

      // Full stop cancels child background jobs and pauses automatic inbox wake-ups.
      yield* service.cancel(sessionID, { mode: "full" })
      expect((yield* background.get(bgJob.id))?.status).toBe("cancelled")
      expect(yield* service.getDrainPolicy(sessionID)).toBe("paused")
    }),
  )
})

describe("SessionRunState location lease", () => {
  const leaseCount = (lifecycle: LocationLifecycle.Interface, locationID: Parameters<typeof lifecycle.snapshot>[0]) =>
    lifecycle.snapshot(locationID).pipe(
      Effect.map((snap) =>
        snap.runtime.tag === "stopped" || snap.runtime.tag === "stopping" ? 0 : snap.runtime.leases,
      ),
      // No entry exists before the first admission reaches the gate.
      Effect.catch(() => Effect.succeed(0)),
    )

  const expectLeases = (
    lifecycle: LocationLifecycle.Interface,
    locationID: Parameters<typeof lifecycle.snapshot>[0],
    expected: number,
  ) =>
    pollWithTimeout(
      leaseCount(lifecycle, locationID).pipe(Effect.map((leases) => (leases === expected ? true : undefined))),
      `lease count did not become ${expected}`,
    )

  lifecycleIt.instance(
    "holds one lease for the complete run and releases it on success",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const service = yield* SessionRunState.Service
        const lifecycle = yield* LocationLifecycle.Service
        const sessionID = SessionID.descending()
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()

        const done = yield* service
          .ensureRunning(
            sessionID,
            Effect.succeed(reply(sessionID, "interrupted")),
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return reply(sessionID, "ran")
            }),
          )
          .pipe(Effect.forkChild)

        // `started` fires inside the leased work, so the lease is already held.
        yield* Deferred.await(started)
        expect(yield* leaseCount(lifecycle, ctx.location.id)).toBe(1)

        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(done)
        yield* expectLeases(lifecycle, ctx.location.id, 0)
      }),
    { git: true },
  )

  lifecycleIt.instance(
    "releases the lease when the run is cancelled",
    () =>
      Effect.gen(function* () {
        const ctx = yield* requireInstance
        const service = yield* SessionRunState.Service
        const lifecycle = yield* LocationLifecycle.Service
        const sessionID = SessionID.descending()
        const started = yield* Deferred.make<void>()

        const active = yield* service
          .ensureRunning(
            sessionID,
            Effect.succeed(reply(sessionID, "interrupted")),
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.as(reply(sessionID, "never")),
            ),
          )
          .pipe(Effect.forkChild)

        yield* Deferred.await(started)
        expect(yield* leaseCount(lifecycle, ctx.location.id)).toBe(1)

        yield* service.cancel(sessionID)
        yield* Fiber.join(active)
        yield* expectLeases(lifecycle, ctx.location.id, 0)
      }),
    { git: true },
  )
})
