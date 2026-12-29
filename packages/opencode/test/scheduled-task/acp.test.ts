import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { ScheduledTask } from "@/scheduled-task/service"
import { ScheduledTaskRepository } from "@/scheduled-task/repository"
import { ScheduledTaskTable } from "@/scheduled-task/scheduled-task.sql"
import { Database, eq, sql } from "@/storage/db"
import { Session } from "@/session/session"
import { requireInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(ScheduledTask.defaultLayer, Session.defaultLayer).pipe(
    Layer.provideMerge(InstanceStore.defaultLayer),
    Layer.provide(Layer.mock(InstanceBootstrap.Service, { run: Effect.void })),
  ),
)

it.instance(
  "supports fresh, persistent and rotating ACP sessions and clears bindings on target changes",
  () =>
    Effect.gen(function* () {
      const instance = yield* requireInstance
      const scheduler = yield* ScheduledTask.Service
      const sessions = yield* Session.Service
      const task = yield* ScheduledTaskRepository.create({
        projectID: instance.project.id,
        locationID: instance.location.id,
        directory: instance.directory,
        name: "ACP test",
        prompt: "model",
        schedule: { kind: "every", interval: 3600000 },
        executionMode: "new_session",
        agent: "antigravity",
        model: { providerID: "acp", modelID: "" },
        unattended: true,
      })
      Database.use((db) =>
        db
          .update(ScheduledTaskTable)
          .set({ execution_mode: sql`'new_acp_session'` })
          .where(eq(ScheduledTaskTable.id, task.id))
          .run(),
      )
      expect((yield* ScheduledTaskRepository.get(task.id))?.executionMode).toBe("new_session")
      const dispatch = Effect.fnUntraced(function* (modelID: string) {
        const run = yield* scheduler.runNow(task.id)
        const result = yield* pollWithTimeout(
          ScheduledTaskRepository.listRuns(task.id, 2).pipe(
            Effect.map((runs) =>
              runs.find((item) => item.id === run.id && ["error", "ok", "skipped"].includes(item.status)),
            ),
          ),
          "ACP run did not finish",
          "15 seconds",
        )
        expect(result.error).toBeUndefined()
        expect(result.status).toBe("ok")
        if (!result.sessionID) throw new Error("Missing run session")
        const session = yield* sessions.get(result.sessionID)
        expect(session.channel).toMatchObject({ kind: "acp", advisor: "antigravity" })
        expect(session.channel?.acpSessionID).toBeTruthy()
        const messages = yield* sessions.messages({ sessionID: session.id })
        const replies = messages
          .filter((message) => message.info.role === "assistant")
          .flatMap((message) => message.parts)
        expect(
          replies.some((part) => part.type === "text" && part.text.includes(`MODEL=${modelID || "fixture/default"}`)),
        ).toBe(true)
        return session.id
      })
      const first = yield* dispatch("fixture/default")
      expect(yield* dispatch("fixture/default")).not.toBe(first)
      expect((yield* ScheduledTaskRepository.get(task.id))?.sessionID).toBeUndefined()
      yield* ScheduledTaskRepository.update(task.id, { executionMode: "automatic_session" })
      const automatic = yield* dispatch("fixture/default")
      expect(yield* dispatch("fixture/default")).toBe(automatic)
      yield* ScheduledTaskRepository.update(task.id, {
        executionMode: "existing_session",
        model: { providerID: "acp", modelID: "fixture/other" },
      })
      const fixed = yield* dispatch("fixture/other")
      expect(fixed).not.toBe(automatic)
      expect(yield* dispatch("fixture/other")).toBe(fixed)
      const previous = yield* ScheduledTaskRepository.get(task.id)
      if (!previous) throw new Error("Missing task")
      yield* ScheduledTaskRepository.update(task.id, { agent: "codex" })
      expect(yield* ScheduledTaskRepository.bindTaskSession(previous, fixed)).toBe(false)
      expect((yield* ScheduledTaskRepository.get(task.id))?.sessionID).toBeUndefined()
    }),
  {
    git: true,
    config: {
      agent_backends: {
        antigravity: { type: "acp", command: [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`] },
      },
    },
  },
  { timeout: 35000 },
)
