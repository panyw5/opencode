import { Deferred, Effect, Layer, Schema, Context, Semaphore, Option as EffectOption } from "effect"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { InstanceState } from "@/effect/instance-state"
import { SessionID, MessageID, PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { SessionStatus } from "@/session/status"
import * as Log from "@opencode-ai/core/util/log"
import { QuestionID } from "./schema"
import { ScheduledTaskUnattended } from "@/scheduled-task/unattended"
import * as RunRequest from "@/session/run-request"
import * as RunOwner from "@/session/run-owner"

const log = Log.create({ service: "question" })

export const DEFAULT_TIMEOUT_SECONDS = 300
export const FOCUS_LEASE_MS = 15_000
export const Timeout = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 })).annotate({
  description:
    "Seconds to wait for the entire question request (1-86400). Defaults to 300. On timeout the question is dismissed without selecting an answer.",
})

// Schemas — these are pure data; nothing checks class identity (see PR
// description) so they're plain `Schema.Struct` + type alias. That lets
// `Question.ask` and other internal sites trust the type contract without a
// re-decode to coerce nested class instances.

export const Option = Schema.Struct({
  label: Schema.String.annotate({
    description: "Display text (1-5 words, concise)",
  }),
  description: Schema.String.annotate({
    description: "Explanation of choice",
  }),
}).annotate({ identifier: "QuestionOption" })
export type Option = Schema.Schema.Type<typeof Option>

const base = {
  question: Schema.String.annotate({
    description: "Complete question",
  }),
  header: Schema.String.annotate({
    description: "Very short label (max 30 chars)",
  }),
  options: Schema.Array(Option).annotate({
    description: "Available choices",
  }),
  multiple: Schema.optional(Schema.Boolean).annotate({
    description: "Allow selecting multiple choices",
  }),
}

export const Prompt = Schema.Struct(base).annotate({ identifier: "QuestionPrompt" })
export type Prompt = Schema.Schema.Type<typeof Prompt>

export const Info = Prompt
export type Info = Prompt

export const Image = Schema.Struct({
  type: Schema.Literal("image"),
  mime: Schema.String,
  url: Schema.String,
  filename: Schema.optional(Schema.String),
}).annotate({ identifier: "QuestionImageAnswer" })
export type Image = Schema.Schema.Type<typeof Image>

export const Part = Schema.Union([Schema.String, Image]).annotate({ identifier: "QuestionAnswerPart" })
export type Part = Schema.Schema.Type<typeof Part>

export const Tool = Schema.Struct({
  messageID: MessageID,
  callID: Schema.String,
}).annotate({ identifier: "QuestionTool" })
export type Tool = Schema.Schema.Type<typeof Tool>

export const Request = Schema.Struct({
  id: QuestionID,
  sessionID: SessionID,
  questions: Schema.Array(Info).annotate({
    description: "Questions to ask",
  }),
  tool: Schema.optional(Tool),
  expiresAt: Schema.optional(Schema.Number.check(Schema.isFinite())).annotate({
    description: "Absolute response deadline in Unix milliseconds",
  }),
  timeoutPause: Schema.optional(
    Schema.Struct({
      until: Schema.Number.check(Schema.isFinite()),
      remaining: Schema.Number.check(Schema.isFinite()),
    }),
  ),
}).annotate({ identifier: "QuestionRequest" })
export type Request = Schema.Schema.Type<typeof Request>
const isRequest = Schema.is(Request)

export const Answer = Schema.Array(Part).annotate({ identifier: "QuestionAnswer" })
export type Answer = Schema.Schema.Type<typeof Answer>

export const Reply = Schema.Struct({
  answers: Schema.Array(Answer).annotate({
    description: "User answers in order of questions (each answer is an array of selected labels)",
  }),
}).annotate({ identifier: "QuestionReply" })
export type Reply = Schema.Schema.Type<typeof Reply>

const Replied = Schema.Struct({
  sessionID: SessionID,
  requestID: QuestionID,
  answers: Schema.Array(Answer),
}).annotate({ identifier: "QuestionReplied" })

const Rejected = Schema.Struct({
  sessionID: SessionID,
  requestID: QuestionID,
}).annotate({ identifier: "QuestionRejected" })

export const Event = {
  Asked: BusEvent.define("question.asked", Request),
  Updated: BusEvent.define("question.updated", Request),
  Replied: BusEvent.define("question.replied", Replied),
  Rejected: BusEvent.define("question.rejected", Rejected),
}

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("QuestionRejectedError", {
  timedOut: Schema.optional(Schema.Boolean),
  unattended: Schema.optional(Schema.Boolean),
}) {
  override get message() {
    if (this.unattended) return "IM 无人值守执行无法等待问题确认；该操作已停止。"
    if (this.timedOut) return "The question timed out without a user response. No answer was selected."
    return "The user dismissed this question"
  }
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Question.NotFoundError", {
  requestID: QuestionID,
}) {}

interface PendingEntry {
  owner?: RunOwner.Token
  info: Request
  deferred: Deferred.Deferred<ReadonlyArray<Answer>, RejectedError>
  phase: "registering" | "active"
}

interface State {
  pending: Map<QuestionID, PendingEntry>
  recovered: Map<QuestionID, Request>
  settling: Set<QuestionID>
  revision: number
  lock: Semaphore.Semaphore
}

const QUESTION_REQUEST_METADATA = "questionRequest"
const RECOVERED_SESSION_ENDED_MESSAGE =
  "Session has ended. Your answer was saved, but the original assistant run is no longer active. Send a new message to continue."
/** Startup / recovery: only scan the N most recently updated sessions (list is ordered by time_updated desc). */
const RECOVERY_SESSION_LIMIT = 50

type QuestionToolPart = {
  request: Request
  part: MessageV2.ToolPart
}

const cloneAnswers = (answers: ReadonlyArray<Answer>) =>
  answers.map((answer) => answer.map((part) => (typeof part === "string" ? part : { ...part })))

const formatAnswerPart = (part: Part) => {
  if (typeof part === "string") return part
  return part.filename ? `[image: ${part.filename}]` : "[image]"
}

function extractBase64(url: string): string {
  const comma = url.indexOf(",")
  if (comma === -1) return url
  const body = url.slice(comma + 1)
  if (!body.startsWith("data:")) return body
  return extractBase64(body)
}

function dataUrl(url: string, mime: string) {
  if (!url.startsWith("data:")) return `data:${mime};base64,${url}`
  return `data:${mime};base64,${extractBase64(url)}`
}

function answerFile(part: Part, sessionID: SessionID, messageID: MessageID): MessageV2.FilePart | undefined {
  if (typeof part === "string") return undefined
  return {
    id: PartID.ascending(),
    sessionID,
    messageID,
    type: "file",
    mime: part.mime,
    url: dataUrl(part.url, part.mime),
    filename: part.filename,
  }
}

const formatAnsweredOutput = (request: Request, answers: ReadonlyArray<Answer>) => {
  const formatted = request.questions
    .map(
      (q, i) => `"${q.question}"="${answers[i]?.length ? answers[i].map(formatAnswerPart).join(", ") : "Unanswered"}"`,
    )
    .join(", ")

  return {
    title: `Session ended after ${request.questions.length} question${request.questions.length > 1 ? "s" : ""}`,
    output: `User has answered your questions: ${formatted}. ${RECOVERED_SESSION_ENDED_MESSAGE}`,
  }
}

const stateMetadata = (part: MessageV2.ToolPart): Record<string, any> =>
  part.state.status === "running" || part.state.status === "completed" || part.state.status === "error"
    ? (part.state.metadata ?? {})
    : {}

const requestFromPart = (part: MessageV2.Part): QuestionToolPart | undefined => {
  if (part.type !== "tool") return
  if (part.state.status !== "running" && part.state.status !== "pending") return
  const raw = stateMetadata(part)[QUESTION_REQUEST_METADATA]
  if (!isRequest(raw)) return
  const expiresAt =
    raw.expiresAt ??
    (part.state.status === "running" ? part.state.time.start : Date.now()) + DEFAULT_TIMEOUT_SECONDS * 1000
  return { request: { ...raw, expiresAt }, part }
}

const withoutQuestionRequest = (metadata: Record<string, any>) => {
  const next = { ...metadata }
  delete next[QUESTION_REQUEST_METADATA]
  return next
}

const waitForToolPart = Effect.fn("Question.waitForToolPart")(function* (
  request: Request,
  find: (request: Request) => Effect.Effect<MessageV2.ToolPart | undefined>,
  shouldContinue: (requestID: QuestionID) => Effect.Effect<boolean>,
) {
  const deadline = Date.now() + 500
  for (;;) {
    const part = yield* find(request)
    if (part || Date.now() >= deadline) return part
    if (!(yield* shouldContinue(request.id))) return undefined
    yield* Effect.sleep("20 millis")
  }
})

// Service

export interface Interface {
  readonly ask: (input: {
    sessionID: SessionID
    questions: ReadonlyArray<Info>
    tool?: Tool
    timeout?: number
  }) => Effect.Effect<ReadonlyArray<Answer>, RejectedError>
  readonly reply: (input: {
    requestID: QuestionID
    answers: ReadonlyArray<Answer>
  }) => Effect.Effect<void, NotFoundError>
  readonly reject: (requestID: QuestionID) => Effect.Effect<void, NotFoundError>
  readonly focus: (input: { requestID: QuestionID; focused: boolean }) => Effect.Effect<Request, NotFoundError>
  readonly pause: (input: { requestID: QuestionID; paused: boolean }) => Effect.Effect<Request, NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
  readonly expireSuperseded: (input: { sessionID: SessionID }) => Effect.Effect<number>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Question") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const state = yield* InstanceState.make<State>(
      Effect.fn("Question.state")(function* () {
        const state: State = {
          pending: new Map<QuestionID, PendingEntry>(),
          recovered: new Map(),
          settling: new Set(),
          revision: 0,
          lock: Semaphore.makeUnsafe(1),
        }

        yield* Effect.sleep("1 second").pipe(
          Effect.andThen(() => expireDue(state)),
          Effect.forever,
          Effect.forkScoped,
        )

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const item of state.pending.values()) {
              const decision = RunRequest.finish(String(item.info.id), item.owner)
              state.pending.delete(item.info.id)
              if (decision && decision !== "reject") {
                yield* Deferred.succeed(item.deferred, Schema.decodeUnknownSync(Reply)(decision).answers)
              } else yield* Deferred.fail(item.deferred, new RejectedError())
            }
            state.pending.clear()
            state.recovered.clear()
          }),
        )

        return state
      }),
    )

    const findToolPart = Effect.fn("Question.findToolPart")(function* (request: Request) {
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session || !request.tool) return
      return yield* Effect.gen(function* () {
        const messages = yield* session.messages({ sessionID: request.sessionID })
        for (const message of messages) {
          if (message.info.id !== request.tool?.messageID) continue
          for (const part of message.parts) {
            if (
              part.type === "tool" &&
              part.messageID === request.tool.messageID &&
              part.callID === request.tool.callID &&
              (part.state.status === "running" || part.state.status === "pending")
            ) {
              return part
            }
          }
        }
        return undefined
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
    })

    const isPending = Effect.fn("Question.isPending")(function* (requestID: QuestionID) {
      return (yield* InstanceState.get(state)).pending.has(requestID)
    })

    const isCurrent = Effect.fn("Question.isCurrent")(function* (request: Request) {
      const current = yield* InstanceState.get(state)
      return current.pending.get(request.id)?.info === request || current.recovered.get(request.id) === request
    })

    const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.flatMap(InstanceState.get(state), (current) => current.lock.withPermits(1)(effect))

    const persistRequest = Effect.fn("Question.persistRequest")(function* (input: {
      request: Request
      waitForPart: boolean
    }) {
      return yield* Effect.gen(function* () {
        const { request } = input
        const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
        if (!session) return false
        const part = input.waitForPart
          ? yield* waitForToolPart(request, findToolPart, isPending)
          : yield* findToolPart(request)
        if (!part) {
          if (request.tool && input.waitForPart && (yield* isPending(request.id))) {
            log.warn("failed to persist question request", {
              requestID: request.id,
              sessionID: request.sessionID,
              messageID: request.tool.messageID,
              callID: request.tool.callID,
            })
          }
          return false
        }
        if (!(yield* isCurrent(request))) return false

        const metadata = {
          ...stateMetadata(part),
          [QUESTION_REQUEST_METADATA]: request,
        }
        const partInput = part.state.input ?? { questions: request.questions }
        const next: MessageV2.ToolPart =
          part.state.status === "running"
            ? {
                ...part,
                state: {
                  ...part.state,
                  input: partInput,
                  metadata,
                },
              }
            : {
                ...part,
                state: {
                  status: "running",
                  input: partInput,
                  metadata,
                  time: { start: Date.now() },
                },
              }
        yield* session.updatePart(next)
        if (yield* isCurrent(request)) return true
        const latest = yield* findToolPart(request)
        if (latest?.state.status === "running") {
          yield* session.updatePart({
            ...latest,
            state: {
              ...latest.state,
              metadata: withoutQuestionRequest(latest.state.metadata ?? {}),
            },
          })
        }
        return false
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.warn("question request persist failed", { cause })
            return false
          }),
        ),
      )
    })

    const clearPersistedRequest = Effect.fn("Question.clearPersistedRequest")(function* (request: Request) {
      yield* Effect.gen(function* () {
        const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
        if (!session) return
        const part = yield* findToolPart(request)
        if (!part || part.state.status !== "running") return
        yield* session.updatePart({
          ...part,
          state: {
            ...part.state,
            metadata: withoutQuestionRequest(part.state.metadata ?? {}),
          },
        })
      }).pipe(Effect.catchCause((cause) => Effect.sync(() => log.warn("question request clear failed", { cause }))))
    })

    /** Pure: pull active question tool parts out of already-loaded messages. */
    const collectFromMessages = (messages: MessageV2.WithParts[]) => {
      const result: QuestionToolPart[] = []
      for (const message of messages) {
        for (const part of message.parts) {
          const item = requestFromPart(part)
          if (item) result.push(item)
        }
      }
      return result
    }

    /**
     * Load one session's messages and collect active persisted questions.
     * Shared by session-scoped and workspace-scoped scanners.
     */
    const scanSessionPersisted = Effect.fn("Question.scanSessionPersisted")(function* (sessionID: SessionID) {
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session) return [] as QuestionToolPart[]
      if (!(yield* RunRequest.canRecover(sessionID))) return [] as QuestionToolPart[]
      const messages = yield* session
        .messages({ sessionID })
        .pipe(Effect.catchCause(() => Effect.succeed([] as MessageV2.WithParts[])))
      return collectFromMessages(messages).filter((item) => item.request.sessionID === sessionID)
    })

    /**
     * New-message / per-turn path: only the current session.
     * Used by expireSuperseded so sending a prompt does not scan the whole workspace.
     */
    const persistedInSession = Effect.fn("Question.persistedInSession")(function* (sessionID: SessionID) {
      return yield* scanSessionPersisted(sessionID)
    })

    /**
     * Startup / recovery path: scan the most recently updated sessions (default 50).
     * Session.list is ordered by time_updated desc.
     * Used by list() (frontend bootstrap rehydrate).
     */
    const persistedAll = Effect.fn("Question.persistedAll")(function* (opts?: { limit?: number }) {
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session) return [] as QuestionToolPart[]
      const limit = opts?.limit ?? RECOVERY_SESSION_LIMIT
      const sessions = yield* session.list({ limit })
      const result: QuestionToolPart[] = []
      for (const item of sessions) {
        for (const q of yield* scanSessionPersisted(item.id)) result.push(q)
      }
      return result
    })

    /**
     * Find one persisted question by id (restart recovery for reply/reject).
     * Walks recent sessions until match so we can early-exit.
     */
    const findPersisted = Effect.fn("Question.findPersisted")(function* (requestID: QuestionID) {
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session) return undefined

      const sessions = yield* session.list({ limit: RECOVERY_SESSION_LIMIT })
      for (const item of sessions) {
        const match = (yield* scanSessionPersisted(item.id)).find((q) => q.request.id === requestID)
        if (match) return match
      }
      return undefined
    })

    const completePersisted = Effect.fn("Question.completePersisted")(function* (
      item: QuestionToolPart,
      answers: ReadonlyArray<Answer>,
    ) {
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session) return
      const now = Date.now()
      const input = item.part.state.input ?? { questions: item.request.questions }
      const time =
        item.part.state.status === "running"
          ? { start: item.part.state.time.start, end: now }
          : { start: now, end: now }
      const output = formatAnsweredOutput(item.request, answers)
      const attachments = answers.flatMap((answer) =>
        answer.flatMap((part) => {
          const next = answerFile(part, item.part.sessionID, item.part.messageID)
          return next ? [next] : []
        }),
      )
      yield* session.updatePart({
        ...item.part,
        state: {
          status: "completed",
          input,
          title: output.title,
          output: output.output,
          metadata: {
            ...withoutQuestionRequest(stateMetadata(item.part)),
            answers: cloneAnswers(answers),
            sessionEnded: true,
          },
          time,
          attachments: attachments.length ? attachments : undefined,
        },
      })
    })

    const finalizeRecoveredAssistant = Effect.fn("Question.finalizeRecoveredAssistant")(function* (
      item: QuestionToolPart,
    ) {
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session) return false
      const status = EffectOption.getOrUndefined(yield* Effect.serviceOption(SessionStatus.Service))
      const match = yield* session
        .findMessage(item.part.sessionID, (message) => message.info.id === item.part.messageID)
        .pipe(Effect.catchTag("NotFoundError", () => Effect.succeed(EffectOption.none<MessageV2.WithParts>())))
      const message = EffectOption.getOrUndefined(match)
      if (!message) {
        log.warn("recovered question owner message not found", {
          requestID: item.request.id,
          sessionID: item.part.sessionID,
          messageID: item.part.messageID,
        })
        return false
      }
      if (message.info.role !== "assistant") return false
      if (typeof message.info.time.completed === "number") return false

      const now = Date.now()
      for (const part of message.parts) {
        if (part.type !== "tool") continue
        if (part.id === item.part.id) continue
        if (part.state.status !== "running" && part.state.status !== "pending") continue
        const metadata = part.state.status === "running" ? part.state.metadata : undefined
        yield* session.updatePart({
          ...part,
          state: {
            status: "error",
            input: part.state.input,
            error: "Tool execution aborted because the session ended",
            ...(metadata ? { metadata } : {}),
            time: {
              start: part.state.status === "running" ? part.state.time.start : now,
              end: now,
            },
          },
        })
      }

      yield* session.updateMessage({
        ...message.info,
        error:
          message.info.error ??
          MessageV2.fromError(new DOMException(RECOVERED_SESSION_ENDED_MESSAGE, "AbortError"), {
            providerID: message.info.providerID,
            aborted: true,
          }),
        time: {
          ...message.info.time,
          completed: now,
        },
      })
      if (status) yield* status.set(item.part.sessionID, { type: "idle" })
      return true
    })

    const rejectPersisted = Effect.fn("Question.rejectPersisted")(function* (
      item: QuestionToolPart,
      error = new RejectedError(),
    ) {
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session) return
      const now = Date.now()
      const input = item.part.state.input ?? { questions: item.request.questions }
      const time =
        item.part.state.status === "running"
          ? { start: item.part.state.time.start, end: now }
          : { start: now, end: now }
      yield* session.updatePart({
        ...item.part,
        state: {
          status: "error",
          input,
          error: error.message,
          metadata: withoutQuestionRequest(stateMetadata(item.part)),
          time,
        },
      })
    })

    const isSuperseded = Effect.fn("Question.isSuperseded")(function* (request: Request) {
      if (!request.tool) return false
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session) return false
      const messages = yield* session
        .messages({ sessionID: request.sessionID })
        .pipe(Effect.catchCause(() => Effect.succeed([])))
      const index = messages.findIndex((m) => m.info.id === request.tool!.messageID)
      if (index === -1) return false
      return index < messages.length - 1
    })

    const finalizeQuestionAssistant = Effect.fn("Question.finalizeQuestionAssistant")(function* (request: Request) {
      const session = EffectOption.getOrUndefined(yield* Effect.serviceOption(Session.Service))
      if (!session) return
      const status = EffectOption.getOrUndefined(yield* Effect.serviceOption(SessionStatus.Service))
      const match = yield* session
        .findMessage(request.sessionID, (m) => m.info.id === request.tool!.messageID)
        .pipe(Effect.catchTag("NotFoundError", () => Effect.succeed(EffectOption.none<MessageV2.WithParts>())))
      const message = EffectOption.getOrUndefined(match)
      if (!message || message.info.role !== "assistant") return
      if (typeof message.info.time.completed === "number") return
      const now = Date.now()
      yield* session.updateMessage({
        ...message.info,
        error:
          message.info.error ??
          MessageV2.fromError(new DOMException("Question superseded by a later message", "AbortError"), {
            providerID: message.info.providerID,
            aborted: true,
          }),
        time: { ...message.info.time, completed: now },
      })
      if (status) yield* status.set(request.sessionID, { type: "idle" })
    })

    const expireSuperseded = Effect.fn("Question.expireSuperseded")(function* (input: { sessionID: SessionID }) {
      const { pending, settling } = yield* InstanceState.get(state)
      let count = 0

      // Phase 1: In-memory pending requests for this session
      const expiredIDs: QuestionID[] = []
      for (const [id, entry] of pending) {
        if (entry.info.sessionID !== input.sessionID) continue
        if (entry.phase === "registering") continue
        if (settling.has(id)) continue
        if (!(yield* isSuperseded(entry.info))) continue
        expiredIDs.push(id)
      }

      for (const id of expiredIDs) {
        const settled = yield* settleRequest({ requestID: id, source: "superseded" }).pipe(
          Effect.as(true),
          Effect.catchTag("Question.NotFoundError", () => Effect.succeed(false)),
        )
        if (settled) count++
      }

      // Phase 2: persisted questions for this session only (new-message path).
      // Workspace recovery for bootstrap lives in list()/findPersisted via persistedAll.
      for (const item of yield* persistedInSession(input.sessionID)) {
        if (pending.get(item.request.id)?.phase === "registering") continue
        if (settling.has(item.request.id)) continue
        if (!(yield* isSuperseded(item.request))) continue
        const settled = yield* settleRequest({
          requestID: item.request.id,
          source: "superseded",
          request: item.request,
        }).pipe(
          Effect.as(true),
          Effect.catchTag("Question.NotFoundError", () => Effect.succeed(false)),
        )
        if (settled) count++
      }

      log.info("expired superseded questions", { sessionID: input.sessionID, count })
      return count
    })

    const ask = Effect.fn("Question.ask")(function* (input: {
      sessionID: SessionID
      questions: ReadonlyArray<Info>
      tool?: Tool
      timeout?: number
    }) {
      if (yield* ScheduledTaskUnattended.IMContextRef) {
        log.info("IM question rejected without waiting", { sessionID: input.sessionID })
        return yield* new RejectedError({ unattended: true })
      }
      if (yield* ScheduledTaskUnattended.ContextRef) return yield* new RejectedError()
      const pending = (yield* InstanceState.get(state)).pending
      const id = QuestionID.ascending()
      log.info("asking", { id, questions: input.questions.length })

      const deferred = yield* Deferred.make<ReadonlyArray<Answer>, RejectedError>()
      const info: Request = {
        id,
        sessionID: input.sessionID,
        questions: input.questions,
        tool: input.tool,
        expiresAt: Date.now() + Schema.decodeUnknownSync(Timeout)(input.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
      }
      const entry: PendingEntry = { info, deferred, phase: "registering" }
      pending.set(id, entry)
      let asked = false
      // The asker going away (turn closed, Stop, fiber interrupt) withdraws the
      // question exactly once: settleRequest claims it, clears the persisted
      // request from the tool part and publishes Rejected; a racing reply or
      // timeout that claimed it first wins and this becomes a no-op.
      const withdraw = Effect.gen(function* () {
        if (pending.get(id) !== entry) return
        if (!asked) {
          pending.delete(id)
          yield* clearPersistedRequest(info)
          log.info("question withdrawn before asked", { id, sessionID: input.sessionID })
          return
        }
        const settled = yield* settleRequest({ requestID: id, source: "withdrawn" }).pipe(
          Effect.as(true),
          Effect.catchTag("Question.NotFoundError", () => Effect.succeed(false)),
        )
        log.info("question withdrawn", { id, sessionID: input.sessionID, settled })
      })
      return yield* Effect.gen(function* () {
        const persisted = yield* persistRequest({ request: info, waitForPart: false }).pipe(locked)
        const supersededAtRegistration = yield* isSuperseded(info)
        log.info("question registered", {
          id,
          sessionID: input.sessionID,
          messageID: input.tool?.messageID,
          persisted,
          supersededAtRegistration,
          expiresAt: info.expiresAt,
        })
        if (supersededAtRegistration) {
          if (pending.get(id) === entry) pending.delete(id)
          yield* clearPersistedRequest(info)
          log.info("rejecting question superseded before registration", {
            id,
            sessionID: input.sessionID,
            messageID: input.tool?.messageID,
          })
          return yield* new RejectedError()
        }
        yield* Effect.gen(function* () {
          if (pending.get(id) !== entry) return
          entry.owner = yield* RunRequest.register("question", { ...info, id: String(id) })
          yield* bus.publish(Event.Asked, info)
          asked = true
        }).pipe(Effect.uninterruptible)
        if (pending.get(id) === entry) {
          entry.phase = "active"
          // Close the narrow window where a newer message is written after the
          // registration check but before Asked is published. Active entries are
          // rejected through the normal event path, preserving Asked -> Rejected.
          yield* expireSuperseded({ sessionID: input.sessionID })
        }
        if (!persisted && info.tool) yield* persistRequest({ request: info, waitForPart: true }).pipe(locked)

        return yield* RunRequest.observe(String(id), entry.owner, Deferred.await(deferred), () =>
          settleRequest({ requestID: id, source: "decision" }).pipe(Effect.ignore),
        )
      }).pipe(
        Effect.onInterrupt(() => withdraw),
        Effect.ensuring(
          Effect.sync(() => {
            RunRequest.withdraw(String(id), entry.owner)
            if (pending.get(id) === entry) pending.delete(id)
          }),
        ),
      )
    })

    const settleRequest = Effect.fn("Question.settleRequest")(
      function* (input: {
        requestID: QuestionID
        source: "reply" | "reject" | "timeout" | "superseded" | "withdrawn" | "decision"
        answers?: ReadonlyArray<Answer>
        request?: Request
      }) {
        const current = yield* InstanceState.get(state)
        const { pending, settling } = current
        const latest = pending.get(input.requestID)?.info ?? current.recovered.get(input.requestID)
        if (input.source === "timeout" && latest?.expiresAt !== undefined && latest.expiresAt > Date.now()) return
        if (settling.has(input.requestID)) {
          log.info("question settlement already in progress", { requestID: input.requestID, source: input.source })
          return yield* new NotFoundError({ requestID: input.requestID })
        }
        // Claim before any persistence IO so timeout, reply and recovery cannot settle twice.
        settling.add(input.requestID)
        current.revision++
        return yield* Effect.gen(function* () {
          const existing = pending.get(input.requestID)
          if (input.source === "decision" && !existing) return
          if (existing?.owner && (input.source === "reply" || input.source === "reject"))
            return yield* new NotFoundError({ requestID: input.requestID })
          const known = input.request ?? current.recovered.get(input.requestID)
          const recovered = existing
            ? undefined
            : known
              ? (yield* scanSessionPersisted(known.sessionID)).find((item) => item.request.id === input.requestID)
              : yield* findPersisted(input.requestID)
          const request = existing?.info ?? recovered?.request
          if (recovered && request) {
            const owner = RunOwner.active(request.sessionID)
            if (owner && owner.ownerID !== RunOwner.localID())
              return yield* new NotFoundError({ requestID: input.requestID })
          }
          if (!request) {
            current.recovered.delete(input.requestID)
            log.warn("settlement for unknown request", { requestID: input.requestID, source: input.source })
            return yield* new NotFoundError({ requestID: input.requestID })
          }
          const decision = RunRequest.finish(String(request.id), existing?.owner)
          const timedOut =
            decision === undefined &&
            (input.source === "timeout" || (request.expiresAt !== undefined && request.expiresAt <= Date.now()))
          const answers =
            decision === undefined
              ? input.source === "reply" && !timedOut
                ? input.answers
                : undefined
              : decision === "reject"
                ? undefined
                : Schema.decodeUnknownSync(Reply)(decision).answers
          const error = new RejectedError({ timedOut })
          log.info("settling question", {
            requestID: request.id,
            source: input.source,
            timedOut,
            expiresAt: request.expiresAt,
            recovered: !existing,
          })
          pending.delete(request.id)
          current.recovered.delete(request.id)
          if (existing) yield* clearPersistedRequest(request)
          if (recovered) {
            if (answers) yield* completePersisted(recovered, answers)
            else yield* rejectPersisted(recovered, error)
            if (input.source === "superseded") yield* finalizeQuestionAssistant(request)
            else yield* finalizeRecoveredAssistant(recovered)
          }
          log.info("question persistence settled", { requestID: request.id, timedOut })
          if (answers) {
            yield* bus.publish(Event.Replied, {
              sessionID: request.sessionID,
              requestID: request.id,
              answers: cloneAnswers(answers),
            })
            if (existing) yield* Deferred.succeed(existing.deferred, answers)
          } else {
            yield* bus.publish(Event.Rejected, { sessionID: request.sessionID, requestID: request.id })
            if (existing) yield* Deferred.fail(existing.deferred, error)
          }
          log.info("question settlement published", { requestID: request.id, timedOut, answered: !!answers })
          if ((timedOut && input.source === "reply") || (decision !== undefined && input.source === "superseded"))
            return yield* new NotFoundError({ requestID: request.id })
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              settling.delete(input.requestID)
              current.revision++
            }),
          ),
        )
      },
      locked,
      Effect.uninterruptible,
    )

    const pause = Effect.fn("Question.pause")(
      function* (input: { requestID: QuestionID; paused: boolean }) {
        const current = yield* InstanceState.get(state)
        const entry = current.pending.get(input.requestID)
        const recovered =
          entry || current.recovered.has(input.requestID) ? undefined : yield* findPersisted(input.requestID)
        const request = entry?.info ?? current.recovered.get(input.requestID) ?? recovered?.request
        if (!entry && request && RunOwner.active(request.sessionID))
          return yield* new NotFoundError({ requestID: input.requestID })
        const now = Date.now()
        if (!request || (request.expiresAt !== undefined && request.expiresAt <= now)) {
          log.info("question pause ignored; missing or overdue", input)
          return yield* new NotFoundError({ requestID: input.requestID })
        }
        if (request.expiresAt === undefined) return request
        const active = request.timeoutPause && request.timeoutPause.until > now
        const remaining = active ? request.timeoutPause!.remaining : request.expiresAt - now
        // A renewable lease also resumes safely after renderer crashes or lost blur events.
        const timeoutPause = input.paused ? { until: now + FOCUS_LEASE_MS, remaining } : undefined
        const next: Request = {
          ...request,
          timeoutPause,
          expiresAt: timeoutPause ? timeoutPause.until + remaining : now + remaining,
        }
        if (!RunRequest.refresh({ ...next, id: String(next.id) }, entry?.owner))
          return yield* new NotFoundError({ requestID: input.requestID })
        if (entry) entry.info = next
        else current.recovered.set(next.id, next)
        current.revision++
        log.info("question countdown focus changed", {
          requestID: next.id,
          paused: input.paused,
          remaining,
          expiresAt: next.expiresAt,
        })
        const persisted = yield* persistRequest({ request: next, waitForPart: !!entry })
        yield* bus.publish(Event.Updated, next)
        log.info("question countdown update published", { requestID: next.id, persisted })
        return next
      },
      locked,
      Effect.uninterruptible,
    )

    const decide = Effect.fn("Question.decide")(function* (requestID: QuestionID, answers?: ReadonlyArray<Answer>) {
      const result = yield* RunRequest.decide("question", String(requestID), answers ? { answers } : "reject")
      if (result === "remote") return
      if (result === "stale") return yield* new NotFoundError({ requestID })
      if (result === "local") return yield* settleRequest({ requestID, source: "decision" })
      yield* settleRequest({ requestID, answers, source: answers ? "reply" : "reject" })
    })
    const reply = (input: { requestID: QuestionID; answers: ReadonlyArray<Answer> }) =>
      decide(input.requestID, input.answers)
    const reject = (requestID: QuestionID) => decide(requestID)

    const expireDue = (current: State): Effect.Effect<void> =>
      Effect.gen(function* () {
        const requests = [
          ...Array.from(current.pending.values())
            .filter((item) => item.phase === "active")
            .map((item) => item.info),
          ...current.recovered.values(),
        ]
        for (const request of requests) {
          if (request.expiresAt === undefined || request.expiresAt > Date.now() || current.settling.has(request.id))
            continue
          log.info("question deadline reached", { requestID: request.id, expiresAt: request.expiresAt })
          yield* settleRequest({ requestID: request.id, source: "timeout", request }).pipe(
            Effect.catchTag("Question.NotFoundError", () => Effect.void),
            Effect.catchCause((cause) =>
              Effect.sync(() => log.warn("question timeout settlement failed", { requestID: request.id, cause })),
            ),
          )
        }
      })
    /**
     * Startup / bootstrap path: in-memory pending + recent-session persisted recovery.
     * Frontend calls this on connect to rehydrate docks after app restart.
     */
    const list: () => Effect.Effect<ReadonlyArray<Request>> = Effect.fn("Question.list")(function* () {
      const current = yield* InstanceState.get(state)
      const { pending, settling } = current
      yield* expireDue(current)
      const revision = current.revision
      const entries = Array.from(pending.values())
      const result = entries.filter((item) => item.phase === "active").map((item) => item.info)
      const seen = new Set(entries.map((item) => item.info.id))
      for (const item of yield* RunRequest.foreign("question")) {
        const request = Schema.decodeUnknownSync(Request)(item)
        if (!seen.has(request.id)) result.push(request)
        seen.add(request.id)
      }
      const persisted = yield* persistedAll()
      if (current.revision !== revision) return yield* list()
      for (const item of persisted) {
        if (seen.has(item.request.id) || settling.has(item.request.id)) continue
        seen.add(item.request.id)
        const request = item.request
        const owner = RunOwner.active(request.sessionID)
        if (owner && owner.ownerID !== RunOwner.localID()) continue
        current.recovered.set(request.id, request)
        if (request.expiresAt! <= Date.now()) {
          yield* settleRequest({ requestID: request.id, source: "timeout", request }).pipe(
            Effect.catchTag("Question.NotFoundError", () => Effect.void),
          )
          continue
        }
        result.push(request)
      }
      // A concurrent settlement may invalidate the persisted scan while it is in flight.
      if (current.revision !== revision) return yield* list()
      return result
    })

    const focus: Interface["focus"] = (input) => pause({ requestID: input.requestID, paused: input.focused })

    return Service.of({ ask, reply, reject, pause, focus, list, expireSuperseded })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as Question from "."
