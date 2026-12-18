import { afterEach, describe, expect } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Cause, Effect, Exit, Layer } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { registerAdapter } from "../../src/control-plane/adapters"
import type { WorkspaceAdapter } from "../../src/control-plane/types"
import { Workspace } from "../../src/control-plane/workspace"
import { PermissionID } from "../../src/permission/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceBootstrap as InstanceBootstrapService } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { Server } from "../../src/server/server"
import * as HttpSessionError from "../../src/server/routes/instance/httpapi/handlers/session-errors"
import { SessionPaths } from "../../src/server/routes/instance/httpapi/groups/session"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { SessionLineage } from "@/session/lineage"
import * as RunOwner from "@/session/run-owner"
import { RunOwnerTable } from "@/session/run-owner.sql"
import * as RunScope from "@/session/run-scope"
import { SessionForkTable } from "@/session/lineage.sql"
import { MessageID, PartID, SessionID, type SessionID as SessionIDType } from "../../src/session/schema"
import { MessageV2 } from "../../src/session/message-v2"
import { Database } from "@/storage/db"
import { SessionMessageTable, SessionTable } from "@/session/session.sql"
import { SessionMessage } from "@opencode-ai/core/session-message"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import * as DateTime from "effect/DateTime"
import * as Log from "@opencode-ai/core/util/log"
import { desc, eq, sql } from "drizzle-orm"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { GlobalBus } from "@/bus/global"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { getContextLocale } from "@/session/context-locale"
import { UI_LOCALE_HEADER } from "@opencode-ai/core/locale"

void Log.init({ print: false })

const originalWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
const workspaceLayer = Workspace.defaultLayer.pipe(
  Layer.provide(InstanceStore.defaultLayer),
  Layer.provide(InstanceBootstrap.defaultLayer),
)
const instanceStoreLayer = InstanceStore.defaultLayer.pipe(
  Layer.provide(
    Layer.succeed(InstanceBootstrapService.Service, InstanceBootstrapService.Service.of({ run: Effect.void })),
  ),
)
const it = testEffect(
  Layer.mergeAll(
    instanceStoreLayer,
    Project.defaultLayer,
    Session.defaultLayer,
    workspaceLayer,
    SessionStatus.defaultLayer,
  ),
)

function app() {
  return Server.Default().app
}

function pathFor(path: string, params: Record<string, string>) {
  return Object.entries(params).reduce((result, [key, value]) => result.replace(`:${key}`, value), path)
}

function createSession(input?: Session.CreateInput) {
  return Session.use.create(input)
}

const setSessionUpdated = (sessionID: SessionIDType, time: number) =>
  Effect.sync(() =>
    Database.use((db) =>
      db.update(SessionTable).set({ time_updated: time }).where(eq(SessionTable.id, sessionID)).run(),
    ),
  )

function createTextMessage(sessionID: SessionIDType, text: string) {
  return Effect.gen(function* () {
    const svc = yield* Session.Service
    const info = yield* svc.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID,
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      time: { created: Date.now() },
    })
    const part = yield* svc.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: info.id,
      type: "text",
      text,
    })
    return { info, part }
  })
}

const localAdapter = (directory: string): WorkspaceAdapter => ({
  name: "Local Test",
  description: "Create a local test workspace",
  configure: (info) => ({ ...info, name: "local-test", directory }),
  create: async () => {
    await mkdir(directory, { recursive: true })
  },
  async remove() {},
  target: () => ({ type: "local" as const, directory }),
})

const createLocalWorkspace = (input: { projectID: Project.Info["id"]; type: string; directory: string }) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      registerAdapter(input.projectID, input.type, localAdapter(input.directory))
      return yield* Workspace.Service.use((svc) =>
        svc.create({
          type: input.type,
          branch: null,
          extra: null,
          projectID: input.projectID,
        }),
      )
    }),
    (info) => Workspace.use.remove(info.id).pipe(Effect.ignore),
  )

const insertLegacyAssistantMessage = (sessionID: SessionIDType, time = 1) =>
  Effect.sync(() => {
    const message = new SessionMessage.Assistant({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: "build",
      model: {
        id: ModelV2.ID.make("model"),
        providerID: ProviderV2.ID.make("provider"),
        variant: ModelV2.VariantID.make("default"),
      },
      time: { created: DateTime.makeUnsafe(time) },
      content: [],
    })
    Database.use((db) => {
      const previous = db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(desc(SessionMessageTable.seq))
        .get()
      const seq = (previous?.seq ?? -1) + 1
      // eslint-disable-next-line no-console
      console.log(`[httpapi-session.fixture] insert legacy assistant sessionID=${sessionID} seq=${seq}`)
      return db
        .insert(SessionMessageTable)
        .values([
          {
            id: message.id,
            session_id: sessionID,
            seq,
            type: message.type,
            time_created: time,
            data: {
              time: { created: time },
              agent: message.agent,
              model: message.model,
              content: message.content,
            } as NonNullable<(typeof SessionMessageTable.$inferInsert)["data"]>,
          },
        ])
        .run()
    })
  })

const insertCorruptV2Message = (sessionID: SessionIDType, time = 1) =>
  Effect.sync(() =>
    Database.use((db) => {
      const previous = db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(desc(SessionMessageTable.seq))
        .get()
      const seq = (previous?.seq ?? -1) + 1
      // eslint-disable-next-line no-console
      console.log(`[httpapi-session.fixture] insert corrupt v2 sessionID=${sessionID} seq=${seq}`)
      return db
        .insert(SessionMessageTable)
        .values([
          {
            id: SessionMessage.ID.create(),
            session_id: sessionID,
            seq,
            type: "assistant",
            time_created: time,
            data: {} as NonNullable<(typeof SessionMessageTable.$inferInsert)["data"]>,
          },
        ])
        .run()
    }),
  )

const setLegacySummaryDiff = (sessionID: SessionIDType) =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .update(SessionTable)
        .set({
          summary_additions: 1,
          summary_deletions: 0,
          summary_files: 1,
          summary_diffs: [{ additions: 1, deletions: 0 }],
        })
        .where(eq(SessionTable.id, sessionID))
        .run(),
    ),
  )

const getWorkspaceID = (sessionID: SessionIDType) =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .select({ workspaceID: SessionTable.workspace_id })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get(),
    ),
  )

const clearSessionPath = (sessionID: SessionIDType) =>
  Effect.sync(() =>
    Database.use((db) => db.update(SessionTable).set({ path: null }).where(eq(SessionTable.id, sessionID)).run()),
  )

function request(path: string, init?: RequestInit) {
  return Effect.promise(async () => app().request(path, init))
}

function json<T>(response: Response) {
  return Effect.promise(async () => {
    if (response.status !== 200) throw new Error(await response.text())
    return (await response.json()) as T
  })
}

function responseJson(response: Response) {
  return Effect.promise(() => response.json())
}

function requestJson<T>(path: string, init?: RequestInit) {
  return request(path, init).pipe(Effect.flatMap(json<T>))
}

function transferSession(sessionID: SessionIDType, directory: string, targetDirectory: string, mode: "move" | "copy") {
  return request(`${pathFor(SessionPaths.transfer, { sessionID })}?${new URLSearchParams({ directory })}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ targetDirectory, mode }),
  })
}

afterEach(async () => {
  Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})

describe("session HttpApi", () => {
  it.instance("fork payload preserves stable request IDs and returns declared strategy conflicts", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const source = yield* createSession({ title: "HTTP fork" })
      const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
      const url = pathFor(SessionPaths.fork, { sessionID: source.id })
      const input = {
        requestID: "http-idempotent-fork",
        strategy: "native-copy",
        anchor: { kind: "end", basis: "local-snapshot" },
        target: { backend: "native" },
      }
      const first = yield* requestJson<Session.Info>(url, { headers, method: "POST", body: JSON.stringify(input) })
      const again = yield* requestJson<Session.Info>(url, { headers, method: "POST", body: JSON.stringify(input) })
      expect(again.id).toBe(first.id)
      expect(first.parentID).toBeUndefined()
      const conflict = yield* request(url, {
        headers,
        method: "POST",
        body: JSON.stringify({ ...input, strategy: "context-seed" }),
      })
      expect(conflict.status).toBe(409)
      expect(yield* responseJson(conflict)).toMatchObject({ _tag: "SessionForkError", code: "IDEMPOTENCY_CONFLICT" })
    }),
  )

  it.instance("copies conversation into a registered non-git project without transferring runtime settings", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const target = yield* tmpdirScoped()
      const { project, location } = yield* Project.use.fromDirectory(target, { visibility: "user" })
      const source = yield* createSession({ title: "Transfer copy", agent: "build" })
      const original = yield* createTextMessage(source.id, "Keep this conversation")
      yield* Session.use.updateMessage({
        id: MessageID.ascending(),
        sessionID: source.id,
        role: "assistant",
        parentID: original.info.id,
        agent: "build",
        mode: "build",
        modelID: ModelID.make("test"),
        providerID: ProviderID.make("test"),
        path: { cwd: directory, root: directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: original.info.time.created + 1, completed: original.info.time.created + 1 },
        finish: "stop",
      })
      yield* Session.use.setPermission({
        sessionID: source.id,
        permission: [{ permission: "edit", pattern: "*", action: "allow" }],
      })
      yield* insertLegacyAssistantMessage(source.id)

      const fork = yield* Session.use.fork({ sessionID: source.id })
      const response = yield* transferSession(source.id, directory, target, "copy")
      const copy = yield* json<Session.Info>(response)
      expect(copy).toMatchObject({
        projectID: project.id,
        locationID: location.id,
        directory: target,
        path: "",
        title: source.title,
      })
      expect(copy.id).not.toBe(source.id)
      expect(copy.permission).toBeUndefined()
      expect(copy.agent).toBeUndefined()
      expect(copy.injectTaskContext).toBe(false)
      expect(copy.id).not.toBe(fork.id)
      const forkInfo = SessionLineage.byTarget(fork.id)!
      expect(forkInfo.origin).toBe("fork")
      expect(SessionLineage.byTarget(copy.id)).toMatchObject({
        sourceSessionID: source.id,
        strategy: "native-copy",
        origin: "transfer-copy",
        requestedAnchor: forkInfo.requestedAnchor,
        resolvedAnchor: {
          digest: forkInfo.resolvedAnchor.digest,
          count: 2,
          cutoffID: forkInfo.resolvedAnchor.cutoffID,
        },
        status: "ready",
      })
      expect((yield* Session.use.get(source.id)).directory).toBe(directory)
      const [message, reply] = yield* Session.use.messages({ sessionID: copy.id })
      expect(reply.info).toMatchObject({ role: "assistant", parentID: message.info.id, sessionID: copy.id })
      expect(reply.info.id).not.toBe(forkInfo.resolvedAnchor.cutoffID)
      expect(message.info.id).not.toBe(original.info.id)
      expect(message.parts[0]).toMatchObject({
        type: "text",
        text: "Keep this conversation",
        sessionID: copy.id,
        messageID: message.info.id,
      })
      expect(message.parts[0].id).not.toBe(original.part.id)
      const copiedLegacy = Database.use((db) =>
        db.select().from(SessionMessageTable).where(eq(SessionMessageTable.session_id, copy.id)).all(),
      )
      // The copied legacy prefix is authoritative. Do not guess a mapping to
      // the unrelated v2 fixture assistant by its timestamp or text.
      expect(copiedLegacy).toMatchObject([
        { type: "user", seq: 0, data: { text: "Keep this conversation" } },
        { type: "assistant", seq: 1 },
      ])
    }),
  )

  it.instance("copy rejects an unanswered tail and copies only the visible prefix after revert", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const target = yield* tmpdirScoped()
      const { project } = yield* Project.use.fromDirectory(target, { visibility: "user" })
      const source = yield* createSession()
      const { info } = yield* createTextMessage(source.id, "unfinished")
      const targets = () =>
        Database.use((db) =>
          db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.project_id, project.id)).all(),
        )
      const before = targets()
      expect((yield* transferSession(source.id, directory, target, "copy")).status).toBe(409)
      expect(targets()).toEqual(before)
      yield* Session.use.setRevert({
        sessionID: source.id,
        revert: { messageID: info.id },
        summary: { additions: 0, deletions: 0, files: 0 },
      })
      const copy = yield* json<Session.Info>(yield* transferSession(source.id, directory, target, "copy"))
      expect(yield* Session.use.messages({ sessionID: copy.id })).toHaveLength(0)
      expect(SessionLineage.byTarget(copy.id)?.resolvedAnchor.count).toBe(0)
      expect(yield* Session.use.messages({ sessionID: source.id })).toHaveLength(1)
    }),
  )

  it.instance("rolls back a transfer copy when the final lineage write fails", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const target = yield* tmpdirScoped()
      const { project } = yield* Project.use.fromDirectory(target, { visibility: "user" })
      const source = yield* createSession()
      const snapshot = () =>
        Database.use((db) => ({
          targets: db
            .select({ id: SessionTable.id })
            .from(SessionTable)
            .where(eq(SessionTable.project_id, project.id))
            .all(),
          edges: db
            .select({ id: SessionForkTable.id })
            .from(SessionForkTable)
            .where(eq(SessionForkTable.source_session_id, source.id))
            .all(),
        }))
      const before = snapshot()
      Database.use((db) =>
        db.run(sql`CREATE TEMP TRIGGER fail_transfer_ready BEFORE UPDATE ON session_fork
        WHEN NEW.status = 'ready' BEGIN SELECT RAISE(ABORT, 'injected ready failure'); END`),
      )
      try {
        expect((yield* transferSession(source.id, directory, target, "copy")).status).toBe(500)
        expect(snapshot()).toEqual(before)
      } finally {
        Database.use((db) => db.run(sql`DROP TRIGGER fail_transfer_ready`))
      }
      const retry = yield* json<Session.Info>(yield* transferSession(source.id, directory, target, "copy"))
      expect(SessionLineage.byTarget(retry.id)?.status).toBe("ready")
    }),
  )

  it.instance("moves a session in place and notifies both directories without deleting its history", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const target = yield* tmpdirScoped({ git: true })
      const { project, location } = yield* Project.use.fromDirectory(target, { visibility: "user" })
      const source = yield* createSession({ title: "Transfer move" })
      const { info, part } = yield* createTextMessage(source.id, "Do not cascade-delete me")
      const branch = yield* Session.use.fork({ sessionID: source.id, messageID: info.id })
      const patch = yield* Session.use.updatePart({
        id: PartID.ascending(),
        messageID: info.id,
        sessionID: source.id,
        type: "patch",
        hash: "old-snapshot",
        files: [path.join(directory, "history.txt")],
      })
      yield* Session.use.setRevert({
        sessionID: source.id,
        revert: { messageID: info.id },
        summary: { additions: 0, deletions: 0, files: 0 },
      })
      yield* Session.use.touch(source.id)
      const events: { directory?: string; type: string }[] = []
      const listener = (event: Parameters<Parameters<typeof GlobalBus.on<"event">>[1]>[0]) => {
        if (event.payload.properties?.sessionID === source.id)
          events.push({ directory: event.directory, type: event.payload.type })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => GlobalBus.on("event", listener)),
        () =>
          Effect.sync(() => {
            GlobalBus.off("event", listener)
          }),
      )
      const response = yield* transferSession(source.id, directory, target, "move")
      const moved = yield* json<Session.Info>(response)
      expect(moved).toMatchObject({
        id: source.id,
        projectID: project.id,
        locationID: location.id,
        directory: target,
        path: "",
      })
      expect(moved.revert).toBeUndefined()
      expect(SessionLineage.byTarget(branch.id)).toMatchObject({
        source: { directory: target, locationID: location.id },
      })
      expect(SessionLineage.byTarget(branch.id)?.sourceDeleted).toBeUndefined()
      const [message] = yield* Session.use.messages({ sessionID: moved.id })
      expect(message.info.id).toBe(info.id)
      expect(message.parts).toEqual([part, { ...patch, historical: true }])
      expect(events).toEqual([
        { directory: target, type: "session.fork.endpoint.located" },
        { directory, type: "session.deleted" },
        { directory: target, type: "session.created" },
      ])
      expect((yield* transferSession(source.id, directory, target, "move")).status).toBe(404)
    }),
  )

  it.instance("rejects wrong sources, unknown targets and sessions with children", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const target = yield* tmpdirScoped()
      const source = yield* createSession()
      expect((yield* transferSession(source.id, directory, target, "copy")).status).toBe(400)
      yield* Project.use.fromDirectory(target, { visibility: "user" })
      expect((yield* transferSession(source.id, target, directory, "copy")).status).toBe(404)
      expect((yield* transferSession(source.id, directory, directory, "move")).status).toBe(400)
      yield* createSession({ parentID: source.id })
      const conflict = yield* transferSession(source.id, directory, target, "move")
      expect(conflict.status).toBe(409)
      expect(yield* responseJson(conflict)).toMatchObject({ message: expect.stringContaining("child session") })
      expect((yield* Session.use.get(source.id)).directory).toBe(directory)
    }),
  )

  it.instance("rejects a session with an active background shell", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const target = yield* tmpdirScoped()
      yield* Project.use.fromDirectory(target, { visibility: "user" })
      const source = yield* createSession()
      const headers = { "x-opencode-directory": directory, "content-type": "application/json" }
      yield* Effect.acquireRelease(
        requestJson<{ id: string }>("/background-shell", {
          method: "POST",
          headers,
          body: JSON.stringify({ sessionID: source.id, command: "sleep 30", background: true }),
        }),
        (shell) => request(`/background-shell/${shell.id}`, { method: "DELETE", headers }),
      )
      const response = yield* transferSession(source.id, directory, target, "move")
      expect(response.status).toBe(409)
      expect(yield* responseJson(response)).toMatchObject({ _tag: "SessionBusyError", sessionID: source.id })
      expect((yield* Session.use.get(source.id)).directory).toBe(directory)
    }),
  )

  it.instance(
    "prompt endpoints capture the UI locale without changing message text",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        for (const endpoint of [SessionPaths.prompt, SessionPaths.promptAsync]) {
          const session = yield* createSession({ title: "UI locale HTTP test" })
          for (const locale of ["zh", "en", "unsupported", undefined]) {
            const text = "原文保持不变：Z=q^{-c/24} I"
            const messageID = MessageID.ascending()
            const response = yield* request(pathFor(endpoint, { sessionID: session.id }), {
              method: "POST",
              headers: {
                "x-opencode-directory": test.directory,
                "content-type": "application/json",
                ...(locale ? { [UI_LOCALE_HEADER]: locale } : {}),
              },
              body: JSON.stringify({ messageID, noReply: true, agent: "build", parts: [{ type: "text", text }] }),
            })
            expect(response.status).toBe(endpoint === SessionPaths.prompt ? 200 : 204)
            yield* Effect.promise(() => response.text())
            expect(getContextLocale(session.id)).toBe(locale === "zh" ? "zh" : "en")
            const message = yield* pollWithTimeout(
              Effect.gen(function* () {
                const messages = yield* (yield* Session.Service).messages({ sessionID: session.id })
                return messages.find((message) => message.info.id === messageID)
              }),
              "prompt message was not persisted",
            )
            expect(message.parts.some((part) => part.type === "text" && part.text === text)).toBe(true)
          }
        }
      }),
    {
      config: {
        model: "test/test-model",
        provider: {
          test: {
            npm: "@ai-sdk/openai-compatible",
            models: { "test-model": { name: "Test Model" } },
            options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" },
          },
        },
      },
    },
  )

  it.effect("maps busy sessions to public session busy errors", () =>
    Effect.gen(function* () {
      const sessionID = SessionID.descending()
      const exit = yield* HttpSessionError.mapBusy(Effect.fail(new Session.BusyError({ sessionID }))).pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "SessionBusyError",
          sessionID,
          message: `Session is busy: ${sessionID}`,
        })
      }
    }),
  )

  it.instance(
    "returns declared not found errors for read routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const missingSession = SessionID.descending()
        const missingSessionBody = {
          name: "NotFoundError",
          data: { message: `Session not found: ${missingSession}` },
        }

        const get = yield* request(pathFor(SessionPaths.get, { sessionID: missingSession }), { headers })
        expect(get.status).toBe(404)
        expect(yield* responseJson(get)).toEqual(missingSessionBody)

        const children = yield* request(pathFor(SessionPaths.children, { sessionID: missingSession }), { headers })
        expect(children.status).toBe(404)
        expect(yield* responseJson(children)).toEqual(missingSessionBody)

        const todo = yield* request(pathFor(SessionPaths.todo, { sessionID: missingSession }), { headers })
        expect(todo.status).toBe(404)
        expect(yield* responseJson(todo)).toEqual(missingSessionBody)

        const messages = yield* request(pathFor(SessionPaths.messages, { sessionID: missingSession }), { headers })
        expect(messages.status).toBe(404)
        expect(yield* responseJson(messages)).toEqual(missingSessionBody)

        const remove = yield* request(pathFor(SessionPaths.remove, { sessionID: missingSession }), {
          headers,
          method: "DELETE",
        })
        expect(remove.status).toBe(404)
        expect(yield* responseJson(remove)).toEqual(missingSessionBody)

        const prompt = yield* request(pathFor(SessionPaths.prompt, { sessionID: missingSession }), {
          headers: { ...headers, "content-type": "application/json" },
          method: "POST",
          body: JSON.stringify({ agent: "build", noReply: true, parts: [{ type: "text", text: "hello" }] }),
        })
        expect(prompt.status).toBe(404)
        expect(yield* responseJson(prompt)).toEqual(missingSessionBody)

        const abort = yield* request(pathFor(SessionPaths.abort, { sessionID: missingSession }), {
          headers,
          method: "POST",
        })
        expect(abort.status).toBe(200)
        expect(yield* responseJson(abort)).toBe(true)

        const session = yield* createSession({ title: "missing message" })
        const missingMessage = MessageID.ascending()
        const message = yield* request(
          pathFor(SessionPaths.message, { sessionID: session.id, messageID: missingMessage }),
          { headers },
        )
        expect(message.status).toBe(404)
        expect(yield* responseJson(message)).toEqual({
          name: "NotFoundError",
          data: { message: `Message not found: ${missingMessage}` },
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance("reads the current run snapshot and falls back to busy for an older owner", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const session = yield* createSession()
      const statusSvc = yield* SessionStatus.Service
      const read = () =>
        requestJson<Record<string, SessionStatus.Info>>(SessionPaths.status, {
          headers: { "x-opencode-directory": directory },
        })
      const status = {
        type: "retry" as const,
        message: "retrying",
        attempt: 1,
        next: 100,
        execution: {
          revision: 1,
          activeUserMessageID: MessageID.ascending(),
          activeAssistantMessageID: MessageID.ascending(),
          queuedUserMessageIDs: [MessageID.ascending()],
        },
      }
      RunOwner.publishStatus(session.id, status)
      expect(yield* read()).toEqual({})
      yield* RunScope.execute(
        session.id,
        "native",
        Effect.gen(function* () {
          expect((yield* read())[session.id]).toEqual({ type: "busy" })
          RunOwner.publishStatus(session.id, status)
          expect((yield* read())[session.id]).toEqual(status)
          expect((yield* read())[session.id]).toEqual(status)
          yield* statusSvc.set(session.id, { type: "busy", stopping: true })
          expect((yield* read())[session.id]).toEqual({ type: "busy", stopping: true, execution: status.execution })
        }),
      )
      expect((yield* read())[session.id]).toEqual({ type: "busy", stopping: true })
      yield* statusSvc.set(session.id, { type: "idle" })
      expect(yield* read()).toEqual({})

      yield* RunScope.execute(
        session.id,
        "native",
        Effect.gen(function* () {
          RunOwner.publishStatus(session.id, status)
          const current = (yield* RunScope.Writer).tokens.get(session.id)
          if (!current) throw new Error("Missing current run")

          // An old binary can advance the owner row while leaving the new column intact.
          Database.use((db) =>
            db
              .update(RunOwnerTable)
              .set({ run_id: "old-binary-run", epoch: current.epoch + 1 })
              .where(eq(RunOwnerTable.session_id, session.id))
              .run(),
          )
          RunOwner.publishStatus(session.id, { ...status, execution: { ...status.execution, revision: 2 } })
          expect((yield* read())[session.id]).toEqual({ type: "busy" })
          const successor = RunOwner.active(session.id)
          if (!successor) throw new Error("Missing simulated successor run")
          expect(RunOwner.release(successor)).toBe(true)
        }),
      )
    }),
  )

  it.instance(
    "serves read routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const parent = yield* createSession({ title: "parent" })
        const child = yield* createSession({ title: "child", parentID: parent.id })
        const message = yield* createTextMessage(parent.id, "hello")
        yield* createTextMessage(parent.id, "world")

        const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?roots=true`, { headers })
        expect(listed.map((item) => item.id)).toContain(parent.id)
        expect(Object.hasOwn(listed[0]!, "parentID")).toBe(false)

        expect(yield* requestJson<Record<string, unknown>>(SessionPaths.status, { headers })).toEqual({})

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.get, { sessionID: parent.id }), { headers }),
        ).toMatchObject({ id: parent.id, title: "parent" })

        expect(
          (yield* requestJson<Session.Info[]>(pathFor(SessionPaths.children, { sessionID: parent.id }), {
            headers,
          })).map((item) => item.id),
        ).toEqual([child.id])

        expect(
          yield* requestJson<unknown[]>(pathFor(SessionPaths.todo, { sessionID: parent.id }), { headers }),
        ).toEqual([])

        expect(
          yield* requestJson<unknown[]>(pathFor(SessionPaths.diff, { sessionID: parent.id }), { headers }),
        ).toEqual([])

        const messages = yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?limit=1`, {
          headers,
        })
        const messagePage = yield* json<MessageV2.WithParts[]>(messages)
        const nextCursor = messages.headers.get("x-next-cursor")
        expect(nextCursor).toBeTruthy()
        expect(messagePage[0]?.parts[0]).toMatchObject({ type: "text" })

        expect(
          (yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?before=${nextCursor}`, {
            headers,
          })).status,
        ).toBe(400)
        expect(
          (yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?limit=1&before=invalid`, {
            headers,
          })).status,
        ).toBe(400)

        expect(
          yield* requestJson<MessageV2.WithParts>(
            pathFor(SessionPaths.message, { sessionID: parent.id, messageID: message.info.id }),
            { headers },
          ),
        ).toMatchObject({ info: { id: message.info.id } })

        yield* insertLegacyAssistantMessage(parent.id)

        expect(
          (yield* requestJson<{ items: SessionMessage.Message[] }>(`/api/session/${parent.id}/message`, { headers }))
            .items,
        ).toMatchObject([{ type: "assistant" }])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns v2 public request errors for cursor and workspace query failures",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const session = yield* createSession({ title: "v2 cursor" })
        yield* insertLegacyAssistantMessage(session.id, 1)
        yield* insertLegacyAssistantMessage(session.id, 2)

        const sessionPage = yield* request(`/api/session?limit=1`, { headers })
        const sessionCursor = (yield* json<{ cursor: { next?: string } }>(sessionPage)).cursor.next
        expect(sessionCursor).toBeTruthy()

        const cursorWithFilter = yield* request(`/api/session?cursor=${sessionCursor}&search=v2`, { headers })
        expect(cursorWithFilter.status).toBe(400)
        expect(yield* responseJson(cursorWithFilter)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Cursor cannot be combined with order or filters",
        })

        const invalidSessionCursor = yield* request(`/api/session?cursor=invalid`, { headers })
        expect(invalidSessionCursor.status).toBe(400)
        expect(yield* responseJson(invalidSessionCursor)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Invalid cursor",
        })

        const mismatchedRouting = yield* request(`/api/session?cursor=${sessionCursor}&directory=/elsewhere`, {
          headers,
        })
        expect(mismatchedRouting.status).toBe(400)
        expect(yield* responseJson(mismatchedRouting)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Cursor does not match requested directory or workspace",
        })

        const invalidWorkspace = yield* request(`/api/session?workspace=bad`, { headers })
        expect(invalidWorkspace.status).toBe(400)
        expect(yield* responseJson(invalidWorkspace)).toMatchObject({
          _tag: "InvalidRequestError",
          message: "Invalid workspace query parameter",
          field: "workspace",
        })

        const messagePage = yield* request(`/api/session/${session.id}/message?limit=1`, { headers })
        const messageCursor = (yield* json<{ cursor: { next?: string } }>(messagePage)).cursor.next
        expect(messageCursor).toBeTruthy()

        const messageCursorWithOrder = yield* request(
          `/api/session/${session.id}/message?cursor=${messageCursor}&order=asc`,
          { headers },
        )
        expect(messageCursorWithOrder.status).toBe(400)
        expect(yield* responseJson(messageCursorWithOrder)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Cursor cannot be combined with order",
        })

        const invalidMessageCursor = yield* request(`/api/session/${session.id}/message?cursor=invalid`, { headers })
        expect(invalidMessageCursor.status).toBe(400)
        expect(yield* responseJson(invalidMessageCursor)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Invalid cursor",
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns v2 public not found errors for missing sessions",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const missing = SessionID.descending()
        const expected = {
          _tag: "SessionNotFoundError",
          sessionID: missing,
          message: `Session not found: ${missing}`,
        }

        const messages = yield* request(`/api/session/${missing}/message`, { headers })
        expect(messages.status).toBe(404)
        expect(yield* responseJson(messages)).toEqual(expected)

        const context = yield* request(`/api/session/${missing}/context`, { headers })
        expect(context.status).toBe(404)
        expect(yield* responseJson(context)).toEqual(expected)

        const compact = yield* request(`/api/session/${missing}/compact`, { method: "POST", headers })
        expect(compact.status).toBe(404)
        expect(yield* responseJson(compact)).toEqual(expected)

        const wait = yield* request(`/api/session/${missing}/wait`, { method: "POST", headers })
        expect(wait.status).toBe(404)
        expect(yield* responseJson(wait)).toEqual(expected)

        const prompt = yield* request(`/api/session/${missing}/prompt`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ prompt: { text: "hello" } }),
        })
        expect(prompt.status).toBe(404)
        expect(yield* responseJson(prompt)).toEqual(expected)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns v2 public unavailable errors for unfinished session mutations",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const session = yield* createSession({ title: "v2 unavailable" })

        const prompt = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ prompt: { text: "hello" } }),
        })
        expect(prompt.status).toBe(503)
        expect(yield* responseJson(prompt)).toEqual({
          _tag: "ServiceUnavailableError",
          message: "V2 session prompt is not available yet",
          service: "v2.session.prompt",
        })

        const compact = yield* request(`/api/session/${session.id}/compact`, { method: "POST", headers })
        expect(compact.status).toBe(503)
        expect(yield* responseJson(compact)).toEqual({
          _tag: "ServiceUnavailableError",
          message: "V2 session compact is not available yet",
          service: "v2.session.compact",
        })

        const wait = yield* request(`/api/session/${session.id}/wait`, { method: "POST", headers })
        expect(wait.status).toBe(503)
        expect(yield* responseJson(wait)).toEqual({
          _tag: "ServiceUnavailableError",
          message: "V2 session wait is not available yet",
          service: "v2.session.wait",
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns safe v2 unknown errors for corrupt projected messages",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({ title: "v2 corrupt message" })
        yield* insertCorruptV2Message(session.id)

        const messages = yield* request(`/api/session/${session.id}/message`, {
          headers: { "x-opencode-directory": test.directory },
        })
        const messagesBody = yield* responseJson(messages)
        expect(messages.status).toBe(500)
        expect(messagesBody).toMatchObject({
          _tag: "UnknownError",
          message: "Unexpected server error. Check server logs for details.",
        })
        expect((messagesBody as { ref?: unknown }).ref).toMatch(/^err_[0-9a-f-]{8}$/)
        expect(JSON.stringify(messagesBody)).not.toContain("assistant")

        const context = yield* request(`/api/session/${session.id}/context`, {
          headers: { "x-opencode-directory": test.directory },
        })
        const contextBody = yield* responseJson(context)
        expect(context.status).toBe(500)
        expect(contextBody).toMatchObject({
          _tag: "UnknownError",
          message: "Unexpected server error. Check server logs for details.",
        })
        expect((contextBody as { ref?: unknown }).ref).toMatch(/^err_[0-9a-f-]{8}$/)
        expect(JSON.stringify(contextBody)).not.toContain("assistant")
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves sessions with migrated summary diffs missing file details",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({ title: "legacy diff" })
        yield* setLegacySummaryDiff(session.id)

        const response = yield* request(pathFor(SessionPaths.get, { sessionID: session.id }), {
          headers: { "x-opencode-directory": test.directory },
        })

        expect(response.status).toBe(200)
        expect((yield* json<Session.Info>(response)).summary?.diffs).toEqual([{ additions: 1, deletions: 0 }])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves lifecycle mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }

        const createdEmpty = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
        })
        expect(createdEmpty.id).toBeTruthy()

        const created = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "created" }),
        })
        expect(created.title).toBe("created")

        const updated = yield* requestJson<Session.Info>(pathFor(SessionPaths.update, { sessionID: created.id }), {
          method: "PATCH",
          headers,
          body: JSON.stringify({ title: "updated", time: { archived: 1 } }),
        })
        expect(updated).toMatchObject({ id: created.id, title: "updated", time: { archived: 1 } })

        const restored = yield* requestJson<Session.Info>(pathFor(SessionPaths.update, { sessionID: created.id }), {
          method: "PATCH",
          headers,
          body: JSON.stringify({ time: { archived: null } }),
        })
        expect(restored.time.archived).toBeUndefined()

        const forked = yield* requestJson<Session.Info>(pathFor(SessionPaths.fork, { sessionID: created.id }), {
          method: "POST",
          headers,
        })
        expect(forked.id).not.toBe(created.id)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.abort, { sessionID: created.id }), {
            method: "POST",
            headers,
          }),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.abort, { sessionID: created.id }), {
            method: "POST",
            headers,
            body: JSON.stringify({ mode: "pause" }),
          }),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.abort, { sessionID: created.id }), {
            method: "POST",
            headers,
            body: JSON.stringify({ mode: "full" }),
          }),
        ).toBe(true)

        const badAbort = yield* request(pathFor(SessionPaths.abort, { sessionID: created.id }), {
          method: "POST",
          headers,
          body: JSON.stringify({ mode: "invalid" }),
        })
        expect(badAbort.status).toBe(400)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.stopAfterStep, { sessionID: created.id }), {
            method: "POST",
            headers,
          }),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.stopAfterStep, { sessionID: created.id }), {
            method: "POST",
            headers,
            body: JSON.stringify({ messageID: MessageID.ascending() }),
          }),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.stopAfterStep, { sessionID: created.id }), {
            method: "DELETE",
            headers,
          }),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.remove, { sessionID: created.id }), {
            method: "DELETE",
            headers,
          }),
        ).toBe(true)
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "excludes archived sessions from project list unless requested",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }

        const active = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "active" }),
        })
        const archived = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "archived" }),
        })
        yield* requestJson<Session.Info>(pathFor(SessionPaths.update, { sessionID: archived.id }), {
          method: "PATCH",
          headers,
          body: JSON.stringify({ time: { archived: 1 } }),
        })

        const defaultList = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?roots=true`, { headers })
        expect(defaultList.map((session) => session.id)).toContain(active.id)
        expect(defaultList.map((session) => session.id)).not.toContain(archived.id)

        const archivedList = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?roots=true&archived=true`, {
          headers,
        })
        expect(archivedList.map((session) => session.id)).toContain(archived.id)
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "bumps restored sessions into the active list page",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }

        const archived = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "old archived" }),
        })
        yield* requestJson<Session.Info>(pathFor(SessionPaths.update, { sessionID: archived.id }), {
          method: "PATCH",
          headers,
          body: JSON.stringify({ time: { archived: 1 } }),
        })
        yield* setSessionUpdated(archived.id, 1)

        const active = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "newer active" }),
        })
        yield* setSessionUpdated(active.id, 2)

        const restored = yield* requestJson<Session.Info>(pathFor(SessionPaths.update, { sessionID: archived.id }), {
          method: "PATCH",
          headers,
          body: JSON.stringify({ time: { archived: null } }),
        })
        expect(restored.time.archived).toBeUndefined()
        expect(restored.time.updated).toBeGreaterThan(2)

        const firstPage = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?roots=true&limit=1`, { headers })
        expect(firstPage.map((session) => session.id)).toEqual([archived.id])
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "persists selected workspace id when creating a session",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = true
        const project = yield* Project.use.fromDirectory(test.directory)
        const workspace = yield* createLocalWorkspace({
          projectID: project.project.id,
          type: "session-create-workspace",
          directory: path.join(test.directory, ".workspace-local"),
        })

        const created = yield* requestJson<Session.Info>(`${SessionPaths.create}?workspace=${workspace.id}`, {
          method: "POST",
          headers: { "x-opencode-directory": test.directory, "content-type": "application/json" },
          body: JSON.stringify({ title: "workspace session" }),
        })
        const messages = yield* request(
          `${pathFor(SessionPaths.messages, { sessionID: created.id })}?workspace=${workspace.id}`,
          {
            headers: { "x-opencode-directory": test.directory },
          },
        )

        expect(created).toMatchObject({ id: created.id, workspaceID: workspace.id })
        expect(messages.status).toBe(200)
        expect(yield* getWorkspaceID(created.id)).toEqual({ workspaceID: workspace.id })
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "validates archived timestamp values",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "archived" })
        const body = JSON.stringify({ time: { archived: -1 } })

        const response = yield* request(pathFor(SessionPaths.update, { sessionID: session.id }), {
          method: "PATCH",
          headers,
          body,
        })
        expect(response.status).toBe(200)
        expect((yield* json<Session.Info>(response)).time.archived).toBe(-1)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "uses project-scoped path and directory precedence",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const currentDir = path.join(test.directory, "packages", "opencode", "src")
        yield* Effect.promise(() => mkdir(currentDir, { recursive: true }))

        const store = yield* InstanceStore.Service
        const { pathSession, pathlessSession } = yield* store.provide(
          { directory: currentDir },
          Effect.gen(function* () {
            return {
              pathSession: yield* createSession(),
              pathlessSession: yield* createSession(),
            }
          }).pipe(Effect.provideService(TestInstance, { directory: currentDir }), Effect.provide(Session.defaultLayer)),
        )
        yield* clearSessionPath(pathlessSession.id)

        const query = new URLSearchParams({
          scope: "project",
          path: "packages/opencode/src",
          directory: currentDir,
        })
        const headers = { "x-opencode-directory": test.directory }
        const sessions = (yield* json<Session.Info[]>(
          yield* request(`${SessionPaths.list}?${query}`, { headers }),
        )).map((item) => item.id)

        expect(sessions).toContain(pathSession.id)
        expect(sessions).not.toContain(pathlessSession.id)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves paginated message link headers",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory }
        const session = yield* createSession({ title: "messages" })
        yield* createTextMessage(session.id, "first")
        yield* createTextMessage(session.id, "second")
        const route = `${pathFor(SessionPaths.messages, { sessionID: session.id })}?limit=1`

        const response = yield* request(route, { headers })

        expect(response.headers.get("x-next-cursor")).toBeTruthy()
        expect(response.headers.get("link")).toContain("limit=1")
        expect(response.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("x-next-cursor")
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves message mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "messages" })
        const first = yield* createTextMessage(session.id, "first")
        const second = yield* createTextMessage(session.id, "second")

        const updated = yield* requestJson<MessageV2.Part>(
          pathFor(SessionPaths.updatePart, {
            sessionID: session.id,
            messageID: first.info.id,
            partID: first.part.id,
          }),
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...first.part, text: "updated" }),
          },
        )
        expect(updated).toMatchObject({ id: first.part.id, type: "text", text: "updated" })

        expect(
          yield* requestJson<boolean>(
            pathFor(SessionPaths.deletePart, {
              sessionID: session.id,
              messageID: first.info.id,
              partID: first.part.id,
            }),
            { method: "DELETE", headers },
          ),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(
            pathFor(SessionPaths.deleteMessage, { sessionID: session.id, messageID: second.info.id }),
            { method: "DELETE", headers },
          ),
        ).toBe(true)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "does not infer a cancellable queue from a busy flag alone",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "queued prompt" })
        const running = yield* createTextMessage(session.id, "running turn")
        const queued = yield* createTextMessage(session.id, "queued prompt")
        const status = yield* SessionStatus.Service
        yield* status.set(session.id, { type: "busy" })
        const response = yield* request(
          pathFor(SessionPaths.deleteMessage, { sessionID: session.id, messageID: queued.info.id }),
          { method: "DELETE", headers },
        ).pipe(Effect.ensuring(status.set(session.id, { type: "idle" })))
        expect(response.status).toBe(409)
        const remaining = yield* Session.use.messages({ sessionID: session.id })
        expect(remaining.map((item) => item.info.id)).toEqual([running.info.id, queued.info.id])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "rejects part updates whose path and body ids disagree",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "part mismatch" })
        const message = yield* createTextMessage(session.id, "first")
        const response = yield* request(
          pathFor(SessionPaths.updatePart, {
            sessionID: session.id,
            messageID: message.info.id,
            partID: message.part.id,
          }),
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...message.part, id: PartID.ascending() }),
          },
        )

        expect(response.status).toBe(400)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves remaining non-LLM session mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-opencode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "remaining" })
        const boundary = yield* createTextMessage(session.id, "Revert this message")
        const missing = yield* request(pathFor(SessionPaths.revert, {sessionID:session.id}), {
          method:"POST",headers,body:JSON.stringify({messageID:MessageID.ascending()}),
        })
        expect(missing.status).toBe(404)

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.revert, { sessionID: session.id }), {
            method: "POST",
            headers,
            body: JSON.stringify({ messageID: boundary.info.id }),
          }),
        ).toMatchObject({ id: session.id, revert:{messageID:boundary.info.id} })

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.unrevert, { sessionID: session.id }), {
            method: "POST",
            headers,
          }),
        ).toMatchObject({ id: session.id })

        const permissionID = String(PermissionID.ascending())
        const permission = yield* request(
          pathFor(SessionPaths.permissions, {
            sessionID: session.id,
            permissionID,
          }),
          {
            method: "POST",
            headers,
            body: JSON.stringify({ response: "once" }),
          },
        )
        expect(permission.status).toBe(404)
        expect(yield* responseJson(permission)).toEqual({
          _tag: "PermissionNotFoundError",
          requestID: permissionID,
          message: `Permission request not found: ${permissionID}`,
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )
})
