import { Workspace } from "@/control-plane/workspace"
import * as InstanceState from "@/effect/instance-state"
import { Session } from "@/session/session"
import { SyncEvent } from "@/sync"
import { SyncScope } from "@/sync/scope"
import { SessionGraph } from "@/session/graph"
import { SyncHandoff } from "@/sync/handoff"
import { Cause, Effect, Scope } from "effect"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import {
  HistoryPayload,
  ReplayPayload,
  SessionPayload,
  SyncCheckpointRequired,
  SyncReplayConflict,
} from "../groups/sync"
import { SyncCheckpoint } from "@/sync/checkpoint"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "server.sync" })

export const syncHandlers = HttpApiBuilder.group(InstanceHttpApi, "sync", (handlers) =>
  Effect.gen(function* () {
    const workspace = yield* Workspace.Service
    const scope = yield* Scope.Scope
    const sync = yield* SyncEvent.Service

    const start = Effect.fn("SyncHttpApi.start")(function* () {
      yield* workspace
        .startWorkspaceSyncing((yield* InstanceState.context).project.id)
        .pipe(Effect.ignore, Effect.forkIn(scope))
      return true
    })

    const replay = Effect.fn("SyncHttpApi.replay")(function* (ctx: { payload: typeof ReplayPayload.Type }) {
      const events: SyncEvent.SerializedEvent[] = ctx.payload.events.map((event) => ({
        id: event.id,
        aggregateID: event.aggregateID,
        seq: event.seq,
        type: event.type,
        data: { ...event.data },
      }))
      const source = events[0].aggregateID
      const currentScope = yield* SessionGraph.currentScope({ scope: "project" })
      if (ctx.payload.expectedWorkspace && ctx.payload.expectedWorkspace !== currentScope.workspaceID)
        return yield* new SyncReplayConflict({
          code: "SYNC_REPLAY_CONFLICT",
          message: "Workspace import target scope changed.",
          aggregateID: source,
          seq: events[0].seq,
        })
      if (ctx.payload.workspaceImport && !currentScope.workspaceID) return yield* new HttpApiError.BadRequest({})
      yield* Effect.try({
        try: () => SyncScope.authorizeReplay(currentScope, events, { workspaceImport: ctx.payload.workspaceImport }),
        catch: () => new HttpApiError.BadRequest({}),
      })
      log.info("sync replay requested", {
        sessionID: source,
        events: events.length,
        first: events[0]?.seq,
        last: events.at(-1)?.seq,
        directory: ctx.payload.directory,
      })
      yield* sync
        .replayAll(events, {
          publish: false,
          verifyPrefix: !!ctx.payload.workspaceImport,
          ...(ctx.payload.workspaceImport ? { ownerID: currentScope.workspaceID } : {}),
          ...(ctx.payload.workspaceImport
            ? {
                check: (db) => {
                  SyncHandoff.begin(db, currentScope, events)
                  SyncScope.authorizeReplay(currentScope, events, { workspaceImport: true })
                },
                verified: (db) => SyncHandoff.verified(db, currentScope, events),
              }
            : {}),
        })
        .pipe(
          Effect.catchCause((cause): Effect.Effect<never, HttpApiError.BadRequest | SyncReplayConflict> => {
            const error = Cause.squash(cause)
            return error instanceof SyncEvent.ReplayConflict
              ? Effect.fail(
                  new SyncReplayConflict({
                    code: "SYNC_REPLAY_CONFLICT",
                    message: error.message,
                    aggregateID: error.aggregateID,
                    seq: error.seq,
                  }),
                )
              : Effect.fail(new HttpApiError.BadRequest({}))
          }),
        )
      log.info("sync replay complete", {
        sessionID: source,
        events: events.length,
        first: events[0]?.seq,
        last: events.at(-1)?.seq,
      })
      return {
        sessionID: source,
        ...(ctx.payload.workspaceImport
          ? {
              verified: true as const,
              workspaceID: currentScope.workspaceID,
              head: { seq: events.at(-1)!.seq, id: events.at(-1)!.id },
            }
          : {}),
      }
    })

    const steal = Effect.fn("SyncHttpApi.steal")(function* (ctx: { payload: typeof SessionPayload.Type }) {
      const workspaceID = yield* InstanceState.workspaceID
      if (!workspaceID) return yield* new HttpApiError.BadRequest({})
      if (ctx.payload.expectedWorkspace && ctx.payload.expectedWorkspace !== workspaceID)
        return yield* new SyncReplayConflict({
          code: "SYNC_REPLAY_CONFLICT",
          message: "Workspace handoff target scope changed.",
          aggregateID: ctx.payload.sessionID,
          seq: 0,
        })
      const currentScope = yield* SessionGraph.currentScope({ scope: "project" })
      yield* sync
        .run(
          Session.Event.Updated,
          {
            sessionID: ctx.payload.sessionID,
            info: {
              workspaceID,
            },
          },
          { check: (db) => SyncHandoff.check(db, currentScope, ctx.payload.sessionID, ctx.payload.head) },
        )
        .pipe(
          Effect.catchCause((cause): Effect.Effect<never, HttpApiError.BadRequest | SyncReplayConflict> => {
            const error = Cause.squash(cause)
            return error instanceof SyncEvent.ReplayConflict
              ? Effect.fail(
                  new SyncReplayConflict({
                    code: "SYNC_REPLAY_CONFLICT",
                    message: error.message,
                    aggregateID: error.aggregateID,
                    seq: error.seq,
                  }),
                )
              : Effect.fail(new HttpApiError.BadRequest({}))
          }),
        )

      log.info("sync session stolen", {
        sessionID: ctx.payload.sessionID,
        workspaceID,
      })

      return { sessionID: ctx.payload.sessionID, workspaceID }
    })

    const history = Effect.fn("SyncHttpApi.history")(function* (ctx: { payload: typeof HistoryPayload.Type }) {
      const scope = yield* SessionGraph.currentScope({ scope: "project" })
      return yield* Effect.try({
        try: () => SyncScope.history(scope, { ...ctx.payload }),
        catch: () =>
          new SyncCheckpointRequired({
            code: "SYNC_CHECKPOINT_REQUIRED",
            message: "Reconcile the authorized manifest and current projections through /sync/checkpoint.",
          }),
      })
    })

    const checkpoint = Effect.fn("SyncHttpApi.checkpoint")(function* (ctx: {
      payload: Readonly<Record<string, string>>
    }) {
      return SyncCheckpoint.produce(yield* SessionGraph.currentScope({ scope: "project" }), { ...ctx.payload })
    })

    return handlers
      .handle("capabilities", () =>
        SessionGraph.currentScope({ scope: "project" }).pipe(
          Effect.map((scope) => ({
            version: 1 as const,
            projectID: scope.projectID,
            ...(scope.workspaceID ? { workspaceID: scope.workspaceID } : {}),
            workspaceImport: "verified-prefix-v1" as const,
            workspaceHandoff: "checked-head-v1" as const,
          })),
        ),
      )
      .handle("start", start)
      .handle("replay", replay)
      .handle("steal", steal)
      .handle("history", history)
      .handle("checkpoint", checkpoint)
  }),
)
