import { afterEach, expect } from "bun:test"
import { Effect } from "effect"
import { Server } from "@/server/server"
import { Session } from "@/session/session"
import { SessionLineage } from "@/session/lineage"
import { SessionFork } from "@/session/fork"
import { RequestID } from "@/session/fork-schema"
import { MessageID, PartID } from "@/session/schema"
import { SessionForkTable, SessionForkSnapshotTable } from "@/session/lineage.sql"
import { Database, eq } from "@/storage/db"
import { TestInstance, disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { SessionChannel } from "@/agent-backend/channel"
import path from "node:path"
import { readFile, unlink, writeFile } from "node:fs/promises"

const it = testEffect(Session.defaultLayer)
const request = (directory: string, url: string, body?: unknown) =>
  Effect.promise(() =>
    Promise.resolve(
      Server.Default().app.request(url, {
        method: body === undefined ? "GET" : "POST",
        headers: { "x-opencode-directory": directory, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ),
  )
const json = (response: Response) => Effect.promise(() => response.json())

for (const endpoint of ["message", "prompt_async"]) {
  it.instance(
    `ready ACP fork rejects active-writer ${endpoint} before input admission and explicitly retries the same identity`,
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const ctx = yield* TestInstance
        const source = yield* sessions.create({
          channel: { kind: "acp", advisor: "codex", acpSessionID: `busy-${endpoint}` },
        })
        const response = yield* request(ctx.directory, `/session/${source.id}/fork`, {
          strategy: "acp-native",
          target: { backend: "acp", advisor: "codex" },
          anchor: { kind: "end", basis: "agent-tail" },
        })
        expect(response.status).toBe(200)
        const target = yield* json(response)
        const operation = SessionLineage.byTarget(target.id)!
        expect(operation.status).toBe("ready")
        // Model an idle eviction/restart before another client acquires ownership.
        yield* SessionChannel.disposeFork(target.id)
        const lease = path.join(ctx.directory, "leases", `forked-busy-${endpoint}`)
        yield* Effect.promise(() => writeFile(lease, "external-writer"))
        const payload = { parts: [{ type: "text", text: "loaded" }] }
        const refused = yield* request(ctx.directory, `/session/${target.id}/${endpoint}`, payload)
        expect(refused.status).toBe(409)
        expect(yield* json(refused)).toMatchObject({ code: "ACP_ACTIVATION_BUSY", forkID: operation.id })
        expect(yield* Effect.promise(() => readFile(lease, "utf8"))).toBe("external-writer")
        expect(yield* sessions.messages({ sessionID: target.id })).toHaveLength(0)
        expect(SessionLineage.byTarget(target.id)).toMatchObject({
          status: "ready",
          remoteSessionID: operation.remoteSessionID,
        })
        const records = (yield* Effect.promise(() => readFile(path.join(ctx.directory, "activation.log"), "utf8")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
        expect(records.filter((r) => r.method === "session/prompt" || r.method === "session/new")).toHaveLength(0)
        expect(records.filter((r) => r.method === "session/fork")).toHaveLength(1)
        const graph = yield* request(ctx.directory, `/session/graph?focus=${target.id}`)
        expect(graph.status).toBe(200)
        expect((yield* json(graph)).nodes.find((node: any) => node.id === target.id)).toMatchObject({
          access: "live",
          kind: "acp",
          fork: { id: operation.id, status: "ready" },
        })
        const polled = yield* request(ctx.directory, `/session/fork/${operation.id}`)
        expect(polled.status).toBe(200)
        expect(yield* json(polled)).toMatchObject({ id: operation.id, status: "ready" })
        expect((yield* request(ctx.directory, `/session/${target.id}/fork-capabilities`)).status).toBe(200)
        // Read-only graph/operation/capability queries cannot acquire a writer.
        expect(yield* Effect.promise(() => readFile(path.join(ctx.directory, "activation.log"), "utf8"))).toBe(
          records.map((record) => JSON.stringify(record)).join("\n") + "\n",
        )
        // Only the test's simulated owner releases its lease, never the application.
        yield* Effect.promise(() => unlink(lease))
        const retried = yield* request(ctx.directory, `/session/${target.id}/message`, payload)
        expect(retried.status).toBe(200)
        expect(JSON.stringify(yield* json(retried))).toContain(`SESSION=forked-busy-${endpoint}`)
        expect((yield* sessions.get(target.id)).channel?.acpSessionID).toBe(operation.remoteSessionID)
        yield* sessions.remove(source.id)
        const surviving = yield* json(yield* request(ctx.directory, `/session/graph?focus=${target.id}`))
        expect(surviving.nodes.find((node: any) => node.id === source.id)?.access).toBe("deleted")
        expect(surviving.nodes.find((node: any) => node.id === target.id)?.access).toBe("live")
        expect(surviving.edges).toHaveLength(1)
        expect(SessionLineage.byTarget(target.id)?.remoteSessionID).toBe(operation.remoteSessionID)
      }),
    {
      config: {
        formatter: false,
        lsp: false,
        agent_backends: {
          codex: {
            type: "acp",
            command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
            env: {
              ACP_FIXTURE_FORK: "1",
              ACP_FIXTURE_LOAD_SESSION: "1",
              ACP_FIXTURE_CLOSE: "1",
              ACP_FIXTURE_LEASE_DIR: "leases",
              ACP_FIXTURE_LOG: "activation.log",
            },
          },
        },
      },
    },
    20000,
  )
}

it.instance(
  "every input admission rejects preparing/failed and uncertain seed before side effects, without leaking cross-scope operations",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const ctx = yield* TestInstance
      const source = yield* sessions.create({})
      const target = yield* sessions.fork({ sessionID: source.id })
      const operation = SessionLineage.byTarget(target.id)!
      const other = yield* tmpdirScoped({ git: true })
      const endpoints = [
        ["message", { parts: [{ type: "text", text: "must not run" }], noReply: true }],
        ["prompt_async", { parts: [{ type: "text", text: "must not run" }] }],
        ["shell", { agent: "build", command: "exit 42" }],
        ["command", { command: "init", arguments: "" }],
        ["flush", {}],
        ["init", { providerID: "test", modelID: "test", messageID: MessageID.ascending() }],
        ["summarize", { providerID: "test", modelID: "test" }],
      ] as const
      for (const state of ["failed", "preparing", "unknown", "pending"] as const) {
        // Model persisted interrupted operations, not runtime/provider errors.
        const fork = {
          ...operation,
          status: state === "failed" || state === "preparing" ? state : ("ready" as const),
          ...(state === "unknown" || state === "pending"
            ? { seed: { version: 1, hash: "fixture", omissions: [], delivery: state } }
            : {}),
        }
        Database.use((db) => {
          db.update(SessionForkTable).set(SessionLineage.row(fork)).where(eq(SessionForkTable.id, operation.id)).run()
          db.update(SessionForkSnapshotTable)
            .set({ seed: "[]" })
            .where(eq(SessionForkSnapshotTable.session_id, target.id))
            .run()
        })
        for (const [endpoint, payload] of endpoints) {
          if (state === "pending" && ["message", "prompt_async"].includes(endpoint)) continue
          const response = yield* request(ctx.directory, `/session/${target.id}/${endpoint}`, payload)
          expect(response.status).toBe(409)
          expect(yield* json(response)).toMatchObject({
            code:
              state === "unknown"
                ? "SEED_DELIVERY_UNKNOWN"
                : state === "pending"
                  ? "SEED_FIRST_MESSAGE_REQUIRED"
                  : "FORK_NOT_READY",
            forkID: operation.id,
          })
        }
        const hidden = yield* request(other, `/session/fork/${operation.id}`)
        expect(hidden.status).toBe(409)
        expect(JSON.stringify(yield* json(hidden))).not.toContain(operation.id)
        expect(yield* sessions.messages({ sessionID: target.id })).toHaveLength(0)
      }
    }),
  { git: true, config: { formatter: false, lsp: false } },
)
afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

for (const endpoint of ["message", "prompt_async"]) {
  it.instance(
    `failed fork input admission returns a declared conflict before accepting ${endpoint}`,
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const ctx = yield* TestInstance
        const source = yield* sessions.create({
          channel: { kind: "acp", advisor: "codex", acpSessionID: "fixture-source" },
        })
        const requestID = RequestID.make(`failed-admission-${endpoint}`)
        yield* sessions
          .fork({
            sessionID: source.id,
            requestID,
            strategy: "acp-native",
            anchor: { kind: "end", basis: "agent-tail" },
            target: { backend: "acp", advisor: "codex" },
          })
          .pipe(Effect.exit)
        const operation = SessionLineage.byRequest(yield* SessionFork.scope, requestID)!
        expect(operation.status).toBe("failed")
        const response = yield* request(ctx.directory, `/session/${operation.targetSessionID}/${endpoint}`, {
          parts: [{ type: "text", text: "must never be accepted" }],
        })
        console.log(`FORK_ADMISSION endpoint=${endpoint} actual=${response.status} expected=409`)
        expect(response.status).toBe(409)
        expect(yield* json(response)).toMatchObject({ code: "FORK_NOT_READY", forkID: operation.id })
        expect(yield* sessions.messages({ sessionID: operation.targetSessionID })).toHaveLength(0)
      }),
    {
      config: {
        agent_backends: {
          codex: {
            type: "acp",
            command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
            env: { ACP_FIXTURE_FORK: "1", ACP_FIXTURE_LOAD_SESSION: "0" },
          },
        },
      },
    },
  )
}

it.instance(
  "graph HTTP pages, declared cursor errors, capabilities, preview and operation are SDK-visible",
  () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const ctx = yield* TestInstance
      const a = yield* session.create({ title: "API source" })
      const payload = {
        requestID: "http-graph-fork",
        strategy: "native-copy",
        anchor: { kind: "end", basis: "local-snapshot" },
        target: { backend: "native" },
      }
      const preview = yield* request(ctx.directory, `/session/${a.id}/fork-preview`, payload)
      expect(preview.status).toBe(200)
      expect((yield* json(preview)).snapshot).toBeString()
      const capabilities = yield* request(ctx.directory, `/session/${a.id}/fork-capabilities`)
      expect(capabilities.status).toBe(200)
      expect((yield* json(capabilities)).strategies.find((s: any) => s.strategy === "acp-native").availability).toBe(
        "unavailable",
      )
      const created = yield* request(ctx.directory, `/session/${a.id}/fork`, payload)
      expect(created.status).toBe(200)
      const b = yield* json(created)
      const operation = SessionLineage.byTarget(b.id)!
      const polled = yield* request(ctx.directory, `/session/fork/${operation.id}`)
      expect(polled.status).toBe(200)
      expect((yield* json(polled)).status).toBe("ready")
      expect((yield* json(yield* request(ctx.directory, `/session/${b.id}`))).fork.id).toBe(operation.id)
      for (const suffix of ["retry", "cancel"]) {
        const response = yield* request(ctx.directory, `/session/fork/${operation.id}/${suffix}`, {})
        expect(response.status).toBe(409)
        expect((yield* json(response)).code).toBeString()
      }
      const first = yield* request(ctx.directory, `/session/graph?focus=${b.id}&limit=1&depth=0`)
      expect(first.status).toBe(200)
      const page = yield* json(first)
      expect(page.nodes).toHaveLength(1)
      expect(page.nextCursor).toBeString()
      expect((yield* request(ctx.directory.replace(/^\/private\//, "/"), `/session/graph?focus=${b.id}`)).status).toBe(
        200,
      )
      yield* session.setArchived({ sessionID: a.id, time: 123 })
      const stale = yield* request(
        ctx.directory,
        `/session/graph?focus=${b.id}&limit=1&depth=0&cursor=${page.nextCursor}`,
      )
      expect(stale.status).toBe(409)
      expect((yield* json(stale)).code).toBe("GRAPH_SNAPSHOT_EXPIRED")
      expect((yield* request(ctx.directory, "/session/graph?depth=33")).status).toBe(400)
      expect((yield* request(ctx.directory, "/session/graph?limit=1001")).status).toBe(400)
    }),
  { git: true, config: { formatter: false, lsp: false } },
)

it.instance(
  "scope checks do not derive authorization from requested source IDs or caller watermarks",
  () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const ctx = yield* TestInstance
      const other = yield* tmpdirScoped({ git: true, config: { formatter: false, lsp: false } })
      const a = yield* session.create({ title: "PRIVATE GRAPH SOURCE" })
      const b = yield* session.fork({ sessionID: a.id })
      const fork = SessionLineage.byTarget(b.id)!
      for (const url of [
        `/session/graph?focus=${a.id}`,
        `/session/${a.id}/fork-capabilities`,
        `/session/fork/${fork.id}`,
      ]) {
        const response = yield* request(other, url)
        expect(response.status).toBe(409)
        expect(JSON.stringify(yield* json(response))).not.toContain("PRIVATE GRAPH SOURCE")
      }
      expect((yield* request(ctx.directory, "/session/graph?projectID=other")).status).toBe(409)
      expect((yield* request(ctx.directory, "/session/graph?locationID=loc_missing")).status).toBe(409)
      const ownHistory = yield* json(yield* request(ctx.directory, "/sync/history", {}))
      const forkEvents = ownHistory.filter((event: any) => event.aggregate_id === fork.id)
      expect(forkEvents.length).toBeGreaterThan(0)
      const operation = yield* json(yield* request(ctx.directory, `/session/fork/${fork.id}`))
      expect(operation.requestScope).toMatch(/^scope_sha256:[a-f0-9]{64}$/)
      expect(operation.ownerPID).toBeUndefined()
      expect(operation.ownerHost).toBeUndefined()
      expect(SessionLineage.get(fork.id)?.requestScope).toBe(fork.requestScope)
      const hidden = yield* request(other, "/sync/history", { [a.id]: 0, [fork.id]: 0 })
      expect(hidden.status).toBe(409)
      expect(yield* json(hidden)).toMatchObject({ code: "SYNC_CHECKPOINT_REQUIRED" })
      const checkpoint = yield* json(
        yield* request(other, "/sync/checkpoint", { [a.id]: "untrusted-hash", [fork.id]: "untrusted-hash" }),
      )
      expect(checkpoint.manifest).toEqual({})
      expect(checkpoint.sessions).toEqual([])
      expect(checkpoint.forks).toEqual([])
      expect(JSON.stringify(checkpoint)).not.toContain("PRIVATE GRAPH SOURCE")
      const replay = yield* request(other, "/sync/replay", {
        directory: other,
        events: forkEvents.map((event: any) => ({ ...event, aggregateID: event.aggregate_id })),
      })
      expect(replay.status).toBe(400)
      expect((yield* session.get(b.id)).id).toBe(b.id)
    }),
  { git: true, config: { formatter: false, lsp: false } },
)

it.instance(
  "consultation seed preview is explicit and never modifies the source projection",
  () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const ctx = yield* TestInstance
      const parent = yield* session.create({})
      const source = yield* session.create({
        parentID: parent.id,
        external: {
          advisor: "codex",
          sourceMessageID: MessageID.ascending(),
          sourcePartID: PartID.ascending(),
          callID: "original-call",
          historical: true,
        },
      })
      const payload = {
        requestID: "http-seed-preview",
        strategy: "context-seed",
        anchor: { kind: "end", basis: "local-snapshot" },
        target: { backend: "native" },
      }
      const previewResponse = yield* request(ctx.directory, `/session/${source.id}/fork-preview`, payload)
      expect(previewResponse.status).toBe(200)
      const preview = yield* json(previewResponse)
      expect(preview.previewHash).toBeString()
      const response = yield* request(ctx.directory, `/session/${source.id}/fork`, {
        ...payload,
        seedConsent: { previewHash: preview.previewHash, acceptOmissions: true },
      })
      expect(response.status).toBe(200)
      const target = yield* json(response)
      expect(target.parentID).toBeUndefined()
      expect(target.external).toBeUndefined()
      expect((yield* session.get(source.id)).external?.callID).toBe("original-call")
    }),
  { git: true, config: { formatter: false, lsp: false } },
)
