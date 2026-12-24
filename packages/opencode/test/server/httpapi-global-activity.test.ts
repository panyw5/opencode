import { describe, expect, test } from "bun:test"
import * as Log from "@opencode-ai/core/util/log"
import { Effect } from "effect"
import { Server } from "../../src/server/server"
import { InstanceStore } from "../../src/project/instance-store"
import { SessionStatus } from "../../src/session/status"
import { SessionID } from "../../src/session/schema"
import { BackgroundShell } from "../../src/background/shell"
import { BackgroundJob } from "../../src/background/job"
import { AppRuntime } from "../../src/effect/app-runtime"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

void Log.init({ print: false })

describe("GET /global/activity", () => {
  test("reports zero when idle and counts active sessions, background shells, and background tasks", async () => {
    await using tmp = await tmpdir()
    const { app } = Server.Default()
    const activeSessionID = SessionID.make("ses_active_1")
    const bgTaskSessionID = SessionID.make("ses_bgtask_1")
    let shellID: string | undefined

    try {
      const idleRes = await app.request("/global/activity")
      expect(idleRes.status).toBe(200)
      expect(await idleRes.json()).toEqual({
        activeSessions: 0,
        backgroundShells: 0,
        backgroundTasks: 0,
      })

      await AppRuntime.runPromise(
        InstanceStore.Service.use((store) =>
          store.provide(
            { directory: tmp.path },
            Effect.gen(function* () {
              const status = yield* SessionStatus.Service
              const bgShell = yield* BackgroundShell.Service
              const bgJob = yield* BackgroundJob.Service

              // 1 regular active session
              yield* status.set(activeSessionID, { type: "busy" })
              // 1 child session backing a background task (counted as backgroundTask, not double-counted as activeSession)
              yield* status.set(bgTaskSessionID, { type: "busy" })
              yield* bgJob.start({
                id: bgTaskSessionID,
                type: "task",
                title: "Background subagent",
                metadata: { background: true },
                run: Effect.never,
              })
              // 1 internal backfill job (should NOT count as user background task)
              yield* bgJob.start({
                id: "session-content-search-backfill",
                type: "session-content-search",
                title: "Session content index",
                run: Effect.never,
              })
              // 1 running background shell
              const shell = yield* bgShell.create({
                sessionID: activeSessionID,
                command: "sleep 30",
                background: true,
              })
              shellID = shell.id
            }),
          ),
        ),
      )

      const activeRes = await app.request("/global/activity")
      expect(activeRes.status).toBe(200)
      expect(await activeRes.json()).toEqual({
        activeSessions: 1,
        backgroundShells: 1,
        backgroundTasks: 1,
      })

      await AppRuntime.runPromise(
        InstanceStore.Service.use((store) =>
          store.provide(
            { directory: tmp.path },
            Effect.gen(function* () {
              const status = yield* SessionStatus.Service
              const bgShell = yield* BackgroundShell.Service
              const bgJob = yield* BackgroundJob.Service
              yield* status.set(activeSessionID, { type: "idle" })
              yield* status.set(bgTaskSessionID, { type: "idle" })
              yield* bgJob.cancel(bgTaskSessionID)
              yield* bgJob.cancel("session-content-search-backfill")
              if (shellID) yield* bgShell.stop(shellID)
            }),
          ),
        ),
      )

      const afterRes = await app.request("/global/activity")
      expect(afterRes.status).toBe(200)
      expect(await afterRes.json()).toEqual({
        activeSessions: 0,
        backgroundShells: 0,
        backgroundTasks: 0,
      })
    } finally {
      await disposeAllInstances()
    }
  })
})
