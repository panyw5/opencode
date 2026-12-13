import { afterAll, beforeAll, expect } from "bun:test"
import { Flag } from "@opencode-ai/core/flag/flag"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "@/permission"
import { InstanceRuntime } from "@/project/instance-runtime"
import { Question } from "@/question"
import * as RunRequest from "@/session/run-request"
import * as RunScope from "@/session/run-scope"
import { Session } from "@/session/session"
import { Database } from "@/storage/db"
import { provideTmpdirInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const previous = Flag.OPENCODE_DB
beforeAll(() => {
  Database.close()
  Flag.OPENCODE_DB = `run-request-${crypto.randomUUID()}.db`
})
afterAll(() => {
  Database.close()
  Flag.OPENCODE_DB = previous
})

const it = testEffect(
  Layer.mergeAll(
    Layer.mergeAll(Permission.layer, Question.layer).pipe(Layer.provideMerge(Bus.layer)),
    Session.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
  ),
)

// Block the owner's event loop until the other process commits, leaving the
// owner exactly between decision submission and its next poll.
const remote = Effect.fn("RunRequestTest.remote")(function* (kind: string, id: string, decision: object | "reject") {
  const ctx = yield* InstanceState.context
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
    import { Effect } from "effect"
    import { InstanceRef } from "./src/effect/instance-ref"
    import * as RunRequest from "./src/session/run-request"
    const {ctx, kind, id, decision} = JSON.parse(process.env.APPROVAL_TEST)
    console.log(await Effect.runPromise(RunRequest.decide(kind, id, decision).pipe(Effect.provideService(InstanceRef, ctx))))
  `,
    ],
    {
      env: {
        ...process.env,
        OPENCODE_DB: Database.getPath(),
        APPROVAL_TEST: JSON.stringify({ ctx, kind, id, decision }),
      },
    },
  )
  if (child.exitCode !== 0) throw new Error(child.stderr.toString())
  return child.stdout.toString().trim()
})

it.instance("remote answer wins against withdrawal before polling and cannot be replayed across directories", () =>
  Effect.gen(function* () {
    const session = yield* (yield* Session.Service).create({})
    const question = yield* Question.Service
    const bus = yield* Bus.Service
    const events: string[] = []
    const off = yield* bus.subscribeCallback(Question.Event.Replied, () => {
      events.push("reply")
    })
    const stop = yield* bus.subscribeCallback(Question.Event.Rejected, () => {
      events.push("reject")
    })
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        off()
        stop()
      }),
    )
    const fiber = yield* RunScope.execute(
      session.id,
      "native",
      question.ask({ sessionID: session.id, questions: [] }),
    ).pipe(Effect.forkScoped)
    const request = yield* pollWithTimeout(question.list().pipe(Effect.map((list) => list.at(0))), "question missing")
    expect(yield* provideTmpdirInstance(() => RunRequest.decide("question", String(request.id), "reject"))).toBe(
      "stale",
    )
    expect(yield* remote("question", String(request.id), { answers: [["first"]] })).toBe("remote")
    yield* Fiber.interrupt(fiber)
    yield* pollWithTimeout(
      Effect.sync(() => events.at(0)),
      "missing settlement",
    )
    expect(events).toEqual(["reply"])
    expect(Exit.isFailure(yield* question.reject(request.id).pipe(Effect.exit))).toBe(true)
    expect(yield* question.list()).toEqual([])
  }),
)

it.instance("a pre-deadline decision survives delayed delivery and a late decision loses before the timer fires", () =>
  Effect.gen(function* () {
    const session = yield* (yield* Session.Service).create({})
    const question = yield* Question.Service
    for (const early of [true, false]) {
      const fiber = yield* RunScope.execute(
        session.id,
        "native",
        question.ask({ sessionID: session.id, questions: [], timeout: 1 }),
      ).pipe(Effect.forkScoped)
      const request = yield* pollWithTimeout(question.list().pipe(Effect.map((list) => list.at(0))), "question missing")
      if (!request.expiresAt) throw new Error("missing deadline")
      const decide = RunRequest.decide("question", String(request.id), { answers: [["first"]] })
      if (early) expect(yield* decide).toBe("local")
      Bun.sleepSync(Math.max(0, request.expiresAt - Date.now() + 5))
      expect(yield* decide).toBe("stale")
      expect(yield* question.list()).toEqual([])
      const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("2 seconds"))
      if (early) expect(exit).toEqual(Exit.succeed([["first"]]))
      else {
        if (Exit.isSuccess(exit)) throw new Error("late answer accepted")
        expect(Cause.squash(exit.cause)).toMatchObject({ timedOut: true })
      }
    }
  }),
)

it.instance("a submitted answer survives instance disposal and blocks a second decision", () =>
  Effect.gen(function* () {
    const ctx = yield* InstanceState.context
    const session = yield* (yield* Session.Service).create({})
    const question = yield* Question.Service
    const fiber = yield* RunScope.execute(
      session.id,
      "native",
      question.ask({ sessionID: session.id, questions: [] }),
    ).pipe(Effect.forkScoped)
    const request = yield* pollWithTimeout(question.list().pipe(Effect.map((list) => list.at(0))), "question missing")
    expect(yield* RunRequest.decide("question", String(request.id), { answers: [["first"]] })).toBe("local")
    expect(yield* remote("question", String(request.id), "reject")).toBe("stale")
    yield* Effect.promise(() => InstanceRuntime.disposeInstance(ctx))
    expect(yield* Fiber.join(fiber).pipe(Effect.timeout("2 seconds"))).toEqual([["first"]])
  }),
)

it.instance("focus extends the shared deadline and remote answers are delivered exactly once", () =>
  Effect.gen(function* () {
    const session = yield* (yield* Session.Service).create({})
    const question = yield* Question.Service
    const fiber = yield* RunScope.execute(
      session.id,
      "native",
      question.ask({ sessionID: session.id, questions: [], timeout: 1 }),
    ).pipe(Effect.forkScoped)
    const request = yield* pollWithTimeout(question.list().pipe(Effect.map((list) => list.at(0))), "question missing")
    yield* question.focus({ requestID: request.id, focused: true })
    yield* Effect.sleep("1100 millis")
    expect(yield* remote("question", String(request.id), { answers: [["ok"]] })).toBe("remote")
    expect(Exit.isFailure(yield* question.reject(request.id).pipe(Effect.exit))).toBe(true)
    expect(yield* Fiber.join(fiber).pipe(Effect.timeout("2 seconds"))).toEqual([["ok"]])
  }),
)

it.instance("permission withdrawal disables later remote replies", () =>
  Effect.gen(function* () {
    const session = yield* (yield* Session.Service).create({})
    const permission = yield* Permission.Service
    const fiber = yield* RunScope.execute(
      session.id,
      "native",
      permission.ask({
        sessionID: session.id,
        permission: "read",
        patterns: ["file"],
        metadata: {},
        always: [],
        ruleset: [],
      }),
    ).pipe(Effect.forkScoped)
    const request = yield* pollWithTimeout(
      permission.list().pipe(Effect.map((list) => list.at(0))),
      "permission missing",
    )
    yield* Fiber.interrupt(fiber)
    expect(yield* remote("permission", String(request.id), { reply: "always" })).toBe("absent")
    expect(yield* permission.list()).toEqual([])
  }),
)

for (const reply of ["always", "reject"] as const) {
  it.instance(`permission ${reply} cascade respects an earlier remote decision`, () =>
    Effect.gen(function* () {
      const session = yield* (yield* Session.Service).create({})
      const permission = yield* Permission.Service
      const ask = RunScope.execute(
        session.id,
        "native",
        permission.ask({
          sessionID: session.id,
          permission: "read",
          patterns: ["file"],
          metadata: {},
          always: ["*"],
          ruleset: [],
        }),
      )
      const first = yield* ask.pipe(Effect.forkScoped)
      const a = yield* pollWithTimeout(permission.list().pipe(Effect.map((list) => list.at(0))), "first missing")
      const second = yield* ask.pipe(Effect.forkScoped)
      const b = yield* pollWithTimeout(permission.list().pipe(Effect.map((list) => list.at(1))), "second missing")
      expect(yield* remote("permission", String(b.id), { reply: reply === "always" ? "reject" : "once" })).toBe(
        "remote",
      )
      yield* permission.reply({ requestID: a.id, reply })
      expect(Exit.isSuccess(yield* Fiber.await(first))).toBe(reply === "always")
      expect(Exit.isSuccess(yield* Fiber.await(second))).toBe(reply === "reject")
      expect(yield* permission.list()).toEqual([])
    }),
  )
}
