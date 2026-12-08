import { afterEach, describe, expect, mock, spyOn } from "bun:test"
import { Context, Effect, Schema } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Server } from "../../src/server/server"
import { SyncPaths } from "../../src/server/routes/instance/httpapi/groups/sync"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { Session } from "@/session/session"
import { SyncEvent } from "@/sync"
import { SyncCheckpoint } from "@/sync/checkpoint"
import { Database, eq } from "@/storage/db"
import { EventTable, EventSequenceTable } from "@/sync/event.sql"
import { WorkspaceTable } from "@/control-plane/workspace.sql"
import { WorkspaceID } from "@/control-plane/schema"
import * as Log from "@opencode-ai/core/util/log"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

void Log.init({ print: false })

const originalWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
const context = Context.empty() as Context.Context<unknown>
const it = testEffect(Session.defaultLayer)

function app() {
  return Server.Default().app
}

afterEach(async () => {
  mock.restore()
  Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})

describe("sync HttpApi", () => {
  it.instance(
    "workspace imports declare prefix conflicts and retain verified retry/steal behavior",
    () =>
      Effect.gen(function* () {
        const session = yield* Session.Service
        const tmp = yield* TestInstance
        const workspace = WorkspaceID.ascending()
        const source = yield* session.create({ title: "Authoritative source", workspaceID: workspace })
        Database.use((db) =>
          db
            .insert(WorkspaceTable)
            .values({
              id: workspace,
              project_id: source.projectID,
              type: "worktree",
              name: "import",
              directory: tmp.directory,
            })
            .run(),
        )
        const row = Database.use(
          (db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, source.id)).get()!,
        )
        const event = { id: row.id!, aggregateID: row.aggregate_id, seq: row.seq, type: row.type, data: row.data }
        const headers = { "x-opencode-directory": tmp.directory, "content-type": "application/json" }
        const replay = (events: unknown[], expectedWorkspace = workspace) =>
          Effect.promise(() =>
            Promise.resolve(
              app().request(`${SyncPaths.replay}?workspace=${workspace}`, {
                method: "POST",
                headers,
                body: JSON.stringify({ directory: tmp.directory, workspaceImport: true, events, expectedWorkspace }),
              }),
            ),
          )
        const capabilities = yield* Effect.promise(() =>
          Promise.resolve(app().request(`${SyncPaths.capabilities}?workspace=${workspace}`, { headers })),
        )
        expect(capabilities.status).toBe(200)
        expect(yield* Effect.promise(() => capabilities.json())).toMatchObject({
          version: 1,
          projectID: source.projectID,
          workspaceID: workspace,
          workspaceImport: "verified-prefix-v1",
        })
        expect((yield* replay([event], WorkspaceID.ascending())).status).toBe(409)
        const wrongSteal = yield* Effect.promise(() =>
          Promise.resolve(
            app().request(`${SyncPaths.steal}?workspace=${workspace}`, {
              method: "POST",
              headers,
              body: JSON.stringify({ sessionID: source.id, expectedWorkspace: WorkspaceID.ascending() }),
            }),
          ),
        )
        expect(wrongSteal.status).toBe(409)
        for (const id of ["evt_divergent_import", event.id]) {
          const response = yield* replay([
            {
              ...event,
              id,
              data: { ...event.data, info: { ...(event.data.info as object), title: "Import private content" } },
            },
          ])
          expect(response.status).toBe(409)
          const conflict = yield* Effect.promise(() => response.json())
          expect(conflict.code).toBe("SYNC_REPLAY_CONFLICT")
          expect(conflict.aggregateID).toBe(source.id)
          expect(JSON.stringify(conflict)).not.toContain("Import private content")
          expect((yield* session.get(source.id)).title).toBe("Authoritative source")
        }
        const departure = {
          id: "evt_verified_departure",
          aggregateID: source.id,
          seq: row.seq + 1,
          type: SyncEvent.versionedType(Session.Event.Updated.type, Session.Event.Updated.version),
          data: { sessionID: source.id, info: { workspaceID: null } },
        }
        const verified = yield* replay([event, departure])
        expect(verified.status).toBe(200)
        expect(yield* Effect.promise(() => verified.json())).toEqual({
          sessionID: source.id,
          verified: true,
          workspaceID: workspace,
        })
        expect((yield* replay([event, departure])).status).toBe(200)
        expect(
          Database.use(
            (db) =>
              db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, source.id)).get()
                ?.owner_id,
          ),
        ).toBe(workspace)
        const stolen = yield* Effect.promise(() =>
          Promise.resolve(
            app().request(`${SyncPaths.steal}?workspace=${workspace}`, {
              method: "POST",
              headers,
              body: JSON.stringify({ sessionID: source.id }),
            }),
          ),
        )
        expect(stolen.status).toBe(200)
        expect((yield* session.get(source.id)).workspaceID).toBe(workspace)
        const checkpoint = yield* Effect.promise(() =>
          Promise.resolve(
            app().request(`${SyncPaths.checkpoint}?workspace=${workspace}`, {
              method: "POST",
              headers,
              body: "{}",
            }),
          ),
        )
        expect(checkpoint.status).toBe(200)
        const packet = yield* Effect.promise(() => checkpoint.json())
        // A handback includes old positioning events that cannot be exported as
        // replay history. Its projection must still survive the actual HTTP codec.
        expect(packet.sessions.find((item: any) => item.info.id === source.id)).not.toHaveProperty("events")
        expect(() => Schema.decodeUnknownSync(SyncCheckpoint.Packet)(packet)).not.toThrow()
        SyncCheckpoint.apply({ projectID: source.projectID, workspaceID: workspace }, packet)
        expect(SyncCheckpoint.known(workspace)[source.id]).toBeString()
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )
  it.instance(
    "serves sync routes",
    () =>
      Effect.gen(function* () {
        Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = true
        const tmp = yield* TestInstance
        const headers = { "x-opencode-directory": tmp.directory, "content-type": "application/json" }
        const info = spyOn(Log.create({ service: "server.sync" }), "info")
        const session = yield* Session.use.create({ title: "sync" })
        const capabilities = yield* Effect.promise(() =>
          Promise.resolve(app().request(SyncPaths.capabilities, { headers })),
        )
        expect(yield* Effect.promise(() => capabilities.json())).toEqual({
          version: 1,
          projectID: session.projectID,
          workspaceImport: "verified-prefix-v1",
        })

        const started = yield* Effect.promise(() =>
          Promise.resolve(app().request(SyncPaths.start, { method: "POST", headers })),
        )
        expect(started.status).toBe(200)
        expect(yield* Effect.promise(() => started.json())).toBe(true)

        const history = yield* Effect.promise(() =>
          Promise.resolve(
            app().request(SyncPaths.history, {
              method: "POST",
              headers,
              body: JSON.stringify({}),
            }),
          ),
        )
        expect(history.status).toBe(200)
        const rows = (yield* Effect.promise(() => history.json())) as Array<{
          id: string
          aggregate_id: string
          seq: number
          type: string
          data: Record<string, unknown>
        }>
        expect(rows.map((row) => row.aggregate_id)).toContain(session.id)

        const replayed = yield* Effect.promise(() =>
          Promise.resolve(
            app().request(SyncPaths.replay, {
              method: "POST",
              headers,
              body: JSON.stringify({
                directory: tmp.directory,
                events: rows
                  .filter((row) => row.aggregate_id === session.id)
                  .map((row) => ({
                    id: row.id,
                    aggregateID: row.aggregate_id,
                    seq: row.seq,
                    type: row.type,
                    data: row.data,
                  })),
              }),
            }),
          ),
        )
        expect(replayed.status).toBe(200)
        expect(yield* Effect.promise(() => replayed.json())).toEqual({ sessionID: session.id })
        expect(info.mock.calls.some(([message]) => message === "sync replay requested")).toBe(true)
        expect(info.mock.calls.some(([message]) => message === "sync replay complete")).toBe(true)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "validates seq values",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const headers = { "x-opencode-directory": tmp.directory, "content-type": "application/json" }
        const cases = [
          {
            path: SyncPaths.history,
            body: { aggregate: -1 },
          },
          {
            path: SyncPaths.history,
            body: { aggregate: 1.5 },
          },
          {
            path: SyncPaths.replay,
            body: {
              directory: tmp.directory,
              events: [{ id: "event", aggregateID: "session", seq: -1, type: "session.created", data: {} }],
            },
          },
          {
            path: SyncPaths.replay,
            body: {
              directory: tmp.directory,
              events: [{ id: "event", aggregateID: "session", seq: 1.5, type: "session.created", data: {} }],
            },
          },
        ]

        for (const item of cases) {
          const response = yield* Effect.promise(() =>
            Promise.resolve(
              app().request(item.path, {
                method: "POST",
                headers,
                body: JSON.stringify(item.body),
              }),
            ),
          )
          expect(response.status).toBe(400)
        }
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance.skip(
    "returns structured validation errors",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const response = yield* Effect.promise(() =>
          HttpApiApp.webHandler().handler(
            new Request(`http://localhost${SyncPaths.history}`, {
              method: "POST",
              headers: { "x-opencode-directory": tmp.directory, "content-type": "application/json" },
              body: JSON.stringify({ aggregate: -1 }),
            }),
            context,
          ),
        )

        expect(response.status).toBe(400)
        expect(response.headers.get("content-type") ?? "").toContain("application/json")
        const body = (yield* Effect.promise(() => response.json())) as Record<string, unknown>
        expect(body.success).toBe(false)
        expect(Array.isArray(body.error) || Array.isArray(body.errors)).toBe(true)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )
})
