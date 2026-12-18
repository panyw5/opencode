import { Cause, Context, Effect, FiberMap, Iterable, Layer, Schema, Stream } from "effect"
import { serviceUse } from "@/effect/service-use"
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http"
import { Database } from "@/storage/db"
import { asc } from "drizzle-orm"
import { eq } from "drizzle-orm"
import { inArray } from "drizzle-orm"
import { or, sql } from "drizzle-orm"
import { Project } from "@/project/project"
import { BusEvent } from "@/bus/bus-event"
import { GlobalBus } from "@/bus/global"
import { Auth } from "@/auth"
import { SyncEvent } from "@/sync"
import { EventSequenceTable, EventTable, SyncReplicaTable } from "@/sync/event.sql"
import { SyncScope } from "@/sync/scope"
import { SyncCheckpoint } from "@/sync/checkpoint"
import { SessionForkTable } from "@/session/lineage.sql"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import * as Log from "@opencode-ai/core/util/log"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProjectID } from "@/project/schema"
import { Slug } from "@opencode-ai/core/util/slug"
import { WorkspaceTable } from "./workspace.sql"
import { getAdapter, registeredAdapters } from "./adapters"
import { type Target, type WorkspaceInfo, WorkspaceInfo as WorkspaceInfoSchema } from "./types"
import { WorkspaceID } from "./schema"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionTable } from "@/session/session.sql"
import { SessionID } from "@/session/schema"
import { NotFoundError } from "@/storage/storage"
import { errorData, errorMessage } from "@/util/error"
import { waitEvent } from "./util"
import { WorkspaceRef } from "@/effect/instance-ref"
import { Vcs } from "@/project/vcs"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap"
import { WorkspaceAdapterRuntime } from "./workspace-adapter-runtime"
import { ProjectLocation } from "@/project/location"
import { toLogicalPath } from "@opencode-ai/core/util/path"

export const Info = Schema.Struct({
  ...WorkspaceInfoSchema.fields,
  timeUsed: Schema.Number,
}).annotate({ identifier: "Workspace" })
export type Info = WorkspaceInfo & { timeUsed: number }

export const ConnectionStatus = Schema.Struct({
  workspaceID: WorkspaceID,
  status: Schema.Literals(["connected", "connecting", "disconnected", "error"]),
})
export type ConnectionStatus = Schema.Schema.Type<typeof ConnectionStatus>

export const Event = {
  Ready: BusEvent.define(
    "workspace.ready",
    Schema.Struct({
      name: Schema.String,
    }),
  ),
  Failed: BusEvent.define(
    "workspace.failed",
    Schema.Struct({
      message: Schema.String,
    }),
  ),
  Status: BusEvent.define("workspace.status", ConnectionStatus),
}

function fromRow(row: typeof WorkspaceTable.$inferSelect): Info {
  return {
    id: row.id,
    type: row.type,
    branch: row.branch,
    name: row.name,
    directory: row.directory,
    extra: row.extra,
    projectID: row.project_id,
    timeUsed: row.time_used,
  }
}

const db = <T>(fn: (d: Parameters<typeof Database.use>[0] extends (trx: infer D) => any ? D : never) => T) =>
  Effect.sync(() => Database.use(fn))

const log = Log.create({ service: "workspace-sync" })

const readTransferResponse = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
) {
  let bytes = 0
  let buffer = Buffer.alloc(0)
  yield* response.stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        const end = bytes + chunk.length
        if (end > maxBytes) return Effect.fail(new RangeError(`Workspace response exceeds ${maxBytes} bytes`))
        if (end > buffer.length) {
          const next = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(end, buffer.length * 2, 4096)))
          buffer.copy(next, 0, 0, bytes)
          buffer = next
        }
        buffer.set(chunk, bytes)
        bytes = end
        return Effect.void
      }),
    ),
  )
  return buffer.toString("utf8", 0, bytes)
})

export const CreateInput = Schema.Struct({
  id: Schema.optional(WorkspaceID),
  type: Info.fields.type,
  branch: Info.fields.branch,
  projectID: ProjectID,
  extra: Schema.optional(Info.fields.extra),
})
export type CreateInput = Schema.Schema.Type<typeof CreateInput>

export const SessionWarpInput = Schema.Struct({
  workspaceID: Schema.NullOr(WorkspaceID),
  sessionID: SessionID,
  copyChanges: Schema.optional(Schema.Boolean),
})
export type SessionWarpInput = Schema.Schema.Type<typeof SessionWarpInput>

export class SyncHttpError extends Schema.TaggedErrorClass<SyncHttpError>()("WorkspaceSyncHttpError", {
  message: Schema.String,
  status: Schema.Number,
  body: Schema.optional(Schema.String),
}) {}

export class WorkspaceNotFoundError extends Schema.TaggedErrorClass<WorkspaceNotFoundError>()(
  "WorkspaceNotFoundError",
  {
    message: Schema.String,
    workspaceID: WorkspaceID,
  },
) {}

export class SessionEventsNotFoundError extends Schema.TaggedErrorClass<SessionEventsNotFoundError>()(
  "WorkspaceSessionEventsNotFoundError",
  {
    message: Schema.String,
    sessionID: SessionID,
  },
) {}

export class SessionWarpHttpError extends Schema.TaggedErrorClass<SessionWarpHttpError>()(
  "WorkspaceSessionWarpHttpError",
  {
    message: Schema.String,
    workspaceID: WorkspaceID,
    sessionID: SessionID,
    status: Schema.Number,
    body: Schema.String,
  },
) {}

export class SyncTimeoutError extends Schema.TaggedErrorClass<SyncTimeoutError>()("WorkspaceSyncTimeoutError", {
  message: Schema.String,
  state: Schema.Record(Schema.String, Schema.Number),
}) {}

export class SyncAbortedError extends Schema.TaggedErrorClass<SyncAbortedError>()("WorkspaceSyncAbortedError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect),
}) {}

type CreateError = Auth.AuthError
type SessionWarpError =
  | WorkspaceNotFoundError
  | SessionEventsNotFoundError
  | SessionWarpHttpError
  | Vcs.PatchApplyError
  | HttpClientError.HttpClientError
type WaitForSyncError = SyncTimeoutError | SyncAbortedError
type SyncLoopError = SyncHttpError | HttpClientError.HttpClientError

export interface Interface {
  readonly create: (input: CreateInput) => Effect.Effect<Info, CreateError>
  readonly sessionWarp: (input: SessionWarpInput) => Effect.Effect<void, SessionWarpError>
  readonly list: (project: Project.Info) => Effect.Effect<Info[]>
  readonly syncList: (project: Project.Info) => Effect.Effect<void>
  readonly get: (id: WorkspaceID) => Effect.Effect<Info | undefined>
  readonly remove: (id: WorkspaceID) => Effect.Effect<Info | undefined>
  readonly status: () => Effect.Effect<ConnectionStatus[]>
  readonly isSyncing: (workspaceID: WorkspaceID) => Effect.Effect<boolean>
  readonly waitForSync: (
    workspaceID: WorkspaceID,
    state: Record<string, number>,
    signal?: AbortSignal,
    timeout?: number,
  ) => Effect.Effect<void, WaitForSyncError>
  readonly startWorkspaceSyncing: (projectID: ProjectID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Workspace") {}

export const use = serviceUse(Service)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const session = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const http = yield* HttpClient.HttpClient
    const sync = yield* SyncEvent.Service
    const vcs = yield* Vcs.Service
    const flags = yield* RuntimeFlags.Service
    const fs = yield* AppFileSystem.Service
    const instances = yield* InstanceStore.Service
    const connections = new Map<WorkspaceID, ConnectionStatus>()
    let checkpointGeneration = 0
    const checkpoints = new Map<WorkspaceID, { generation: number }>()
    const checkpointState = (id: WorkspaceID) => {
      const current = checkpoints.get(id)
      if (current) return current
      const state = { generation: 0 }
      checkpoints.set(id, state)
      return state
    }
    const revokeCheckpoint = (space: Info, state: { generation: number }) => {
      const registered = Database.use((db) =>
        db
          .select({ projectID: WorkspaceTable.project_id })
          .from(WorkspaceTable)
          .where(eq(WorkspaceTable.id, space.id))
          .get(),
      )
      if (checkpoints.get(space.id) !== state || registered?.projectID !== space.projectID) {
        log.info("obsolete workspace denial discarded", { workspaceID: space.id })
        return
      }
      // Denial fences every response that started under the previous grant.
      state.generation = ++checkpointGeneration
      SyncCheckpoint.apply(
        { projectID: space.projectID, workspaceID: space.id },
        {
          version: 1,
          projectID: space.projectID,
          workspaceID: space.id,
          manifest: {},
          sessions: [],
          forks: [],
          boundaries: [],
        },
      )
      log.info("workspace checkpoint grant withdrawn", { workspaceID: space.id })
    }
    const syncFibers = yield* FiberMap.make<WorkspaceID, void, SyncLoopError>()

    const setStatus = (id: WorkspaceID, status: ConnectionStatus["status"]) => {
      const prev = connections.get(id)
      if (prev?.status === status) return
      const next = { workspaceID: id, status }
      connections.set(id, next)

      GlobalBus.emit("event", {
        directory: "global",
        workspace: id,
        payload: {
          type: Event.Status.type,
          properties: next,
        },
      })
    }

    const connectSSE = Effect.fn("Workspace.connectSSE")(function* (
      url: URL | string,
      headers: HeadersInit | undefined,
    ) {
      const response = yield* HttpClient.withScope(http).execute(
        HttpClientRequest.get(route(url, "/global/event"), {
          headers: new Headers(headers),
          accept: "text/event-stream",
        }),
      )
      if (response.status < 200 || response.status >= 300) {
        return yield* new SyncHttpError({
          message: `Workspace sync HTTP failure: ${response.status}`,
          status: response.status,
        })
      }
      return response.stream
    })

    const parseSSE = Effect.fn("Workspace.parseSSE")(function* (
      stream: Stream.Stream<Uint8Array, unknown>,
      onEvent: (event: unknown) => Effect.Effect<void>,
    ) {
      yield* stream.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.mapAccum(
          () => ({ data: [] as string[], id: undefined as string | undefined, retry: 1000 }),
          (state, line) => {
            if (line === "") {
              if (!state.data.length) return [state, []]
              return [{ ...state, data: [] }, [{ data: state.data.join("\n"), id: state.id, retry: state.retry }]]
            }

            const index = line.indexOf(":")
            const field = index === -1 ? line : line.slice(0, index)
            const value = index === -1 ? "" : line.slice(index + (line[index + 1] === " " ? 2 : 1))

            if (field === "data") return [{ ...state, data: [...state.data, value] }, []]
            if (field === "id") return [{ ...state, id: value }, []]
            if (field === "retry") {
              const retry = Number.parseInt(value, 10)
              return [Number.isNaN(retry) ? state : { ...state, retry }, []]
            }
            return [state, []]
          },
          {
            onHalt: (state) =>
              state.data.length ? [{ data: state.data.join("\n"), id: state.id, retry: state.retry }] : [],
          },
        ),
        Stream.map((event) => {
          try {
            return JSON.parse(event.data) as unknown
          } catch {
            return {
              type: "sse.message",
              properties: {
                data: event.data,
                id: event.id || undefined,
                retry: event.retry,
              },
            }
          }
        }),
        Stream.runForEach(onEvent),
      )
    })

    const runInWorkspace = <A, E, R, DecodeError>(input: {
      workspaceID?: WorkspaceID
      sessionID: SessionID
      local: () => Effect.Effect<A, E, R>
      remote: (input: {
        workspace: Info
        target: Extract<Target, { type: "remote" }>
      }) => HttpClientRequest.HttpClientRequest
      decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, DecodeError>
    }) =>
      Effect.gen(function* () {
        if (!input.workspaceID) return yield* input.local()

        const workspace = yield* get(input.workspaceID)
        if (!workspace) {
          return yield* new WorkspaceNotFoundError({
            message: `Workspace not found: ${input.workspaceID}`,
            workspaceID: input.workspaceID,
          })
        }

        const target = yield* WorkspaceAdapterRuntime.target(workspace)

        if (target.type === "local") {
          const store = yield* InstanceStore.Service
          return yield* store.provide({ directory: target.directory }, input.local())
        }

        const transferError = (message: string, status: number) => {
          log.warn("workspace patch transfer failed", { workspaceID: workspace.id, status, message })
          return new SessionWarpHttpError({
            message,
            workspaceID: workspace.id,
            sessionID: input.sessionID,
            status,
            body: "",
          })
        }
        return yield* Effect.gen(function* () {
          const response = yield* HttpClient.withScope(http).execute(input.remote({ workspace, target }))
          if (response.status < 200 || response.status >= 300) {
            return yield* transferError(`Workspace patch request failed with HTTP ${response.status}`, response.status)
          }
          return yield* input
            .decode(response)
            .pipe(
              Effect.mapError((error) =>
                transferError(
                  error instanceof RangeError ? error.message : "Could not read workspace patch response",
                  502,
                ),
              ),
            )
        }).pipe(
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: "60 seconds",
            orElse: () => Effect.fail(transferError("Workspace patch request timed out", 504)),
          }),
        )
      })

    const syncHistory = Effect.fn("Workspace.syncHistory")(
      function* (space: Info, url: URL | string, headers: HeadersInit | undefined) {
        const checkpoint = checkpointState(space.id)
        const generation = (checkpoint.generation = ++checkpointGeneration)
        const syncScope = { projectID: space.projectID, workspaceID: space.id }
        const state = SyncCheckpoint.known(space.id)

        log.info("syncing workspace history", {
          workspaceID: space.id,
          aggregates: Object.keys(state).length,
          known: Object.keys(state).length,
        })

        const endpoint = route(url, "/sync/checkpoint")
        endpoint.searchParams.set("workspace", space.id)
        const response = yield* HttpClient.withScope(http).execute(
          HttpClientRequest.post(endpoint, {
            headers: new Headers(headers),
            body: HttpBody.jsonUnsafe(state),
          }),
        )

        if (response.status < 200 || response.status >= 300) {
          if (response.status === 401 || response.status === 403) {
            revokeCheckpoint(space, checkpoint)
            return yield* new SyncHttpError({
              message: `Workspace authorization denied: HTTP ${response.status}`,
              status: response.status,
              body: "Workspace authorization denied.",
            })
          }
          const body = yield* response.text
          return yield* new SyncHttpError({
            message: `Workspace history HTTP failure: ${response.status} ${body}`,
            status: response.status,
            body,
          })
        }

        const packet = yield* response.json

        const registered = yield* db((db) =>
          db
            .select({ projectID: WorkspaceTable.project_id })
            .from(WorkspaceTable)
            .where(eq(WorkspaceTable.id, space.id))
            .get(),
        )
        if (
          checkpoints.get(space.id) !== checkpoint ||
          checkpoint.generation !== generation ||
          registered?.projectID !== space.projectID
        ) {
          log.info("superseded workspace checkpoint discarded", { workspaceID: space.id, generation })
          return yield* new SyncHttpError({
            message: "Workspace checkpoint was superseded",
            status: 409,
            body: "Retry the current workspace grant.",
          })
        }

        yield* Effect.try({
          try: () => SyncCheckpoint.apply(syncScope, packet),
          catch: () =>
            new SyncHttpError({
              message: "The workspace returned an invalid checkpoint",
              status: 502,
              body: "Checkpoint validation failed; no projection was changed.",
            }),
        })
      },
      Effect.scoped,
      Effect.timeout("10 seconds"),
    )

    const syncWorkspaceLoop = Effect.fn("Workspace.syncWorkspaceLoop")(function* (space: Info) {
      const target = yield* WorkspaceAdapterRuntime.target(space)

      if (target.type === "local") return

      let attempt = 0

      const connect = Effect.fnUntraced(function* () {
        const checkpoint = checkpointState(space.id)
        log.info("connecting to global sync", { workspace: space.name })
        setStatus(space.id, "connecting")

        const stream = yield* connectSSE(target.url, target.headers).pipe(
          Effect.tap(() => syncHistory(space, target.url, target.headers)),
          Effect.catch((err) =>
            Effect.sync(() => {
              if (err instanceof SyncHttpError && (err.status === 401 || err.status === 403))
                revokeCheckpoint(space, checkpoint)
              setStatus(space.id, "error")
              log.info("failed to connect to global sync", {
                workspace: space.name,
                err,
              })
              return null
            }),
          ),
        )

        if (stream) {
          attempt = 0

          log.info("global sync connected", { workspace: space.name })
          setStatus(space.id, "connected")

          // The peer emits a heartbeat every ten seconds. Half-open bodies must
          // not keep a dead connection marked connected indefinitely.
          const watched = stream.pipe(
            Stream.timeoutOrElse({
              duration: "25 seconds",
              orElse: () =>
                Stream.fail(new SyncHttpError({ message: "Workspace event heartbeat timed out.", status: 408 })),
            }),
          )
          yield* parseSSE(watched, (evt) =>
            Effect.gen(function* () {
              if (!evt || typeof evt !== "object" || !("payload" in evt)) return
              const payload = evt.payload as {
                type?: string
                properties?: unknown
                syncEvent?: SyncEvent.SerializedEvent
              }
              // Heartbeats reconcile even when a scope-exit event is filtered.
              // The manifest also fences buffered old creations after revocation.
              if (payload.type === "server.heartbeat") {
                yield* syncHistory(space, target.url, target.headers).pipe(
                  Effect.catchCause((cause) =>
                    Effect.sync(() =>
                      log.warn("workspace checkpoint failed", {
                        workspaceID: space.id,
                        reason: errorMessage(Cause.squash(cause)).slice(0, 512),
                      }),
                    ),
                  ),
                )
                return
              }
              if (!SyncScope.allowsEvent({ projectID: space.projectID, workspaceID: space.id }, evt)) {
                log.debug("workspace event outside authorized scope", { workspaceID: space.id, type: payload.type })
                return
              }
              if (payload.syncEvent && SyncCheckpoint.isExcluded(space.id, payload.syncEvent.aggregateID)) {
                log.debug("old workspace delta excluded after handoff", {
                  workspaceID: space.id,
                  aggregateID: payload.syncEvent.aggregateID,
                })
                return
              }

              if (
                payload.type === "sync" &&
                payload.syncEvent &&
                (!SyncCheckpoint.contains(space.id, payload.syncEvent.aggregateID) ||
                  payload.syncEvent.aggregateID.startsWith("fork_"))
              ) {
                yield* syncHistory(space, target.url, target.headers).pipe(
                  Effect.catchCause((cause) =>
                    Effect.sync(() =>
                      log.warn("workspace checkpoint failed", {
                        workspaceID: space.id,
                        reason: errorMessage(Cause.squash(cause)).slice(0, 512),
                      }),
                    ),
                  ),
                )
                return
              }

              if (payload.type === "sync" && payload.syncEvent) {
                const remoteEvent = payload.syncEvent
                const failed = yield* Effect.sync(() =>
                  SyncScope.authorizeReplay({ projectID: space.projectID, workspaceID: space.id }, [remoteEvent]),
                ).pipe(
                  Effect.andThen(() => sync.replay(remoteEvent, { publish: false, ownerID: space.id })),
                  Effect.as(false),
                  Effect.catchCause((error) =>
                    Effect.sync(() => {
                      log.info("failed to replay global event", {
                        workspaceID: space.id,
                        aggregateID: remoteEvent.aggregateID,
                        type: remoteEvent.type,
                        reason: errorMessage(Cause.squash(error)).slice(0, 512),
                      })
                      return true
                    }),
                  ),
                )
                if (failed) {
                  // A gap may be a missed or out-of-order event, not lost data.
                  // Reconcile grouped durable logs before accepting more deltas.
                  yield* syncHistory(space, target.url, target.headers).pipe(
                    Effect.catchCause((error) =>
                      Effect.sync(() => {
                        log.warn("workspace gap reconciliation failed", {
                          workspaceID: space.id,
                          reason: errorMessage(Cause.squash(error)).slice(0, 512),
                        })
                      }),
                    ),
                  )
                  return
                }
              }

              if (payload.type !== "sync" && !SyncCheckpoint.admitsMetadata(space.id, payload)) {
                log.debug("workspace metadata outside current manifest", {
                  workspaceID: space.id,
                  type: payload.type,
                })
                return
              }

              try {
                const event = evt as { directory?: string; project?: string; payload: unknown }
                GlobalBus.emit("event", {
                  directory: event.directory,
                  project: event.project,
                  workspace: space.id,
                  payload: event.payload,
                })
              } catch (error) {
                log.info("failed to replay global event", {
                  workspaceID: space.id,
                  error,
                })
              }
            }),
          )

          log.info("disconnected from global sync: " + space.id)
          setStatus(space.id, "disconnected")
        }
      })

      while (true) {
        yield* connect().pipe(
          Effect.scoped,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.sync(() => {
                  setStatus(space.id, "error")
                  log.warn("workspace event transport failed; reconnecting", {
                    workspaceID: space.id,
                    reason: errorMessage(Cause.squash(cause)).slice(0, 512),
                  })
                }),
          ),
        )
        // Back off reconnect attempts up to 2 minutes while the workspace
        // stays unavailable.
        yield* Effect.sleep(`${Math.min(120_000, 1_000 * 2 ** attempt)} millis`)
        attempt += 1
      }
    })

    const startSync = Effect.fn("Workspace.startSync")(function* (space: Info) {
      if (!flags.experimentalWorkspaces) return

      const target = yield* WorkspaceAdapterRuntime.target(space).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            setStatus(space.id, "error")
            log.warn("workspace target failed", {
              workspaceID: space.id,
              error: errorData(error),
            })
            return null
          }),
        ),
      )
      if (!target) return

      if (target.type === "local") {
        setStatus(space.id, (yield* fs.existsSafe(target.directory)) ? "connected" : "error")
        return
      }

      const exists = yield* FiberMap.has(syncFibers, space.id)
      if (exists && connections.get(space.id)?.status !== "error") return

      setStatus(space.id, "disconnected")

      yield* FiberMap.run(
        syncFibers,
        space.id,
        // TODO: look into `tapError` to set the status but still
        // allow the fiber to fail and automatically get removed
        syncWorkspaceLoop(space).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              setStatus(space.id, "error")
              log.warn("workspace listener failed", {
                workspaceID: space.id,
                error,
              })
            }),
          ),
        ),
      )
    })

    const stopSync = Effect.fn("Workspace.stopSync")(function* (id: WorkspaceID) {
      checkpoints.delete(id)
      yield* FiberMap.remove(syncFibers, id)
      connections.delete(id)
    })

    const create = Effect.fn("Workspace.create")(function* (input: CreateInput) {
      const id = WorkspaceID.ascending(input.id)
      const adapter = getAdapter(input.projectID, input.type)
      const config = yield* WorkspaceAdapterRuntime.configure(adapter, {
        ...input,
        id,
        name: Slug.create(),
        directory: null,
        extra: input.extra ?? null,
      })

      const info: Info = {
        id,
        type: config.type,
        branch: config.branch ?? null,
        name: config.name ?? null,
        directory: config.directory ?? null,
        extra: config.extra ?? null,
        projectID: input.projectID,
        timeUsed: Date.now(),
      }

      yield* db((db) => {
        db.insert(WorkspaceTable)
          .values({
            id: info.id,
            type: info.type,
            branch: info.branch,
            name: info.name,
            directory: info.directory,
            extra: info.extra,
            project_id: info.projectID,
            time_used: info.timeUsed,
          })
          .run()
      })

      const env = {
        OPENCODE_AUTH_CONTENT: JSON.stringify(yield* auth.all()),
        OPENCODE_WORKSPACE_ID: config.id,
        OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
        OTEL_EXPORTER_OTLP_HEADERS: process.env.OTEL_EXPORTER_OTLP_HEADERS,
        OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
        OTEL_RESOURCE_ATTRIBUTES: process.env.OTEL_RESOURCE_ATTRIBUTES,
      }

      yield* WorkspaceAdapterRuntime.create(adapter, config, env)
      const target = yield* WorkspaceAdapterRuntime.target(info)
      if (target.type === "local") {
        const available = yield* fs.isDir(target.directory).pipe(Effect.catch(() => Effect.succeed(false)))
        const instance = available
          ? yield* LocationLifecycle.load({ directory: target.directory, purpose: "http-request" }).pipe(
              Effect.provideService(InstanceStore.Service, instances),
              Effect.catchCause((cause) =>
                Effect.sync(() => {
                  log.warn("workspace location resolution failed", {
                    workspaceID: info.id,
                    directory: target.directory,
                    cause,
                  })
                }),
              ),
            )
          : undefined
        if (!available) {
          log.info("workspace location resolution deferred", {
            workspaceID: info.id,
            directory: target.directory,
            reason: "directory-unavailable",
          })
        }
        if (instance && instance.project.id === info.projectID) {
          yield* db((database) =>
            database
              .update(WorkspaceTable)
              .set({ location_id: instance.location.id })
              .where(eq(WorkspaceTable.id, info.id))
              .run(),
          )
        }
      }
      yield* Effect.all(
        [
          waitEvent({
            timeout: TIMEOUT,
            fn(event) {
              if (event.workspace === info.id && event.payload.type === Event.Status.type) {
                const { status } = event.payload.properties
                return status === "error" || status === "connected"
              }
              return false
            },
          }),
          startSync(info),
        ],
        { concurrency: 2, discard: true },
      )

      return info
    })

    const incidentLineage = (db: Database.TxOrDb, sessionID: SessionID, ownerID?: WorkspaceID) =>
      db
        .select({ id: SessionForkTable.id })
        .from(SessionForkTable)
        .where(or(eq(SessionForkTable.source_session_id, sessionID), eq(SessionForkTable.target_session_id, sessionID)))
        .limit(1)
        .get() ??
      db.get<{ id: string }>(
        sql`SELECT json_extract(b.value, '$.id') AS id FROM ${SyncReplicaTable}, json_each(${SyncReplicaTable.boundaries}) b WHERE ${ownerID ? sql`${SyncReplicaTable.owner_id} = ${ownerID}` : sql`1`} AND (json_extract(b.value, '$.source') = ${sessionID} OR json_extract(b.value, '$.target') = ${sessionID}) LIMIT 1`,
      )

    const sessionWarp = Effect.fn("Workspace.sessionWarp")(function* (input: SessionWarpInput) {
      return yield* Effect.gen(function* () {
        log.info("session warp requested", {
          workspaceID: input.workspaceID,
          sessionID: input.sessionID,
        })

        const current = yield* db((db) =>
          db
            .select({
              workspaceID: SessionTable.workspace_id,
              metadata: SessionTable.metadata,
              projectID: SessionTable.project_id,
            })
            .from(SessionTable)
            .where(eq(SessionTable.id, input.sessionID))
            .get(),
        )

        // Local transfers persist the projection, not a replayable remote history.
        if (input.workspaceID && current?.metadata?.localTransfer === true) {
          return yield* new SessionWarpHttpError({
            message: "A locally transferred session cannot be moved into a workspace.",
            sessionID: input.sessionID,
            workspaceID: input.workspaceID,
            status: 409,
            body: "Local transfer history is not replayable.",
          })
        }

        if (input.workspaceID) {
          const destination = yield* get(input.workspaceID)
          const peer = destination && (yield* WorkspaceAdapterRuntime.target(destination))
          if (destination && peer?.type === "remote") {
            const fork = yield* db((db) => incidentLineage(db, input.sessionID))
            if (fork)
              return yield* new SessionWarpHttpError({
                message:
                  "Cross-server warp of a session with fork lineage is not supported; local transfer remains available.",
                sessionID: input.sessionID,
                workspaceID: input.workspaceID,
                status: 409,
                body: "Cross-server lineage transfer is not supported.",
              })
            // Negotiate before claiming the source or applying any file changes.
            const accepted = yield* Effect.gen(function* () {
              if (current?.projectID !== destination.projectID) return false
              const response = yield* HttpClient.withScope(http).execute(
                HttpClientRequest.get(route(peer.url, "/sync/capabilities"), {
                  headers: new Headers(peer.headers),
                }),
              )
              if (response.status !== 200) return false
              const body = yield* response.json
              return Schema.is(
                Schema.Struct({
                  version: Schema.Literal(1),
                  projectID: Schema.Literal(destination.projectID),
                  workspaceID: Schema.Literal(destination.id),
                  workspaceImport: Schema.Literal("verified-prefix-v1"),
                  workspaceHandoff: Schema.Literal("checked-head-v1"),
                }),
              )(body)
            }).pipe(
              Effect.scoped,
              Effect.timeout("10 seconds"),
              Effect.catchCause(() => Effect.succeed(false)),
            )
            if (!accepted)
              return yield* new SessionWarpHttpError({
                message: "Destination does not confirm verified workspace import in the requested scope.",
                sessionID: input.sessionID,
                workspaceID: destination.id,
                status: 409,
                body: "Verified-prefix import capability and matching project/workspace are required.",
              })
          }
        }

        if (current?.workspaceID) {
          const previous = yield* get(current.workspaceID)
          if (previous) {
            const target = yield* WorkspaceAdapterRuntime.target(previous)

            if (target.type === "remote") {
              const lineage = yield* db((db) => incidentLineage(db, input.sessionID, previous.id))
              if (lineage) {
                log.info("remote lineage warp refused before claim", { sessionID: input.sessionID, forkID: lineage.id })
                return yield* new SessionWarpHttpError({
                  message:
                    "Moving a remote session with fork lineage is not supported; its private execution material stays with its owner.",
                  sessionID: input.sessionID,
                  workspaceID: input.workspaceID ?? previous.id,
                  status: 409,
                  body: "Cross-server lineage transfer is not supported.",
                })
              }
              yield* syncHistory(previous, target.url, target.headers).pipe(
                Effect.catchCause(
                  (cause) =>
                    new SessionWarpHttpError({
                      message: "Final authoritative checkpoint is required before handoff.",
                      workspaceID: input.workspaceID ?? previous.id,
                      sessionID: input.sessionID,
                      status: 409,
                      body: errorMessage(Cause.squash(cause)),
                    }),
                ),
              )
              const fence = checkpointState(previous.id)
              const generation = fence.generation
              let reason = "Source ownership or checkpoint changed during handoff."
              const claimed = yield* sync.claimChecked(
                input.sessionID,
                input.workspaceID ?? previous.projectID,
                (tx) => {
                  if (checkpointState(previous.id) !== fence || fence.generation !== generation) return false
                  const row = tx.select().from(SessionTable).where(eq(SessionTable.id, input.sessionID)).get()
                  const sequence = tx
                    .select()
                    .from(EventSequenceTable)
                    .where(eq(EventSequenceTable.aggregate_id, input.sessionID))
                    .get()
                  const nextOwner = input.workspaceID ?? previous.projectID
                  const resuming =
                    SyncCheckpoint.isExcluded(previous.id, input.sessionID) && sequence?.owner_id === nextOwner
                  if (row?.workspace_id !== previous.id || (sequence?.owner_id !== previous.id && !resuming))
                    return false
                  const found = incidentLineage(tx, input.sessionID, previous.id)
                  if (found) {
                    reason = "Cross-server lineage transfer is not supported."
                    log.info("newly reconciled lineage refused before claim", {
                      sessionID: input.sessionID,
                      forkID: found.id,
                    })
                    return false
                  }
                  return SyncCheckpoint.handoff(tx, previous.id, input.sessionID)
                },
              )
              if (!claimed)
                return yield* new SessionWarpHttpError({
                  message: reason,
                  workspaceID: input.workspaceID ?? previous.id,
                  sessionID: input.sessionID,
                  status: 409,
                  body: reason,
                })
            } else {
              yield* prompt.cancel(input.sessionID)
              yield* sync.claim(input.sessionID, input.workspaceID ?? previous.projectID)
            }
          }
        }

        const sourceID = current?.workspaceID
        const sourcePatch =
          input.copyChanges && sourceID
            ? yield* runInWorkspace({
                workspaceID: sourceID,
                sessionID: input.sessionID,
                local: () =>
                  vcs.diffRaw().pipe(
                    Effect.catchDefect((cause) =>
                      Effect.fail(
                        new SessionWarpHttpError({
                          message: cause instanceof Error ? cause.message : "Could not generate workspace patch",
                          workspaceID: sourceID,
                          sessionID: input.sessionID,
                          status: 500,
                          body: "",
                        }),
                      ),
                    ),
                  ),
                remote: ({ target }) =>
                  HttpClientRequest.get(route(target.url, "/vcs/diff/raw"), {
                    headers: new Headers(target.headers),
                  }),
                decode: (response) => readTransferResponse(response, Vcs.MAX_RAW_DIFF_BYTES),
              }).pipe(Effect.provide(InstanceStore.defaultLayer.pipe(Layer.provide(InstanceBootstrap.defaultLayer))))
            : ""

        if (sourcePatch) {
          // Attempt to apply the file changes to the new workspace.
          // We intentionally do first so if it fails we don't warp
          // the session.
          yield* runInWorkspace({
            workspaceID: input.workspaceID ?? undefined,
            sessionID: input.sessionID,
            local: () => vcs.apply({ patch: sourcePatch }),
            remote: ({ target }) =>
              HttpClientRequest.post(route(target.url, "/vcs/apply"), {
                headers: new Headers(target.headers),
                body: HttpBody.jsonUnsafe({ patch: sourcePatch }),
              }),
            decode: (response) =>
              readTransferResponse(response, 64 * 1024).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Vcs.ApplyResult))),
                Effect.filterOrFail(
                  (result) => result.applied,
                  () => new Error("Destination workspace rejected the patch"),
                ),
              ),
          }).pipe(Effect.provide(InstanceStore.defaultLayer.pipe(Layer.provide(InstanceBootstrap.defaultLayer))))
        }

        if (input.workspaceID === null) {
          yield* sync.run(Session.Event.Updated, {
            sessionID: input.sessionID,
            info: {
              workspaceID: null,
            },
          })

          log.info("session warp complete", {
            workspaceID: input.workspaceID,
            sessionID: input.sessionID,
            target: "local",
          })
          return
        }

        const workspaceID = input.workspaceID
        const space = yield* get(workspaceID)
        if (!space)
          return yield* new WorkspaceNotFoundError({
            message: `Workspace not found: ${workspaceID}`,
            workspaceID,
          })

        const target = yield* WorkspaceAdapterRuntime.target(space)

        if (target.type === "local") {
          yield* sync.run(Session.Event.Updated, {
            sessionID: input.sessionID,
            info: {
              workspaceID: input.workspaceID,
            },
          })

          log.info("session warp complete", {
            workspaceID: input.workspaceID,
            sessionID: input.sessionID,
            target: target.directory,
          })
          return
        }

        const rows = yield* db((db) =>
          db
            .select({
              id: EventTable.id,
              aggregateID: EventTable.aggregate_id,
              seq: EventTable.seq,
              type: EventTable.type,
              data: EventTable.data,
            })
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, input.sessionID))
            .orderBy(asc(EventTable.seq))
            .all(),
        )
        if (rows.length === 0)
          return yield* new SessionEventsNotFoundError({
            message: `No events found for session: ${input.sessionID}`,
            sessionID: input.sessionID,
          })

        const batches = Iterable.chunksOf(rows, 10)
        const total = Iterable.size(batches)

        log.info("session warp prepared", {
          workspaceID: input.workspaceID,
          sessionID: input.sessionID,
          target: String(route(target.url, "/sync/replay")),
          events: rows.length,
          batches: total,
          first: rows[0]?.seq,
          last: rows.at(-1)?.seq,
        })

        yield* Effect.forEach(
          batches,
          (events, i) =>
            Effect.gen(function* () {
              const response = yield* http.execute(
                HttpClientRequest.post(route(target.url, "/sync/replay"), {
                  headers: new Headers(target.headers),
                  body: HttpBody.jsonUnsafe({
                    directory: space.directory ?? "",
                    events,
                    workspaceImport: true,
                    expectedWorkspace: space.id,
                  }),
                }),
              )

              if (response.status < 200 || response.status >= 300) {
                const body = yield* response.text
                log.error("session warp batch failed", {
                  workspaceID: input.workspaceID,
                  sessionID: input.sessionID,
                  step: i + 1,
                  total,
                  status: response.status,
                  body,
                })
                return yield* new SessionWarpHttpError({
                  message: `Failed to warp session ${input.sessionID} into workspace ${workspaceID}: HTTP ${response.status} ${body}`,
                  workspaceID,
                  sessionID: input.sessionID,
                  status: response.status,
                  body,
                })
              }

              const acknowledgement = yield* response.json
              if (
                !Schema.is(
                  Schema.Struct({
                    sessionID: Schema.Literal(input.sessionID),
                    verified: Schema.Literal(true),
                    workspaceID: Schema.Literal(space.id),
                    head: Schema.Struct({
                      seq: Schema.Literal(events.at(-1)!.seq),
                      id: Schema.Literal(events.at(-1)!.id!),
                    }),
                  }),
                )(acknowledgement)
              )
                return yield* new SessionWarpHttpError({
                  message: "Destination did not verify the imported history.",
                  workspaceID,
                  sessionID: input.sessionID,
                  status: 409,
                  body: "Missing scoped verified import acknowledgement.",
                })

              log.info("session warp batch posted", {
                workspaceID: input.workspaceID,
                sessionID: input.sessionID,
                step: i + 1,
                total,
                status: response.status,
              })
            }),
          { discard: true },
        )

        const response = yield* http.execute(
          HttpClientRequest.post(route(target.url, "/sync/steal"), {
            headers: new Headers(target.headers),
            body: HttpBody.jsonUnsafe({
              sessionID: input.sessionID,
              expectedWorkspace: space.id,
              head: { seq: rows.at(-1)!.seq, id: rows.at(-1)!.id },
            }),
          }),
        )
        if (response.status < 200 || response.status >= 300) {
          const body = yield* response.text
          log.error("session warp steal failed", {
            workspaceID: input.workspaceID,
            sessionID: input.sessionID,
            status: response.status,
            body,
          })
          return yield* new SessionWarpHttpError({
            message: `Failed to steal session ${input.sessionID} into workspace ${workspaceID}: HTTP ${response.status} ${body}`,
            workspaceID,
            sessionID: input.sessionID,
            status: response.status,
            body,
          })
        }

        const acknowledgement = yield* response.json
        if (
          !Schema.is(
            Schema.Struct({ sessionID: Schema.Literal(input.sessionID), workspaceID: Schema.Literal(space.id) }),
          )(acknowledgement)
        )
          return yield* new SessionWarpHttpError({
            message: "Destination did not confirm workspace ownership.",
            workspaceID,
            sessionID: input.sessionID,
            status: 409,
            body: "Missing scoped ownership acknowledgement.",
          })

        yield* sync.claim(input.sessionID, workspaceID)
        yield* sync.run(Session.Event.Updated, { sessionID: input.sessionID, info: { workspaceID } })
        SyncCheckpoint.resume(workspaceID, input.sessionID)

        log.info("session warp complete", {
          workspaceID: input.workspaceID,
          sessionID: input.sessionID,
          batches: total,
        })
      }).pipe(
        Effect.tapError((err) =>
          Effect.sync(() =>
            log.error("session warp failed", {
              workspaceID: input.workspaceID,
              sessionID: input.sessionID,
              error: errorData(err),
            }),
          ),
        ),
      )
    })

    const list = Effect.fn("Workspace.list")(function* (project: Project.Info) {
      return yield* db((db) =>
        db
          .select()
          .from(WorkspaceTable)
          .where(eq(WorkspaceTable.project_id, project.id))
          .all()
          .map(fromRow)
          .sort((a, b) => a.id.localeCompare(b.id)),
      )
    })

    const syncList = Effect.fn("Workspace.syncList")(function* (project: Project.Info) {
      const names = new Set((yield* list(project)).map((workspace) => workspace.name))
      const discovered = yield* Effect.forEach(
        registeredAdapters(project.id),
        ([type, adapter]) =>
          WorkspaceAdapterRuntime.list(adapter).pipe(
            Effect.catchCause((error) =>
              Effect.sync(() => {
                log.warn("workspace adapter list failed", { type, error })
                return []
              }),
            ),
          ),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((items) => items.flat()))

      yield* Effect.forEach(
        discovered,
        (item) =>
          Effect.gen(function* () {
            if (names.has(item.name)) return
            names.add(item.name)

            const info: Info = {
              id: WorkspaceID.ascending(),
              type: item.type,
              branch: item.branch,
              name: item.name,
              directory: item.directory,
              extra: item.extra,
              projectID: item.projectID,
              timeUsed: Date.now(),
            }
            const directory = info.directory
            const location = directory
              ? yield* Effect.sync(() => ProjectLocation.getByDirectory(AppFileSystem.resolve(directory)))
              : undefined

            yield* db((db) => {
              db.insert(WorkspaceTable)
                .values({
                  id: info.id,
                  type: info.type,
                  branch: info.branch,
                  name: info.name,
                  directory: info.directory,
                  extra: info.extra,
                  project_id: info.projectID,
                  location_id: location?.projectID === info.projectID ? location.id : undefined,
                  time_used: info.timeUsed,
                })
                .run()
            })

            yield* startSync(info)
          }),
        { concurrency: 1 },
      )
    })

    const get = Effect.fn("Workspace.get")(function* (id: WorkspaceID) {
      const row = yield* db((db) => db.select().from(WorkspaceTable).where(eq(WorkspaceTable.id, id)).get())
      if (!row) return
      return fromRow(row)
    })

    const remove = Effect.fn("Workspace.remove")(function* (id: WorkspaceID) {
      const sessions = yield* db((db) =>
        db
          .select({ id: SessionTable.id, parentID: SessionTable.parent_id })
          .from(SessionTable)
          .where(eq(SessionTable.workspace_id, id))
          .all(),
      )
      const sessionIDs = new Set(sessions.map((sessionInfo) => sessionInfo.id))
      yield* Effect.forEach(
        sessions.filter((sessionInfo) => !sessionInfo.parentID || !sessionIDs.has(sessionInfo.parentID)),
        (sessionInfo) =>
          session.remove(sessionInfo.id).pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.void)),
        { discard: true },
      )

      const row = yield* db((db) => db.select().from(WorkspaceTable).where(eq(WorkspaceTable.id, id)).get())
      if (!row) return

      yield* stopSync(id)

      const info = fromRow(row)
      yield* Effect.catchCause(
        Effect.gen(function* () {
          yield* WorkspaceAdapterRuntime.remove(info)
        }),
        () =>
          Effect.sync(() => {
            log.error("adapter not available when removing workspace", { type: row.type })
          }),
      )

      yield* db((db) => db.delete(WorkspaceTable).where(eq(WorkspaceTable.id, id)).run())
      return info
    })

    const status = Effect.fn("Workspace.status")(function* () {
      return [...connections.values()]
    })

    const isSyncing = Effect.fn("Workspace.isSyncing")(function* (workspaceID: WorkspaceID) {
      const exists = yield* FiberMap.has(syncFibers, workspaceID)
      return exists && connections.get(workspaceID)?.status !== "error"
    })

    const waitForSync = Effect.fn("Workspace.waitForSync")(function* (
      workspaceID: WorkspaceID,
      state: Record<string, number>,
      signal?: AbortSignal,
      timeout = TIMEOUT,
    ) {
      if (synced(state)) return

      yield* Effect.catch(
        waitEvent({
          timeout,
          signal,
          fn(event) {
            if (event.workspace !== workspaceID && event.payload.type !== "sync") {
              return false
            }
            return synced(state)
          },
        }),
        (): Effect.Effect<never, WaitForSyncError> =>
          signal?.aborted
            ? Effect.fail(
                new SyncAbortedError({
                  message: signal.reason instanceof Error ? signal.reason.message : "Request aborted",
                  cause: signal.reason,
                }),
              )
            : Effect.fail(
                new SyncTimeoutError({
                  message: `Timed out waiting for sync fence: ${JSON.stringify(state)}`,
                  state,
                }),
              ),
      )
    })

    const startWorkspaceSyncing = Effect.fn("Workspace.startWorkspaceSyncing")(function* (projectID: ProjectID) {
      const rows = yield* db((db) =>
        db
          .selectDistinct({ workspace: WorkspaceTable })
          .from(WorkspaceTable)
          .where(eq(WorkspaceTable.project_id, projectID))
          .all(),
      )

      for (const { workspace } of rows) {
        yield* startSync(fromRow(workspace)).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              setStatus(workspace.id, "error")
              log.warn("workspace sync failed to start", {
                workspaceID: workspace.id,
                error,
              })
            }),
          ),
          Effect.forkDetach,
        )
      }
    })

    return Service.of({
      create,
      sessionWarp,
      list,
      syncList,
      get,
      remove,
      status,
      isSyncing,
      waitForSync,
      startWorkspaceSyncing,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Auth.defaultLayer),
  Layer.provide(Session.defaultLayer),
  Layer.provide(SyncEvent.defaultLayer),
  Layer.provide(SessionPrompt.defaultLayer),
  Layer.provide(Project.defaultLayer),
  Layer.provide(Vcs.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(RuntimeFlags.defaultLayer),
)

const TIMEOUT = 5000

type HistoryEvent = {
  id: string
  aggregate_id: string
  seq: number
  type: string
  data: Record<string, unknown>
}

function synced(state: Record<string, number>) {
  const ids = Object.keys(state)
  if (ids.length === 0) return true

  const done = Object.fromEntries(
    Database.use((db) =>
      db
        .select({
          id: EventSequenceTable.aggregate_id,
          seq: EventSequenceTable.seq,
        })
        .from(EventSequenceTable)
        .where(inArray(EventSequenceTable.aggregate_id, ids))
        .all(),
    ).map((row) => [row.id, row.seq]),
  ) as Record<string, number>

  return ids.every((id) => {
    return (done[id] ?? -1) >= state[id]
  })
}

function route(url: string | URL, path: string) {
  const next = new URL(url)
  next.pathname = `${next.pathname.replace(/\/$/, "")}${path}`
  next.search = ""
  next.hash = ""
  return next
}

export * as Workspace from "./workspace"
