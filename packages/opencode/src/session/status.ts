import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect/instance-state"
import { SessionID } from "./schema"
import * as RunOwner from "./run-owner"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import { Effect, Layer, Context, Schema } from "effect"

const execution = Schema.optional(Schema.Struct({
  revision: NonNegativeInt,
  activeUserMessageID: Schema.optional(Schema.String),
  activeAssistantMessageID: Schema.optional(Schema.String),
  queuedUserMessageIDs: Schema.Array(Schema.String),
}))

export const Info = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("idle"),
    execution,
  }),
  Schema.Struct({
    type: Schema.Literal("retry"),
    execution,
    attempt: NonNegativeInt,
    message: Schema.String,
    action: Schema.optional(
      Schema.Struct({
        reason: Schema.String,
        provider: Schema.String,
        title: Schema.String,
        message: Schema.String,
        label: Schema.String,
        link: Schema.optional(Schema.String),
      }),
    ),
    next: NonNegativeInt,
    stopAfterStep: Schema.optional(Schema.Boolean),
    stopping: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("busy"),
    execution,
    /** Set only while an external agent process is starting for this turn. */
    phase: Schema.optional(Schema.Literals(["starting"])),
    stopAfterStep: Schema.optional(Schema.Boolean),
    stopping: Schema.optional(Schema.Boolean),
  }),
]).annotate({ identifier: "SessionStatus" })
export type Info = Schema.Schema.Type<typeof Info>
export type Execution = Omit<NonNullable<Info["execution"]>, "revision">

// One clock for every instance in this process, including a recreated runner.
let revision = 0
export function snapshot(state: Execution, after = 0) {
  revision = Math.max(revision + 1, Date.now() * 1000, after + 1)
  return { ...state, revision }
}

export const Event = {
  Status: BusEvent.define(
    "session.status",
    Schema.Struct({
      sessionID: SessionID,
      status: Info,
    }),
  ),
  // deprecated
  Idle: BusEvent.define(
    "session.idle",
    Schema.Struct({
      sessionID: SessionID,
    }),
  ),
}

export interface Interface {
  readonly get: (sessionID: SessionID) => Effect.Effect<Info>
  readonly list: () => Effect.Effect<Map<SessionID, Info>>
  readonly listAll: () => Effect.Effect<Array<{ directory: string; sessionID: SessionID; status: Info }>>
  readonly set: (sessionID: SessionID, status: Info, state?: Execution) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionStatus") {}

const globalState = new Map<string, Map<SessionID, Info>>()

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service

    const readState = Effect.fn("SessionStatus.readState")(function* () {
      const directory = yield* InstanceState.directory
      return { directory, data: globalState.get(directory) }
    })

    const ensureState = Effect.fn("SessionStatus.ensureState")(function* () {
      const directory = yield* InstanceState.directory
      let data = globalState.get(directory)
      if (!data) {
        data = new Map<SessionID, Info>()
        globalState.set(directory, data)
      }
      return { directory, data }
    })

    const get = Effect.fn("SessionStatus.get")(function* (sessionID: SessionID) {
      const { data } = yield* readState()
      return data?.get(sessionID) ?? { type: "idle" as const }
    })

    const list = Effect.fn("SessionStatus.list")(function* () {
      const { data } = yield* readState()
      return new Map(data ?? [])
    })

    const listAll = Effect.fn("SessionStatus.listAll")(function* () {
      const items: Array<{ directory: string; sessionID: SessionID; status: Info }> = []
      for (const [directory, data] of globalState) {
        for (const [sessionID, status] of data) {
          if (status.type !== "idle") {
            items.push({ directory, sessionID, status })
          }
        }
      }
      return items
    })

    const set = Effect.fn("SessionStatus.set")(function* (sessionID: SessionID, status: Info, state?: Execution) {
      if (status.type === "idle") {
        const { directory, data } = yield* readState()
        // An untracked session is already idle. Publishing again would emit a
        // ghost `session.idle` (e.g. runner cleanup during idle disposal), so
        // redundant idle transitions are silent no-ops.
        const previous = data?.get(sessionID)
        const wasTracked = data?.delete(sessionID) ?? false
        if (data && data.size === 0) globalState.delete(directory)
        if (!wasTracked) return
        status = { type: "idle", execution: snapshot({ queuedUserMessageIDs: [] }, previous?.execution?.revision) }
        yield* bus.publish(Event.Status, { sessionID, status })
        yield* bus.publish(Event.Idle, { sessionID })
        return
      }
      const { data } = yield* ensureState()
      if (state) {
        status = { ...status, execution: snapshot(state) }
        RunOwner.publishStatus(sessionID, status)
      }
      data.set(sessionID, status)
      // Workers without a message turn still need an ordered SSE transition.
      const event = status.execution ? status : { ...status, execution: snapshot({ queuedUserMessageIDs: [] }) }
      yield* bus.publish(Event.Status, { sessionID, status: event })
    })

    return Service.of({ get, list, listAll, set })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as SessionStatus from "./status"
