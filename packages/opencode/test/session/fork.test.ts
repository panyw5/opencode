import { expect } from "bun:test"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { Session } from "@/session/session"
import { SessionFork } from "@/session/fork"
import { SessionLineage } from "@/session/lineage"
import { RequestID, type LegacyInput } from "@/session/fork-schema"
import { SessionForkTable, SessionForkSnapshotTable } from "@/session/lineage.sql"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { ModelID, ProviderID } from "@/provider/schema"
import { Database, eq, asc } from "@/storage/db"
import { SessionTable, SessionMessageTable, MessageTable } from "@/session/session.sql"
import { SessionHistory } from "@/session/history"
import { SessionStatus } from "@/session/status"
import { SyncEvent } from "@/sync"
import { EventTable, EventSequenceTable } from "@/sync/event.sql"
import { SessionMessage } from "@opencode-ai/core/session-message"
import { testEffect } from "../lib/effect"
import { Storage } from "@/storage/storage"
import { readCuts, saveCuts } from "@/agent-backend/native-cuts"
import { checkPrefix } from "@/session/fork-prefix"

const it = testEffect(
  Layer.mergeAll(
    Session.defaultLayer,
    Storage.defaultLayer,
    SessionLineage.defaultLayer,
    SessionHistory.defaultLayer,
    SessionStatus.defaultLayer,
    SyncEvent.defaultLayer,
  ),
)
const failure = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(work)
    expect(Exit.isFailure(result)).toBe(true)
    if (Exit.isFailure(result)) return Cause.squash(result.cause) as { code: string }
    throw new Error("Expected failure")
  })
const turn = (id: SessionID, text: string) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const user = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      sessionID: id,
      role: "user",
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({ id: PartID.ascending(), sessionID: id, messageID: user.id, type: "text", text })
    const assistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      sessionID: id,
      role: "assistant",
      parentID: user.id,
      agent: "build",
      mode: "build",
      providerID: ProviderID.make("test"),
      modelID: ModelID.make("test"),
      path: { cwd: "/", root: "/" },
      cost: 2,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: Date.now(), completed: Date.now() },
      finish: "stop",
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: id,
      messageID: assistant.id,
      type: "text",
      text: `reply:${text}`,
    })
    return { user, assistant }
  })
const historyText = (sessions: Session.Interface, id: SessionID) =>
  sessions
    .messages({ sessionID: id })
    .pipe(
      Effect.map((messages) => messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])))),
    )

it.instance("message forks compare each native question and answer, including repeated user turns", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const source = yield* sessions.create({})
    yield* turn(source.id, "same")
    yield* turn(source.id, "same")
    const messages = yield* sessions.messages({ sessionID: source.id })
    for (const advisor of ["grok", "droid"] as const) {
      const pair = { user: advisor === "grok" ? "User message:\nsame" : "same", assistant: "reply:same" }
      checkPrefix(advisor, messages, [pair, pair])
      expect(() => checkPrefix(advisor, messages, [pair])).toThrow()
      expect(() => checkPrefix(advisor, messages, [{ ...pair, assistant: "different" }, pair])).toThrow()
      expect(() => checkPrefix(advisor, messages, [pair, { ...pair, user: "changed" }])).toThrow()
      const target = yield* sessions.create({ channel: { kind: "cli", advisor } })
      const first = yield* turn(target.id, "first")
      const options = { sessionID: target.id, strategy: "cli-native", target: {backend: "cli", advisor} } as const
      const empty = yield* sessions.fork({ ...options, messageID: first.user.id })
      expect(empty.channel?.cliSessionID).toBeUndefined()
      expect(yield* historyText(sessions, empty.id)).toEqual([])
      const result = yield* failure(sessions.fork({ ...options, anchor: {
        kind: "message", store: "legacy", messageID: first.assistant.id, side: "after",
      }}))
      expect(result.code).toBe("ANCHOR_UNSUPPORTED")
    }
  }),
)

it.instance("a CLI fork cannot inherit elevated permissions or accept an elevated target", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const source = yield* sessions.create({ channel: {kind:"cli",advisor:"codex",mode:"full-access"} })
    const first = yield* turn(source.id, "fixture")
    const request = {sessionID:source.id,messageID:first.user.id,strategy:"cli-native",target:{backend:"cli",advisor:"codex"}} as const
    const branch = yield* sessions.fork(request)
    expect(branch.channel?.mode).toBeUndefined()
    expect((yield* failure(sessions.fork({...request,target:{...request.target,mode:"full-access"}}))).code).toBe("TARGET_CONFIG")
  }),
)

it.instance("CLI historical cuts are local to the bound identity and an empty fork inherits no identity", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const storage = yield* Storage.Service
    const channel = { kind: "cli", advisor: "codex", model: "test" } as const
    const source = yield* sessions.create({ channel })
    yield* sessions.setChannel({ sessionID: source.id, channel: { ...channel, cliSessionID: crypto.randomUUID() } })
    const bound = yield* sessions.get(source.id)
    const first = yield* turn(source.id, "first")
    const second = yield* turn(source.id, "second")
    const messages = yield* sessions.messages({ sessionID: source.id })
    const request = { sessionID: source.id, strategy: "cli-native", target: { backend: "cli", advisor: "codex" } } as const
    expect((yield* failure(sessions.fork(request))).code).toBe("ANCHOR_UNSUPPORTED")
    const empty = yield* sessions.fork({ ...request, messageID: first.user.id })
    expect(empty.channel).toMatchObject(channel)
    expect(empty.channel?.cliSessionID).toBeUndefined()
    expect(yield* historyText(sessions, empty.id)).toEqual([])
    yield* saveCuts(storage, bound, messages, ["a", "b"])
    const before = SessionFork.resolve(messages, { kind: "message", store: "legacy", messageID: second.user.id, side: "before" }, bound)
    const after = SessionFork.resolve(messages, { kind: "message", store: "legacy", messageID: first.assistant.id, side: "after" }, bound)
    expect(yield* readCuts(storage, bound, before)).toEqual(["a"])
    expect(yield* readCuts(storage, bound, after)).toEqual(["a"])
    expect(yield* readCuts(storage, bound, messages)).toEqual(["a", "b"])
    expect((yield* failure(readCuts(storage, { ...bound, id: empty.id }, messages))).code).toBe("ANCHOR_UNSUPPORTED")
    const part = messages[1].parts[0]
    if (part.type === "text") part.text = "modified"
    expect((yield* failure(readCuts(storage, bound, messages))).code).toBe("ANCHOR_UNSUPPORTED")
  }),
)

it.instance("compaction remaps the local tail and invalidates an external cut", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const source = yield* sessions.create({})
    const first = yield* turn(source.id, "retained")
    const next = yield* turn(source.id, "summary")
    yield* sessions.updatePart({ id: PartID.ascending(), sessionID: source.id, messageID: next.user.id,
      type: "compaction", auto: true, tail_start_id: first.user.id })
    const branch = yield* sessions.fork({ sessionID: source.id })
    const messages = yield* sessions.messages({ sessionID: branch.id })
    expect(messages[2].parts.find(p => p.type === "compaction")?.tail_start_id).toEqual(messages[0].info.id)
    const storage = yield* Storage.Service
    const bound = { ...branch, channel: { kind: "acp", advisor: "codex", acpSessionID: "fixture" } } as const
    expect((yield* failure(Effect.suspend(() => saveCuts(storage, bound, messages, ["first", "second"])))).code).toBe("ANCHOR_UNSUPPORTED")
  }),
)

it.instance("A-B-C and siblings remain independent, reference IDs are remapped, deletion retains lineage", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const a = yield* sessions.create({
      title: "A",
      agent: "build",
      model: { id: ModelID.make("test"), providerID: ProviderID.make("test"), variant: "v" },
    })
    const original = yield* turn(a.id, "A-only")
    yield* sessions.setArchived({ sessionID: a.id, time: Date.now() })
    const request = { sessionID: a.id, requestID: RequestID.make("branch-b") }
    const [b, again] = yield* Effect.all([sessions.fork(request), sessions.fork(request)], { concurrency: "unbounded" })
    expect(b.id).toBe(again.id)
    expect(b.parentID).toBeUndefined()
    expect(b.time.archived).toBeUndefined()
    expect(b.model).toEqual(a.model)
    expect(b.agent).toBe(a.agent)
    const copied = yield* sessions.messages({ sessionID: b.id })
    expect(copied[0].info.id).not.toBe(original.user.id)
    expect(copied[1].info).toMatchObject({ parentID: copied[0].info.id, cost: 0 })
    expect(b.cost).toBe(0)
    yield* turn(b.id, "B-only")
    const c = yield* sessions.fork({ sessionID: b.id })
    const sibling = yield* sessions.fork({ sessionID: a.id })
    yield* turn(c.id, "C-only")
    expect(yield* historyText(sessions, a.id)).toEqual(["A-only", "reply:A-only"])
    expect((yield* historyText(sessions, b.id)).join()).not.toContain("C-only")
    expect((yield* historyText(sessions, sibling.id)).join()).not.toContain("B-only")
    const mirror = Database.use((db) =>
      db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, c.id))
        .orderBy(asc(SessionMessageTable.seq))
        .all(),
    )
    expect(mirror.length).toBeGreaterThan(0)
    for (const row of mirror)
      Schema.decodeUnknownSync(SessionMessage.Message)({ ...row.data, id: row.id, type: row.type })
    yield* sessions.remove(a.id)
    expect((yield* sessions.get(b.id)).id).toBe(b.id)
    expect((yield* sessions.get(c.id)).id).toBe(c.id)
    expect(SessionLineage.byTarget(b.id)?.sourceDeleted).toBeNumber()
    yield* sessions.remove(b.id)
    expect((yield* sessions.get(c.id)).id).toBe(c.id)
    expect((yield* failure(sessions.fork(request))).code).toBe("TARGET_DELETED")
  }),
)

it.instance("anchors validate membership, use actual order, honor before/after and reject unfinished turns", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const a = yield* sessions.create({})
    const b = yield* sessions.create({})
    const first = yield* turn(a.id, "first")
    const second = yield* turn(a.id, "second")
    const foreign = yield* turn(b.id, "foreign")
    expect((yield* failure(sessions.fork({ sessionID: a.id, messageID: foreign.user.id }))).code).toBe(
      "ANCHOR_NOT_FOUND",
    )
    const empty = yield* sessions.fork({ sessionID: a.id, messageID: first.user.id })
    expect(yield* sessions.messages({ sessionID: empty.id })).toHaveLength(0)
    const prefix = yield* sessions.fork({ sessionID: a.id, messageID: second.user.id })
    expect(yield* historyText(sessions, prefix.id)).toEqual(["first", "reply:first"])
    const after = yield* sessions.fork({
      sessionID: a.id,
      anchor: { kind: "message", store: "legacy", messageID: first.assistant.id, side: "after" },
    })
    expect(yield* historyText(sessions, after.id)).toEqual(["first", "reply:first"])
    const statuses = yield* SessionStatus.Service
    yield* statuses.set(a.id, { type: "busy" })
    expect((yield* failure(sessions.fork({ sessionID: a.id }))).code).toBe("SOURCE_BUSY")
    yield* statuses.set(a.id, { type: "idle" })
    yield* sessions.setRevert({
      sessionID: a.id,
      revert: { messageID: second.user.id },
      summary: { additions: 0, deletions: 0, files: 0 },
    })
    expect((yield* failure(sessions.fork({ sessionID: a.id, messageID: second.user.id }))).code).toBe(
      "ANCHOR_NOT_FOUND",
    )
  }),
)

it.instance(
  "allows native historical message fork while busy, while still guarding tail, unfinished turns, compacting and non-native strategies",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const statuses = yield* SessionStatus.Service
      const source = yield* sessions.create({})
      const first = yield* turn(source.id, "first")
      const second = yield* turn(source.id, "second")

      const activeUser = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: source.id,
        role: "user",
        agent: "build",
        model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: source.id,
        messageID: activeUser.id,
        type: "text",
        text: "third",
      })
      const activeAssistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: source.id,
        role: "assistant",
        parentID: activeUser.id,
        agent: "build",
        mode: "build",
        providerID: ProviderID.make("test"),
        modelID: ModelID.make("test"),
        path: { cwd: "/", root: "/" },
        cost: 0,
        tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: Date.now() },
      })

      yield* statuses.set(source.id, { type: "busy" })

      // Tail fork still requires idle
      expect((yield* failure(sessions.fork({ sessionID: source.id }))).code).toBe("SOURCE_BUSY")

      // Non-native strategy still requires idle even with historical message anchor
      expect(
        (
          yield* failure(
            sessions.fork({
              sessionID: source.id,
              strategy: "context-seed",
              anchor: { kind: "message", store: "legacy", messageID: second.user.id, side: "before" },
            }),
          )
        ).code,
      ).toBe("SOURCE_BUSY")

      // Historical before/after forks succeed while busy
      const beforeSecond = yield* sessions.fork({ sessionID: source.id, messageID: second.user.id })
      expect(yield* historyText(sessions, beforeSecond.id)).toEqual(["first", "reply:first"])

      const afterSecond = yield* sessions.fork({
        sessionID: source.id,
        anchor: { kind: "message", store: "legacy", messageID: second.assistant.id, side: "after" },
      })
      expect(yield* historyText(sessions, afterSecond.id)).toEqual(["first", "reply:first", "second", "reply:second"])

      const beforeActive = yield* sessions.fork({ sessionID: source.id, messageID: activeUser.id })
      expect(yield* historyText(sessions, beforeActive.id)).toEqual(["first", "reply:first", "second", "reply:second"])

      // Forking after an unfinished assistant message is rejected by resolve()
      expect(
        (
          yield* failure(
            sessions.fork({
              sessionID: source.id,
              anchor: { kind: "message", store: "legacy", messageID: activeAssistant.id, side: "after" },
            }),
          )
        ).code,
      ).toBe("UNSAFE_ANCHOR")

      // Compacting still blocks all forks, including historical message anchors
      Database.use((db) =>
        db.update(SessionTable).set({ time_compacting: Date.now() }).where(eq(SessionTable.id, source.id)).run(),
      )
      expect((yield* failure(sessions.fork({ sessionID: source.id, messageID: second.user.id }))).code).toBe(
        "SOURCE_BUSY",
      )
    }),
)

it.instance("request payload conflicts do not create another target; titles never manufacture lineage", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const a = yield* sessions.create({ title: "Old (fork #99)" })
    expect(SessionLineage.byTarget(a.id)).toBeUndefined()
    yield* turn(a.id, "history")
    const request = { sessionID: a.id, requestID: RequestID.make("same-key") }
    yield* sessions.fork(request)
    const error = yield* failure(sessions.fork({ ...request, anchor: { kind: "end", basis: "agent-tail" } }))
    expect(error.code).toBe("IDEMPOTENCY_CONFLICT")
    const rows = Database.use((db) =>
      db.select().from(SessionForkTable).where(eq(SessionForkTable.source_session_id, a.id)).all(),
    )
    expect(rows).toHaveLength(1)
  }),
)

it.instance(
  "external consult seed is explicit, read-only, independently admitted once and normalized when forked again",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const source = yield* sessions.create({
        parentID: (yield* sessions.create({})).id,
        external: {
          advisor: "codex",
          sourceMessageID: MessageID.ascending(),
          sourcePartID: PartID.ascending(),
          callID: "read-only",
          historical: true,
        },
      })
      yield* turn(source.id, "consult-secret")
      const before = yield* sessions.get(source.id)
      expect((yield* failure(sessions.fork({ sessionID: source.id }))).code).toBe("STRATEGY_REQUIRED")
      const input: LegacyInput = {
        sessionID: source.id,
        requestID: RequestID.make("seed"),
        strategy: "context-seed",
        target: { backend: "native" },
      }
      const preview = yield* SessionFork.preview(sessions, SessionFork.normalize(input))
      expect((yield* failure(sessions.fork(input))).code).toBe("SEED_CONFIRMATION_REQUIRED")
      const branch = yield* sessions.fork({
        ...input,
        expectedSnapshot: preview.snapshot,
        seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true },
      })
      expect(branch.external).toBeUndefined()
      expect(branch.parentID).toBeUndefined()
      expect(yield* sessions.get(source.id)).toEqual(before)
      expect(yield* sessions.messages({ sessionID: branch.id })).toHaveLength(0)
      expect(() => SessionLineage.assertNoPendingSeed(branch.id)).toThrow()
      const own = yield* turn(branch.id, "independent")
      SessionLineage.admitSeed(branch.id, own.user.id)
      SessionLineage.admitSeed(branch.id, own.user.id)
      const messages = yield* sessions.messages({ sessionID: branch.id })
      expect(messages.flatMap((m) => m.parts).filter((p) => p.type === "text" && p.metadata?.forkSeed)).toHaveLength(1)
      const next = yield* SessionFork.preview(
        sessions,
        SessionFork.normalize({ sessionID: branch.id, strategy: "context-seed" }),
      )
      expect(next.text!.match(/consult-secret/g)).toHaveLength(2)
      expect(next.text).not.toContain("Reference history")
      expect((yield* historyText(sessions, source.id)).join()).not.toContain("independent")
    }),
)

it.instance(
  "interrupted local copy gates input, recovers explicitly to the same target and preserves the request key",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const a = yield* sessions.create({})
      yield* turn(a.id, "recover")
      const request = { sessionID: a.id, requestID: RequestID.make("interrupted") }
      const bad = { ...sessions, updatePart: () => Effect.die(new Error("injected-copy-crash")) }
      yield* failure(SessionFork.execute(bad, request))
      const info = SessionLineage.byRequest(yield* SessionFork.scope, request.requestID)!
      expect(info.status).toBe("failed")
      expect(() => SessionLineage.assertReady(info.targetSessionID)).toThrow()
      const ready = yield* SessionFork.retry(sessions, info.id)
      expect(ready.id).toBe(info.targetSessionID)
      expect(SessionLineage.byTarget(ready.id)?.attempt).toBe(2)
      expect(yield* historyText(sessions, ready.id)).toEqual(["recover", "reply:recover"])
      expect((yield* sessions.fork(request)).id).toBe(ready.id)
    }),
)

it.instance(
  "fork aggregates replay independently with missing source, preserve tombstones and ignore duplicate events",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const sync = yield* SyncEvent.Service
      const a = yield* sessions.create({})
      yield* turn(a.id, "replay")
      const b = yield* sessions.fork({ sessionID: a.id })
      const info = SessionLineage.byTarget(b.id)!
      yield* sessions.remove(a.id)
      yield* sessions.remove(b.id)
      const events = Database.use((db) =>
        db.select().from(EventTable).where(eq(EventTable.aggregate_id, info.id)).orderBy(asc(EventTable.seq)).all(),
      ).map((row) => ({ id: row.id!, type: row.type, aggregateID: row.aggregate_id, seq: row.seq, data: row.data }))
      expect(events.length).toBeGreaterThan(3)
      Database.transaction((db) => {
        db.delete(SessionForkTable).where(eq(SessionForkTable.id, info.id)).run()
        db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, info.id)).run()
      })
      yield* sync.replayAll(events)
      yield* sync.replayAll(events)
      const replayed = SessionLineage.get(info.id)!
      expect(replayed.sourceDeleted).toBeNumber()
      expect(replayed.targetDeleted).toBeNumber()
      expect(
        Database.use((db) => db.select().from(SessionTable).where(eq(SessionTable.id, b.id)).get()),
      ).toBeUndefined()
      expect(
        Database.use((db) =>
          db.select().from(SessionForkSnapshotTable).where(eq(SessionForkSnapshotTable.session_id, b.id)).get(),
        ),
      ).toBeUndefined()
      expect(
        (yield* failure(sync.replay({ ...events[0], aggregateID: "fork_out_of_order", seq: 2 }))).toString(),
      ).toContain("aggregate identity")
    }),
)

it.instance("ordinary subagent forks survive recursive parent deletion and never inherit execution handles", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({})
    const child = yield* sessions.create({ parentID: parent.id, title: "Child", agent: "build" })
    const response = yield* turn(child.id, "subagent-history")
    yield* sessions.setFavorited({ sessionID: child.id, time: Date.now() })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: child.id,
      messageID: response.assistant.id,
      type: "tool",
      tool: "task",
      callID: "original-control-handle",
      metadata: { sessionId: parent.id },
      state: {
        status: "completed",
        input: {},
        title: "old task",
        output: "visible historical result",
        metadata: { sessionId: parent.id, ownerRunID: "old-run" },
        time: { start: 1, end: 2 },
      },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: child.id,
      messageID: response.assistant.id,
      type: "patch",
      hash: "old-patch",
      files: ["file.ts"],
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: child.id,
      messageID: response.assistant.id,
      type: "snapshot",
      snapshot: "old-snapshot",
    })
    const branch = yield* sessions.fork({ sessionID: child.id })
    expect(branch.parentID).toBeUndefined()
    expect(branch.time.favorited).toBeUndefined()
    expect(branch.injectTaskContext).toBe(false)
    const parts = (yield* sessions.messages({ sessionID: branch.id })).flatMap((m) => m.parts)
    expect(parts.some((p) => p.type === "snapshot")).toBe(false)
    expect(parts.find((p) => p.type === "patch")).toMatchObject({ historical: true })
    const tool = parts.find((p) => p.type === "tool")!
    expect(tool.callID).not.toBe("original-control-handle")
    expect(tool.state).toMatchObject({ metadata: { historical: true } })
    expect(JSON.stringify(tool)).not.toContain("old-run")
    yield* sessions.remove(parent.id)
    expect((yield* sessions.get(branch.id)).id).toBe(branch.id)
    expect(SessionLineage.byTarget(branch.id)?.sourceDeleted).toBeNumber()
  }),
)

it.instance("v2-only history requires confirmed seed with omission preview and keeps the requested store", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const source = yield* sessions.create({})
    const user = SessionMessage.ID.create()
    const assistant = SessionMessage.ID.create()
    Database.use((db) =>
      db
        .insert(SessionMessageTable)
        .values([
          {
            id: user,
            session_id: source.id,
            type: "user",
            seq: 0,
            time_created: 1,
            data: {
              text: "v2 question",
              files: [{ uri: "file:///unread", mime: "text/plain" }],
              agents: [],
              references: [],
              time: { created: 1 },
            },
          },
          {
            id: assistant,
            session_id: source.id,
            type: "assistant",
            seq: 1,
            time_created: 2,
            data: {
              agent: "build",
              model: { id: "test", providerID: "test", variant: "default" },
              content: [{ type: "text", text: "v2 answer" }],
              time: { created: 2, completed: 3 },
            },
          },
        ])
        .run(),
    )
    expect((yield* failure(sessions.fork({ sessionID: source.id }))).code).toBe("STRATEGY_REQUIRED")
    const request: LegacyInput = {
      sessionID: source.id,
      strategy: "context-seed",
      anchor: { kind: "message", store: "v2", messageID: assistant, side: "after" },
    }
    const preview = yield* SessionFork.preview(sessions, SessionFork.normalize(request))
    expect(preview.omissions).toHaveLength(1)
    expect(
      (yield* failure(
        sessions.fork({ ...request, seedConsent: { previewHash: preview.previewHash!, acceptOmissions: false } }),
      )).code,
    ).toBe("SEED_CONFIRMATION_REQUIRED")
    const branch = yield* sessions.fork({
      ...request,
      seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true },
    })
    expect(SessionLineage.byTarget(branch.id)?.resolvedAnchor).toMatchObject({
      store: "v2",
      cutoffID: assistant,
      count: 2,
    })
    expect(SessionLineage.seedText(branch.id)).toContain("v2 answer")
    expect((yield* sessions.get(branch.id)).channel).toBeUndefined()
  }),
)

it.instance(
  "startup recovery handles a crash before private material is saved and cancellation rejects late callbacks",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const lineage = yield* SessionLineage.Service
      const a = yield* sessions.create({})
      yield* turn(a.id, "recover-state")
      const request = { sessionID: a.id, requestID: RequestID.make("recover-state") }
      yield* failure(
        SessionFork.execute({ ...sessions, updateMessage: () => Effect.die(new Error("injected-crash")) }, request),
      )
      const failed = SessionLineage.byRequest(yield* SessionFork.scope, request.requestID)!
      yield* lineage.change(failed, { status: "preparing", attempt: 2, phase: "prepared", error: undefined })
      Database.use((db) =>
        db
          .delete(SessionForkSnapshotTable)
          .where(eq(SessionForkSnapshotTable.session_id, failed.targetSessionID))
          .run(),
      )
      yield* SessionFork.recover
      expect(SessionLineage.get(failed.id)?.error?.code).toBe("INTERRUPTED")
      const branch = yield* SessionFork.retry(sessions, failed.id)
      expect(branch.id).toBe(failed.targetSessionID)
      const b = yield* sessions.create({})
      yield* turn(b.id, "cancel")
      const req = { sessionID: b.id, requestID: RequestID.make("cancel") }
      yield* failure(
        SessionFork.execute({ ...sessions, updateMessage: () => Effect.die(new Error("injected-crash")) }, req),
      )
      const stale = SessionLineage.byRequest(yield* SessionFork.scope, req.requestID)!
      yield* SessionFork.cancel(stale.id)
      expect((yield* failure(lineage.change(stale, { status: "ready", phase: "ready" }))).code).toBe("STALE_FORK")
      expect(SessionLineage.get(stale.id)?.phase).toBe("cancelled")
      expect((yield* failure(SessionFork.retry(sessions, stale.id))).code).toBe("RETRY_UNSAFE")
    }),
)

it.instance("seed delivery uncertainty blocks resend and payload hashing is canonical", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const a = yield* sessions.create({})
    yield* turn(a.id, "reference")
    const input: LegacyInput = { sessionID: a.id, strategy: "context-seed" }
    const preview = yield* SessionFork.preview(sessions, SessionFork.normalize(input))
    const b = yield* sessions.fork({
      ...input,
      seedConsent: { previewHash: preview.previewHash!, acceptOmissions: true },
    })
    const question = yield* turn(b.id, "first-question")
    SessionLineage.admitSeed(b.id, question.user.id, "unknown")
    expect(() => SessionLineage.seedText(b.id)).toThrow("may have been delivered")
    expect(() => SessionLineage.assertNoPendingSeed(b.id)).toThrow()
    expect(SessionFork.digest({ target: { backend: "acp", advisor: "codex" }, anchor: 1 })).toBe(
      SessionFork.digest({ anchor: 1, target: { advisor: "codex", backend: "acp" } }),
    )
  }),
)

it.instance("long history preserves exact anchors, inline attachments and signed reasoning without sharing IDs", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const source = yield* sessions.create({})
    const turns = []
    for (let i = 0; i < 150; i++) turns.push(yield* turn(source.id, `turn-${i}:${"x".repeat(512)}`))
    const first = turns[0]
    const url = "data:text/plain;base64,aXNvbGF0ZWQtYXR0YWNobWVudA=="
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: source.id,
      messageID: first.user.id,
      type: "file",
      mime: "text/plain",
      filename: "inline.txt",
      url,
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID: source.id,
      messageID: first.assistant.id,
      type: "reasoning",
      text: "signed historical thinking",
      time: { start: 1, end: 2 },
      metadata: { anthropic: { signature: "opaque-signature" } },
    })
    const before = yield* sessions.fork({ sessionID: source.id, messageID: turns[75].user.id })
    const after = yield* sessions.fork({
      sessionID: source.id,
      anchor: { kind: "message", store: "legacy", messageID: turns[75].assistant.id, side: "after" },
    })
    const beforeMessages = yield* sessions.messages({ sessionID: before.id })
    const afterMessages = yield* sessions.messages({ sessionID: after.id })
    expect(beforeMessages).toHaveLength(150)
    expect(afterMessages).toHaveLength(152)
    expect(afterMessages.at(-1)?.parts.some((p) => p.type === "text" && p.text.includes("turn-75:"))).toBe(true)
    const copiedParts = afterMessages.flatMap((m) => m.parts)
    expect(copiedParts.find((p) => p.type === "file")).toMatchObject({ url, filename: "inline.txt" })
    expect(copiedParts.find((p) => p.type === "reasoning")).toMatchObject({
      metadata: { anthropic: { signature: "opaque-signature" } },
    })
    const sourceIDs = new Set(
      (yield* sessions.messages({ sessionID: source.id })).flatMap((m) => [m.info.id, ...m.parts.map((p) => p.id)]),
    )
    expect(afterMessages.every((m) => !sourceIDs.has(m.info.id) && m.parts.every((p) => !sourceIDs.has(p.id)))).toBe(
      true,
    )
    const preview = yield* SessionFork.preview(
      sessions,
      SessionFork.normalize({ sessionID: source.id, strategy: "context-seed" }),
    )
    expect(preview.omissions).toHaveLength(1)
    expect(preview.text).toContain("turn-149:")
    yield* sessions.remove(source.id)
    expect(yield* sessions.messages({ sessionID: after.id })).toEqual(afterMessages)
  }),
)
