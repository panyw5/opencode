import { describe, expect, test } from "bun:test"
import path from "path"
import * as Log from "@opencode-ai/core/util/log"
import { Effect } from "effect"
import { Server } from "../../src/server/server"
import { InstanceStore } from "../../src/project/instance-store"
import { SessionStatus } from "../../src/session/status"
import { SessionID } from "../../src/session/schema"
import { BackgroundShell } from "../../src/background/shell"
import { BackgroundJob } from "../../src/background/job"
import { AppRuntime } from "../../src/effect/app-runtime"
import { Session } from "../../src/session/session"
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
        items: [],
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
                description: "Wait for build",
                background: true,
              })
              shellID = shell.id
            }),
          ),
        ),
      )

      const activeRes = await app.request("/global/activity")
      expect(activeRes.status).toBe(200)
      const active = (await activeRes.json()) as {
        activeSessions: number
        backgroundShells: number
        backgroundTasks: number
        items: Array<{ kind: string; id: string; sessionID?: string; directory?: string; project?: string; detail?: string }>
      }
      expect(active).toMatchObject({ activeSessions: 1, backgroundShells: 1, backgroundTasks: 1 })
      expect(active.items).toHaveLength(3)
      expect(active.items.find((item) => item.kind === "session")).toMatchObject({
        id: activeSessionID,
        sessionID: activeSessionID,
        directory: tmp.path,
        project: path.basename(tmp.path),
      })
      expect(active.items.find((item) => item.kind === "shell")).toMatchObject({
        id: shellID,
        sessionID: activeSessionID,
        detail: "Wait for build",
      })
      expect(active.items.find((item) => item.kind === "task")).toMatchObject({
        id: bgTaskSessionID,
        sessionID: bgTaskSessionID,
        detail: "Background subagent",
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
        items: [],
      })
    } finally {
      await disposeAllInstances()
    }
  })
  test("resolves session title and project name for active sessions and their shells", async () => {
    await using tmp = await tmpdir()
    const { app } = Server.Default()
    let sessionID: SessionID | undefined
    let shellID: string | undefined
    try {
      await AppRuntime.runPromise(
        InstanceStore.Service.use((store) =>
          store.provide(
            { directory: tmp.path },
            Effect.gen(function* () {
              const sessions = yield* Session.Service
              const status = yield* SessionStatus.Service
              const bgShell = yield* BackgroundShell.Service
              const session = yield* sessions.create({ title: "Refactor quit dialog" })
              sessionID = session.id
              yield* status.set(session.id, { type: "busy" })
              const shell = yield* bgShell.create({ sessionID: session.id, command: "sleep 30", background: true })
              shellID = shell.id
            }),
          ),
        ),
      )
      const res = await app.request("/global/activity")
      const body = (await res.json()) as {
        items: Array<{ kind: string; sessionTitle?: string; project?: string; detail?: string }>
      }
      expect(body.items.find((item) => item.kind === "session")).toMatchObject({
        sessionTitle: "Refactor quit dialog",
        project: path.basename(tmp.path),
      })
      expect(body.items.find((item) => item.kind === "shell")).toMatchObject({
        sessionTitle: "Refactor quit dialog",
        detail: "sleep 30",
      })
      await AppRuntime.runPromise(
        InstanceStore.Service.use((store) =>
          store.provide(
            { directory: tmp.path },
            Effect.gen(function* () {
              const status = yield* SessionStatus.Service
              const bgShell = yield* BackgroundShell.Service
              if (sessionID) yield* status.set(sessionID, { type: "idle" })
              if (shellID) yield* bgShell.stop(shellID)
            }),
          ),
        ),
      )
    } finally {
      await disposeAllInstances()
    }
  })
})
