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
import { BackgroundShell } from "@/background/shell"
import { importKiroSession } from "@/session/kiro-import"
import { TestInstance } from "../fixture/fixture"
import path from "node:path"

const it = testEffect(
  Layer.mergeAll(
    SessionNs.layer.pipe(
      Layer.provide(Bus.layer),
      Layer.provide(Storage.defaultLayer),
      Layer.provide(SyncEvent.defaultLayer),
      Layer.provide(RuntimeFlags.layer({ experimentalWorkspaces: false })),
      Layer.provide(BackgroundJob.defaultLayer),
    ),
    BackgroundShell.defaultLayer,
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

const toolParts = (messages: MessageV2.WithParts[]) =>
  messages.flatMap((msg) => msg.parts.filter((part): part is MessageV2.ToolPart => part.type === "tool"))

it.instance("imports a local Kiro transcript once without binding an ACP channel", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const sessions = yield* SessionNs.Service
    const home = path.join(directory, "test-home")
    const sessionID = "9b4a83c3-9981-4a7b-9479-5efc70c32204"
    const folder = path.join(home, ".kiro", "sessions", "7dadb68bbbfe7822", sessionID)
    const timestamp = "2026-11-01T00:00:00.000Z"
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(folder, "session.json"),
        JSON.stringify({
          schemaVersion: "1.0.0",
          dataModelVersion: 1,
          id: sessionID,
          title: "Kiro import fixture",
          rootPaths: [directory],
          workspacePaths: [directory],
          createdAt: timestamp,
          lastModifiedAt: timestamp,
          modelId: "test-model",
        }),
      )
      await Bun.write(
        path.join(folder, "messages.jsonl"),
        [
          ["user", "first question"],
          ["assistant", "first answer"],
          ["user", "next question"],
          ["assistant", "next answer"],
        ]
          .map(([type, content], index) => JSON.stringify({ id: String(index), timestamp, payload: { type, content } }))
          .join("\n") + "\n",
      )
    })
    const input = { sessionID, sessions, statuses, home }
    const result = yield* importKiroSession(input)
    if (!result) throw new Error("Expected imported session")
    expect(result.title).toBe("Kiro import fixture")
    expect(result.channel).toBeUndefined()
    expect((yield* importKiroSession(input))?.id).toBe(result.id)
    const messages = yield* sessions.messages({ sessionID: result.id })
    expect(messages.map((m) => m.info.role)).toEqual(["user", "assistant", "user", "assistant"])
    expect(messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])))).toEqual([
      "first question",
      "first answer",
      "next question",
      "next answer",
    ])
    expect(messages[0]?.info.time.created).toBe(Date.parse(timestamp))
  }),
)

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

  it.instance(
    "preserves original tool completion timestamp and registers backgrounded external commands in BackgroundShell",
    () =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        const backgroundShells = yield* BackgroundShell.Service
        const info = yield* session.create({})
        const projector = makeTranscriptProjector({
          sessions: session,
          statuses,
          backgroundShells,
          session: info,
          agent: "antigravity",
          model: ref,
          initialText: "compute",
          userItems: "ignore",
          finalIdle: false,
        })

        // Step 1: Foreground command starts (latest item) -> not registered as background shell yet.
        yield* projector.apply([
          {
            id: "1:tool:t1",
            kind: "command",
            title: "wolframscript -file step4.wls",
            text: "starting...",
            status: "running",
          },
        ])
        expect(yield* backgroundShells.list({ sessionID: info.id })).toHaveLength(0)

        // Step 2: Model emits text + non-command tool while command is still running -> command promoted to BackgroundShell.
        yield* projector.apply([
          {
            id: "1:tool:t1",
            kind: "command",
            title: "wolframscript -file step4.wls",
            text: "starting...",
            status: "running",
          },
          {
            id: "1:tool:t2",
            kind: "tool",
            title: "Run update_steps",
            status: "running",
          },
          {
            id: "1:chunk:1",
            kind: "message",
            text: "Waiting for background calculation...",
          },
        ])
        let shells = yield* backgroundShells.list({ sessionID: info.id })
        expect(shells).toHaveLength(1)
        expect(shells[0]).toMatchObject({
          sessionID: info.id,
          command: "wolframscript -file step4.wls",
          background: true,
          observed: true,
          status: "running",
          outputTail: "starting...",
        })

        // Step 3: Command completes -> timestamp stamped and BackgroundShell entry retains final output.
        yield* projector.apply([
          {
            id: "1:tool:t1",
            kind: "command",
            title: "wolframscript -file step4.wls",
            text: "Saved K_results.m!",
            status: "completed",
          },
          {
            id: "1:tool:t2",
            kind: "tool",
            title: "Run update_steps",
            status: "completed",
          },
          {
            id: "1:chunk:1",
            kind: "message",
            text: "Waiting for background calculation...",
          },
        ])
        let parts = toolParts(yield* session.messages({ sessionID: info.id }))
        const cmdPart = parts.find((part) => part.tool === "external_command")!
        expect(cmdPart.state.status).toBe("completed")
        const completedEnd = cmdPart.state.status === "completed" ? cmdPart.state.time.end : undefined
        expect(completedEnd).toBeNumber()

        shells = yield* backgroundShells.list({ sessionID: info.id })
        expect(shells).toHaveLength(1)
        expect(shells[0]).toMatchObject({
          status: "completed",
          outputTail: "Saved K_results.m!",
          endedAt: completedEnd,
        })
        // Observed shells are read-only and cannot be stopped via local PTY.
        expect(yield* backgroundShells.stop(shells[0]!.id)).toBeUndefined()

        // Step 4: Final flush must not overwrite original completion timestamp.
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 15)))
        yield* projector.apply(
          [
            {
              id: "1:tool:t1",
              kind: "command",
              title: "wolframscript -file step4.wls",
              text: "Saved K_results.m!",
              status: "completed",
            },
            {
              id: "1:tool:t2",
              kind: "tool",
              title: "Run update_steps",
              status: "completed",
            },
            {
              id: "1:chunk:1",
              kind: "message",
              text: "Waiting for background calculation...",
            },
          ],
          true,
        )
        parts = toolParts(yield* session.messages({ sessionID: info.id }))
        const finalCmd = parts.find((part) => part.tool === "external_command")!
        expect(finalCmd.state.status).toBe("completed")
        if (finalCmd.state.status === "completed") {
          expect(finalCmd.state.time.end).toBe(completedEnd!)
        }

        yield* session.remove(info.id)
      }),
  )
})
