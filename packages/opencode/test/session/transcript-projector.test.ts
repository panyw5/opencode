import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Session as SessionNs } from "@/session/session"
import type { SessionStatus } from "@/session/status"
import { makeTranscriptProjector } from "@/session/transcript-projector"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID } from "@/session/schema"
import { ModelID, ProviderID } from "@/provider/schema"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { testEffect } from "../lib/effect"
import { Bus } from "@/bus"
import { Storage } from "@/storage/storage"
import { SyncEvent } from "@/sync"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { BackgroundJob } from "@/background/job"

const it = testEffect(
  Layer.mergeAll(
    SessionNs.layer.pipe(
      Layer.provide(Bus.layer),
      Layer.provide(Storage.defaultLayer),
      Layer.provide(SyncEvent.defaultLayer),
      Layer.provide(RuntimeFlags.layer({ experimentalWorkspaces: false })),
      Layer.provide(BackgroundJob.defaultLayer),
    ),
    CrossSpawnSpawner.defaultLayer,
  ),
)

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

// Only `set` is exercised (final idle flip); other status reads are unused here.
const statuses = { set: () => Effect.void } as SessionStatus.Interface

const reasoningParts = (messages: MessageV2.WithParts[]) =>
  messages.flatMap((msg) => msg.parts.filter((part): part is MessageV2.ReasoningPart => part.type === "reasoning"))

describe("transcript projector chunk closure", () => {
  it.instance("stamps time.end on a reasoning chunk once a newer transcript item arrives", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const info = yield* session.create({})
      const projector = makeTranscriptProjector({
        sessions: session,
        statuses,
        session: info,
        agent: "antigravity",
        model: ref,
        initialText: "question",
        userItems: "ignore",
        finalIdle: false,
      })

      // First flush: the reasoning chunk is the latest item and stays open.
      yield* projector.apply([{ id: "1:chunk:1", kind: "reasoning", text: "thinking…" }])
      let parts = reasoningParts(yield* session.messages({ sessionID: info.id }))
      expect(parts).toHaveLength(1)
      expect(parts[0]!.time.end).toBeUndefined()

      // A tool item lands after the chunk — the chunk is no longer latest and
      // must be closed so the UI stops showing it as still thinking.
      yield* projector.apply([
        { id: "1:chunk:1", kind: "reasoning", text: "thinking…" },
        { id: "1:tool:t1", kind: "tool", title: "grep", status: "running" },
      ])
      parts = reasoningParts(yield* session.messages({ sessionID: info.id }))
      expect(parts).toHaveLength(1)
      expect(parts[0]!.time.end).toBeNumber()

      yield* session.remove(info.id)
    }),
  )

  it.instance("keeps only the latest streaming chunk open and closes everything on final", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const info = yield* session.create({})
      const projector = makeTranscriptProjector({
        sessions: session,
        statuses,
        session: info,
        agent: "claude",
        model: ref,
        initialText: "question",
        userItems: "ignore",
        finalIdle: false,
      })

      yield* projector.apply([
        { id: "1:chunk:1", kind: "reasoning", text: "first" },
        { id: "1:tool:t1", kind: "tool", title: "ls", status: "completed" },
        { id: "1:chunk:2", kind: "reasoning", text: "second" },
      ])
      let parts = reasoningParts(yield* session.messages({ sessionID: info.id }))
      expect(parts).toHaveLength(2)
      expect(parts[0]!.time.end).toBeNumber()
      expect(parts[1]!.time.end).toBeUndefined()
      const firstEnd = parts[0]!.time.end!

      yield* projector.apply(
        [
          { id: "1:chunk:1", kind: "reasoning", text: "first" },
          { id: "1:tool:t1", kind: "tool", title: "ls", status: "completed" },
          { id: "1:chunk:2", kind: "reasoning", text: "second" },
        ],
        true,
      )
      parts = reasoningParts(yield* session.messages({ sessionID: info.id }))
      expect(parts.every((part) => typeof part.time.end === "number")).toBe(true)
      // Finalization must not push an already-closed chunk's end forward.
      expect(parts[0]!.time.end).toBe(firstEnd)

      yield* session.remove(info.id)
    }),
  )

  it.instance("finalizeOrphanedAssistant backfills missing ends on text and reasoning parts", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const info = yield* session.create({})
      const user = yield* session.updateMessage({
        id: MessageID.ascending(),
        sessionID: info.id,
        role: "user",
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      const assistant = yield* session.updateMessage({
        id: MessageID.ascending(),
        sessionID: info.id,
        parentID: user.id,
        role: "assistant",
        mode: "build",
        agent: "build",
        path: { cwd: "/tmp", root: "/tmp" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        providerID: ref.providerID,
        modelID: ref.modelID,
        time: { created: Date.now() },
      } satisfies MessageV2.Assistant)
      const started = Date.now()
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: assistant.id,
        sessionID: info.id,
        type: "reasoning",
        text: "interrupted thought",
        time: { start: started },
      } satisfies MessageV2.ReasoningPart)

      yield* session.finalizeOrphanedAssistant(info.id)

      const messages = yield* session.messages({ sessionID: info.id })
      const parts = reasoningParts(messages)
      expect(parts).toHaveLength(1)
      expect(parts[0]!.time.end).toBeNumber()
      expect(parts[0]!.time.end!).toBeGreaterThanOrEqual(started)

      yield* session.remove(info.id)
    }),
  )
})
