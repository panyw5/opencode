import { expect, test } from "bun:test"
import { Effect, Layer, Exit, Cause } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Database, eq } from "@/storage/db"
import { Session } from "@/session/session"
import { SessionFork } from "@/session/fork"
import { SessionLineage } from "@/session/lineage"
import { SessionHistory } from "@/session/history"
import { SessionStatus } from "@/session/status"
import { SessionGraph } from "@/session/graph"
import { SessionTable, MessageTable, PartTable } from "@/session/session.sql"
import { SessionForkTable, SessionForkSnapshotTable } from "@/session/lineage.sql"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { WorkspaceID } from "@/control-plane/schema"
import { WorkspaceRef } from "@/effect/instance-ref"
import { SyncEvent } from "@/sync"
import { SyncScope } from "@/sync/scope"
import { SyncCheckpoint } from "@/sync/checkpoint"
import { EventTable, EventSequenceTable } from "@/sync/event.sql"
import { ModelID, ProviderID } from "@/provider/schema"
import { Workspace } from "@/control-plane/workspace"
import { WorkspaceTable } from "@/control-plane/workspace.sql"
import { registerAdapter } from "@/control-plane/adapters"
import { testEffect } from "../lib/effect"
import { provideInstance, tmpdir } from "../fixture/fixture"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap"

const w1 = WorkspaceID.make("wrk_checkpoint_scope_one")
const w2 = WorkspaceID.make("wrk_checkpoint_scope_two")
const phase = process.env.FORK_CHECKPOINT_PHASE
const root = process.env.FORK_CHECKPOINT_ROOT!

if (!phase) {
  test("separate authority/replica SQLite processes revoke offline copies, checkpoint moved scopes, and refuse seed detach before claim", async () => {
    await using temp = await tmpdir({ git: true })
    const run = async (phase: string, replica: string) => {
      const child = Bun.spawn([process.execPath, "test", import.meta.path], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          FORK_CHECKPOINT_PHASE: phase,
          FORK_CHECKPOINT_ROOT: temp.path,
          FORK_CHECKPOINT_DB: `${temp.path}/${replica}.sqlite`,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const output = await new Response(child.stdout).text()
      const error = await new Response(child.stderr).text()
      expect(await child.exited, `${phase}\n${output}\n${error}`).toBe(0)
      console.log(`CHECKPOINT_PHASE phase=${phase} assertions=${error.match(/(\d+) expect\(\) calls/)?.[1] ?? "0"}`)
    }
    await run("seed", "authority")
    await run("initial-and-detach", "old-replica")
    await run("source-only", "authority")
    await run("boundary-detach", "old-replica")
    await run("move", "authority")
    await run("revoke", "old-replica")
    await run("new-scope", "new-replica")
    await run("new-scope", "partial-replica")
    await run("ack", "authority")
    await run("reconnect", "new-replica")
    await run("delete", "authority")
    await run("after-delete", "new-replica")
  }, 60000)
} else {
  Flag.OPENCODE_DB = process.env.FORK_CHECKPOINT_DB!
  const it = testEffect(
    Layer.mergeAll(
      Session.defaultLayer,
      SessionStatus.defaultLayer,
      SessionHistory.defaultLayer,
      SessionLineage.defaultLayer,
      SyncEvent.defaultLayer,
      Workspace.defaultLayer,
    ).pipe(Layer.provideMerge(InstanceStore.defaultLayer.pipe(Layer.provide(InstanceBootstrap.defaultLayer)))),
  )
  it.live(phase, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const sync = yield* SyncEvent.Service
      const base = yield* SessionGraph.currentScope({ scope: "project" })
      const scope1 = { ...base, workspaceID: w1 }
      const scope2 = { ...base, workspaceID: w2 }
      const write = (name: string, value: unknown) =>
        Effect.promise(() => Bun.write(`${root}/${name}.json`, JSON.stringify(value)))
      const read = (name: string) => Effect.promise(() => Bun.file(`${root}/${name}.json`).json())
      if (phase === "seed") {
        const created = yield* Effect.gen(function* () {
          const a = yield* sessions.create({ title: "Revoked source title" })
          const message = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            sessionID: a.id,
            role: "user",
            agent: "build",
            model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
            time: { created: Date.now() },
          })
          yield* sessions.updatePart({
            id: PartID.ascending(),
            messageID: message.id,
            sessionID: a.id,
            type: "text",
            text: "private source marker amber-73",
          })
          const answer = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            sessionID: a.id,
            role: "assistant",
            parentID: message.id,
            agent: "build",
            mode: "build",
            providerID: ProviderID.make("test"),
            modelID: ModelID.make("test"),
            path: { cwd: root, root },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: Date.now(), completed: Date.now() },
            finish: "stop",
          })
          yield* sessions.updatePart({
            id: PartID.ascending(),
            messageID: answer.id,
            sessionID: a.id,
            type: "text",
            text: "acknowledged amber-73",
          })
          const request = { sessionID: a.id, strategy: "context-seed" as const }
          const preview = yield* SessionFork.preview(sessions, SessionFork.normalize(request))
          const b = yield* sessions.fork({
            ...request,
            seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true },
          })
          const c = yield* sessions.fork({ sessionID: a.id })
          yield* sessions.setTitle({ sessionID: c.id, title: "Independent retained branch" })
          return {
            a: a.id,
            b: b.id,
            c: c.id,
            fork: SessionLineage.byTarget(b.id)!.id,
            retainedFork: SessionLineage.byTarget(c.id)!.id,
          }
        }).pipe(Effect.provideService(WorkspaceRef, w1))
        expect(SessionLineage.seedText(created.b)).toContain("amber-73")
        yield* write("ids", created)
        yield* write("initial", SyncCheckpoint.produce(scope1, {}))
        return
      }
      const ids = (yield* read("ids")) as {
        a: SessionID
        b: SessionID
        c: SessionID
        fork: string
        retainedFork: string
      }
      if (phase === "initial-and-detach" || phase === "boundary-detach") {
        SyncCheckpoint.apply(scope1, yield* read(phase === "initial-and-detach" ? "initial" : "boundary-seed"))
        if (phase === "initial-and-detach") {
          expect((yield* sessions.get(ids.a)).title).toBe("Revoked source title")
          expect(SessionLineage.byTarget(ids.b)?.seed?.delivery).toBe("pending")
          expect(() => SessionLineage.seedText(ids.b)).toThrow("Reference context is unavailable")
        } else {
          expect(SessionLineage.byTarget(ids.b)).toBeUndefined()
          expect((yield* Effect.exit(sessions.get(ids.a)))._tag).toBe("Failure")
        }
        const space = {
          id: w1,
          project_id: base.projectID,
          name: "remote checkpoint",
          type: "checkpoint-fixture",
          directory: root,
          time_used: Date.now(),
        }
        Database.use((db) => db.insert(WorkspaceTable).values(space).onConflictDoNothing().run())
        registerAdapter(base.projectID, space.type, {
          name: "checkpoint",
          description: "fixture",
          configure: (info) => info,
          create: async () => {},
          remove: async () => {},
          target: async () => ({ type: "remote", url: "http://127.0.0.1:1" }),
        })
        const local = { ...space, id: WorkspaceID.make("wrk_checkpoint_local"), type: "checkpoint-local" }
        Database.use((db) => db.insert(WorkspaceTable).values(local).onConflictDoNothing().run())
        registerAdapter(base.projectID, local.type, {
          name: "local",
          description: "fixture",
          configure: (info) => info,
          create: async () => {},
          remove: async () => {},
          target: async () => ({ type: "local", directory: root }),
        })
        const workspace = yield* Workspace.Service
        for (const workspaceID of [null, local.id]) {
          const result = yield* Effect.exit(workspace.sessionWarp({ sessionID: ids.b, workspaceID }))
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result)) expect(Cause.squash(result.cause)).toMatchObject({ status: 409 })
          expect((yield* sessions.get(ids.b)).workspaceID).toBe(w1)
          expect(
            Database.use(
              (db) =>
                db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, ids.b)).get()?.owner_id,
            ),
          ).toBe(w1)
        }
        yield* write("known", SyncCheckpoint.known(w1))
      } else if (phase === "source-only") {
        yield* sync.run(Session.Event.Updated, {
          sessionID: ids.a,
          info: { workspaceID: w2, directory: "/scope-two-current" },
        })
        const packet = SyncCheckpoint.produce(scope1, yield* read("known"))
        expect(packet.forks).toHaveLength(0)
        expect(packet.boundaries).toHaveLength(2)
        yield* write("boundary-seed", packet)
      } else if (phase === "move") {
        expect(SessionLineage.seedText(ids.b)).toContain("amber-73")
        for (const id of [ids.a, ids.b])
          yield* sync.run(Session.Event.Updated, {
            sessionID: id,
            info: { workspaceID: w2, directory: "/scope-two-current" },
          })
        expect(() => SyncScope.history(scope2, {})).toThrow("SYNC_CHECKPOINT_REQUIRED")
        const oldRaw = Database.use((db) =>
          db.select().from(EventTable).where(eq(EventTable.aggregate_id, ids.fork)).all(),
        )
        expect(JSON.stringify(oldRaw)).toContain(w1)
        const migrated = SyncCheckpoint.produce(scope2, {})
        expect(JSON.stringify(migrated)).not.toContain(w1)
        expect(migrated.sessions).toHaveLength(2)
        expect(migrated.forks).toHaveLength(1)
        yield* write("moved", migrated)
        yield* write("revoked", SyncCheckpoint.produce(scope1, yield* read("known")))
      } else if (phase === "revoke") {
        const result = SyncCheckpoint.apply(scope1, yield* read("revoked"))
        expect(result.revoked).toBe(1)
        expect((yield* Effect.exit(sessions.get(ids.a)))._tag).toBe("Failure")
        expect((yield* Effect.exit(sessions.get(ids.b)))._tag).toBe("Failure")
        expect((yield* sessions.get(ids.c)).id).toBe(ids.c)
        expect(SessionLineage.byTarget(ids.b)).toBeUndefined()
        expect(
          Database.use((db) => db.select().from(MessageTable).where(eq(MessageTable.session_id, ids.a)).all()),
        ).toHaveLength(0)
        expect(
          Database.use((db) => db.select().from(PartTable).where(eq(PartTable.session_id, ids.a)).all()),
        ).toHaveLength(0)
        expect(
          Database.use((db) => db.select().from(EventTable).where(eq(EventTable.aggregate_id, ids.a)).all()),
        ).toHaveLength(0)
        expect(SyncCheckpoint.contains(w1, ids.a)).toBe(false)
        expect(
          SyncCheckpoint.admitsMetadata(w1, {
            type: "message.part.updated",
            properties: { part: { sessionID: ids.a, text: "late private content" } },
          }),
        ).toBe(false)
        expect(SyncCheckpoint.admitsMetadata(w1, { type: "permission.asked", properties: { sessionID: ids.a } })).toBe(
          false,
        )
        expect(
          SyncCheckpoint.admitsMetadata(w1, { type: "session.updated", properties: { info: { id: ids.c } } }),
        ).toBe(true)
        expect(
          SyncCheckpoint.admitsMetadata(w1, { type: "session.fork.changed", properties: { forkID: ids.fork } }),
        ).toBe(false)
        const graph = SessionGraph.query({ limit: 1 }, scope1)
        const tail = SessionGraph.query({ limit: 1, cursor: graph.nextCursor }, scope1)
        expect([...graph.nodes, ...tail.nodes].map((node) => node.access).sort()).toEqual(["live", "restricted"])
        expect(tail.edges).toHaveLength(1)
        expect(JSON.stringify([graph, tail])).not.toContain("Revoked source title")
      } else if (phase === "new-scope") {
        const packet = yield* read("moved")
        if (process.env.FORK_CHECKPOINT_DB?.includes("partial-replica")) {
          const first = packet.sessions[0].info as Session.Info
          Database.transaction((db) => {
            db.insert(SessionTable)
              .values({ ...Session.toRow(first), location_id: null, title: "partial stale copy" })
              .run()
            db.insert(EventSequenceTable).values({ aggregate_id: first.id, seq: 0, owner_id: w2 }).run()
          })
        }
        SyncCheckpoint.apply(scope2, packet)
        expect((yield* sessions.get(ids.a)).workspaceID).toBe(w2)
        expect(SessionLineage.byTarget(ids.b)?.sourceSessionID).toBe(ids.a)
        expect(SessionLineage.byTarget(ids.b)?.seed?.delivery).toBe("pending")
        expect(Database.use((db) => db.select().from(SessionForkSnapshotTable).all())).toHaveLength(0)
        const graph = SessionGraph.query({}, scope2)
        expect(graph.nodes).toHaveLength(3)
        expect(graph.edges).toHaveLength(2)
        SyncCheckpoint.apply(scope2, yield* read("moved"))
        expect(Database.use((db) => db.select().from(SessionForkTable).all())).toHaveLength(1)
        yield* write("new-known", SyncCheckpoint.known(w2))
      } else if (phase === "ack") {
        const packet = SyncCheckpoint.produce(scope2, yield* read("new-known"))
        expect(packet.sessions).toHaveLength(0)
        expect(packet.forks).toHaveLength(0)
        yield* write("ack", packet)
      } else if (phase === "reconnect") {
        SyncCheckpoint.apply(scope2, yield* read("ack"))
        expect((yield* sessions.get(ids.b)).workspaceID).toBe(w2)
      } else if (phase === "delete") {
        yield* sessions.remove(ids.a)
        yield* write("deleted", SyncCheckpoint.produce(scope2, {}))
      } else if (phase === "after-delete") {
        SyncCheckpoint.apply(scope2, yield* read("deleted"))
        expect((yield* Effect.exit(sessions.get(ids.a)))._tag).toBe("Failure")
        expect((yield* sessions.get(ids.b)).id).toBe(ids.b)
        expect(SessionLineage.byTarget(ids.b)?.sourceDeleted).toBeNumber()
      }
    }).pipe(provideInstance(root)),
  )
}
