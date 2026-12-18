// Legacy sync event system. It should stay unaware of core EventV2 execution;
// the only temporary V2 coupling here is exposing versioned core event schemas
// in effectPayloads() so existing HTTP/SDK schema generation remains stable.
// Remove that registry read when event schemas are generated from core directly.
import { Database } from "@/storage/db"
import * as RunOwner from "@/session/run-owner"
import { Writer } from "@/session/run-scope"
import { eq } from "drizzle-orm"
import { GlobalBus } from "@/bus/global"
import { Bus as ProjectBus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { EventSequenceTable, EventTable } from "./event.sql"
import { EventID } from "./schema"
import { Context, Effect, Layer, Schema as EffectSchema } from "effect"
import type { DeepMutable } from "@opencode-ai/core/schema"
import { EventV2 } from "@opencode-ai/core/event"
import { serviceUse } from "@/effect/service-use"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EffectBridge } from "@/effect/bridge"
import * as DateTime from "effect/DateTime"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "sync" })

// Keep `Event["data"]` mutable because projectors mutate the persisted shape
// when writing to the database. Bus payloads (`Properties`) stay readonly —
// subscribers only read.

export type Definition<
  Type extends string = string,
  Schema extends EffectSchema.Top = EffectSchema.Top,
  BusSchema extends EffectSchema.Top = Schema,
> = {
  type: Type
  version: number
  aggregate: string
  durable?: boolean
  schema: Schema
  // Bus event payload schema. Defaults to `schema` unless `busSchema` was
  // passed at definition time (see `session.updated`, whose projector
  // expands the persisted data to a `{ sessionID, info }` bus payload).
  properties: BusSchema
}

export type Event<Def extends Definition = Definition> = {
  id: string
  seq: number
  aggregateID: string
  data: DeepMutable<EffectSchema.Schema.Type<Def["schema"]>>
}

export type Properties<Def extends Definition = Definition> = EffectSchema.Schema.Type<Def["properties"]>

export type SerializedEvent<Def extends Definition = Definition> = Event<Def> & { type: string }

export class ReplayConflict extends EffectSchema.TaggedErrorClass<ReplayConflict>()("ReplayConflict", {
  aggregateID: EffectSchema.String,
  seq: EffectSchema.Int,
  message: EffectSchema.String,
}) {}

type ProjectorFunc = (db: Database.TxOrDb, data: unknown, event: Event, context: { replay: boolean }) => void
type ConvertEvent = (type: string, data: Event["data"]) => unknown | Promise<unknown>

// `run` queues same-tick events into one immediate transaction instead of
// paying BEGIN IMMEDIATE + COMMIT per state transition. Each event still gets
// its own SAVEPOINT so a failing projector rejects only its own caller —
// identical failure isolation to the old one-transaction-per-event behavior.
type PendingEvent = {
  writer?: RunOwner.Token
  marker?: boolean
  def?: Definition
  agg?: string
  data?: Event["data"]
  publish?: boolean
  pending?: Promise<void>[]
  bridge?: EffectBridge.Shape
  check?: (db: Database.TxOrDb) => void
  settled?: boolean
  resolve: () => void
  reject: (err: unknown) => void
}

export interface Interface {
  readonly run: <Def extends Definition>(
    def: Def,
    data: Event<Def>["data"],
    options?: { publish?: boolean; awaitPublish?: boolean; check?: (db: Database.TxOrDb) => void },
  ) => Effect.Effect<void>
  readonly replay: (
    event: SerializedEvent,
    options?: { publish: boolean; ownerID?: string; verifyPrefix?: boolean; check?: (db: Database.TxOrDb) => void },
  ) => Effect.Effect<void>
  readonly replayAll: (
    events: SerializedEvent[],
    options?: {
      publish: boolean
      ownerID?: string
      verifyPrefix?: boolean
      check?: (db: Database.TxOrDb) => void
      verified?: (db: Database.TxOrDb) => void
    },
  ) => Effect.Effect<string | undefined>
  readonly remove: (aggregateID: string) => Effect.Effect<void>
  readonly claim: (aggregateID: string, ownerID: string) => Effect.Effect<void>
  readonly claimChecked: (
    aggregateID: string,
    ownerID: string,
    guard: (db: Database.TxOrDb) => boolean,
  ) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SyncEvent") {}

export const layer = Layer.effect(Service)(
  Effect.gen(function* () {
    const flags = yield* RuntimeFlags.Service
    const bus = yield* ProjectBus.Service

    const queue: PendingEvent[] = []
    let flushScheduled = false

    function flush() {
      const batch = queue.splice(0, queue.length)
      if (!batch.length) return
      try {
        Database.transaction(
          () => {
            for (const item of batch) {
              if (item.marker) continue
              try {
                Database.savepoint((tx) => {
                  item.check?.(tx)
                  const row = Database.use((db) =>
                    db
                      .select({ seq: EventSequenceTable.seq })
                      .from(EventSequenceTable)
                      .where(eq(EventSequenceTable.aggregate_id, item.agg!))
                      .get(),
                  )
                  const seq = row?.seq != null ? row.seq + 1 : 0
                  const event = { id: EventID.ascending(), seq, aggregateID: item.agg!, data: item.data! }
                  const apply = () =>
                    process(item.def!, event, {
                      bus,
                      bridge: item.bridge!,
                      publish: item.publish!,
                      pending: item.pending,
                      experimentalWorkspaces: flags.experimentalWorkspaces,
                    })
                  if (item.writer) RunOwner.project(item.writer, apply)
                  else apply()
                })
              } catch (err) {
                if (item.def?.aggregate === "sessionID") {
                  log.warn("session event projection rejected", {
                    sessionID: item.agg,
                    type: item.def.type,
                    runID: item.writer?.runID,
                    epoch: item.writer?.epoch,
                    writer: !!item.writer,
                  })
                }
                item.reject(err)
              }
            }
          },
          {
            behavior: "immediate",
            operation: "sync event batch",
          },
        )
        // Resolve only after COMMIT — an item resolved inside the callback
        // would falsely report durability if the outer commit then failed.
        for (const item of batch) item.resolve()
      } catch (err) {
        for (const item of batch) item.reject(err)
      }
    }

    const enqueue = (item: Omit<PendingEvent, "resolve" | "reject" | "settled">) => {
      return new Promise<void>((resolve, reject) => {
        const entry: PendingEvent = {
          ...item,
          settled: false,
          resolve() {
            if (!entry.settled) {
              entry.settled = true
              resolve()
            }
          },
          reject(err) {
            if (!entry.settled) {
              entry.settled = true
              reject(err)
            }
          },
        }
        queue.push(entry)
        if (!flushScheduled) {
          flushScheduled = true
          queueMicrotask(() => {
            flushScheduled = false
            flush()
          })
        }
      })
    }

    // drain() resolves once every event queued so far is committed — readers
    // that must observe pending writes (replay's sequence check, aggregate
    // removal, ownership claims) wait on this before touching the tables.
    const drain = () => (queue.length ? enqueue({ marker: true }) : Promise.resolve())

    const replayOne = (
      tx: Database.TxOrDb,
      event: SerializedEvent,
      options: Parameters<Interface["replay"]>[1],
      bridge: EffectBridge.Shape,
    ) => {
      const def = registry.get(event.type)
      if (!def) {
        throw new Error(`Unknown event type: ${event.type}`)
      }
      event = { ...event, data: decodeData(event.type, event.data) }
      if ((event.data as Record<string, unknown>)[def.aggregate] !== event.aggregateID)
        throw new Error("Event aggregate identity does not match its payload")

      options?.check?.(tx)

      const row = tx
        .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
        .from(EventSequenceTable)
        .where(eq(EventSequenceTable.aggregate_id, event.aggregateID))
        .get()

      const latest = row?.seq ?? -1
      const conflict = () =>
        new ReplayConflict({
          aggregateID: event.aggregateID,
          seq: event.seq,
          message: "Replay history conflicts with the stored journal or its ownership.",
        })
      if (options?.verifyPrefix && row?.ownerID && row.ownerID !== options.ownerID) throw conflict()
      if (event.seq <= latest) {
        if (options?.verifyPrefix) {
          const stored = tx.select().from(EventTable).where(eq(EventTable.id, event.id)).get()
          if (
            !stored ||
            stored.aggregate_id !== event.aggregateID ||
            stored.seq !== event.seq ||
            stored.type !== event.type ||
            comparableData(def, stored.data) !== comparableData(def, event.data)
          ) {
            log.warn("replay prefix conflict", { aggregateID: event.aggregateID, seq: event.seq })
            throw conflict()
          }
        }
        return
      }

      if (row?.ownerID && row.ownerID !== options?.ownerID) {
        return
      }

      const expected = latest + 1
      if (event.seq !== expected) {
        throw new Error(
          `Sequence mismatch for aggregate "${event.aggregateID}": expected ${expected}, got ${event.seq}`,
        )
      }

      const publish = !!options?.publish
      // Bridge captures handler-fiber refs (InstanceRef/WorkspaceRef) and the
      // full Effect context, so the forked publish + GlobalBus emit run with
      // the right state without a per-call attachWith.
      process(def, event, {
        bus,
        bridge,
        publish,
        ownerID: options?.ownerID,
        experimentalWorkspaces: flags.experimentalWorkspaces,
        replay: true,
      })
    }

    const replay: Interface["replay"] = Effect.fn("SyncEvent.replay")(function* (event, options) {
      yield* Effect.promise(() => drain())
      const bridge = yield* EffectBridge.make()
      // Another process can advance the sequence between drain and replay.
      yield* Effect.sync(() =>
        Database.transaction((tx) => replayOne(tx, event, options, bridge), {
          behavior: "immediate",
          operation: "checked sync replay",
        }),
      )
    })

    const replayAll: Interface["replayAll"] = Effect.fn("SyncEvent.replayAll")(function* (events, options) {
      const source = events[0]?.aggregateID
      if (!source) return undefined
      if (events.some((item) => item.aggregateID !== source)) {
        throw new Error("Replay events must belong to the same session")
      }
      const start = events[0].seq
      for (const [i, item] of events.entries()) {
        const seq = start + i
        if (item.seq !== seq) {
          throw new Error(`Replay sequence mismatch at index ${i}: expected ${seq}, got ${item.seq}`)
        }
      }
      yield* Effect.promise(() => drain())
      const bridge = yield* EffectBridge.make()
      // The verified watermark and the complete batch share the write lock:
      // no checkpoint/claim may replace an earlier prefix before certification.
      yield* Effect.sync(() =>
        Database.transaction(
          (tx) => {
            for (const item of events) replayOne(tx, item, options, bridge)
            options?.verified?.(tx)
          },
          { behavior: "immediate", operation: "verified sync import" },
        ),
      )
      return source
    })

    const run: Interface["run"] = Effect.fn("SyncEvent.run")(function* (def, data, options) {
      const agg = (data as Record<string, string>)[def.aggregate]
      // This should never happen: we've enforced it via typescript in
      // the definition
      if (agg == null) {
        throw new Error(`SyncEvent.run: "${def.aggregate}" required but not found: ${JSON.stringify(data)}`)
      }

      if (def.version !== versions.get(def.type)) {
        throw new Error(`SyncEvent.run: running old versions of events is not allowed: ${def.type}`)
      }

      const { publish = true } = options || {}
      const bridge = yield* EffectBridge.make()
      const pending = options?.awaitPublish ? ([] as Promise<void>[]) : undefined

      // Queued into the same-tick batch; resolves once this event is committed
      // inside the shared immediate transaction (per-event SAVEPOINT keeps the
      // old failure semantics). See the flush() comment above.
      const writer = def.aggregate === "sessionID" ? (yield* Writer).tokens.get(agg) : undefined
      yield* Effect.promise(() => enqueue({ def, agg, data, publish, pending, bridge, writer, check: options?.check }))
      if (pending?.length) {
        yield* Effect.promise(() =>
          Promise.allSettled(pending).then((results) => {
            for (const result of results) {
              if (result.status === "fulfilled") continue
              log.error("post-commit publish failed", {
                type: def.type,
                aggregateID: agg,
                cause: result.reason instanceof Error ? result.reason.message : String(result.reason),
              })
            }
          }),
        )
      }
    })

    const remove: Interface["remove"] = Effect.fn("SyncEvent.remove")(function* (aggregateID) {
      yield* Effect.promise(() => drain())
      Database.transaction((tx) => {
        tx.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).run()
        tx.delete(EventTable).where(eq(EventTable.aggregate_id, aggregateID)).run()
      })
    })

    const claim: Interface["claim"] = Effect.fn("SyncEvent.claim")((aggregateID, ownerID) =>
      Effect.promise(() => drain()).pipe(
        Effect.andThen(
          Effect.sync(() =>
            Database.use((db) =>
              db
                .update(EventSequenceTable)
                .set({ owner_id: ownerID, verified_import: null })
                .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                .run(),
            ),
          ),
        ),
      ),
    )

    const claimChecked: Interface["claimChecked"] = Effect.fn("SyncEvent.claimChecked")((aggregateID, ownerID, guard) =>
      Effect.promise(() => drain()).pipe(
        Effect.andThen(() =>
          Effect.sync(() =>
            Database.transaction((db) => {
              if (!guard(db)) return false
              db.update(EventSequenceTable)
                .set({ owner_id: ownerID, verified_import: null })
                .where(eq(EventSequenceTable.aggregate_id, aggregateID))
                .run()
              return true
            }),
          ),
        ),
      ),
    )

    return Service.of({
      run,
      replay,
      replayAll,
      remove,
      claim,
      claimChecked,
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide([ProjectBus.defaultLayer, RuntimeFlags.defaultLayer]))

export const use = serviceUse(Service)

export const registry = new Map<string, Definition>()
let projectors: Map<string, ProjectorFunc> | undefined
const versions = new Map<string, number>()
let frozen = false
let convertEvent: ConvertEvent

export function reset() {
  frozen = false
  projectors = undefined
  convertEvent = (_, data) => data
}

export function init(input: { projectors: Array<[Definition, ProjectorFunc]>; convertEvent?: ConvertEvent }) {
  projectors = new Map(input.projectors.map(([def, func]) => [versionedType(def.type, def.version), func]))
  for (let entry of EventV2.registry.values()) {
    if (!entry.version || !entry.aggregate) continue
    register({
      type: entry.type,
      version: entry.version,
      aggregate: entry.aggregate,
      properties: entry.data,
      schema: entry.data,
    })
  }

  // Install all the latest event defs to the bus. We only ever emit
  // latest versions from code, and keep around old versions for
  // replaying. Replaying does not go through the bus, and it
  // simplifies the bus to only use unversioned latest events
  for (let [type, version] of versions.entries()) {
    let def = registry.get(versionedType(type, version))!
    BusEvent.define(def.type, def.properties)
  }

  // Freeze the system so it clearly errors if events are defined
  // after `init` which would cause bugs
  frozen = true
  convertEvent = input.convertEvent ?? ((_, data) => data)
}

export function versionedType<A extends string>(type: A): A
export function versionedType<A extends string, B extends number>(type: A, version: B): `${A}/${B}`
export function versionedType(type: string, version?: number) {
  return version ? `${type}.${version}` : type
}

export function define<
  Type extends string,
  Agg extends string,
  Schema extends EffectSchema.Top,
  BusSchema extends EffectSchema.Top = Schema,
>(input: {
  type: Type
  version: number
  aggregate: Agg
  schema: Schema
  busSchema?: BusSchema
  durable?: boolean
}): Definition<Type, Schema, BusSchema> {
  if (frozen) {
    throw new Error("Error defining sync event: sync system has been frozen")
  }

  const def = {
    type: input.type,
    version: input.version,
    aggregate: input.aggregate,
    durable: input.durable,
    schema: input.schema,
    properties: (input.busSchema ?? input.schema) as BusSchema,
  }

  register(def)

  return def
}

export function project<Def extends Definition>(
  def: Def,
  func: (db: Database.TxOrDb, data: Event<Def>["data"], event: Event<Def>, context: { replay: boolean }) => void,
): [Definition, ProjectorFunc] {
  return [def, func as ProjectorFunc]
}

function register(def: Definition) {
  versions.set(def.type, Math.max(def.version, versions.get(def.type) || 0))
  registry.set(versionedType(def.type, def.version), def)
}

export function decodeData(type: string, data: unknown): Record<string, unknown> {
  const def = registry.get(type)
  if (!def) throw new Error(`Unknown event type: ${type}`)
  const codec = def.schema as EffectSchema.Codec<unknown>
  const isDecoded: (value: unknown) => boolean = EffectSchema.is(codec)
  if (isDecoded(data)) return data as Record<string, unknown>
  let input = data
  // Prior V2 journal writes used DateTime.toJSON (canonical ISO), bypassing
  // the declared milliseconds codec. Adapt only this known legacy field.
  if (def.type.startsWith("session.next.") && data && typeof data === "object" && "timestamp" in data) {
    if (DateTime.isDateTime(data.timestamp)) input = { ...data, timestamp: DateTime.toEpochMillis(data.timestamp) }
    else if (typeof data.timestamp === "string") {
      const time = Date.parse(data.timestamp)
      if (Number.isFinite(time) && new Date(time).toISOString() === data.timestamp) input = { ...data, timestamp: time }
    }
  }
  return EffectSchema.decodeUnknownSync(codec)(input) as Record<string, unknown>
}

export function encodeData(def: Definition, data: unknown): Record<string, unknown> {
  // Preserve legacy journal representations (including fractional historical
  // timestamps). Only bridged V2 payloads have the DateTime/Class codec mismatch.
  if (!def.type.startsWith("session.next.")) return data as Record<string, unknown>
  // The migration bridge also accepts structurally typed Prompt objects. Decode
  // through the codec to materialize nested Schema.Class values before encoding.
  const value = decodeData(versionedType(def.type, def.version), data)
  return EffectSchema.encodeSync(def.schema as EffectSchema.Codec<unknown>)(value) as Record<string, unknown>
}

function comparableData(def: Definition, data: unknown): string {
  const encoded = encodeData(def, decodeData(versionedType(def.type, def.version), data))
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical)
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => [key, canonical(value)]),
      )
    return value
  }
  return JSON.stringify(canonical(JSON.parse(JSON.stringify(encoded))))
}

function process<Def extends Definition>(
  def: Def,
  event: Event<Def>,
  options: {
    bus: ProjectBus.Interface
    bridge: EffectBridge.Shape
    publish: boolean
    pending?: Promise<void>[]
    ownerID?: string
    experimentalWorkspaces: boolean
    replay?: boolean
  },
) {
  if (projectors == null) {
    throw new Error("No projectors available. Call `SyncEvent.init` to install projectors")
  }

  const projector = projectors.get(versionedType(def.type, def.version))
  if (!projector) {
    if (!def.type.includes("next")) throw new Error(`Projector not found for event: ${def.type}`)
    return
  }

  Database.transaction((tx) => {
    const encoded = encodeData(def, event.data)
    projector(tx, event.data, event, { replay: !!options.replay })

    if (options.experimentalWorkspaces || def.durable) {
      tx.insert(EventSequenceTable)
        .values({
          aggregate_id: event.aggregateID,
          seq: event.seq,
          owner_id: options?.ownerID,
        })
        .onConflictDoUpdate({
          target: EventSequenceTable.aggregate_id,
          set: {
            seq: event.seq,
            ...(!options.replay ? { verified_import: null } : {}),
            ...(options.replay && options.ownerID !== undefined ? { owner_id: options.ownerID } : {}),
          },
        })
        .run()
      tx.insert(EventTable)
        .values({
          id: event.id,
          seq: event.seq,
          aggregate_id: event.aggregateID,
          type: versionedType(def.type, def.version),
          data: encoded,
        })
        .run()
    }

    Database.effect(() => {
      if (!options.publish) return
      const result = convertEvent(def.type, event.data)
      // The bridge was built inside the caller's fiber so it already carries
      // InstanceRef/WorkspaceRef and the full Effect context. Both the bus
      // publish and the GlobalBus emit therefore share the same lookup state.
      const effect = (data: unknown) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const workspace = yield* InstanceState.workspaceID
          GlobalBus.emit("event", {
            directory: instance.directory,
            project: instance.project.id,
            workspace,
            payload: {
              type: "sync",
              syncEvent: {
                type: versionedType(def.type, def.version),
                ...event,
                data: encoded,
              },
            },
          })
          // Workspace relays apply this durable delta before forwarding the
          // metadata notification that prompts clients to read their projection.
          yield* options.bus.publish(def, data as Properties<Def>, {
            id: event.id,
            ...(def.type.startsWith("session.next.") ? { globalProperties: encoded } : {}),
          })
        })
      const publish = (data: unknown) => {
        if (!options.pending) {
          options.bridge.fork(effect(data))
          return
        }
        options.pending.push(options.bridge.promise(effect(data)))
      }
      if (result instanceof Promise) {
        if (options.pending) {
          options.pending.push(result.then((data) => options.bridge.promise(effect(data))))
        } else {
          void result.then(publish)
        }
      } else {
        publish(result)
      }
    })
  })
}

// For projector-owned outbox events. Caller must already hold the transaction;
// projection and its independent durable log are committed (or rolled back) together.
export function appendDurable<Def extends Definition>(db: Database.TxOrDb, def: Def, data: Event<Def>["data"]) {
  if (!def.durable) throw new Error("Transactional append requires a durable definition")
  const aggregateID = (data as Record<string, string>)[def.aggregate]
  const latest = db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).get()
  const event = { id: EventID.ascending(), seq: (latest?.seq ?? -1) + 1, aggregateID, data }
  const encoded = encodeData(def, data)
  const projector = projectors?.get(versionedType(def.type, def.version))
  if (!projector) throw new Error(`Projector not found: ${def.type}`)
  projector(db, data, event, { replay: false })
  db.insert(EventSequenceTable)
    .values({ aggregate_id: aggregateID, seq: event.seq })
    .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq: event.seq } })
    .run()
  db.insert(EventTable)
    .values({
      id: event.id,
      aggregate_id: aggregateID,
      seq: event.seq,
      type: versionedType(def.type, def.version),
      data: encoded,
    })
    .run()
  return { ...event, data: encoded }
}

export function effectPayloads() {
  return [
    ...registry
      .entries()
      .map(([type, def]) =>
        EffectSchema.Struct({
          type: EffectSchema.Literal("sync"),
          name: EffectSchema.Literal(type),
          id: EffectSchema.String,
          seq: EffectSchema.Finite,
          aggregateID: EffectSchema.Literal(def.aggregate),
          data: def.schema,
        }).annotate({ identifier: `SyncEvent.${type}` }),
      )
      .toArray(),
    ...EventV2.registry
      .values()
      .filter(
        (definition) =>
          definition.version !== undefined && !registry.has(versionedType(definition.type, definition.version)),
      )
      .map((definition) =>
        EffectSchema.Struct({
          type: EffectSchema.Literal("sync"),
          name: EffectSchema.Literal(versionedType(definition.type, definition.version!)),
          id: EffectSchema.String,
          seq: EffectSchema.Finite,
          aggregateID: EffectSchema.Literal(definition.aggregate!),
          data: definition.data,
        }).annotate({ identifier: `SyncEvent.${definition.type}` }),
      )
      .toArray(),
  ]
}

export * as SyncEvent from "."
