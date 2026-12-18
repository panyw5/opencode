import { afterEach, describe, expect, mock, spyOn } from "bun:test"
import { Context, Effect, Layer, Schema } from "effect"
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
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import * as Log from "@opencode-ai/core/util/log"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

void Log.init({ print: false })

const originalWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
const context = Context.empty() as Context.Context<unknown>
const it = testEffect(Layer.mergeAll(Session.defaultLayer, SyncEvent.defaultLayer))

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
    "generated SDK carries checked heads through read-only graph queries and rejects a consumed receipt",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const sync = yield* SyncEvent.Service
        const tmp = yield* TestInstance
        const workspace = WorkspaceID.ascending()
        const chat = yield* sessions.create({ title: "SDK handoff", workspaceID: workspace })
        yield* sync.claim(chat.id, workspace)
        Database.use((db) =>
          db
            .insert(WorkspaceTable)
            .values({
              id: workspace,
              project_id: chat.projectID,
              type: "worktree",
              name: "sdk",
              directory: tmp.directory,
            })
            .run(),
        )
        const sdk = createOpencodeClient({
          baseUrl: "http://test",
          directory: tmp.directory,
          fetch: ((req: Request) => app().fetch(req)) as unknown as typeof fetch,
        })
        const capabilities = yield* Effect.promise(() => sdk.sync.capabilities({ workspace }))
        expect(capabilities.data).toMatchObject({ workspaceID: workspace, workspaceHandoff: "checked-head-v1" })
        const rows = Database.use((db) =>
          db.select().from(EventTable).where(eq(EventTable.aggregate_id, chat.id)).all(),
        )
        const events = rows.map((row) => ({
          id: row.id!,
          aggregateID: row.aggregate_id,
          seq: row.seq,
          type: row.type,
          data: row.data,
        }))
        const imported = yield* Effect.promise(() =>
          sdk.sync.replay({
            workspace,
            body_directory: tmp.directory,
            workspaceImport: true,
            expectedWorkspace: workspace,
            events,
          }),
        )
        expect(imported.response.status).toBe(200)
        const head = { seq: events.at(-1)!.seq, id: events.at(-1)!.id }
        expect(imported.data).toMatchObject({ sessionID: chat.id, verified: true, workspaceID: workspace, head })
        const state = () =>
          Database.use((db) => ({
            sequence: db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, chat.id)).get(),
            events: db.select().from(EventTable).where(eq(EventTable.aggregate_id, chat.id)).all(),
          }))
        const verified = state()
        const graph = yield* Effect.promise(() => sdk.session.graph({ workspace, focus: chat.id }))
        expect(graph.response.status).toBe(200)
        expect(graph.data?.nodes.find((node) => node.id === chat.id)).toMatchObject({ access: "live" })
        yield* Effect.promise(() => sdk.sync.capabilities({ workspace }))
        expect(state()).toEqual(verified)
        const accepted = yield* Effect.promise(() =>
          sdk.sync.steal({ sessionID: chat.id, workspace, expectedWorkspace: workspace, head }),
        )
        expect(accepted.response.status).toBe(200)
        expect(accepted.data).toEqual({ sessionID: chat.id, workspaceID: workspace })
        const committed = state()
        expect(committed.sequence?.verified_import).toBeNull()
        expect(committed.sequence?.seq).toBe(head.seq + 1)
        expect(committed.events).toHaveLength(verified.events.length + 1)
        const duplicate = yield* Effect.promise(() =>
          sdk.sync.steal({ sessionID: chat.id, workspace, expectedWorkspace: workspace, head }),
        )
        expect(duplicate.response.status).toBe(409)
        expect(duplicate.error).toMatchObject({ code: "SYNC_REPLAY_CONFLICT", aggregateID: chat.id })
        expect(state()).toEqual(committed)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )
  for (const mode of [
    "owner",
    "head",
    "newer-import",
    "witness-scope",
    "missing-head",
    "unverified",
    "checkpoint",
  ] as const)
    it.instance(
      `late steal rejects ${mode} conflicts without writing or acknowledging ownership`,
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const sync = yield* SyncEvent.Service
          const tmp = yield* TestInstance
          const workspace = WorkspaceID.ascending()
          const chat = yield* sessions.create({ title: "authority", workspaceID: workspace })
          Database.use((db) =>
            db
              .insert(WorkspaceTable)
              .values({
                id: workspace,
                project_id: chat.projectID,
                type: "worktree",
                name: "scope",
                directory: tmp.directory,
              })
              .run(),
          )
          const row = Database.use(
            (db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, chat.id)).get()!,
          )
          const event = { id: row.id!, aggregateID: chat.id, seq: row.seq, type: row.type, data: row.data }
          const departure = {
            id: `evt_late_${mode}`,
            aggregateID: chat.id,
            seq: row.seq + 1,
            type: "session.updated.1",
            data: { sessionID: chat.id, info: { title: "imported" } },
          }
          const headers = { "x-opencode-directory": tmp.directory, "content-type": "application/json" }
          const response = yield* Effect.promise(() =>
            Promise.resolve(
              app().request(`/sync/replay?workspace=${workspace}`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                  directory: tmp.directory,
                  workspaceImport: true,
                  expectedWorkspace: workspace,
                  events: [event, departure],
                }),
              }),
            ),
          )
          expect(response.status).toBe(200)
          const ack = yield* Effect.promise(() => response.json())
          expect(ack).toMatchObject({ verified: true, head: { seq: departure.seq, id: departure.id } })
          if (mode === "newer-import") {
            const newer = {
              ...departure,
              id: "evt_newer_import",
              seq: departure.seq + 1,
              data: { sessionID: chat.id, info: { title: "newer verified history" } },
            }
            const replayed = yield* Effect.promise(() =>
              Promise.resolve(
                app().request(`/sync/replay?workspace=${workspace}`, {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    directory: tmp.directory,
                    workspaceImport: true,
                    expectedWorkspace: workspace,
                    events: [event, departure, newer],
                  }),
                }),
              ),
            )
            expect(replayed.status).toBe(200)
          }
          if (mode === "owner") {
            expect(yield* sync.claimChecked(chat.id, chat.projectID, () => true)).toBe(true)
            expect(
              Database.use(
                (db) =>
                  db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, chat.id)).get()
                    ?.verified_import,
              ),
            ).toBeNull()
            // Even a retained pre-claim witness from an old peer must not override
            // the current owner. The real checked-claim race is tested separately.
            Database.use((db) =>
              db
                .update(EventSequenceTable)
                .set({ verified_import: { projectID: chat.projectID, workspaceID: workspace, ...ack.head } })
                .where(eq(EventSequenceTable.aggregate_id, chat.id))
                .run(),
            )
          }
          if (mode === "head") yield* sessions.setTitle({ sessionID: chat.id, title: "new local history" })
          if (mode === "checkpoint") {
            const scope = { projectID: chat.projectID, workspaceID: workspace }
            SyncCheckpoint.apply(scope, SyncCheckpoint.produce(scope, {}))
          }
          if (mode === "unverified")
            Database.use((db) =>
              db
                .update(EventSequenceTable)
                .set({ verified_import: null })
                .where(eq(EventSequenceTable.aggregate_id, chat.id))
                .run(),
            )
          if (mode === "witness-scope")
            Database.use((db) =>
              db
                .update(EventSequenceTable)
                .set({ verified_import: { projectID: chat.projectID, workspaceID: "wrk_other", ...ack.head } })
                .where(eq(EventSequenceTable.aggregate_id, chat.id))
                .run(),
            )
          const before = Database.use((db) => ({
            owner: db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, chat.id)).get(),
            events: db.select().from(EventTable).where(eq(EventTable.aggregate_id, chat.id)).all(),
          }))
          const stolen = yield* Effect.promise(() =>
            Promise.resolve(
              app().request(`/sync/steal?workspace=${workspace}`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                  sessionID: chat.id,
                  expectedWorkspace: workspace,
                  ...(mode !== "missing-head" ? { head: ack.head } : {}),
                }),
              }),
            ),
          )
          expect(stolen.status).toBe(409)
          expect(yield* Effect.promise(() => stolen.json())).toMatchObject({
            code: "SYNC_REPLAY_CONFLICT",
            aggregateID: chat.id,
          })
          expect(
            Database.use((db) => ({
              owner: db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, chat.id)).get(),
              events: db.select().from(EventTable).where(eq(EventTable.aggregate_id, chat.id)).all(),
            })),
          ).toEqual(before)
          expect((yield* sessions.get(chat.id)).workspaceID).toBe(workspace)
          if (mode === "unverified") {
            const suffix = { ...departure, id: "evt_unproven_suffix", seq: departure.seq + 1 }
            const refused = yield* Effect.promise(() =>
              Promise.resolve(
                app().request(`/sync/replay?workspace=${workspace}`, {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    directory: tmp.directory,
                    workspaceImport: true,
                    expectedWorkspace: workspace,
                    events: [suffix],
                  }),
                }),
              ),
            )
            expect(refused.status).toBe(409)
            expect(
              Database.use((db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, chat.id)).all()),
            ).toEqual(before.events)
          }
        }),
      { git: true, config: { formatter: false, lsp: false } },
    )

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
        const acknowledgement = yield* Effect.promise(() => verified.json())
        expect(acknowledgement).toEqual({
          sessionID: source.id,
          verified: true,
          workspaceID: workspace,
          head: { seq: departure.seq, id: departure.id },
        })
        expect((yield* replay([event, departure])).status).toBe(200)
        expect(
          Database.use(
            (db) =>
              db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, source.id)).get()
                ?.owner_id,
          ),
        ).toBe(workspace)
        const witness = Database.use(
          (db) =>
            db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, source.id)).get()
              ?.verified_import,
        )
        expect(witness).toEqual({ projectID: source.projectID, workspaceID: workspace, ...acknowledgement.head })
        const stolen = yield* Effect.promise(() =>
          Promise.resolve(
            app().request(`${SyncPaths.steal}?workspace=${workspace}`, {
              method: "POST",
              headers,
              body: JSON.stringify({ sessionID: source.id, head: acknowledgement.head }),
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
          workspaceHandoff: "checked-head-v1",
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
