import { expect } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { Session } from "@/session/session"
import { SessionFork } from "@/session/fork"
import { RequestID } from "@/session/fork-schema"
import { SessionLineage } from "@/session/lineage"
import { SessionHistory } from "@/session/history"
import { SessionStatus } from "@/session/status"
import { SessionChannel } from "@/agent-backend/channel"
import { SyncEvent } from "@/sync"
import { testEffect } from "../lib/effect"
import { testInstanceStoreLayer } from "../fixture/fixture"
import { Database, asc, eq } from "@/storage/db"
import { EventTable, EventSequenceTable } from "@/sync/event.sql"
import { SessionForkTable } from "@/session/lineage.sql"
import { SessionTable } from "@/session/session.sql"
import { TestInstance } from "../fixture/fixture"
import path from "node:path"
import { readFile } from "node:fs/promises"

const it = testEffect(
  Layer.mergeAll(
    Session.defaultLayer,
    SessionLineage.defaultLayer,
    SessionHistory.defaultLayer,
    SessionStatus.defaultLayer,
    SessionChannel.defaultLayer.pipe(Layer.provide(testInstanceStoreLayer)),
    SyncEvent.defaultLayer,
  ),
)
const config = (fork: string, load = "1") => ({
  agent_backends: {
    codex: {
      type: "acp" as const,
      command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`] as [string, string],
      env: { ACP_FIXTURE_FORK: fork, ACP_FIXTURE_LOAD_SESSION: load },
    },
  },
})

it.instance(
  "unrestorable empty ACP seed has an actionable error; retry never creates or probes another session",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const ctx = yield* TestInstance
      // Fixture log lives in the isolated instance; no real adapters/credentials.
      const log = path.join(ctx.directory, "acp-empty.log")
      const source = yield* sessions.create({
        channel: { kind: "acp", advisor: "codex", acpSessionID: "remote-source" },
      })
      const request = {
        sessionID: source.id,
        requestID: RequestID.make("empty-unrestorable"),
        strategy: "context-seed" as const,
        target: { backend: "acp" as const, advisor: "codex" as const },
      }
      const preview = yield* SessionFork.preview(sessions, SessionFork.normalize(request))
      const result = yield* Effect.exit(
        sessions.fork({ ...request, seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true } }),
      )
      expect(Exit.isFailure(result)).toBe(true)
      const operation = SessionLineage.byRequest(yield* SessionFork.scope, request.requestID)!
      expect(operation.error?.code).toBe("ACP_EMPTY_SESSION_UNRESTORABLE")
      expect(operation.error?.message).toContain("No prompt was sent")
      expect(operation.remoteSessionID).toStartWith("acp-fixture-")
      yield* sessions.retryFork(operation.id).pipe(Effect.exit)
      expect(SessionLineage.get(operation.id)?.targetSessionID).toBe(operation.targetSessionID)
      expect(SessionLineage.get(operation.id)?.remoteSessionID).toBe(operation.remoteSessionID)
      const records = (yield* Effect.promise(() => readFile(log, "utf8")))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method?: string })
      expect(records.filter((r) => r.method === "session/new")).toHaveLength(1)
      expect(records.filter((r) => r.method === "session/prompt")).toHaveLength(0)
      const native = {
        sessionID: source.id,
        requestID: RequestID.make("explicit-native-alternative"),
        strategy: "context-seed" as const,
        target: { backend: "native" as const },
      }
      const next = yield* SessionFork.preview(sessions, SessionFork.normalize(native))
      const branch = yield* sessions.fork({
        ...native,
        seedConsent: { previewHash: next.previewHash!, acceptOmissions: true },
      })
      expect(branch.id).not.toBe(operation.targetSessionID)
      expect(branch.channel).toBeUndefined()
      expect(SessionLineage.get(operation.id)?.status).toBe("failed")
    }),
  {
    config: {
      agent_backends: {
        codex: {
          ...config("1").agent_backends.codex,
          env: {
            ACP_FIXTURE_LOAD_SESSION: "1",
            ACP_FIXTURE_FORK: "1",
            ACP_FIXTURE_EMPTY_UNRESTORABLE: "1",
            ACP_FIXTURE_LOG: "acp-empty.log",
          },
        },
      },
    },
  },
)

it.instance(
  "ACP native fork persists a different remote identity, verifies restart load and independently continues",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const channels = yield* SessionChannel.Service
      const a = yield* sessions.create({ channel: { kind: "acp", advisor: "codex", acpSessionID: "remote-source" } })
      const before = yield* sessions.get(a.id)
      const b = yield* sessions.fork({
        sessionID: a.id,
        strategy: "acp-native",
        target: { backend: "acp", advisor: "codex", model: "fixture/other", mode: "code" },
        anchor: { kind: "end", basis: "agent-tail" },
      })
      expect(b.channel?.acpSessionID).toBe("forked-remote-source")
      expect(SessionLineage.byTarget(b.id)).toMatchObject({
        status: "ready",
        sdk: "0.21.0",
        remoteSessionID: "forked-remote-source",
        resolvedAnchor: { precision: "agent-tail" },
      })
      const fork = SessionLineage.byTarget(b.id)!
      const log = Database.use((db) =>
        db.select().from(EventTable).where(eq(EventTable.aggregate_id, fork.id)).orderBy(asc(EventTable.seq)).all(),
      ).map((row) => ({ id: row.id!, aggregateID: row.aggregate_id, seq: row.seq, type: row.type, data: row.data }))
      Database.transaction((db) => {
        db.delete(SessionTable).where(eq(SessionTable.id, b.id)).run()
        db.delete(SessionForkTable).where(eq(SessionForkTable.id, fork.id)).run()
        db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, fork.id)).run()
      })
      yield* (yield* SyncEvent.Service).replayAll(log)
      expect((yield* sessions.get(b.id)).channel?.acpSessionID).toBe("forked-remote-source")
      const result = yield* channels.prompt({ sessionID: b.id, parts: [{ type: "text", text: "loaded" }] })
      expect(result.parts.some((p) => p.type === "text" && p.text.includes("SESSION=forked-remote-source"))).toBe(true)
      expect(yield* sessions.get(a.id)).toEqual(before)
      yield* channels.dispose(b.id)
    }),
  { config: config("1") },
)

for (const [capability, load, expected] of [
  ["", "1", "FORK_UNSUPPORTED"],
  ["null", "1", "FORK_UNSUPPORTED"],
  ["same", "1", "REMOTE_ID_COLLISION"],
  ["empty", "1", "REMOTE_ID_COLLISION"],
  ["method-missing", "1", "FORK_METHOD_UNAVAILABLE"],
  ["1", "0", "RESTORE_UNSUPPORTED"],
  ["disconnect", "1", "REMOTE_OUTCOME_UNKNOWN"],
] as const) {
  it.instance(
    `ACP ${capability || "missing"}/load=${load} never silently downgrades or reuses the source`,
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const a = yield* sessions.create({ channel: { kind: "acp", advisor: "codex", acpSessionID: "remote-source" } })
        const requestID = RequestID.make("acp-attempt")
        const request = {
          sessionID: a.id,
          requestID,
          strategy: "acp-native" as const,
          target: { backend: "acp" as const, advisor: "codex" as const },
          anchor: { kind: "end" as const, basis: "agent-tail" as const },
        }
        const result = yield* Effect.exit(sessions.fork(request))
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect((Cause.squash(result.cause) as { code: string }).code).toBe(expected)
        const info = SessionLineage.byRequest(yield* SessionFork.scope, requestID)!
        expect(info.status).toBe("failed")
        expect(info.error?.retryable).toBe(false)
        expect((yield* sessions.get(a.id)).channel?.acpSessionID).toBe("remote-source")
        const again = yield* Effect.exit(sessions.fork(request))
        expect(Exit.isFailure(again)).toBe(true)
        expect(SessionLineage.byRequest(yield* SessionFork.scope, requestID)?.targetSessionID).toBe(
          info.targetSessionID,
        )
      }),
    { config: config(capability, load) },
  )
}

it.instance(
  "ACP with no native fork explicitly creates a new context-seed session without sending the first question",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const a = yield* sessions.create({ channel: { kind: "acp", advisor: "codex", acpSessionID: "remote-source" } })
      const request = {
        sessionID: a.id,
        strategy: "context-seed" as const,
        target: { backend: "acp" as const, advisor: "codex" as const },
      }
      const preview = yield* SessionFork.preview(sessions, SessionFork.normalize(request))
      const b = yield* sessions.fork({
        ...request,
        seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true },
      })
      expect(b.channel?.acpSessionID).toStartWith("acp-fixture-")
      expect(b.channel?.acpSessionID).not.toBe(a.channel?.acpSessionID)
      expect(yield* sessions.messages({ sessionID: b.id })).toHaveLength(0)
      expect(SessionLineage.byTarget(b.id)?.seed?.delivery).toBe("pending")
    }),
  { config: config("") },
)

it.instance(
  "ACP seed first-question disconnect persists unknown delivery and rejects a second send",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const channels = yield* SessionChannel.Service
      const source = yield* sessions.create({})
      const request = {
        sessionID: source.id,
        strategy: "context-seed" as const,
        target: { backend: "acp" as const, advisor: "codex" as const },
      }
      const preview = yield* SessionFork.preview(sessions, SessionFork.normalize(request))
      const branch = yield* sessions.fork({
        ...request,
        seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true },
      })
      const result = yield* Effect.exit(
        channels.prompt({ sessionID: branch.id, parts: [{ type: "text", text: "first test question" }] }),
      )
      expect(Exit.isFailure(result)).toBe(true)
      expect(SessionLineage.byTarget(branch.id)?.seed?.delivery).toBe("unknown")
      const messages = yield* sessions.messages({ sessionID: branch.id })
      const second = yield* Effect.exit(
        channels.prompt({ sessionID: branch.id, parts: [{ type: "text", text: "must not be sent" }] }),
      )
      expect(Exit.isFailure(second)).toBe(true)
      expect(yield* sessions.messages({ sessionID: branch.id })).toEqual(messages)
      expect(yield* sessions.messages({ sessionID: source.id })).toHaveLength(0)
      yield* channels.dispose(branch.id)
    }),
  {
    config: {
      agent_backends: {
        codex: {
          type: "acp",
          command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`],
          env: { ACP_FIXTURE_LOAD_SESSION: "1", ACP_FIXTURE_PROMPT_EXIT: "1" },
        },
      },
    },
  },
)
