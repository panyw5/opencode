import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Command } from "@/command"
import { Provider } from "@/provider/provider"
import { Permission } from "@/permission"
import { PermissionID } from "@/permission/schema"
import { Plugin } from "@/plugin"
import { SessionShare } from "@/share/session"
import { Session } from "@/session/session"
import { ForkError } from "@/session/fork-schema"
import { SessionGraph } from "@/session/graph"
import { SessionLineage } from "@/session/lineage"
import { forkScope, sessionScope } from "@/session/graph-scope"
import { SessionForkTable } from "@/session/lineage.sql"
import type { ForkID, Request as ForkRequest } from "@/session/fork-schema"
import { SessionForkError as ApiForkError, type ApiNotFoundError } from "../errors"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { SessionChannel } from "@/agent-backend/channel"
import { AcpChannelError } from "@/agent-backend/channel-error"
import { validateChannel } from "@/agent-backend/cli-identity"
import { ChannelUpdateInput } from "@/session/channel-schema"
import { setContextLocale } from "@/session/context-locale"
import { parseUILocale, UI_LOCALE_HEADER } from "@opencode-ai/core/locale"
import { SessionInput } from "@/session/input"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import * as RunOwner from "@/session/run-owner"
import * as RunSubmission from "@/session/run-submission"
import * as RunMonitor from "@/session/run-monitor"
import { SessionTransfer } from "@/session/transfer"
import { makeExternalSessions } from "@/session/external"
import { InstanceState } from "@/effect/instance-state"
import { Database, and, eq, inArray } from "@/storage/db"
import { SessionTable } from "@/session/session.sql"
import { directorySqlEq } from "@/util/directory-sql"
import { SessionSummary } from "@/session/summary"
import { SessionQuickQA } from "@/session/quick-qa"
import { Todo } from "@/session/todo"
import {
  discoverMathWorkers,
  ensureMathWorker,
  readMathWorkerTask,
  stopMathWorker,
  updateMathWorkerTask,
  statusMathWorker,
} from "@/math/worker"
import { legacyMathRoot, mathProblemsRoot, mathRoot } from "@/math/layout"
import { MathWorkerEvent } from "@/math/event"
import { attachVerificationProofs, readMathDetailPage, readMathFactGraph, verificationAttempts } from "@/math/details"
import { readSwarm } from "@/math/swarm"
import { taskPath } from "@/math/layout"
import { isMathPathWithin, resolveExistingMathWorkspaceFromSessions } from "@/math/workspace"
import { hasMathProblemOwnershipMarker, readMathProblemIdentity } from "@/math/identity"
import { listByParent as listRegisteredMathWorkers } from "@/math/registry"
import { MessageID, PartID, SessionID } from "@/session/schema"
import {
  finishAdvisorIntervention,
  sendAdvisorIntervention,
  startAdvisorIntervention,
} from "@/tool/advisor-intervention"
import { NamedError } from "@opencode-ai/core/util/error"
import { directoryEquals } from "@opencode-ai/core/util/path"
import * as Log from "@opencode-ai/core/util/log"
import { Cause, Effect, Layer, Option, Schema, Scope } from "effect"
import { existsSync, readdirSync, realpathSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError, HttpApiSchema } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import {
  AbortPayload,
  CommandPayload,
  ExternalSessionPayload,
  ExternalControlPayload,
  AdvisorInterventionMessagePayload,
  AdvisorInterventionPayload,
  DiffQuery,
  ForkPayload,
  GraphQuery,
  HookControlPayload,
  InitPayload,
  ListQuery,
  MathWorkerEnsurePayload,
  MathWorkerEventPayload,
  MathDetailsQuery,
  MathWorkerQuery,
  MathWorkerStopPayload,
  MathWorkerTaskPayload,
  MessagesQuery,
  OverviewQuery,
  PermissionResponsePayload,
  PromptPayload,
  RevertPayload,
  ShellPayload,
  StopAfterStepPayload,
  SummarizePayload,
  CompletePayload,
  UpdatePayload,
} from "../groups/session"
import { ConflictError, InvalidRequestError, PermissionNotFoundError, notFound, SessionBusyError } from "../errors"
import * as SessionError from "./session-errors"

const log = Log.create({ service: "session.http" })

function causeMessage(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause)
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return Cause.pretty(cause).split("\n")[0] || "Unknown error"
}

function promptAsyncErrorDetails(cause: Cause.Cause<unknown>): Record<string, unknown> {
  const error = Cause.squash(cause)
  return {
    message: error instanceof Error ? error.message : String(error),
    name: error instanceof Error ? error.name : undefined,
    stack: error instanceof Error ? error.stack : undefined,
    pretty: Cause.pretty(cause),
  }
}

const tryParseJson = (text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => new HttpApiError.BadRequest({}),
  })

function errorDetails(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    }
  }
  return {
    name: typeof error,
    message: String(error),
  }
}

function mathWorkerEventInputID(input: {
  workerID: SessionID
  eventID: string
  kind: "progress" | "completed" | "blocked" | "failed"
  round: number
  factID?: string
  reason?: string
  generation: number
  taskFingerprint: string
}) {
  const semanticTerminal =
    (input.kind === "completed" && input.factID !== undefined) ||
    (input.kind === "blocked" && input.reason !== undefined)
  const identity = semanticTerminal
    ? [input.kind, input.round, input.factID ?? "", input.reason ?? ""]
    : ["event", input.eventID]
  const digest = createHash("sha256")
    .update(JSON.stringify([input.workerID, input.generation, input.taskFingerprint, ...identity]))
    .digest("hex")
  return `evt_math_worker_${digest}`
}

function legacyMathWorkerEventInputID(input: {
  workerID: SessionID
  eventID: string
  generation: number
  taskFingerprint: string
}) {
  return `evt_math_worker_${input.workerID}_${input.generation}_${input.taskFingerprint}_${input.eventID}`
}

function sessionSummary(item: Session.Info | undefined) {
  if (!item) return undefined
  return {
    id: item.id,
    projectID: item.projectID,
    directory: item.directory,
    path: item.path,
    parentID: item.parentID,
    workspaceID: item.workspaceID,
    keys: Object.keys(item),
    timeKeys: Object.keys(item.time),
  }
}

export const sessionHandlers = HttpApiBuilder.group(InstanceHttpApi, "session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const shareSvc = yield* SessionShare.Service
    const promptSvc = yield* SessionPrompt.Service
    const channelSvc = yield* SessionChannel.Service
    const inboxSvc = yield* SessionInput.Service
    const revertSvc = yield* SessionRevert.Service
    const compactSvc = yield* SessionCompaction.Service
    const runState = yield* SessionRunState.Service
    const transfer = yield* SessionTransfer.Service
    const agentSvc = yield* Agent.Service
    const permissionSvc = yield* Permission.Service
    const statusSvc = yield* SessionStatus.Service
    const external = makeExternalSessions(session, statusSvc)
    const todoSvc = yield* Todo.Service
    const summary = yield* SessionSummary.Service
    const pluginSvc = yield* Plugin.Service
    const bus = yield* Bus.Service
    const scope = yield* Scope.Scope

    const mapFork = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.catchDefect((error) =>
          error instanceof ForkError
            ? Effect.fail(
                new ApiForkError({
                  code: error.code,
                  message: error.message,
                  ...(error.forkID ? { forkID: error.forkID } : {}),
                }),
              )
            : Effect.die(error),
        ),
      )
    const graph = (ctx: { query: typeof GraphQuery.Type }) => mapFork(SessionGraph.read(ctx.query, statusSvc))
    const forkCapabilities = (ctx: { params: { sessionID: SessionID } }) =>
      mapFork(SessionGraph.nodeCapabilities(ctx.params.sessionID))
    const forkPreview = (ctx: { params: { sessionID: SessionID }; payload: Omit<ForkRequest, "sourceSessionID"> }) =>
      mapFork(
        SessionError.mapStorageNotFound(session.previewFork({ ...ctx.payload, sourceSessionID: ctx.params.sessionID })),
      )
    const requireFork = (id: ForkID) =>
      Effect.gen(function* () {
        const scope = yield* SessionGraph.currentScope()
        const row = Database.use((db) =>
          db
            .select()
            .from(SessionForkTable)
            .where(and(eq(SessionForkTable.id, id), forkScope(scope)))
            .get(),
        )
        if (!row) throw new ForkError({ code: "FORK_NOT_FOUND", message: "Fork operation is outside this scope" })
        return row.data
      })
    const forkOperation = (ctx: { params: { forkID: ForkID } }) =>
      mapFork(requireFork(ctx.params.forkID).pipe(Effect.map(SessionLineage.publicInfo)))
    const forkRetry = (ctx: { params: { forkID: ForkID } }) =>
      mapFork(
        requireFork(ctx.params.forkID).pipe(
          Effect.andThen(() => SessionError.mapStorageNotFound(session.retryFork(ctx.params.forkID))),
        ),
      )
    const forkCancel = (ctx: { params: { forkID: ForkID } }) =>
      mapFork(
        requireFork(ctx.params.forkID).pipe(
          Effect.andThen(() => session.cancelFork(ctx.params.forkID)),
          Effect.map(SessionLineage.publicInfo),
        ),
      )

    const list = Effect.fn("SessionHttpApi.list")(function* (ctx: { query: typeof ListQuery.Type }) {
      const result = yield* session.list({
        directory: ctx.query.scope === "project" ? undefined : ctx.query.directory,
        locationID: ctx.query.locationID,
        scope: ctx.query.scope,
        path: ctx.query.path,
        roots: ctx.query.roots,
        start: ctx.query.start,
        search: ctx.query.search,
        limit: ctx.query.limit,
        archived: ctx.query.archived,
        favorited: ctx.query.favorited,
      })
      try {
        // Handler results are schema type values; validate them in the response encoding direction.
        Schema.encodeUnknownSync(Schema.Array(Session.ListItem))(result)
      } catch (error) {
        log.error("session.list response encoding failed", {
          query: ctx.query,
          count: result.length,
          first: sessionSummary(result[0]),
          error: errorDetails(error),
        })
        throw error
      }
      return result
    })

    const status = Effect.fn("SessionHttpApi.status")(function* () {
      const directory = yield* InstanceState.directory
      const view = yield* statusSvc.list()
      const parentIDs = Database.use((db) =>
        db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(and(directorySqlEq(SessionTable.directory, directory), eq(SessionTable.agent, "math-orchestrator")))
          .all()
          .map((row) => row.id),
      )
      const childRows =
        parentIDs.length === 0
          ? []
          : Database.use((db) =>
              db
                .select({ id: SessionTable.id, parentID: SessionTable.parent_id })
                .from(SessionTable)
                .where(and(inArray(SessionTable.parent_id, parentIDs), eq(SessionTable.agent, "math-worker")))
                .all(),
            )
      const childrenByParent = new Map<string, string[]>()
      for (const child of childRows) {
        if (!child.parentID) continue
        const children = childrenByParent.get(child.parentID) ?? []
        children.push(child.id)
        childrenByParent.set(child.parentID, children)
      }
      let workerCount = 0
      const parents = [...childrenByParent.keys()]
      log.info("math worker status recovery start", { directory, parents: parents.length })
      for (const parentID of parents) {
        const parent = yield* session.get(SessionID.make(parentID)).pipe(Effect.orElseSucceed(() => undefined))
        if (!parent) continue
        const rows = new Map<string, { row: ReturnType<typeof statusMathWorker>[number]; projectDir: string }>()
        for (const projectDir of mathProjectDirs(parent)) {
          for (const row of statusMathWorker({ projectDir, parentSessionID: parent.id })) {
            if (!rows.has(row.sessionID)) rows.set(row.sessionID, { row, projectDir })
          }
        }
        for (const workerID of childrenByParent.get(parentID) ?? []) {
          workerCount++
          const captured = rows.get(workerID)
          const latest = captured
            ? statusMathWorker({ projectDir: captured.projectDir, sessionID: workerID })[0]
            : undefined
          if (
            captured &&
            (!latest || latest.generation !== captured.row.generation || latest.pid !== captured.row.pid)
          ) {
            log.info("math worker status recovery skipped stale snapshot", {
              parentSessionID: parentID,
              workerSessionID: workerID,
              capturedGeneration: captured.row.generation,
              latestGeneration: latest?.generation,
              capturedPid: captured.row.pid,
              latestPid: latest?.pid,
            })
            continue
          }
          const row = latest
          const running = row?.alive === true && (row.state === "running" || row.state === "stopping")
          const next = { type: running ? ("busy" as const) : ("idle" as const) }
          const current = view.get(SessionID.make(workerID)) ?? { type: "idle" }
          if (current.type === next.type) continue
          log.info("math worker status recovered from detached process snapshot", {
            parentSessionID: parent.id,
            workerSessionID: workerID,
            generation: row?.generation,
            state: row?.state ?? "missing",
            alive: row?.alive ?? false,
            previous: current.type,
            next: next.type,
          })
          if (running) view.set(SessionID.make(workerID), next)
          else view.delete(SessionID.make(workerID))
        }
      }
      log.info("math worker status recovery finish", { directory, parents: parents.length, workers: workerCount })
      // Only a snapshot tied to an active run can supply execution details.
      for (const [sessionID, status] of view) {
        if (!status.execution) continue
        view.set(sessionID, { ...status, execution: undefined })
      }
      for (const owner of RunOwner.runningStatusIn(
        yield* InstanceState.context,
        yield* InstanceState.workspaceID,
      )) {
        const { sessionID, ownerID, kind, status } = owner
        if (kind === "recovery" || RunOwner.confirmedDead(owner)) continue
        const local = view.get(sessionID)
        if (status) {
          view.set(
            sessionID,
            local && ownerID === RunOwner.localID() ? { ...local, execution: status.execution } : status,
          )
        } else if (!local) view.set(sessionID, { type: "busy" })
      }
      return Object.fromEntries(view)
    })

    const requireSession = Effect.fn("SessionHttpApi.requireSession")(function* (sessionID: SessionID) {
      return yield* SessionError.mapStorageNotFound(session.get(sessionID))
    })

    const requireRegularSession = Effect.fn("SessionHttpApi.requireRegularSession")(function* (sessionID: SessionID) {
      const current = yield* requireSession(sessionID)
      if (current.external) return yield* new HttpApiError.BadRequest({})
      return current
    })

    const requireInput = Effect.fn("SessionHttpApi.requireInput")(function* (sessionID: SessionID, message = false) {
      const scope = yield* SessionGraph.currentScope()
      const visible = Database.use((db) =>
        db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(and(eq(SessionTable.id, sessionID), sessionScope(scope)))
          .get(),
      )
      if (!visible) return yield* notFound(`Session not found: ${sessionID}`)
      yield* requireRegularSession(sessionID)
      yield* mapFork(
        Effect.sync(() => {
          try {
            SessionLineage.assertInput(sessionID, message)
          } catch (error) {
            log.info("input admission rejected", {
              sessionID,
              code: error instanceof ForkError ? error.code : "UNKNOWN",
              forkID: error instanceof ForkError ? error.forkID : undefined,
            })
            throw error
          }
        }),
      )
    })

    const get = Effect.fn("SessionHttpApi.get")(function* (ctx: { params: { sessionID: SessionID } }) {
      const current = yield* requireSession(ctx.params.sessionID)
      const fork = SessionLineage.summaryByTarget(current.id)
      return { ...current, ...(fork ? { fork } : {}) }
    })

    const children = Effect.fn("SessionHttpApi.children")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* session.children(ctx.params.sessionID)
    })

    const mathProjectDirs = (parent: Session.Info, project?: string) => {
      if (project) {
        try {
          const current = mathRoot(parent.directory, project)
          const legacy = legacyMathRoot(parent.directory, project)
          const existing = [current, legacy].filter((dir) => existsSync(dir))
          return existing.length > 0 ? existing : [current]
        } catch {
          return []
        }
      }
      const base = mathProblemsRoot(parent.directory)
      let names: string[] = []
      try {
        names = readdirSync(base, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      } catch {
        names = []
      }
      const current = [...new Set([parent.id, ...names])].flatMap((name) => {
        try {
          return [mathRoot(parent.directory, name)]
        } catch {
          return []
        }
      })
      let legacyNames: string[] = []
      try {
        legacyNames = readdirSync(path.join(parent.directory, ".math"), { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && entry.name !== "problems")
          .map((entry) => entry.name)
      } catch {
        legacyNames = []
      }
      const legacy = legacyNames.flatMap((name) => {
        try {
          return [legacyMathRoot(parent.directory, name)]
        } catch {
          return []
        }
      })
      return [...new Set([...current, ...legacy])]
    }

    const mathReadProjectDirs = Effect.fn("SessionHttpApi.mathReadProjectDirs")(function* (
      parent: Session.Info,
      project?: string,
    ) {
      const children = (yield* session.children(parent.id)).filter((child) => child.agent === "math-worker")
      const workerDirs = new Map<string, string>()
      const registered = yield* Effect.try({
        try: () => listRegisteredMathWorkers(parent.id),
        catch: () => new HttpApiError.BadRequest({}),
      })
      for (const record of registered) {
        if (project && record.problemID !== project) continue
        const workspace = yield* resolveExistingMathWorkspaceFromSessions({
          sessions: session,
          parentSessionID: parent.id,
          workerSessionID: record.workerSessionID,
          problemID: record.problemID,
        }).pipe(Effect.orElseSucceed(() => undefined))
        if (workspace) workerDirs.set(record.workerSessionID, workspace.problemDirectory)
      }
      for (const child of children) {
        if (workerDirs.has(child.id)) continue
        const workspace = yield* resolveExistingMathWorkspaceFromSessions({
          sessions: session,
          parentSessionID: parent.id,
          workerSessionID: child.id,
          problemID: project,
        }).pipe(Effect.orElseSucceed(() => undefined))
        if (workspace) workerDirs.set(child.id, workspace.problemDirectory)
      }
      const dirs = [...new Set(workerDirs.values())]
      if (project) {
        if (dirs.length > 0) return { dirs, workerDirs }
        const workspace = yield* resolveExistingMathWorkspaceFromSessions({
          sessions: session,
          parentSessionID: parent.id,
          problemID: project,
        }).pipe(Effect.orElseSucceed(() => undefined))
        if (workspace) return { dirs: [workspace.problemDirectory], workerDirs }
      }

      // Read-only compatibility for old workspaces whose worker session still
      // points at the owner root, and for pre-marker detail stores.
      const legacy = mathProjectDirs(parent, project).filter((dir) => {
        if (!existsSync(dir)) return false
        try {
          if (!isMathPathWithin(realpathSync(parent.directory), realpathSync(dir))) return false
        } catch {
          return false
        }
        if (hasMathProblemOwnershipMarker(dir)) {
          try {
            const identity = readMathProblemIdentity(dir)
            return (
              identity?.orchestratorSessionID === parent.id &&
              children.some((child) => child.id === identity.legacyAdoption?.workerSessionID)
            )
          } catch {
            return false
          }
        }
        if (project || children.length === 0) return true
        return children.some(
          (child) =>
            !workerDirs.has(child.id) &&
            (path.resolve(child.directory) === path.resolve(dir) ||
              readSwarm(dir).workers[child.id]?.parentSessionID === parent.id ||
              existsSync(taskPath(dir, child.id))),
        )
      })
      return { dirs: [...new Set([...dirs, ...legacy])], workerDirs }
    })

    const requireMathWorker = Effect.fn("SessionHttpApi.requireMathWorker")(function* (input: {
      parentID: SessionID
      workerID: SessionID
    }) {
      const worker = yield* requireSession(input.workerID)
      if (worker.parentID !== input.parentID || worker.agent !== "math-worker") {
        return yield* new HttpApiError.BadRequest({})
      }
      return worker
    })

    const mathWorkers = Effect.fn("SessionHttpApi.mathWorkers")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MathWorkerQuery.Type
    }) {
      const parent = yield* requireSession(ctx.params.sessionID)
      const { dirs, workerDirs } = yield* mathReadProjectDirs(parent, ctx.query.project)
      if (dirs.length === 0) return yield* new HttpApiError.BadRequest({})
      const batches = yield* Effect.forEach(dirs, (projectDir) =>
        discoverMathWorkers({ projectDir, parentSessionID: parent.id }).pipe(
          Effect.map((rows) => ({ projectDir, rows })),
        ),
      )
      const actual = new Map<string, (typeof batches)[number]["rows"][number]>()
      const missing = new Map<string, (typeof batches)[number]["rows"][number]>()
      for (const batch of batches) {
        for (const row of batch.rows) {
          const ownedDir = workerDirs.get(row.sessionID)
          if (ownedDir && ownedDir !== batch.projectDir) continue
          if (!ownedDir && row.state === "missing" && !existsSync(taskPath(batch.projectDir, row.sessionID))) continue
          if (row.state === "missing") {
            if (!missing.has(row.sessionID)) missing.set(row.sessionID, row)
            continue
          }
          const record = readSwarm(batch.projectDir).workers[row.sessionID]
          if (record?.parentSessionID === parent.id && !actual.has(row.sessionID)) actual.set(row.sessionID, row)
        }
      }
      const actualIDs = new Set(actual.keys())
      return [...actual.values(), ...[...missing.values()].filter((row) => !actualIDs.has(row.sessionID))]
    })

    const mathDetails = Effect.fn("SessionHttpApi.mathDetails")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MathDetailsQuery.Type
    }) {
      log.info("math details request start", {
        parentSessionID: ctx.params.sessionID,
        project: ctx.query.project,
        kind: ctx.query.kind,
        offset: ctx.query.offset ?? 0,
        limit: ctx.query.limit ?? 20,
      })
      const parent = yield* requireSession(ctx.params.sessionID)
      const { dirs } = yield* mathReadProjectDirs(parent, ctx.query.project)
      const projectDir = dirs.find((dir) => existsSync(dir)) ?? dirs[0]
      if (!projectDir) return yield* new HttpApiError.BadRequest({})
      const page = yield* Effect.promise(() =>
        readMathDetailPage({
          projectDir,
          kind: ctx.query.kind,
          offset: ctx.query.offset ?? 0,
          limit: ctx.query.limit ?? 20,
        }),
      )
      log.info("math details project page loaded", {
        parentSessionID: parent.id,
        projectDir,
        kind: page.kind,
        offset: page.offset,
        items: page.items.length,
        total: page.total,
      })
      const authors = new Set(
        page.items.flatMap((item) => (item.kind !== "fact" && item.workerSessionID ? [item.workerSessionID] : [])),
      )
      if (authors.size === 0) {
        log.info("math details request finish", {
          parentSessionID: parent.id,
          kind: page.kind,
          items: page.items.length,
          transcriptWorkers: 0,
        })
        return page
      }
      const candidates = yield* Effect.forEach([...authors], (sessionID) =>
        session.get(SessionID.make(sessionID)).pipe(Effect.orElseSucceed(() => undefined)),
      )
      const workerIDs = candidates.flatMap((worker) =>
        worker?.agent === "math-worker" && worker.directory === projectDir ? [worker.id] : [],
      )
      const validWorkers = new Set<string>(workerIDs)
      const sanitized = {
        ...page,
        items: page.items.map((item) =>
          item.kind !== "fact" && item.workerSessionID && !validWorkers.has(item.workerSessionID)
            ? { ...item, workerSessionID: undefined }
            : item,
        ),
      }
      const proofWorkers = new Set(
        sanitized.items.flatMap((item) =>
          item.kind !== "fact" && !item.proof && item.workerSessionID ? [item.workerSessionID] : [],
        ),
      )
      const transcriptWorkerIDs = workerIDs.filter((workerID) => proofWorkers.has(workerID))
      const attempts = yield* Effect.forEach(transcriptWorkerIDs, (workerSessionID) =>
        session.messages({ sessionID: workerSessionID }).pipe(
          Effect.map((messages) => verificationAttempts(workerSessionID, messages)),
          Effect.orElseSucceed(() => []),
        ),
      )
      const result = attachVerificationProofs(sanitized, attempts.flat())
      log.info("math details request finish", {
        parentSessionID: parent.id,
        kind: result.kind,
        items: result.items.length,
        transcriptWorkers: transcriptWorkerIDs.length,
        attempts: attempts.flat().length,
      })
      return result
    })

    const mathFactGraph = Effect.fn("SessionHttpApi.mathFactGraph")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MathWorkerQuery.Type
    }) {
      log.info("math fact graph request start", {
        parentSessionID: ctx.params.sessionID,
        project: ctx.query.project,
      })
      const parent = yield* requireSession(ctx.params.sessionID)
      const { dirs } = yield* mathReadProjectDirs(parent, ctx.query.project)
      const projectDir = dirs.find((dir) => existsSync(dir)) ?? dirs[0]
      if (!projectDir) return yield* new HttpApiError.BadRequest({})
      const graph = yield* Effect.promise(() => readMathFactGraph(projectDir))
      log.info("math fact graph request finish", {
        parentSessionID: parent.id,
        projectDir,
        nodes: graph.nodes.length,
        edges: graph.edges.length,
      })
      return graph
    })

    const mathWorkerEnsure = Effect.fn("SessionHttpApi.mathWorkerEnsure")(function* (ctx: {
      params: { sessionID: SessionID; workerID: SessionID }
      query: typeof MathWorkerQuery.Type
      payload?: typeof MathWorkerEnsurePayload.Type
    }) {
      const parent = yield* requireSession(ctx.params.sessionID)
      const worker = yield* requireMathWorker({ parentID: parent.id, workerID: ctx.params.workerID })
      const workspace = yield* resolveExistingMathWorkspaceFromSessions({
        sessions: session,
        parentSessionID: parent.id,
        workerSessionID: worker.id,
        problemID: ctx.query.project,
      }).pipe(Effect.catchCause(() => Effect.fail(new HttpApiError.BadRequest({}))))
      const projectDir = workspace.problemDirectory
      log.info("math worker ensure ownership resolved", {
        parentSessionID: parent.id,
        workerSessionID: worker.id,
        ownerProjectID: parent.projectID,
        ownerDirectory: parent.directory,
        problemDirectory: projectDir,
      })
      const result = yield* ensureMathWorker({
        sessionID: ctx.params.workerID,
        projectDir,
        ownerDirectory: workspace.ownerDirectory,
        ownerProjectID: workspace.ownerProjectID,
        model: ctx.payload?.model,
        variant: ctx.payload?.variant,
        verifierModel: ctx.payload?.verifierModel,
        reEnable: ctx.payload?.reEnable,
      }).pipe(Effect.catchCause(() => new HttpApiError.BadRequest({})))
      yield* statusSvc.set(SessionID.make(result.sessionID), { type: "busy" })
      log.info("math worker status set busy after ensure", {
        parentSessionID: parent.id,
        workerSessionID: result.sessionID,
        state: result.state,
      })
      yield* bus.publish(MathWorkerEvent.Status, {
        sessionID: result.sessionID,
        parentSessionID: parent.id,
        state: result.state,
        alive: true,
        pid: result.pid,
        round: result.round,
        reason: ctx.payload?.reEnable ? "re-enabled" : result.restarted ? "restarted" : "already-running",
      })
      const rows = yield* discoverMathWorkers({
        projectDir,
        parentSessionID: parent.id,
        sessionID: result.sessionID,
      })
      const row = rows[0]
      if (!row) return yield* new HttpApiError.BadRequest({})
      return row
    })

    const mathWorkerStop = Effect.fn("SessionHttpApi.mathWorkerStop")(function* (ctx: {
      params: { sessionID: SessionID; workerID: SessionID }
      query: typeof MathWorkerQuery.Type
      payload?: typeof MathWorkerStopPayload.Type
    }) {
      log.info("math worker stop request", {
        parentSessionID: ctx.params.sessionID,
        workerSessionID: ctx.params.workerID,
        project: ctx.query.project,
        force: ctx.payload?.force === true,
      })
      const parent = yield* requireSession(ctx.params.sessionID)
      yield* requireMathWorker({ parentID: parent.id, workerID: ctx.params.workerID })
      const workspace = yield* resolveExistingMathWorkspaceFromSessions({
        sessions: session,
        parentSessionID: parent.id,
        workerSessionID: ctx.params.workerID,
        problemID: ctx.query.project,
      }).pipe(Effect.catchCause(() => Effect.fail(new HttpApiError.BadRequest({}))))
      const projectDir = workspace.problemDirectory
      log.info("math worker stop resolved", {
        parentSessionID: parent.id,
        workerSessionID: ctx.params.workerID,
        projectDir,
      })
      const result = stopMathWorker({
        projectDir,
        sessionID: ctx.params.workerID,
        force: ctx.payload?.force,
      })
      log.info("math worker stop result", {
        parentSessionID: parent.id,
        workerSessionID: result.sessionID,
        pid: result.pid,
        alive: result.alive,
        state: result.state,
      })
      log.info("math worker stop transcript cancel start", {
        parentSessionID: parent.id,
        workerSessionID: result.sessionID,
        projectDir,
        alive: result.alive,
        state: result.state,
      })
      yield* promptSvc.cancel(ctx.params.workerID).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.warn("math worker stop transcript cancel failed", {
              parentSessionID: parent.id,
              workerSessionID: result.sessionID,
              projectDir,
              alive: result.alive,
              state: result.state,
              cause: Cause.pretty(cause),
            })
          }),
        ),
      )
      if (!result.alive) {
        yield* statusSvc.set(SessionID.make(result.sessionID), { type: "idle" })
        log.info("math worker status set idle after confirmed stop", {
          parentSessionID: parent.id,
          workerSessionID: result.sessionID,
          pid: result.pid,
          state: result.state,
        })
      }
      log.info("math worker stop transcript cancel finish", {
        parentSessionID: parent.id,
        workerSessionID: result.sessionID,
        alive: result.alive,
        state: result.state,
      })
      yield* bus.publish(MathWorkerEvent.Status, {
        sessionID: result.sessionID,
        parentSessionID: parent.id,
        state: result.state,
        alive: result.alive,
        pid: result.pid,
        round: result.round,
        lastFactId: result.last_fact_id,
        reason: ctx.payload?.force ? "force-stop" : "stop-requested",
      })
      log.info("math worker stop event published", {
        parentSessionID: parent.id,
        workerSessionID: result.sessionID,
        alive: result.alive,
        state: result.state,
      })
      return result
    })

    const mathWorkerEvent = Effect.fn("SessionHttpApi.mathWorkerEvent")(function* (ctx: {
      params: { sessionID: SessionID; workerID: SessionID }
      payload: typeof MathWorkerEventPayload.Type
    }) {
      const parent = yield* requireSession(ctx.params.sessionID)
      const worker = yield* requireMathWorker({ parentID: parent.id, workerID: ctx.params.workerID })
      yield* requireInput(parent.id)
      const record = readSwarm(worker.directory).workers[worker.id]
      if (
        !record ||
        record.parentSessionID !== parent.id ||
        record.generation !== ctx.payload.generation ||
        record.taskFingerprint !== ctx.payload.taskFingerprint
      ) {
        log.warn("math worker event ignored as stale", {
          parentSessionID: parent.id,
          workerSessionID: worker.id,
          eventID: ctx.payload.eventID,
          eventGeneration: ctx.payload.generation,
          currentGeneration: record?.generation,
          eventTaskFingerprint: ctx.payload.taskFingerprint,
          currentTaskFingerprint: record?.taskFingerprint,
        })
        return HttpApiSchema.NoContent.make()
      }
      if (record.lastOutcome === "completed" && ctx.payload.kind !== "completed") {
        log.info("math worker event ignored after lane completion", {
          parentSessionID: parent.id,
          workerSessionID: worker.id,
          eventID: ctx.payload.eventID,
          eventKind: ctx.payload.kind,
          eventRound: ctx.payload.round,
          generation: ctx.payload.generation,
        })
        return HttpApiSchema.NoContent.make()
      }
      if (ctx.payload.kind === "completed" || ctx.payload.kind === "blocked" || ctx.payload.kind === "failed") {
        log.info("math worker terminal event reconciles session status", {
          parentSessionID: parent.id,
          workerSessionID: worker.id,
          eventID: ctx.payload.eventID,
          eventKind: ctx.payload.kind,
          generation: ctx.payload.generation,
          state: record.state,
        })
        yield* statusSvc.set(worker.id, { type: "idle" })
      }
      const inputID = mathWorkerEventInputID({ workerID: ctx.params.workerID, ...ctx.payload })
      const legacyInputID = legacyMathWorkerEventInputID({ workerID: ctx.params.workerID, ...ctx.payload })
      const [materialized, legacyMaterialized, pending, promoted] = yield* Effect.all([
        MessageV2.get({ sessionID: parent.id, messageID: MessageID.ascending(`msg_inbox_${inputID}`) }).pipe(
          Effect.option,
        ),
        MessageV2.get({ sessionID: parent.id, messageID: MessageID.ascending(`msg_inbox_${legacyInputID}`) }).pipe(
          Effect.option,
        ),
        inboxSvc.pending(parent.id),
        inboxSvc.promotedUnacked(parent.id),
      ])
      if (Option.isSome(materialized) || Option.isSome(legacyMaterialized)) {
        log.info("math worker event ignored after durable materialization", {
          parentSessionID: parent.id,
          workerSessionID: worker.id,
          eventID: ctx.payload.eventID,
          eventKind: ctx.payload.kind,
          eventRound: ctx.payload.round,
          semanticInputID: inputID,
        })
        return HttpApiSchema.NoContent.make()
      }
      if ([...pending, ...promoted].some((item) => item.id === legacyInputID)) {
        log.info("math worker legacy event reused for drain", {
          parentSessionID: parent.id,
          workerSessionID: worker.id,
          eventID: ctx.payload.eventID,
          eventKind: ctx.payload.kind,
          eventRound: ctx.payload.round,
        })
        yield* promptSvc.drain(parent.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("math worker legacy parent drain failed").pipe(
              Effect.annotateLogs({
                parentSessionID: parent.id,
                workerSessionID: ctx.params.workerID,
                eventID: ctx.payload.eventID,
                cause,
              }),
            ),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        )
        return HttpApiSchema.NoContent.make()
      }
      const fact = ctx.payload.factID ? `\nVerified fact: ${ctx.payload.factID}` : ""
      const reason = ctx.payload.reason ? `\nReason: ${ctx.payload.reason}` : ""
      yield* inboxSvc.admit({
        id: inputID,
        sessionID: parent.id,
        source: "math-worker",
        prompt: {
          text: [
            `<math_worker_event kind="${ctx.payload.kind}" worker="${ctx.params.workerID}" round="${ctx.payload.round}">`,
            ctx.payload.summary,
            fact,
            reason,
            "Inspect the worker status and shared Math Mode memory, then decide whether to integrate the result, revise the TASK, retry with a changed dependency, or stop the lane. Do not blindly repeat the same dispatch.",
            "</math_worker_event>",
          ]
            .filter(Boolean)
            .join("\n"),
          agent: parent.agent,
          model: parent.model
            ? {
                providerID: parent.model.providerID,
                modelID: parent.model.id,
                ...(parent.model.variant ? { variant: parent.model.variant } : {}),
              }
            : undefined,
          metadata: {
            kind: "math-worker-event",
            workerSessionID: ctx.params.workerID,
            eventKind: ctx.payload.kind,
            round: ctx.payload.round,
            factID: ctx.payload.factID,
            reason: ctx.payload.reason,
            generation: ctx.payload.generation,
            taskFingerprint: ctx.payload.taskFingerprint,
          },
        },
      })
      yield* promptSvc.drain(parent.id).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("math worker parent drain failed").pipe(
            Effect.annotateLogs({
              parentSessionID: parent.id,
              workerSessionID: ctx.params.workerID,
              eventID: ctx.payload.eventID,
              cause,
            }),
          ),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return HttpApiSchema.NoContent.make()
    })

    const mathWorkerTaskGet = Effect.fn("SessionHttpApi.mathWorkerTaskGet")(function* (ctx: {
      params: { sessionID: SessionID; workerID: SessionID }
      query: typeof MathWorkerQuery.Type
    }) {
      const parent = yield* requireSession(ctx.params.sessionID)
      yield* requireMathWorker({ parentID: parent.id, workerID: ctx.params.workerID })
      const projectDir = (yield* resolveExistingMathWorkspaceFromSessions({
        sessions: session,
        parentSessionID: parent.id,
        workerSessionID: ctx.params.workerID,
        problemID: ctx.query.project,
      }).pipe(Effect.catchCause(() => Effect.fail(new HttpApiError.BadRequest({}))))).problemDirectory
      return yield* Effect.try({
        try: () => readMathWorkerTask(projectDir, ctx.params.workerID),
        catch: () => new HttpApiError.BadRequest({}),
      })
    })

    const mathWorkerTaskUpdate = Effect.fn("SessionHttpApi.mathWorkerTaskUpdate")(function* (ctx: {
      params: { sessionID: SessionID; workerID: SessionID }
      query: typeof MathWorkerQuery.Type
      payload: typeof MathWorkerTaskPayload.Type
    }) {
      const parent = yield* requireSession(ctx.params.sessionID)
      yield* requireMathWorker({ parentID: parent.id, workerID: ctx.params.workerID })
      const projectDir = (yield* resolveExistingMathWorkspaceFromSessions({
        sessions: session,
        parentSessionID: parent.id,
        workerSessionID: ctx.params.workerID,
        problemID: ctx.query.project,
      }).pipe(Effect.catchCause(() => Effect.fail(new HttpApiError.BadRequest({}))))).problemDirectory
      return yield* Effect.try({
        try: () => updateMathWorkerTask(projectDir, ctx.params.workerID, ctx.payload.task),
        catch: () => new HttpApiError.BadRequest({}),
      })
    })

    const todo = Effect.fn("SessionHttpApi.todo")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* todoSvc.get(ctx.params.sessionID)
    })

    const diff = Effect.fn("SessionHttpApi.diff")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof DiffQuery.Type
    }) {
      return yield* summary.diff({ sessionID: ctx.params.sessionID, messageID: ctx.query.messageID })
    })

    const messages = Effect.fn("SessionHttpApi.messages")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MessagesQuery.Type
    }) {
      if (ctx.query.before && ctx.query.limit === undefined) return yield* new HttpApiError.BadRequest({})
      if (ctx.query.before) {
        const before = ctx.query.before
        yield* Effect.try({
          try: () => MessageV2.cursor.decode(before),
          catch: () => new HttpApiError.BadRequest({}),
        })
      }
      yield* requireSession(ctx.params.sessionID)
      if (ctx.query.limit === undefined || ctx.query.limit === 0) {
        return yield* SessionError.mapStorageNotFound(session.messages({ sessionID: ctx.params.sessionID }))
      }

      const page = yield* SessionError.mapStorageNotFound(
        MessageV2.page({
          sessionID: ctx.params.sessionID,
          limit: ctx.query.limit,
          before: ctx.query.before,
        }),
      )
      // Paginated responses drop inline media data URLs hidden in tool part
      // state.attachments so session switching doesn't download megabytes of
      // media. Full-history (no limit) and single-message reads stay complete.
      const stripped = MessageV2.stripInlineMediaAttachments(page.items)
      if (stripped.stripped > 0) {
        log.warn("pagination stripped inline tool media attachments", {
          sessionID: ctx.params.sessionID,
          attachments: stripped.stripped,
          bytes: stripped.bytes,
        })
      }
      if (!page.cursor) return stripped.items

      const request = yield* HttpServerRequest.HttpServerRequest
      // toURL() honors the Host + x-forwarded-proto headers, so the Link
      // header echoes the real origin instead of a hard-coded localhost.
      const url = Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, "http://localhost"))
      url.searchParams.set("limit", ctx.query.limit.toString())
      url.searchParams.set("before", page.cursor)
      return HttpServerResponse.jsonUnsafe(stripped.items, {
        headers: {
          "Access-Control-Expose-Headers": "Link, X-Next-Cursor",
          Link: `<${url.toString()}>; rel="next"`,
          "X-Next-Cursor": page.cursor,
        },
      })
    })

    const userMessageIndex = Effect.fn("SessionHttpApi.userMessageIndex")(function* (ctx: {
      params: { sessionID: SessionID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapStorageNotFound(MessageV2.userIndex(ctx.params.sessionID))
    })

    const overview = Effect.fn("SessionHttpApi.overview")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof OverviewQuery.Type
    }) {
      const current = yield* requireSession(ctx.params.sessionID)

      const limit = ctx.query.limit === undefined || ctx.query.limit === 0 ? undefined : ctx.query.limit
      const [pageResult, childList, todoList, userIndex] = yield* Effect.all(
        [
          limit === undefined
            ? SessionError.mapStorageNotFound(session.messages({ sessionID: ctx.params.sessionID })).pipe(
                Effect.map((items) => ({ items, cursor: undefined })),
              )
            : SessionError.mapStorageNotFound(
                MessageV2.page({ sessionID: ctx.params.sessionID, limit, includeMissingParents: true }),
              ).pipe(
                Effect.map((page) => {
                  const stripped = MessageV2.stripInlineMediaAttachments(page.items)
                  if (stripped.stripped > 0) {
                    log.warn("overview stripped inline tool media attachments", {
                      sessionID: ctx.params.sessionID,
                      attachments: stripped.stripped,
                      bytes: stripped.bytes,
                    })
                  }
                  return { items: stripped.items, cursor: page.cursor }
                }),
              ),
          session.children(ctx.params.sessionID),
          todoSvc.get(ctx.params.sessionID),
          SessionError.mapStorageNotFound(MessageV2.userIndex(ctx.params.sessionID)),
        ],
        { concurrency: "unbounded" },
      )

      return {
        session: current,
        messages: pageResult.items,
        nextCursor: pageResult.cursor,
        children: childList,
        todo: todoList,
        userMessageIndex: userIndex,
      }
    })

    const message = Effect.fn("SessionHttpApi.message")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapStorageNotFound(
        MessageV2.get({ sessionID: ctx.params.sessionID, messageID: ctx.params.messageID }),
      )
    })

    const create = Effect.fn("SessionHttpApi.create")(function* (ctx: { payload?: Session.CreateInput }) {
      if (ctx.payload?.channel) {
        try {
          validateChannel(ctx.payload.channel, true)
          if (ctx.payload.channel.kind === "cli" && ctx.payload.parentID) return yield* new HttpApiError.BadRequest({})
        } catch {
          return yield* new HttpApiError.BadRequest({})
        }
      }
      return yield* shareSvc.create(ctx.payload)
    })

    const createRaw = Effect.fn("SessionHttpApi.createRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* create({})

      const json = yield* tryParseJson(body)
      const decoded = yield* Schema.decodeUnknownEffect(Session.CreateInput)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      const payload = decoded
        ? {
            ...decoded,
            permission: decoded.permission ? [...decoded.permission] : undefined,
          }
        : decoded
      return yield* create({ payload })
    })

    const remove = Effect.fn("SessionHttpApi.remove")(function* (ctx: { params: { sessionID: SessionID } }) {
      // Dispose any active runner/channel/background jobs and clear SessionStatus
      // before deleting persisted session rows so no zombie fibers survive deletion.
      yield* promptSvc.cancel(ctx.params.sessionID, { mode: "full" }).pipe(Effect.catchCause(() => Effect.void))
      yield* runState.dispose(ctx.params.sessionID).pipe(Effect.catchCause(() => Effect.void))
      yield* SessionError.mapStorageNotFound(session.remove(ctx.params.sessionID))
      return true
    })

    const update = Effect.fn("SessionHttpApi.update")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof UpdatePayload.Type
    }) {
      const current = yield* requireSession(ctx.params.sessionID)
      if (ctx.payload.title !== undefined) {
        yield* session.setTitle({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
      }
      if (ctx.payload.permission !== undefined) {
        yield* session.setPermission({
          sessionID: ctx.params.sessionID,
          permission: Permission.merge(current.permission ?? [], ctx.payload.permission),
        })
      }
      if (ctx.payload.time?.archived !== undefined) {
        yield* session.setArchived({ sessionID: ctx.params.sessionID, time: ctx.payload.time.archived })
        if (ctx.payload.time.archived !== null) {
          yield* promptSvc.cancel(ctx.params.sessionID)
        }
      }
      if (ctx.payload.time?.favorited !== undefined) {
        yield* session.setFavorited({ sessionID: ctx.params.sessionID, time: ctx.payload.time.favorited })
      }
      if (ctx.payload.injectTaskContext !== undefined) {
        yield* session.setInjectTaskContext({
          sessionID: ctx.params.sessionID,
          enabled: ctx.payload.injectTaskContext,
        })
      }
      return yield* requireSession(ctx.params.sessionID)
    })

    const fork = Effect.fn("SessionHttpApi.fork")(function* (ctx: {
      params: { sessionID: SessionID }
      payload?: typeof ForkPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapStorageNotFound(
        session.fork({ ...ctx.payload, sessionID: ctx.params.sessionID }),
      ).pipe(
        Effect.catchCause((cause): Effect.Effect<never, ApiForkError | ApiNotFoundError> => {
          const error = Cause.squash(cause)
          if (error instanceof ForkError)
            return Effect.fail(
              new ApiForkError({
                code: error.code,
                message: error.message,
                ...(error.forkID ? { forkID: error.forkID } : {}),
              }),
            )
          return Effect.failCause(cause)
        }),
      )
    })

    const forkRaw = Effect.fn("SessionHttpApi.forkRaw")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* fork({ params: ctx.params })

      const json = yield* tryParseJson(body)
      const payload = yield* Schema.decodeUnknownEffect(ForkPayload)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      return yield* fork({ params: ctx.params, payload })
    })

    const abort = Effect.fn("SessionHttpApi.abort")(function* (ctx: {
      params: { sessionID: SessionID }
      payload?: typeof AbortPayload.Type
    }) {
      const current = yield* session.get(ctx.params.sessionID).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!current) return true
      if (current.external) {
        yield* external.control(current, "stop").pipe(Effect.catchCause(() => Effect.void))
        return true
      }
      yield* promptSvc.cancel(ctx.params.sessionID, { mode: ctx.payload?.mode })
      return true
    })

    const abortRaw = Effect.fn("SessionHttpApi.abortRaw")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* abort({ params: ctx.params })

      const json = yield* tryParseJson(body)
      const payload = yield* Schema.decodeUnknownEffect(AbortPayload)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      return yield* abort({ params: ctx.params, payload })
    })

    const stopAfterStep = Effect.fn("SessionHttpApi.stopAfterStep")(function* (ctx: {
      params: { sessionID: SessionID }
      payload?: typeof StopAfterStepPayload.Type
    }) {
      yield* promptSvc.prepareStopAfterStep(ctx.params.sessionID, ctx.payload?.messageID)
      return true
    })

    const stopAfterStepRaw = Effect.fn("SessionHttpApi.stopAfterStepRaw")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* stopAfterStep({ params: ctx.params })

      const json = yield* tryParseJson(body)
      const payload = yield* Schema.decodeUnknownEffect(StopAfterStepPayload)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      return yield* stopAfterStep({ params: ctx.params, payload })
    })

    const clearStopAfterStep = Effect.fn("SessionHttpApi.clearStopAfterStep")(function* (ctx: {
      params: { sessionID: SessionID }
    }) {
      yield* promptSvc.clearStopAfterStep(ctx.params.sessionID)
      return true
    })

    const hooks = Effect.fn("SessionHttpApi.hooks")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* pluginSvc.listHookControls(ctx.params.sessionID)
    })

    const hookControl = Effect.fn("SessionHttpApi.hookControl")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof HookControlPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* pluginSvc.setHookControl({ ...ctx.payload, sessionID: ctx.params.sessionID })
    })

    const init = Effect.fn("SessionHttpApi.init")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof InitPayload.Type
    }) {
      yield* requireInput(ctx.params.sessionID)
      yield* promptSvc
        .command({
          sessionID: ctx.params.sessionID,
          messageID: ctx.payload.messageID,
          model: `${ctx.payload.providerID}/${ctx.payload.modelID}`,
          command: Command.Default.INIT,
          arguments: "",
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return true
    })

    // share/unshare errors aren't all client-induced — storage and network
    // failures from SessionShare are real possibilities. Map to a typed 500
    // (matches the legacy route behavior which routed any failure through
    // ErrorMiddleware → NamedError.Unknown 500) instead of blanket-mapping
    // every failure to a 400 BadRequest.
    const share = Effect.fn("SessionHttpApi.share")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc.share(ctx.params.sessionID).pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const unshare = Effect.fn("SessionHttpApi.unshare")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc
        .unshare(ctx.params.sessionID)
        .pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const summarize = Effect.fn("SessionHttpApi.summarize")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SummarizePayload.Type
    }) {
      yield* requireInput(ctx.params.sessionID)
      yield* SessionError.mapBusy(runState.assertNotBusy(ctx.params.sessionID))
      yield* revertSvc.cleanup(yield* requireSession(ctx.params.sessionID))
      const messages = yield* SessionError.mapStorageNotFound(session.messages({ sessionID: ctx.params.sessionID }))
      const defaultAgent = yield* agentSvc.defaultAgent()
      const currentAgent = messages.findLast((message) => message.info.role === "user")?.info.agent ?? defaultAgent

      yield* compactSvc.create({
        sessionID: ctx.params.sessionID,
        agent: currentAgent,
        model: {
          providerID: ctx.payload.providerID,
          modelID: ctx.payload.modelID,
        },
        auto: ctx.payload.auto ?? false,
      })
      yield* promptSvc.loop({ sessionID: ctx.params.sessionID })
      return true
    })

    const captureContextLocale = Effect.fn("SessionHttpApi.captureContextLocale")(function* (sessionID: SessionID) {
      const request = yield* HttpServerRequest.HttpServerRequest
      const locale = parseUILocale(request.headers[UI_LOCALE_HEADER])
      if (!locale) return
      setContextLocale(sessionID, locale)
      log.info("request context locale captured", { sessionID, locale })
    })

    const prompt = Effect.fn("SessionHttpApi.prompt")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* requireInput(ctx.params.sessionID, true)
      yield* captureContextLocale(ctx.params.sessionID)
      const message = yield* promptSvc
        .prompt({
          ...ctx.payload,
          sessionID: ctx.params.sessionID,
        })
        .pipe(
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause)
            if (error instanceof AcpChannelError)
              return Effect.fail(new InvalidRequestError({ message: error.message }))
            if (!Provider.ModelNotFoundError.isInstance(error)) {
              // Preserve the original failure; only the known model-selection defect is client-actionable.
              return Effect.failCause(cause as unknown as Cause.Cause<InvalidRequestError>)
            }
            const hint = error.suggestions?.length ? ` Did you mean: ${error.suggestions.join(", ")}?` : ""
            log.error("prompt model not found", {
              sessionID: ctx.params.sessionID,
              providerID: error.providerID,
              modelID: error.modelID,
              suggestions: error.suggestions,
            })
            return Effect.fail(
              new InvalidRequestError({
                message: `Model not found: ${error.providerID}/${error.modelID}.${hint}`,
              }),
            )
          }),
        )
        .pipe(
          Effect.mapError((error) => (error instanceof InvalidRequestError ? error : new HttpApiError.BadRequest({}))),
        )
        .pipe(mapFork)
      return HttpServerResponse.stream(Stream.make(JSON.stringify(message)).pipe(Stream.encodeText), {
        contentType: "application/json",
      })
    })

    const deliver = Effect.fn("SessionHttpApi.deliver")(function* (input: SessionPrompt.PromptInput) {
      yield* RunSubmission.deliver(input, promptSvc.prompt(input)).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (input.messageID && (exit._tag === "Success" || !Cause.hasInterrupts(exit.cause)))
              RunSubmission.finish(input.messageID)
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const error = promptAsyncErrorDetails(cause)
            yield* Effect.logError("prompt_async failed").pipe(
              Effect.annotateLogs({ sessionID: input.sessionID, cause, error }),
            )
            const failure = Cause.squash(cause)
            yield* bus.publish(Session.Event.Error, {
              sessionID: input.sessionID,
              error: new NamedError.Unknown({
                message: failure instanceof AcpChannelError ? failure.message : Cause.pretty(cause),
              }).toObject(),
            })
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
    })
    const detach = (yield* RunMonitor.Service).attach(deliver)
    yield* Effect.addFinalizer(() => Effect.sync(detach))
    const promptAsync = Effect.fn("SessionHttpApi.promptAsync")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* requireInput(ctx.params.sessionID, true)
      // A ready fork's first channel activation can still be refused by an
      // external writer. Resolve that no-input failure before acknowledging 204.
      if (SessionLineage.byTarget(ctx.params.sessionID) && (yield* requireSession(ctx.params.sessionID)).channel)
        yield* mapFork(channelSvc.options(ctx.params.sessionID))
      yield* captureContextLocale(ctx.params.sessionID)
      const input = yield* RunSubmission.admit({ ...ctx.payload, sessionID: ctx.params.sessionID })
      if (input) yield* deliver(input)
      return HttpApiSchema.NoContent.make()
    })

    const channelOptions = Effect.fn("SessionHttpApi.channelOptions")(function* (ctx: {
      params: { sessionID: SessionID }
    }) {
      const current = yield* requireSession(ctx.params.sessionID)
      if (!current.channel)
        return yield* new InvalidRequestError({ message: "Session is not bound to an external channel" })
      return yield* channelSvc
        .options(ctx.params.sessionID)
        .pipe(Effect.catchCause((cause) => Effect.fail(new InvalidRequestError({ message: Cause.pretty(cause) }))))
    })

    const channelUpdate = Effect.fn("SessionHttpApi.channelUpdate")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ChannelUpdateInput.Type
    }) {
      const current = yield* requireSession(ctx.params.sessionID)
      if (!current.channel)
        return yield* new InvalidRequestError({ message: "Session is not bound to an external channel" })
      yield* channelSvc.update({ sessionID: ctx.params.sessionID, ...ctx.payload }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const message = causeMessage(cause)
            yield* Effect.logWarning("session channel update failed").pipe(
              Effect.annotateLogs({ sessionID: ctx.params.sessionID, message, cause: Cause.pretty(cause) }),
            )
            return yield* Effect.fail(new InvalidRequestError({ message }))
          }),
        ),
      )
      return true
    })

    const flush = Effect.fn("SessionHttpApi.flush")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireInput(ctx.params.sessionID)
      // Jump the queue: gracefully interrupt the in-flight step and restart the
      // run so pending user prompts are served immediately. Forked like
      // prompt_async so the HTTP call returns without awaiting the restarted run.
      yield* promptSvc.flush(ctx.params.sessionID).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const error = promptAsyncErrorDetails(cause)
            yield* Effect.logError("flush failed").pipe(
              Effect.annotateLogs({ sessionID: ctx.params.sessionID, cause, error }),
            )
            yield* bus.publish(Session.Event.Error, {
              sessionID: ctx.params.sessionID,
              error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
            })
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      return HttpApiSchema.NoContent.make()
    })

    const externalSession = Effect.fn("SessionHttpApi.externalSession")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ExternalSessionPayload.Type
    }) {
      const parent = yield* requireSession(ctx.params.sessionID)
      if (!directoryEquals(parent.directory, yield* InstanceState.directory))
        return yield* new HttpApiError.BadRequest({})
      return yield* external
        .importHistory(parent, ctx.payload.messageID, ctx.payload.partID)
        .pipe(Effect.catchCause(() => Effect.fail(new HttpApiError.BadRequest({}))))
    })

    const externalControl = Effect.fn("SessionHttpApi.externalControl")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ExternalControlPayload.Type
    }) {
      const child = yield* requireSession(ctx.params.sessionID)
      const directory = yield* InstanceState.directory
      if (!directoryEquals(child.directory, directory))
        return yield* new InvalidRequestError({ message: "External session belongs to another directory" })
      return yield* external
        .control(child, ctx.payload.action, ctx.payload.message, ctx.payload.requestID)
        .pipe(Effect.catchCause((cause) => Effect.fail(new InvalidRequestError({ message: Cause.pretty(cause) }))))
    })

    const advisorInterventionStart = Effect.fn("SessionHttpApi.advisorInterventionStart")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof AdvisorInterventionPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      if (!startAdvisorIntervention({ sessionID: ctx.params.sessionID, callID: ctx.payload.callID })) {
        return yield* new HttpApiError.BadRequest({})
      }
      return true
    })

    const advisorInterventionMessage = Effect.fn("SessionHttpApi.advisorInterventionMessage")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof AdvisorInterventionMessagePayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      if (!sendAdvisorIntervention({ ...ctx.payload, sessionID: ctx.params.sessionID })) {
        return yield* new HttpApiError.BadRequest({})
      }
      return true
    })

    const advisorInterventionFinish = Effect.fn("SessionHttpApi.advisorInterventionFinish")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof AdvisorInterventionPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      if (!finishAdvisorIntervention({ sessionID: ctx.params.sessionID, callID: ctx.payload.callID })) {
        return yield* new HttpApiError.BadRequest({})
      }
      return true
    })

    const command = Effect.fn("SessionHttpApi.command")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof CommandPayload.Type
    }) {
      yield* requireInput(ctx.params.sessionID)
      yield* captureContextLocale(ctx.params.sessionID)
      return yield* promptSvc
        .command({ ...ctx.payload, sessionID: ctx.params.sessionID })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
        .pipe(mapFork)
    })

    const shell = Effect.fn("SessionHttpApi.shell")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ShellPayload.Type
    }) {
      yield* requireInput(ctx.params.sessionID)
      yield* captureContextLocale(ctx.params.sessionID)
      return yield* mapFork(SessionError.mapBusy(promptSvc.shell({ ...ctx.payload, sessionID: ctx.params.sessionID })))
    })

    const revert = Effect.fn("SessionHttpApi.revert")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof RevertPayload.Type
    }) {
      yield* requireRegularSession(ctx.params.sessionID)
      return yield* revertSvc.revert({ sessionID: ctx.params.sessionID, ...ctx.payload }).pipe(
        Effect.catchTags({
          NotFoundError: (error) => SessionError.mapStorageNotFound(Effect.fail(error)),
          SessionBusyError: (error) => SessionError.mapBusy(Effect.fail(error)),
        }),
      )
    })

    const unrevert = Effect.fn("SessionHttpApi.unrevert")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireRegularSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(revertSvc.unrevert({ sessionID: ctx.params.sessionID }))
    })

    const permissionRespond = Effect.fn("SessionHttpApi.permissionRespond")(function* (ctx: {
      params: { sessionID: SessionID; permissionID: PermissionID }
      payload: typeof PermissionResponsePayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* permissionSvc.reply({ requestID: ctx.params.permissionID, reply: ctx.payload.response }).pipe(
        Effect.catchTag("Permission.NotFoundError", (error) =>
          Effect.fail(
            new PermissionNotFoundError({
              requestID: String(error.requestID),
              message: `Permission request not found: ${error.requestID}`,
            }),
          ),
        ),
      )
      return true
    })

    const deleteMessage = Effect.fn("SessionHttpApi.deleteMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      const info = yield* requireSession(ctx.params.sessionID)
      if (info.channel) {
        const removed = yield* channelSvc.deleteQueuedMessage(
          ctx.params.sessionID,
          ctx.params.messageID,
          session.removeMessage(ctx.params),
        )
        if (removed) return true
      }
      yield* SessionError.mapBusy(
        runState.deleteMessage(ctx.params.sessionID, ctx.params.messageID, session.removeMessage(ctx.params)),
      )
      return true
    })

    const deletePart = Effect.fn("SessionHttpApi.deletePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* session.removePart(ctx.params)
      return true
    })

    const updatePart = Effect.fn("SessionHttpApi.updatePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
      payload: typeof MessageV2.Part.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const payload = ctx.payload as MessageV2.Part
      if (
        payload.id !== ctx.params.partID ||
        payload.messageID !== ctx.params.messageID ||
        payload.sessionID !== ctx.params.sessionID
      ) {
        return yield* new HttpApiError.BadRequest({})
      }
      return yield* session.updatePart(payload)
    })

    const complete = Effect.fn("SessionHttpApi.complete")(function* (ctx: { payload: typeof CompletePayload.Type }) {
      return yield* promptSvc.complete(ctx.payload)
    })
    const generateTitle = Effect.fn("SessionHttpApi.generateTitle")(function* (ctx: {
      params: { sessionID: SessionID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* promptSvc
        .generateTitle({ sessionID: ctx.params.sessionID, force: true })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
    })

    return handlers
      .handle("list", list)
      .handle("graph", graph)
      .handle("forkCapabilities", forkCapabilities)
      .handle("forkPreview", forkPreview)
      .handle("forkOperation", forkOperation)
      .handle("forkRetry", forkRetry)
      .handle("forkCancel", forkCancel)
      .handle("status", status)
      .handle("complete", complete)
      .handle("get", get)
      .handle("children", children)
      .handle("mathWorkers", mathWorkers)
      .handle("mathDetails", mathDetails)
      .handle("mathFactGraph", mathFactGraph)
      .handle("mathWorkerEnsure", mathWorkerEnsure)
      .handle("mathWorkerStop", mathWorkerStop)
      .handle("mathWorkerEvent", mathWorkerEvent)
      .handle("mathWorkerTaskGet", mathWorkerTaskGet)
      .handle("mathWorkerTaskUpdate", mathWorkerTaskUpdate)
      .handle("todo", todo)
      .handle("diff", diff)
      .handle("messages", messages)
      .handle("userMessageIndex", userMessageIndex)
      .handle("overview", overview)
      .handle("message", message)
      .handleRaw("create", createRaw)
      .handle("remove", remove)
      .handle("update", update)
      .handleRaw("fork", forkRaw)
      .handle("transfer", ({ params, payload }) =>
        transfer.transfer({ sessionID: params.sessionID, ...payload }).pipe(
          Effect.mapError((error) => {
            if (error instanceof SessionTransfer.InvalidTarget)
              return new InvalidRequestError({ message: error.message, field: "targetDirectory" })
            if (error instanceof SessionTransfer.Unsupported)
              return new ConflictError({ message: error.message, resource: "session" })
            if (error instanceof Session.BusyError)
              return new SessionBusyError({ sessionID: error.sessionID, message: "The session is still running." })
            return notFound(error.message)
          }),
        ),
      )
      .handleRaw("abort", abortRaw)
      .handle("channel", channelOptions)
      .handle("channelUpdate", channelUpdate)
      .handle("flush", flush)
      .handleRaw("stopAfterStep", stopAfterStepRaw)
      .handle("clearStopAfterStep", clearStopAfterStep)
      .handle("hooks", hooks)
      .handle("hookControl", hookControl)
      .handle("init", init)
      .handle("share", share)
      .handle("unshare", unshare)
      .handle("summarize", summarize)
      .handle("generateTitle", generateTitle)
      .handle("prompt", prompt)
      .handle("promptAsync", promptAsync)
      .handle("advisorInterventionStart", advisorInterventionStart)
      .handle("advisorInterventionMessage", advisorInterventionMessage)
      .handle("advisorInterventionFinish", advisorInterventionFinish)
      .handle("externalSession", externalSession)
      .handle("externalControl", externalControl)
      .handle("command", command)
      .handle("shell", shell)
      .handle("revert", revert)
      .handle("unrevert", unrevert)
      .handle("permissionRespond", permissionRespond)
      .handle("deleteMessage", deleteMessage)
      .handle("deletePart", deletePart)
      .handle("updatePart", updatePart)
      .handle("quickQAList", ({ query }) =>
        Effect.sync(() => SessionQuickQA.list(query.sessionIDs.split(","))),
      )
      .handle("quickQAUpsert", ({ params, payload }) =>
        Effect.sync(() => SessionQuickQA.upsert({ ...payload, id: params.qaID })),
      )
      .handle("quickQARemove", ({ params }) =>
        Effect.sync(() => SessionQuickQA.remove(params.qaID)),
      )
  }),
).pipe(Layer.provide(SessionInput.defaultLayer))
