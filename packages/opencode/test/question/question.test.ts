import { afterEach, expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer, Queue } from "effect"
import { Question } from "../../src/question"
import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceRuntime } from "../../src/project/instance-runtime"
import { QuestionID } from "../../src/question/schema"
import { disposeAllInstances, provideInstance, reloadTestInstance, tmpdirScoped } from "../fixture/fixture"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Bus } from "../../src/bus"
import { ScheduledTaskUnattended } from "../../src/scheduled-task/unattended"

const it = testEffect(
  Layer.mergeAll(Question.layer.pipe(Layer.provideMerge(Bus.layer)), CrossSpawnSpawner.defaultLayer),
)

const persistentIt = testEffect(
  Layer.mergeAll(
    Question.layer.pipe(Layer.provideMerge(Layer.mergeAll(Bus.layer, Session.defaultLayer))),
    CrossSpawnSpawner.defaultLayer,
  ),
)

const askEffect = Effect.fn("QuestionTest.ask")(function* (input: {
  sessionID: SessionID
  questions: ReadonlyArray<Question.Info>
  tool?: Question.Tool
  timeout?: number
}) {
  const question = yield* Question.Service
  return yield* question.ask(input)
})

const listEffect = Question.Service.use((svc) => svc.list())

const replyEffect = Effect.fn("QuestionTest.reply")(function* (input: {
  requestID: QuestionID
  answers: ReadonlyArray<Question.Answer>
}) {
  const question = yield* Question.Service
  yield* question.reply(input)
})

const rejectEffect = Effect.fn("QuestionTest.reject")(function* (id: QuestionID) {
  const question = yield* Question.Service
  yield* question.reject(id)
})

afterEach(async () => {
  await disposeAllInstances()
})

it.instance(
  "unattended scheduled tasks reject interactive questions immediately",
  () =>
    Effect.gen(function* () {
      const exit = yield* askEffect({
        sessionID: SessionID.make("ses_scheduled"),
        questions: [
          {
            question: "Choose an option",
            header: "Choice",
            options: [{ label: "One", description: "First option" }],
          },
        ],
      }).pipe(Effect.provideService(ScheduledTaskUnattended.ContextRef, true), Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Question.RejectedError)
      expect(yield* listEffect).toEqual([])
    }),
  { git: true },
)

/** Reject all pending questions so dangling Deferred fibers don't hang the test. */
const rejectAll = Effect.gen(function* () {
  yield* Effect.forEach(yield* listEffect, (req) => rejectEffect(req.id), { discard: true })
})

const waitForPending = Effect.fn("QuestionTest.waitForPending")(function* (count: number) {
  const question = yield* Question.Service
  const bus = yield* Bus.Service
  const asked = yield* Queue.unbounded<void>()
  const off = yield* bus.subscribeCallback(Question.Event.Asked, () => Queue.offerUnsafe(asked, undefined))
  yield* Effect.addFinalizer(() => Effect.sync(off))

  for (;;) {
    const pending = yield* question.list()
    if (pending.length === count) return pending
    yield* Queue.take(asked).pipe(Effect.timeout("2 seconds"))
  }
})

const createQuestionToolPart = Effect.fn("QuestionTest.createQuestionToolPart")(function* (input?: {
  request?: Question.Request
}) {
  const session = yield* Session.Service
  const info = yield* session.create({})
  const messageID = input?.request?.tool?.messageID ?? MessageID.ascending()
  const partID = PartID.ascending()
  const callID = input?.request?.tool?.callID ?? "test-question-call"

  yield* session.updateMessage({
    id: messageID,
    sessionID: info.id,
    role: "user",
    time: { created: Date.now() },
    agent: "test",
    model: { providerID: "test", modelID: "test" },
    tools: {},
  } as unknown as MessageV2.Info)

  yield* session.updatePart({
    id: partID,
    sessionID: info.id,
    messageID,
    type: "tool",
    tool: "question",
    callID,
    state: {
      status: "running",
      input: { questions: input?.request?.questions ?? [] },
      metadata: input?.request ? { questionRequest: input.request } : undefined,
      time: { start: Date.now() },
    },
  } satisfies MessageV2.ToolPart)

  return { sessionID: info.id, messageID, partID, callID }
})

const createAssistantQuestionToolPart = Effect.fn("QuestionTest.createAssistantQuestionToolPart")(function* (input: {
  requestID: QuestionID
  questions: ReadonlyArray<Question.Info>
  expiresAt?: number
  startedAt?: number
}) {
  const session = yield* Session.Service
  const info = yield* session.create({})
  const userID = MessageID.ascending()
  const messageID = MessageID.ascending()
  const partID = PartID.ascending()
  const callID = "test-recover-call"
  const request: Question.Request = {
    id: input.requestID,
    sessionID: info.id,
    questions: input.questions,
    tool: { messageID, callID },
    expiresAt: input.expiresAt,
  }

  yield* session.updateMessage({
    id: userID,
    sessionID: info.id,
    role: "user",
    time: { created: Date.now() },
    agent: "test",
    model: { providerID: ProviderID.make("test-provider"), modelID: ModelID.make("test-model") },
    tools: {},
  } satisfies MessageV2.User)

  yield* session.updateMessage({
    id: messageID,
    sessionID: info.id,
    role: "assistant",
    time: { created: Date.now() },
    parentID: userID,
    modelID: ModelID.make("test-model"),
    providerID: ProviderID.make("test-provider"),
    mode: "agentic",
    agent: "test",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  } satisfies MessageV2.Assistant)

  yield* session.updatePart({
    id: partID,
    sessionID: info.id,
    messageID,
    type: "tool",
    tool: "question",
    callID,
    state: {
      status: "running",
      input: { questions: input.questions },
      metadata: { questionRequest: request },
      time: { start: input.startedAt ?? Date.now() },
    },
  } satisfies MessageV2.ToolPart)

  return { sessionID: info.id, messageID, partID, callID, request }
})

const questionRequestMetadata = Effect.fn("QuestionTest.questionRequestMetadata")(function* (input: {
  sessionID: SessionID
  messageID: MessageID
  partID: PartID
}) {
  const session = yield* Session.Service
  const part = yield* session.getPart(input)
  if (part?.type !== "tool" || part.state.status !== "running") return undefined
  const request = part.state.metadata?.questionRequest
  return request && typeof request === "object" ? (request as Question.Request) : undefined
})

it.instance("ask - applies default deadline and honors a model supplied timeout", () =>
  Effect.gen(function* () {
    const before = Date.now()
    const first = yield* askEffect({ sessionID: SessionID.make("ses_default_deadline"), questions: [] }).pipe(
      Effect.forkScoped,
    )
    const [defaultRequest] = yield* waitForPending(1)
    expect(defaultRequest.expiresAt! - before).toBeGreaterThanOrEqual(Question.DEFAULT_TIMEOUT_SECONDS * 1000)
    expect(defaultRequest.expiresAt! - Date.now()).toBeLessThanOrEqual(Question.DEFAULT_TIMEOUT_SECONDS * 1000)
    yield* rejectEffect(defaultRequest.id)
    yield* Fiber.await(first)
    const customBefore = Date.now()
    const second = yield* askEffect({
      sessionID: SessionID.make("ses_custom_deadline"),
      questions: [],
      timeout: 10,
    }).pipe(Effect.forkScoped)
    const [custom] = yield* waitForPending(1)
    expect(custom.expiresAt! - customBefore).toBeGreaterThanOrEqual(10_000)
    expect(custom.expiresAt! - Date.now()).toBeLessThanOrEqual(10_000)
    yield* rejectEffect(custom.id)
    yield* Fiber.await(second)
  }),
)

it.instance("a fixed deadline survives focus, blur and pause without extending a shorter requested timeout", () =>
  Effect.gen(function* () {
    const question = yield* Question.Service
    const sessionID = SessionID.make("ses_fixed_deadline")
    const deadline = Date.now() + 60_000
    for (const timeout of [300, 10]) {
      const fiber = yield* question.ask({ sessionID, questions: [], timeout, deadline }).pipe(Effect.forkScoped)
      const [request] = yield* waitForPending(1)
      expect(request.fixedDeadline).toBe(true)
      if (timeout === 300) expect(request.expiresAt).toBe(deadline)
      else expect(request.expiresAt!).toBeLessThanOrEqual(Date.now() + 10_000)
      const requestID = request.id
      expect(yield* question.focus({ requestID, focused: true })).toEqual(request)
      expect(yield* question.pause({ requestID, paused: true })).toEqual(request)
      expect(yield* question.focus({ requestID, focused: false })).toEqual(request)
      yield* question.reply({ requestID, answers: [["ok"]] })
      expect(yield* Fiber.join(fiber)).toEqual([["ok"]])
    }
    const late = yield* question.ask({ sessionID, questions: [], deadline: Date.now() }).pipe(Effect.flip)
    expect(late.timedOut).toBe(true)
    expect(yield* question.list()).toEqual([])
  }),
)

it.instance("timeout - expires without a browser or list polling and rejects late answers", () =>
  Effect.gen(function* () {
    const question = yield* Question.Service
    const bus = yield* Bus.Service
    const rejected: string[] = []
    const off = yield* bus.subscribeCallback(Question.Event.Rejected, (event) => {
      rejected.push(event.properties.requestID)
    })
    yield* Effect.addFinalizer(() => Effect.sync(off))
    const fiber = yield* question
      .ask({ sessionID: SessionID.make("ses_timeout"), questions: [], timeout: 1 })
      .pipe(Effect.forkScoped)
    const [request] = yield* waitForPending(1)
    const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("4 seconds"))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause)
      expect(error).toBeInstanceOf(Question.RejectedError)
      expect((error as Question.RejectedError).timedOut).toBe(true)
      expect((error as Error).message).toContain("No answer was selected")
    }
    yield* pollWithTimeout(
      Effect.sync(() => (rejected.length === 1 ? true : undefined)),
      "timeout event was not delivered",
    )
    expect(rejected).toEqual([request.id])
    expect(yield* question.list()).toEqual([])
    expect(
      Exit.isFailure(yield* question.reply({ requestID: request.id, answers: [["late"]] }).pipe(Effect.exit)),
    ).toBe(true)
  }),
)

it.instance(
  "focus - freezes the budget past the original deadline and resumes on blur",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const fiber = yield* question
        .ask({ sessionID: SessionID.make("ses_focus"), questions: [], timeout: 2 })
        .pipe(Effect.forkScoped)
      const [request] = yield* waitForPending(1)
      const paused = yield* question.focus({ requestID: request.id, focused: true })
      expect(paused.timeoutPause!.remaining).toBeGreaterThan(0)
      expect(paused.expiresAt).toBe(paused.timeoutPause!.until + paused.timeoutPause!.remaining)
      yield* Effect.sleep("2200 millis")
      const renewed = yield* question.focus({ requestID: request.id, focused: true })
      expect(renewed.timeoutPause!.remaining).toBe(paused.timeoutPause!.remaining)
      const resumed = yield* question.focus({ requestID: request.id, focused: false })
      expect(resumed.timeoutPause).toBeUndefined()
      expect(resumed.expiresAt! - Date.now()).toBeGreaterThan(paused.timeoutPause!.remaining - 200)
      const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("4 seconds"))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* question.list()).toEqual([])
      expect(Exit.isFailure(yield* question.focus({ requestID: request.id, focused: true }).pipe(Effect.exit))).toBe(
        true,
      )
    }),
  10_000,
)

it.instance(
  "focus - abandoned focus lease cannot keep a question alive forever",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const fiber = yield* question
        .ask({ sessionID: SessionID.make("ses_focus_abandoned"), questions: [], timeout: 1 })
        .pipe(Effect.forkScoped)
      const [request] = yield* waitForPending(1)
      yield* question.focus({ requestID: request.id, focused: true })
      const exit = yield* Fiber.await(fiber).pipe(Effect.timeout(`${Question.FOCUS_LEASE_MS + 3000} millis`))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* question.list()).toEqual([])
    }),
  Question.FOCUS_LEASE_MS + 5000,
)

it.instance("reply - answered requests never emit a later timeout", () =>
  Effect.gen(function* () {
    const question = yield* Question.Service
    const bus = yield* Bus.Service
    const rejected: string[] = []
    const off = yield* bus.subscribeCallback(Question.Event.Rejected, (event) => {
      rejected.push(event.properties.requestID)
    })
    yield* Effect.addFinalizer(() => Effect.sync(off))
    const fiber = yield* question
      .ask({ sessionID: SessionID.make("ses_answer_before_timeout"), questions: [], timeout: 1 })
      .pipe(Effect.forkScoped)
    const [request] = yield* waitForPending(1)
    yield* question.reply({ requestID: request.id, answers: [["answer"]] })
    expect(yield* Fiber.join(fiber)).toEqual([["answer"]])
    // Advancing past the actual deadline is the behavior under test.
    yield* Effect.sleep("1200 millis")
    expect(rejected).toEqual([])
  }),
)

it.instance("focus - freezes remaining time, renews without resetting and resumes on blur", () =>
  Effect.gen(function* () {
    const question = yield* Question.Service
    const fiber = yield* question
      .ask({
        sessionID: SessionID.make("ses_focus_pause"),
        questions: [],
        timeout: 1,
      })
      .pipe(Effect.forkScoped)
    const [request] = yield* waitForPending(1)
    const paused = yield* question.pause({ requestID: request.id, paused: true })
    expect(paused.timeoutPause!.remaining).toBeGreaterThan(0)
    expect(paused.timeoutPause!.remaining).toBeLessThanOrEqual(1000)
    // Cross the original deadline while the user's focus lease is still valid.
    yield* Effect.sleep("1200 millis")
    const renewed = yield* question.pause({ requestID: request.id, paused: true })
    expect(renewed.timeoutPause!.remaining).toBe(paused.timeoutPause!.remaining)
    expect(renewed.expiresAt!).toBeGreaterThan(paused.expiresAt!)
    const resumed = yield* question.pause({ requestID: request.id, paused: false })
    expect(resumed.timeoutPause).toBeUndefined()
    expect(resumed.expiresAt! - Date.now()).toBeLessThanOrEqual(paused.timeoutPause!.remaining)
    const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("4 seconds"))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect((Cause.squash(exit.cause) as Question.RejectedError).timedOut).toBe(true)
    expect(Exit.isFailure(yield* question.pause({ requestID: request.id, paused: true }).pipe(Effect.exit))).toBe(true)
  }),
)

it.instance("focus - accepts an answer after the original deadline while paused", () =>
  Effect.gen(function* () {
    const question = yield* Question.Service
    const fiber = yield* question
      .ask({
        sessionID: SessionID.make("ses_focus_reply"),
        questions: [],
        timeout: 1,
      })
      .pipe(Effect.forkScoped)
    const [request] = yield* waitForPending(1)
    yield* question.pause({ requestID: request.id, paused: true })
    yield* Effect.sleep("1200 millis")
    yield* question.reply({ requestID: request.id, answers: [["still typing"]] })
    expect(yield* Fiber.join(fiber)).toEqual([["still typing"]])
  }),
)

it.instance(
  "focus - abandoned renderer lease eventually expires without list polling",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const fiber = yield* question
        .ask({
          sessionID: SessionID.make("ses_abandoned_focus"),
          questions: [],
          timeout: 1,
        })
        .pipe(Effect.forkScoped)
      const [request] = yield* waitForPending(1)
      const paused = yield* question.pause({ requestID: request.id, paused: true })
      expect(paused.timeoutPause!.until).toBeLessThanOrEqual(Date.now() + 15_000)
      const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("18 seconds"))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect((Cause.squash(exit.cause) as Question.RejectedError).timedOut).toBe(true)
    }),
  20_000,
)

persistentIt.instance(
  "focus - persists pause and resumes a recovered request",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_recovered_focus"),
        questions: [],
        expiresAt: Date.now() + 30_000,
      })
      yield* question.list()
      const paused = yield* question.pause({ requestID: tool.request.id, paused: true })
      expect((yield* questionRequestMetadata(tool))?.timeoutPause).toEqual(paused.timeoutPause)
      expect((yield* question.list())[0].timeoutPause).toEqual(paused.timeoutPause)
      const resumed = yield* question.pause({ requestID: tool.request.id, paused: false })
      expect((yield* questionRequestMetadata(tool))?.timeoutPause).toBeUndefined()
      expect((yield* question.list())[0].expiresAt).toBe(resumed.expiresAt)
      yield* question.reject(tool.request.id)
    }),
  { git: true },
)

persistentIt.instance(
  "recovery - preserves the absolute deadline and expires autonomously",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const session = yield* Session.Service
      const bus = yield* Bus.Service
      const rejected = yield* Queue.unbounded<string>()
      const off = yield* bus.subscribeCallback(Question.Event.Rejected, (event) =>
        Queue.offerUnsafe(rejected, event.properties.requestID),
      )
      yield* Effect.addFinalizer(() => Effect.sync(off))
      const expiresAt = Date.now() + 2000
      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_recovered_deadline"),
        questions: [],
        expiresAt,
      })
      expect((yield* question.list())[0].expiresAt).toBe(expiresAt)
      expect((yield* question.list())[0].expiresAt).toBe(expiresAt)
      expect(yield* Queue.take(rejected).pipe(Effect.timeout("5 seconds"))).toBe(tool.request.id)
      const part = yield* session.getPart({ sessionID: tool.sessionID, messageID: tool.messageID, partID: tool.partID })
      expect(part?.type).toBe("tool")
      if (part?.type === "tool" && part.state.status === "error") {
        expect(part.state.error).toContain("timed out")
        expect(part.state.metadata?.questionRequest).toBeUndefined()
      } else expect(part?.type === "tool" ? part.state.status : undefined).toBe("error")
      expect(yield* question.list()).toEqual([])
    }),
  { git: true },
)

persistentIt.instance(
  "recovery - old requests use the original tool start and overdue requests stay hidden",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const session = yield* Session.Service
      const startedAt = Date.now() - Question.DEFAULT_TIMEOUT_SECONDS * 1000 - 1000
      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_legacy_expired"),
        questions: [],
        startedAt,
      })
      expect(yield* question.list()).toEqual([])
      const part = yield* session.getPart({ sessionID: tool.sessionID, messageID: tool.messageID, partID: tool.partID })
      expect(part?.type === "tool" ? part.state.status : undefined).toBe("error")
      if (part?.type === "tool" && part.state.status === "error") expect(part.state.error).toContain("timed out")
      expect(yield* question.list()).toEqual([])
    }),
  { git: true },
)

persistentIt.instance(
  "recovery - instance reload does not reset a persisted deadline",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const ctx = yield* InstanceRef
      if (!ctx) return yield* Effect.die(new Error("missing instance"))
      const expiresAt = Date.now() + 60_000
      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_reload_deadline"),
        questions: [],
        expiresAt,
      })
      expect((yield* question.list())[0].expiresAt).toBe(expiresAt)
      yield* Effect.promise(() => reloadTestInstance({ directory: ctx.directory }))
      expect((yield* question.list())[0].expiresAt).toBe(expiresAt)
      yield* question.reject(tool.request.id)
    }),
  { git: true },
)

persistentIt.instance(
  "focus - recovered timeout pause survives reload and blur persists the remaining budget",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const ctx = yield* InstanceRef
      if (!ctx) return yield* Effect.die(new Error("missing instance"))
      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_focus_recovered"),
        questions: [],
        expiresAt: Date.now() + 60_000,
      })
      // Exercise direct recovery without an initial list/bootstrap call.
      const paused = yield* question.focus({ requestID: tool.request.id, focused: true })
      yield* Effect.promise(() => reloadTestInstance({ directory: ctx.directory }))
      const [restored] = yield* question.list()
      expect(restored.timeoutPause).toEqual(paused.timeoutPause)
      expect(restored.expiresAt).toBe(paused.expiresAt)
      const resumed = yield* question.focus({ requestID: tool.request.id, focused: false })
      yield* Effect.promise(() => reloadTestInstance({ directory: ctx.directory }))
      const [afterBlur] = yield* question.list()
      expect(afterBlur.timeoutPause).toBeUndefined()
      expect(afterBlur.expiresAt).toBe(resumed.expiresAt)
      yield* question.reply({ requestID: tool.request.id, answers: [["One"]] })
      expect(yield* question.list()).toEqual([])
    }),
  { git: true },
)

persistentIt.instance(
  "timeout - overdue recovered reply and reject settle only once",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const bus = yield* Bus.Service
      const terminal: string[] = []
      const off = yield* bus.subscribeCallback(Question.Event.Rejected, (event) => {
        terminal.push(event.properties.requestID)
      })
      yield* Effect.addFinalizer(() => Effect.sync(off))
      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_expired_race"),
        questions: [],
        expiresAt: Date.now() - 1,
      })
      const [reply] = yield* Effect.all(
        [
          question.reply({ requestID: tool.request.id, answers: [["too late"]] }).pipe(Effect.exit),
          question.reject(tool.request.id).pipe(Effect.exit),
        ],
        { concurrency: "unbounded" },
      )
      expect(Exit.isFailure(reply)).toBe(true)
      yield* pollWithTimeout(
        Effect.sync(() => (terminal.length === 1 ? true : undefined)),
        "terminal event was not delivered",
      )
      expect(terminal).toEqual([tool.request.id])
      expect(yield* question.list()).toEqual([])
    }),
  { git: true },
)

it.instance(
  "ask - remains pending until answered",
  () =>
    Effect.gen(function* () {
      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions: [
          {
            question: "What would you like to do?",
            header: "Action",
            options: [
              { label: "Option 1", description: "First option" },
              { label: "Option 2", description: "Second option" },
            ],
          },
        ],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      yield* rejectAll
      expect((yield* Fiber.await(fiber))._tag).toBe("Failure")
    }),
  { git: true },
)

it.instance(
  "ask - adds to pending list",
  () =>
    Effect.gen(function* () {
      const questions = [
        {
          question: "What would you like to do?",
          header: "Action",
          options: [
            { label: "Option 1", description: "First option" },
            { label: "Option 2", description: "Second option" },
          ],
        },
      ]

      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions,
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      expect(pending.length).toBe(1)
      expect(pending[0].questions).toEqual(questions)
      yield* rejectAll
      expect((yield* Fiber.await(fiber))._tag).toBe("Failure")
    }),
  { git: true },
)

// reply tests

it.instance(
  "reply - resolves the pending ask with answers",
  () =>
    Effect.gen(function* () {
      const questions = [
        {
          question: "What would you like to do?",
          header: "Action",
          options: [
            { label: "Option 1", description: "First option" },
            { label: "Option 2", description: "Second option" },
          ],
        },
      ]

      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions,
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      const requestID = pending[0].id

      yield* replyEffect({
        requestID,
        answers: [["Option 1"]],
      })

      expect(yield* Fiber.join(fiber)).toEqual([["Option 1"]])
    }),
  { git: true },
)

it.instance(
  "reply - removes from pending list",
  () =>
    Effect.gen(function* () {
      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions: [
          {
            question: "What would you like to do?",
            header: "Action",
            options: [
              { label: "Option 1", description: "First option" },
              { label: "Option 2", description: "Second option" },
            ],
          },
        ],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      expect(pending.length).toBe(1)

      yield* replyEffect({
        requestID: pending[0].id,
        answers: [["Option 1"]],
      })
      yield* Fiber.join(fiber)

      const after = yield* listEffect
      expect(after.length).toBe(0)
    }),
  { git: true },
)

it.instance(
  "reply - fails for unknown requestID",
  () =>
    Effect.gen(function* () {
      const exit = yield* replyEffect({
        requestID: QuestionID.make("que_unknown"),
        answers: [["Option 1"]],
      }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "Question.NotFoundError", requestID: "que_unknown" })
      }
    }),
  { git: true },
)

// reject tests

it.instance(
  "reject - throws RejectedError",
  () =>
    Effect.gen(function* () {
      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions: [
          {
            question: "What would you like to do?",
            header: "Action",
            options: [
              { label: "Option 1", description: "First option" },
              { label: "Option 2", description: "Second option" },
            ],
          },
        ],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      yield* rejectEffect(pending[0].id)

      const exit = yield* Fiber.await(fiber)
      expect(exit._tag).toBe("Failure")
      if (exit._tag === "Failure") expect(exit.cause.toString()).toContain("QuestionRejectedError")
    }),
  { git: true },
)

it.instance(
  "reject - removes from pending list",
  () =>
    Effect.gen(function* () {
      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions: [
          {
            question: "What would you like to do?",
            header: "Action",
            options: [
              { label: "Option 1", description: "First option" },
              { label: "Option 2", description: "Second option" },
            ],
          },
        ],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      expect(pending.length).toBe(1)

      yield* rejectEffect(pending[0].id)
      expect((yield* Fiber.await(fiber))._tag).toBe("Failure")

      const after = yield* listEffect
      expect(after.length).toBe(0)
    }),
  { git: true },
)

it.instance(
  "reject - fails for unknown requestID",
  () =>
    Effect.gen(function* () {
      const exit = yield* rejectEffect(QuestionID.make("que_unknown")).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "Question.NotFoundError", requestID: "que_unknown" })
      }
    }),
  { git: true },
)

// multiple questions tests

it.instance(
  "ask - handles multiple questions",
  () =>
    Effect.gen(function* () {
      const questions = [
        {
          question: "What would you like to do?",
          header: "Action",
          options: [
            { label: "Build", description: "Build the project" },
            { label: "Test", description: "Run tests" },
          ],
        },
        {
          question: "Which environment?",
          header: "Env",
          options: [
            { label: "Dev", description: "Development" },
            { label: "Prod", description: "Production" },
          ],
        },
      ]

      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions,
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)

      yield* replyEffect({
        requestID: pending[0].id,
        answers: [["Build"], ["Dev"]],
      })

      expect(yield* Fiber.join(fiber)).toEqual([["Build"], ["Dev"]])
    }),
  { git: true },
)

// list tests

it.instance(
  "list - returns all pending requests",
  () =>
    Effect.gen(function* () {
      const fiber1 = yield* askEffect({
        sessionID: SessionID.make("ses_test1"),
        questions: [
          {
            question: "Question 1?",
            header: "Q1",
            options: [{ label: "A", description: "A" }],
          },
        ],
      }).pipe(Effect.forkScoped)

      const fiber2 = yield* askEffect({
        sessionID: SessionID.make("ses_test2"),
        questions: [
          {
            question: "Question 2?",
            header: "Q2",
            options: [{ label: "B", description: "B" }],
          },
        ],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(2)
      expect(pending.length).toBe(2)
      yield* rejectAll
      expect((yield* Fiber.await(fiber1))._tag).toBe("Failure")
      expect((yield* Fiber.await(fiber2))._tag).toBe("Failure")
    }),
  { git: true },
)

it.instance(
  "list - returns empty when no pending",
  () =>
    Effect.gen(function* () {
      const pending = yield* listEffect
      expect(pending.length).toBe(0)
    }),
  { git: true },
)

it.live("questions stay isolated by directory", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped({ git: true })
    const two = yield* tmpdirScoped({ git: true })

    const fiber1 = yield* askEffect({
      sessionID: SessionID.make("ses_one"),
      questions: [
        {
          question: "Question 1?",
          header: "Q1",
          options: [{ label: "A", description: "A" }],
        },
      ],
    }).pipe(provideInstance(one), Effect.forkScoped)

    const fiber2 = yield* askEffect({
      sessionID: SessionID.make("ses_two"),
      questions: [
        {
          question: "Question 2?",
          header: "Q2",
          options: [{ label: "B", description: "B" }],
        },
      ],
    }).pipe(provideInstance(two), Effect.forkScoped)

    const onePending = yield* waitForPending(1).pipe(provideInstance(one))
    const twoPending = yield* waitForPending(1).pipe(provideInstance(two))

    expect(onePending.length).toBe(1)
    expect(twoPending.length).toBe(1)
    expect(onePending[0].sessionID).toBe(SessionID.make("ses_one"))
    expect(twoPending[0].sessionID).toBe(SessionID.make("ses_two"))

    yield* rejectEffect(onePending[0].id).pipe(provideInstance(one))
    yield* rejectEffect(twoPending[0].id).pipe(provideInstance(two))

    expect((yield* Fiber.await(fiber1))._tag).toBe("Failure")
    expect((yield* Fiber.await(fiber2))._tag).toBe("Failure")
  }),
)

it.live("pending question rejects on instance dispose", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })
    const fiber = yield* askEffect({
      sessionID: SessionID.make("ses_dispose"),
      questions: [
        {
          question: "Dispose me?",
          header: "Dispose",
          options: [{ label: "Yes", description: "Yes" }],
        },
      ],
    }).pipe(provideInstance(dir), Effect.forkScoped)

    expect(yield* waitForPending(1).pipe(provideInstance(dir))).toHaveLength(1)
    const ctx = yield* Effect.gen(function* () {
      return yield* InstanceRef
    }).pipe(provideInstance(dir))
    if (!ctx) return yield* Effect.die(new Error("missing test instance"))
    yield* Effect.promise(() => InstanceRuntime.disposeInstance(ctx))

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Question.RejectedError)
  }),
)

it.live("pending question rejects on instance reload", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })
    const fiber = yield* askEffect({
      sessionID: SessionID.make("ses_reload"),
      questions: [
        {
          question: "Reload me?",
          header: "Reload",
          options: [{ label: "Yes", description: "Yes" }],
        },
      ],
    }).pipe(provideInstance(dir), Effect.forkScoped)

    expect(yield* waitForPending(1).pipe(provideInstance(dir))).toHaveLength(1)
    yield* Effect.promise(() => reloadTestInstance({ directory: dir }))

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Question.RejectedError)
  }),
)

persistentIt.instance(
  "ask - persists tool-backed question request to tool part metadata",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const questions = [
        {
          question: "Persist me?",
          header: "Persist",
          options: [{ label: "Yes", description: "Yes" }],
        },
      ]
      const tool = yield* createQuestionToolPart()

      const fiber = yield* question
        .ask({
          sessionID: tool.sessionID,
          questions,
          tool: { messageID: tool.messageID, callID: tool.callID },
        })
        .pipe(Effect.forkScoped)

      const [pending] = yield* waitForPending(1)
      const persisted = yield* pollWithTimeout(
        questionRequestMetadata({
          sessionID: tool.sessionID,
          messageID: tool.messageID,
          partID: tool.partID,
        }),
        "timed out waiting for persisted question request",
      )

      expect(persisted).toMatchObject({
        id: pending.id,
        sessionID: tool.sessionID,
        tool: { messageID: tool.messageID, callID: tool.callID },
      })

      yield* question.reply({ requestID: pending.id, answers: [["Yes"]] })
      expect(yield* Fiber.join(fiber)).toEqual([["Yes"]])
    }),
  { git: true },
)

persistentIt.instance(
  "reply - recovers persisted request when in-memory pending is missing",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const session = yield* Session.Service
      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_persisted_recovery"),
        questions: [
          {
            question: "Recover me?",
            header: "Recover",
            options: [{ label: "Yes", description: "Yes" }],
          },
        ],
      })
      const persistedRequest = tool.request

      const listed = yield* question.list()
      expect(listed.map((item) => item.id)).toContain(persistedRequest.id)

      yield* question.reply({ requestID: persistedRequest.id, answers: [["Yes"]] })
      const completed = yield* session.getPart({
        sessionID: tool.sessionID,
        messageID: tool.messageID,
        partID: tool.partID,
      })

      expect(completed?.type).toBe("tool")
      if (completed?.type === "tool") {
        expect(completed.state.status).toBe("completed")
        if (completed.state.status === "completed") {
          expect(completed.state.title).toBe("Session ended after 1 question")
          expect(completed.state.metadata.answers).toEqual([["Yes"]])
          expect(completed.state.metadata.questionRequest).toBeUndefined()
          expect(completed.state.metadata.sessionEnded).toBe(true)
          expect(completed.state.output).toContain(`"Recover me?"="Yes"`)
          expect(completed.state.output).toContain("Session has ended")
        }
      }
      const messages = yield* session.messages({ sessionID: tool.sessionID })
      const assistant = messages.find((message) => message.info.id === tool.messageID)
      expect(assistant?.info.role).toBe("assistant")
      if (assistant?.info.role === "assistant") {
        expect(typeof assistant.info.time.completed).toBe("number")
        expect(assistant.info.error?.name).toBe("MessageAbortedError")
        expect(assistant.info.error?.data.message).toContain("Session has ended")
      }
      expect(yield* question.list()).toHaveLength(0)
    }),
  { git: true },
)

persistentIt.instance(
  "ask - waits briefly for delayed tool part before persisting request",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const session = yield* Session.Service
      const info = yield* session.create({})
      const messageID = MessageID.ascending()
      const partID = PartID.ascending()
      const callID = "test-delayed-question-call"
      const questions = [
        {
          question: "Delayed persist?",
          header: "Delayed",
          options: [{ label: "Yes", description: "Yes" }],
        },
      ]

      yield* session.updateMessage({
        id: messageID,
        sessionID: info.id,
        role: "user",
        time: { created: Date.now() },
        agent: "test",
        model: { providerID: "test", modelID: "test" },
        tools: {},
      } as unknown as MessageV2.Info)

      const fiber = yield* question
        .ask({
          sessionID: info.id,
          questions,
          tool: { messageID, callID },
        })
        .pipe(Effect.forkScoped)

      yield* Effect.sleep("40 millis")
      yield* session.updatePart({
        id: partID,
        sessionID: info.id,
        messageID,
        type: "tool",
        tool: "question",
        callID,
        state: {
          status: "running",
          input: { questions },
          time: { start: Date.now() },
        },
      } satisfies MessageV2.ToolPart)

      const [pending] = yield* waitForPending(1)
      const persisted = yield* pollWithTimeout(
        questionRequestMetadata({
          sessionID: info.id,
          messageID,
          partID,
        }),
        "timed out waiting for delayed persisted question request",
      )

      expect(persisted).toMatchObject({
        id: pending.id,
        sessionID: info.id,
        tool: { messageID, callID },
      })

      yield* question.reply({ requestID: pending.id, answers: [["Yes"]] })
      expect(yield* Fiber.join(fiber)).toEqual([["Yes"]])
    }),
  { git: true },
)

// New messages leave live and recovered questions pending.

persistentIt.instance(
  "recovery - a later message preserves the question until the user answers",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const session = yield* Session.Service

      // Create a question with a persisted tool part (assistant message with question tool)
      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_recovered_after_input"),
        questions: [
          {
            question: "Keep this choice?",
            header: "Choice",
            options: [{ label: "Yes", description: "Yes" }],
          },
        ],
      })

      // Verify it shows up in list
      const before = yield* question.list()
      expect(before.map((r) => r.id)).toContain(tool.request.id)

      // A later user message does not answer the recovered request.
      yield* session.updateMessage({
        id: MessageID.ascending(),
        sessionID: tool.sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: "test",
        model: { providerID: ProviderID.make("test-provider"), modelID: ModelID.make("test-model") },
        tools: {},
      } satisfies MessageV2.User)

      expect(yield* question.list()).toEqual(before)
      yield* question.reply({ requestID: tool.request.id, answers: [["Yes"]] })

      // Question should no longer appear in list
      const after = yield* question.list()
      expect(after.map((r) => r.id)).not.toContain(tool.request.id)

      // Tool part metadata should be cleared
      const part = yield* session.getPart({
        sessionID: tool.sessionID,
        messageID: tool.messageID,
        partID: tool.partID,
      })
      expect(part?.type).toBe("tool")
      if (part?.type === "tool") {
        expect(part.state.status).toBe("completed")
        expect(part.state.metadata?.answers).toEqual([["Yes"]])
        expect(part.state.metadata?.questionRequest).toBeUndefined()
      }

      // Owning assistant should be finalized
      const messages = yield* session.messages({ sessionID: tool.sessionID })
      const assistant = messages.find((m) => m.info.id === tool.messageID)
      expect(assistant?.info.role).toBe("assistant")
      if (assistant?.info.role === "assistant") {
        expect(typeof assistant.info.time.completed).toBe("number")
      }
    }),
  { git: true },
)

persistentIt.instance(
  "a later user message leaves an in-memory question and its deadline intact",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const session = yield* Session.Service

      // Create session with user + assistant messages and a question tool part
      const info = yield* session.create({})
      const userMsgID = MessageID.ascending()
      const assistantMsgID = MessageID.ascending()
      const partID = PartID.ascending()
      const callID = "test-pending-after-input"

      yield* session.updateMessage({
        id: userMsgID,
        sessionID: info.id,
        role: "user",
        time: { created: Date.now() },
        agent: "test",
        model: { providerID: ProviderID.make("test-provider"), modelID: ModelID.make("test-model") },
        tools: {},
      } satisfies MessageV2.User)

      yield* session.updateMessage({
        id: assistantMsgID,
        sessionID: info.id,
        role: "assistant",
        time: { created: Date.now() },
        parentID: userMsgID,
        modelID: ModelID.make("test-model"),
        providerID: ProviderID.make("test-provider"),
        mode: "agentic",
        agent: "test",
        path: { cwd: "/", root: "/" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      } satisfies MessageV2.Assistant)

      yield* session.updatePart({
        id: partID,
        sessionID: info.id,
        messageID: assistantMsgID,
        type: "tool",
        tool: "question",
        callID,
        state: {
          status: "running",
          input: { questions: [] },
          time: { start: Date.now() },
        },
      } satisfies MessageV2.ToolPart)

      // Start a question ask (in-memory pending)
      const fiber = yield* question
        .ask({
          sessionID: info.id,
          questions: [{ question: "Continue?", header: "Test", options: [] }],
          tool: { messageID: assistantMsgID, callID },
        })
        .pipe(Effect.forkScoped)

      const [request] = yield* waitForPending(1)

      yield* session.updateMessage({
        id: MessageID.ascending(),
        sessionID: info.id,
        role: "user",
        time: { created: Date.now() },
        agent: "test",
        model: { providerID: ProviderID.make("test-provider"), modelID: ModelID.make("test-model") },
        tools: {},
      } satisfies MessageV2.User)

      expect(yield* question.list()).toEqual([request])
      yield* question.reply({ requestID: request.id, answers: [["Yes"]] })
      expect(yield* Fiber.join(fiber)).toEqual([["Yes"]])

      // List should be empty
      const after = yield* question.list()
      expect(after).toHaveLength(0)
    }),
  { git: true },
)

persistentIt.instance(
  "recovery - repeated listing keeps the same deadline until explicit dismissal",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service

      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_pending_again"),
        questions: [
          {
            question: "Still active?",
            header: "Active",
            options: [{ label: "Yes", description: "Yes" }],
          },
        ],
      })

      const before = yield* question.list()
      expect(before.map((r) => r.id)).toContain(tool.request.id)

      expect(yield* question.list()).toEqual(before)

      // Clean up
      yield* question.reject(tool.request.id)
    }),
  { git: true },
)

persistentIt.instance(
  "reject - recovered question finalizes assistant",
  () =>
    Effect.gen(function* () {
      const question = yield* Question.Service
      const session = yield* Session.Service

      const tool = yield* createAssistantQuestionToolPart({
        requestID: QuestionID.make("que_reject_finalize"),
        questions: [
          {
            question: "Reject and finalize?",
            header: "Reject",
            options: [{ label: "Yes", description: "Yes" }],
          },
        ],
      })

      // Reject the recovered question
      yield* question.reject(tool.request.id)

      // Verify assistant was finalized
      const messages = yield* session.messages({ sessionID: tool.sessionID })
      const assistant = messages.find((m) => m.info.id === tool.messageID)
      expect(assistant?.info.role).toBe("assistant")
      if (assistant?.info.role === "assistant") {
        expect(typeof assistant.info.time.completed).toBe("number")
        expect(assistant.info.error?.name).toBe("MessageAbortedError")
      }

      // Tool part should be in error state without questionRequest metadata
      const part = yield* session.getPart({
        sessionID: tool.sessionID,
        messageID: tool.messageID,
        partID: tool.partID,
      })
      expect(part?.type).toBe("tool")
      if (part?.type === "tool") {
        expect(part.state.status).toBe("error")
        expect(part.state.metadata?.questionRequest).toBeUndefined()
      }
    }),
  { git: true },
)
