import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { Session } from "@/session/session"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { SessionRevert } from "../../src/session/revert"
import { MessageV2 } from "../../src/session/message-v2"
import { Snapshot } from "../../src/snapshot"
import * as Log from "@opencode-ai/core/util/log"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Bus } from "../../src/bus"
import { Storage } from "../../src/storage/storage"
import { SyncEvent } from "../../src/sync"
import { SessionHistory } from "../../src/session/history"
import { SessionRunState } from "../../src/session/run-state"
import { SessionSummary } from "../../src/session/summary"

void Log.init({ print: false })

const env = Layer.mergeAll(
  Session.defaultLayer,
  SessionRevert.defaultLayer,
  Snapshot.defaultLayer,
  Bus.layer,
  CrossSpawnSpawner.defaultLayer,
)

const it = testEffect(env)
const failureIt = testEffect(
  Layer.mergeAll(
    Session.defaultLayer,
    Snapshot.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    SessionRevert.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Session.defaultLayer,
          Snapshot.defaultLayer,
          Storage.defaultLayer,
          Bus.layer,
          SyncEvent.defaultLayer,
          SessionHistory.defaultLayer,
          SessionRunState.defaultLayer,
          Layer.mock(SessionSummary.Service, {
            invalidate: () => Effect.void,
            computeDiff: () => Effect.die(new Error("injected diff failure")),
          }),
        ),
      ),
    ),
  ),
)

const user = Effect.fn("test.user")(function* (
  sessionID: SessionID,
  agent = "default",
  input?: { id: MessageID; created: number },
) {
  const session = yield* Session.Service
  return yield* session.updateMessage({
    id: input?.id ?? MessageID.ascending(),
    role: "user" as const,
    sessionID,
    agent,
    model: { providerID: ProviderID.make("openai"), modelID: ModelID.make("gpt-4") },
    time: { created: input?.created ?? Date.now() },
  })
})

const assistant = Effect.fn("test.assistant")(function* (sessionID: SessionID, parentID: MessageID, dir: string) {
  const session = yield* Session.Service
  return yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "assistant" as const,
    sessionID,
    mode: "default",
    agent: "default",
    path: { cwd: dir, root: dir },
    cost: 0,
    tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ModelID.make("gpt-4"),
    providerID: ProviderID.make("openai"),
    parentID,
    time: { created: Date.now() },
    finish: "end_turn",
  })
})

const text = Effect.fn("test.text")(function* (sessionID: SessionID, messageID: MessageID, content: string) {
  const session = yield* Session.Service
  return yield* session.updatePart({
    id: PartID.ascending(),
    messageID,
    sessionID,
    type: "text" as const,
    text: content,
  })
})

const tool = Effect.fn("test.tool")(function* (sessionID: SessionID, messageID: MessageID) {
  const session = yield* Session.Service
  return yield* session.updatePart({
    id: PartID.ascending(),
    messageID,
    sessionID,
    type: "tool" as const,
    tool: "bash",
    callID: "call-1",
    state: {
      status: "completed" as const,
      input: {},
      output: "done",
      title: "",
      metadata: {},
      time: { start: 0, end: 1 },
    },
  })
})

const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf-8"))
const write = (file: string, text: string) => Effect.promise(() => fs.writeFile(file, text))

const tokens = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
}

describe("revert + compact workflow", () => {
  failureIt.live(
    "restores filesystem and leaves metadata unchanged when reset fails before commit",
    provideTmpdirInstance(
      (directory) =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const snapshot = yield* Snapshot.Service
          const revert = yield* SessionRevert.Service
          const file = path.join(directory, "checkpoint.txt")
          yield* write(file, "before")
          const before = yield* snapshot.track()
          if (!before) throw new Error("expected git snapshot")
          const info = yield* session.create({})
          const first = yield* user(info.id)
          yield* text(info.id, first.id, "change file")
          yield* write(file, "after")
          const patch = yield* snapshot.patch(before)
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: first.id,
            sessionID: info.id,
            type: "patch",
            hash: patch.hash,
            files: patch.files,
          })
          const failed = yield* revert.revert({ sessionID: info.id, messageID: first.id }).pipe(
            Effect.as(false),
            Effect.catchCause(() => Effect.succeed(true)),
          )
          expect(failed).toBe(true)
          expect(yield* read(file)).toBe("after")
          expect((yield* session.get(info.id)).revert).toBeUndefined()
        }),
      { git: true },
    ),
  )

  it.instance("cleanup uses chronological order rather than mixed identifier order", () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const revert = yield* SessionRevert.Service
      const info = yield* session.create({})
      const first = yield* user(info.id, "default", { id: MessageID.make("msg_z_earliest"), created: 1 })
      const target = yield* user(info.id, "default", { id: MessageID.make("msg_m_boundary"), created: 2 })
      const last = yield* user(info.id, "default", { id: MessageID.make("msg_a_latest"), created: 3 })
      yield* revert.revert({ sessionID: info.id, messageID: target.id })
      yield* revert.cleanup(yield* session.get(info.id))
      expect((yield* session.messages({ sessionID: info.id })).map((row) => row.info.id)).toEqual([first.id])
      expect((yield* session.get(info.id)).revert).toBeUndefined()
      expect(last.id < target.id).toBe(true)
    }),
  )

  it.instance("an assistant boundary resolves to its own user, not an intervening user", () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const revert = yield* SessionRevert.Service
      const info = yield* session.create({})
      const first = yield* user(info.id, "default", { id: MessageID.make("msg_z_parent"), created: 1 })
      yield* user(info.id, "default", { id: MessageID.make("msg_a_intervening"), created: 2 })
      const reply = yield* assistant(info.id, first.id, "/tmp")
      expect((yield* revert.revert({ sessionID: info.id, messageID: reply.id })).revert?.messageID).toBe(first.id)
    }),
  )

  it.instance("cleanup re-reads the committed boundary rather than trusting a stale caller snapshot", () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const revert = yield* SessionRevert.Service
      const info = yield* session.create({})
      const first = yield* user(info.id)
      const last = yield* user(info.id)
      const stale = yield* revert.revert({ sessionID: info.id, messageID: last.id })
      yield* revert.revert({ sessionID: info.id, messageID: first.id })
      yield* revert.cleanup(stale)
      expect(yield* session.messages({ sessionID: info.id })).toEqual([])
    }),
  )

  it.instance("a missing cleanup anchor fails closed without deleting any message", () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const revert = yield* SessionRevert.Service
      const info = yield* session.create({})
      const first = yield* user(info.id)
      yield* session.setRevert({
        sessionID: info.id,
        revert: { messageID: MessageID.ascending() },
        summary: { additions: 0, deletions: 0, files: 0 },
      })
      const failed = yield* revert.cleanup(yield* session.get(info.id)).pipe(
        Effect.as(false),
        Effect.catchCause(() => Effect.succeed(true)),
      )
      expect(failed).toBe(true)
      expect((yield* session.messages({ sessionID: info.id })).map((row) => row.info.id)).toEqual([first.id])
      expect((yield* session.get(info.id)).revert).toBeDefined()
    }),
  )

  it.instance("rejects a missing boundary without changing an existing revert", () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const revert = yield* SessionRevert.Service
      const info = yield* session.create({})
      const first = yield* user(info.id)
      yield* text(info.id, first.id, "keep this boundary")
      yield* revert.revert({ sessionID: info.id, messageID: first.id })
      const missing = yield* revert.revert({ sessionID: info.id, messageID: MessageID.ascending() }).pipe(Effect.flip)
      expect(missing._tag).toBe("NotFoundError")
      expect((yield* session.get(info.id)).revert?.messageID).toBe(first.id)
    }),
  )

  it.instance("can revert a message before any parts have been written", () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const revert = yield* SessionRevert.Service
      const info = yield* session.create({})
      const first = yield* user(info.id)
      expect((yield* revert.revert({ sessionID: info.id, messageID: first.id })).revert?.messageID).toBe(first.id)
    }),
  )

  it.live(
    "should properly handle compact command after revert",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const revert = yield* SessionRevert.Service

          const info = yield* session.create({})
          const sessionID = info.id

          const userMsg1 = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID,
            agent: "default",
            model: {
              providerID: ProviderID.make("openai"),
              modelID: ModelID.make("gpt-4"),
            },
            time: {
              created: Date.now(),
            },
          })

          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: userMsg1.id,
            sessionID,
            type: "text",
            text: "Hello, please help me",
          })

          const assistantMsg1: MessageV2.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID,
            mode: "default",
            agent: "default",
            path: {
              cwd: dir,
              root: dir,
            },
            cost: 0,
            tokens: {
              output: 0,
              input: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            modelID: ModelID.make("gpt-4"),
            providerID: ProviderID.make("openai"),
            parentID: userMsg1.id,
            time: {
              created: Date.now(),
            },
            finish: "end_turn",
          }
          yield* session.updateMessage(assistantMsg1)

          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: assistantMsg1.id,
            sessionID,
            type: "text",
            text: "Sure, I'll help you!",
          })

          const userMsg2 = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID,
            agent: "default",
            model: {
              providerID: ProviderID.make("openai"),
              modelID: ModelID.make("gpt-4"),
            },
            time: {
              created: Date.now(),
            },
          })

          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: userMsg2.id,
            sessionID,
            type: "text",
            text: "What's the capital of France?",
          })

          const assistantMsg2: MessageV2.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID,
            mode: "default",
            agent: "default",
            path: {
              cwd: dir,
              root: dir,
            },
            cost: 0,
            tokens: {
              output: 0,
              input: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            modelID: ModelID.make("gpt-4"),
            providerID: ProviderID.make("openai"),
            parentID: userMsg2.id,
            time: {
              created: Date.now(),
            },
            finish: "end_turn",
          }
          yield* session.updateMessage(assistantMsg2)

          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: assistantMsg2.id,
            sessionID,
            type: "text",
            text: "The capital of France is Paris.",
          })

          let messages = yield* session.messages({ sessionID })
          expect(messages.length).toBe(4)
          const messageIds = messages.map((m) => m.info.id)
          expect(messageIds).toContain(userMsg1.id)
          expect(messageIds).toContain(userMsg2.id)
          expect(messageIds).toContain(assistantMsg1.id)
          expect(messageIds).toContain(assistantMsg2.id)

          yield* revert.revert({
            sessionID,
            messageID: userMsg2.id,
          })

          let sessionInfo = yield* session.get(sessionID)
          expect(sessionInfo.revert).toBeDefined()
          expect(sessionInfo.revert?.messageID).toBeDefined()

          messages = yield* session.messages({ sessionID })
          expect(messages.length).toBe(4)

          yield* revert.cleanup(sessionInfo)

          messages = yield* session.messages({ sessionID })
          const remainingIds = messages.map((m) => m.info.id)
          expect(messages.length).toBeLessThan(4)
          expect(remainingIds).not.toContain(userMsg2.id)
          expect(remainingIds).not.toContain(assistantMsg2.id)

          sessionInfo = yield* session.get(sessionID)
          expect(sessionInfo.revert).toBeUndefined()

          yield* session.remove(sessionID)
        }),
      { git: true },
    ),
  )

  it.live(
    "should properly clean up revert state before creating compaction message",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const revert = yield* SessionRevert.Service

          const info = yield* session.create({})
          const sessionID = info.id

          const userMsg = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID,
            agent: "default",
            model: {
              providerID: ProviderID.make("openai"),
              modelID: ModelID.make("gpt-4"),
            },
            time: {
              created: Date.now(),
            },
          })

          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: userMsg.id,
            sessionID,
            type: "text",
            text: "Hello",
          })

          const assistantMsg: MessageV2.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID,
            mode: "default",
            agent: "default",
            path: {
              cwd: dir,
              root: dir,
            },
            cost: 0,
            tokens: {
              output: 0,
              input: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            modelID: ModelID.make("gpt-4"),
            providerID: ProviderID.make("openai"),
            parentID: userMsg.id,
            time: {
              created: Date.now(),
            },
            finish: "end_turn",
          }
          yield* session.updateMessage(assistantMsg)

          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: assistantMsg.id,
            sessionID,
            type: "text",
            text: "Hi there!",
          })

          yield* revert.revert({
            sessionID,
            messageID: userMsg.id,
          })

          let sessionInfo = yield* session.get(sessionID)
          expect(sessionInfo.revert).toBeDefined()

          yield* revert.cleanup(sessionInfo)

          sessionInfo = yield* session.get(sessionID)
          expect(sessionInfo.revert).toBeUndefined()

          const messages = yield* session.messages({ sessionID })
          expect(messages.length).toBe(0)

          yield* session.remove(sessionID)
        }),
      { git: true },
    ),
  )

  it.live(
    "cleanup with partID removes parts from the revert point onward",
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const revert = yield* SessionRevert.Service

          const info = yield* session.create({})
          const sid = info.id

          const u1 = yield* user(sid)
          const p1 = yield* text(sid, u1.id, "first part")
          const p2 = yield* tool(sid, u1.id)
          yield* text(sid, u1.id, "third part")

          yield* session.setRevert({
            sessionID: sid,
            revert: { messageID: u1.id, partID: p2.id },
            summary: { additions: 0, deletions: 0, files: 0 },
          })

          const state = yield* session.get(sid)
          yield* revert.cleanup(state)

          const msgs = yield* session.messages({ sessionID: sid })
          expect(msgs.length).toBe(1)
          expect(msgs[0].parts.length).toBe(1)
          expect(msgs[0].parts[0].id).toBe(p1.id)

          const cleared = yield* session.get(sid)
          expect(cleared.revert).toBeUndefined()
        }),
      { git: true },
    ),
  )

  it.live(
    "cleanup removes messages after revert point but keeps earlier ones",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const revert = yield* SessionRevert.Service

          const info = yield* session.create({})
          const sid = info.id

          const u1 = yield* user(sid)
          yield* text(sid, u1.id, "hello")
          const a1 = yield* assistant(sid, u1.id, dir)
          yield* text(sid, a1.id, "hi back")

          const u2 = yield* user(sid)
          yield* text(sid, u2.id, "second question")
          const a2 = yield* assistant(sid, u2.id, dir)
          yield* text(sid, a2.id, "second answer")

          yield* session.setRevert({
            sessionID: sid,
            revert: { messageID: u2.id },
            summary: { additions: 0, deletions: 0, files: 0 },
          })

          const state = yield* session.get(sid)
          yield* revert.cleanup(state)

          const msgs = yield* session.messages({ sessionID: sid })
          const ids = msgs.map((m) => m.info.id)
          expect(ids).toContain(u1.id)
          expect(ids).toContain(a1.id)
          expect(ids).not.toContain(u2.id)
          expect(ids).not.toContain(a2.id)
        }),
      { git: true },
    ),
  )

  it.live(
    "cleanup is a no-op when session has no revert state",
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const revert = yield* SessionRevert.Service

          const info = yield* session.create({})
          const sid = info.id

          const u1 = yield* user(sid)
          yield* text(sid, u1.id, "hello")

          const state = yield* session.get(sid)
          expect(state.revert).toBeUndefined()
          yield* revert.cleanup(state)

          const msgs = yield* session.messages({ sessionID: sid })
          expect(msgs.length).toBe(1)
        }),
      { git: true },
    ),
  )

  it.live(
    "restore messages in sequential order",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const revert = yield* SessionRevert.Service
          const snapshot = yield* Snapshot.Service

          yield* write(path.join(dir, "a.txt"), "a0")
          yield* write(path.join(dir, "b.txt"), "b0")
          yield* write(path.join(dir, "c.txt"), "c0")

          const info = yield* session.create({})
          const sid = info.id

          const turn = Effect.fn("test.turn")(function* (file: string, next: string) {
            const u = yield* user(sid)
            yield* text(sid, u.id, `${file}:${next}`)
            const a = yield* assistant(sid, u.id, dir)
            const before = yield* snapshot.track()
            if (!before) throw new Error("expected snapshot")
            yield* write(path.join(dir, file), next)
            const after = yield* snapshot.track()
            if (!after) throw new Error("expected snapshot")
            const patch = yield* snapshot.patch(before)
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: a.id,
              sessionID: sid,
              type: "step-start",
              snapshot: before,
            })
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: a.id,
              sessionID: sid,
              type: "step-finish",
              reason: "stop",
              snapshot: after,
              cost: 0,
              tokens,
            })
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: a.id,
              sessionID: sid,
              type: "patch",
              hash: patch.hash,
              files: patch.files,
            })
            return u.id
          })

          const first = yield* turn("a.txt", "a1")
          const second = yield* turn("b.txt", "b2")
          const third = yield* turn("c.txt", "c3")

          yield* revert.revert({
            sessionID: sid,
            messageID: first,
          })
          expect((yield* session.get(sid)).revert?.messageID).toBe(first)
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a0")
          expect(yield* read(path.join(dir, "b.txt"))).toBe("b0")
          expect(yield* read(path.join(dir, "c.txt"))).toBe("c0")

          yield* revert.revert({
            sessionID: sid,
            messageID: second,
          })
          expect((yield* session.get(sid)).revert?.messageID).toBe(second)
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a1")
          expect(yield* read(path.join(dir, "b.txt"))).toBe("b0")
          expect(yield* read(path.join(dir, "c.txt"))).toBe("c0")

          yield* revert.revert({
            sessionID: sid,
            messageID: third,
          })
          expect((yield* session.get(sid)).revert?.messageID).toBe(third)
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a1")
          expect(yield* read(path.join(dir, "b.txt"))).toBe("b2")
          expect(yield* read(path.join(dir, "c.txt"))).toBe("c0")

          yield* revert.unrevert({
            sessionID: sid,
          })
          expect((yield* session.get(sid)).revert).toBeUndefined()
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a1")
          expect(yield* read(path.join(dir, "b.txt"))).toBe("b2")
          expect(yield* read(path.join(dir, "c.txt"))).toBe("c3")
        }),
      { git: true },
    ),
  )

  it.live(
    "restore same file in sequential order",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const revert = yield* SessionRevert.Service
          const snapshot = yield* Snapshot.Service

          yield* write(path.join(dir, "a.txt"), "a0")

          const info = yield* session.create({})
          const sid = info.id

          const turn = Effect.fn("test.turnSame")(function* (next: string) {
            const u = yield* user(sid)
            yield* text(sid, u.id, `a.txt:${next}`)
            const a = yield* assistant(sid, u.id, dir)
            const before = yield* snapshot.track()
            if (!before) throw new Error("expected snapshot")
            yield* write(path.join(dir, "a.txt"), next)
            const after = yield* snapshot.track()
            if (!after) throw new Error("expected snapshot")
            const patch = yield* snapshot.patch(before)
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: a.id,
              sessionID: sid,
              type: "step-start",
              snapshot: before,
            })
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: a.id,
              sessionID: sid,
              type: "step-finish",
              reason: "stop",
              snapshot: after,
              cost: 0,
              tokens,
            })
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: a.id,
              sessionID: sid,
              type: "patch",
              hash: patch.hash,
              files: patch.files,
            })
            return u.id
          })

          const first = yield* turn("a1")
          const second = yield* turn("a2")
          const third = yield* turn("a3")
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a3")

          yield* revert.revert({
            sessionID: sid,
            messageID: first,
          })
          expect((yield* session.get(sid)).revert?.messageID).toBe(first)
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a0")

          yield* revert.revert({
            sessionID: sid,
            messageID: second,
          })
          expect((yield* session.get(sid)).revert?.messageID).toBe(second)
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a1")

          yield* revert.revert({
            sessionID: sid,
            messageID: third,
          })
          expect((yield* session.get(sid)).revert?.messageID).toBe(third)
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a2")

          yield* revert.unrevert({
            sessionID: sid,
          })
          expect((yield* session.get(sid)).revert).toBeUndefined()
          expect(yield* read(path.join(dir, "a.txt"))).toBe("a3")
        }),
      { git: true },
    ),
  )

  it.live(
    "skips snapshot git operations for metadata-only revert and unrevert while emitting progress",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const calls = { track: 0, restore: 0, revert: 0, diff: 0 }
          const stages: string[] = []

          const spyLayer = Layer.mergeAll(
            Session.defaultLayer,
            Bus.layer,
            SessionRevert.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Session.defaultLayer,
                  Storage.defaultLayer,
                  Bus.layer,
                  SyncEvent.defaultLayer,
                  SessionHistory.defaultLayer,
                  SessionRunState.defaultLayer,
                  SessionSummary.defaultLayer,
                  Layer.mock(Snapshot.Service, {
                    init: () => Effect.void,
                    cleanup: () => Effect.void,
                    track: () =>
                      Effect.sync(() => {
                        calls.track += 1
                        return "fake-hash"
                      }),
                    patch: () => Effect.succeed({ hash: "fake-hash", files: [] }),
                    restore: () =>
                      Effect.sync(() => {
                        calls.restore += 1
                      }),
                    revert: () =>
                      Effect.sync(() => {
                        calls.revert += 1
                      }),
                    diff: () =>
                      Effect.sync(() => {
                        calls.diff += 1
                        return ""
                      }),
                    diffFull: () => Effect.succeed([]),
                  }),
                ),
              ),
            ),
          )

          yield* Effect.gen(function* () {
            const session = yield* Session.Service
            const revert = yield* SessionRevert.Service
            const bus = yield* Bus.Service
            const info = yield* session.create({})
            const u1 = yield* user(info.id)
            yield* text(info.id, u1.id, "hello")
            const a1 = yield* assistant(info.id, u1.id, dir)
            yield* text(info.id, a1.id, "world")

            const unsub = yield* bus.subscribeCallback(SessionRevert.Event.Progress, (event) => {
              if (event.properties.sessionID === info.id) {
                stages.push(`${event.properties.action}:${event.properties.stage}`)
              }
            })

            const reverted = yield* revert.revert({ sessionID: info.id, messageID: u1.id })
            expect(reverted.revert?.messageID).toBe(u1.id)
            expect(reverted.revert?.snapshot).toBeUndefined()

            const restored = yield* revert.unrevert({ sessionID: info.id })
            expect(restored.revert).toBeUndefined()
            yield* Effect.sleep("20 millis")
            unsub()
          }).pipe(Effect.provide(spyLayer))

          expect(calls).toEqual({ track: 0, restore: 0, revert: 0, diff: 0 })
          expect(stages).toEqual([
            "revert:preparing",
            "revert:computing_diff",
            "revert:committing",
            "revert:completed",
            "unrevert:preparing",
            "unrevert:committing",
            "unrevert:completed",
          ])
        }),
      { git: true },
    ),
  )

  it.live(
    "emits file revert progress and scopes diff to touched files when patches exist",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const session = yield* Session.Service
          const snapshot = yield* Snapshot.Service
          const revert = yield* SessionRevert.Service
          const bus = yield* Bus.Service
          const info = yield* session.create({})

          const fileA = path.join(dir, "scoped-a.txt")
          const fileB = path.join(dir, "scoped-b.txt")
          yield* write(fileA, "a0")
          yield* write(fileB, "b0")
          const before = yield* snapshot.track()
          if (!before) throw new Error("expected snapshot")

          const u1 = yield* user(info.id)
          yield* text(info.id, u1.id, "edit two files")
          const a1 = yield* assistant(info.id, u1.id, dir)
          yield* write(fileA, "a1")
          yield* write(fileB, "b1")
          const patch = yield* snapshot.patch(before)
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: a1.id,
            sessionID: info.id,
            type: "patch",
            hash: patch.hash,
            files: patch.files,
          })

          const events: Array<{ stage: string; completed?: number; total?: number }> = []
          const unsub = yield* bus.subscribeCallback(SessionRevert.Event.Progress, (event) => {
            if (event.properties.sessionID === info.id) {
              events.push({
                stage: event.properties.stage,
                completed: event.properties.filesCompleted,
                total: event.properties.filesTotal,
              })
            }
          })

          yield* revert.revert({ sessionID: info.id, messageID: u1.id })
          yield* Effect.sleep("20 millis")
          unsub()

          expect(yield* read(fileA)).toBe("a0")
          expect(yield* read(fileB)).toBe("b0")
          expect(events.map((e) => e.stage)).toContain("checkpoint")
          expect(events.map((e) => e.stage)).toContain("reverting_files")
          expect(events.some((e) => e.stage === "reverting_files" && e.total === 2 && e.completed === 2)).toBe(true)
          expect(events.at(-1)?.stage).toBe("completed")
        }),
      { git: true },
    ),
  )
})
