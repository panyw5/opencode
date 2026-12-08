import { mkdir } from "node:fs/promises"
import path from "node:path"
import { spawn } from "node:child_process"
import { createWriteStream } from "node:fs"
import { get } from "node:http"

// Credential-free local UI/sidecar harness. Never opens an installed profile.
const root = process.env.FORK_REVIEW_ROOT ?? "/private/tmp/opencode-fork-r3"
if (!root.startsWith("/private/tmp/")) throw new Error("Use an isolated /private/tmp root")
const mode = process.argv[2]
if (mode === "stack") {
  const children: ReturnType<typeof spawn>[] = []
  const cleanup = () => {
    for (const child of children)
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, "SIGTERM")
        } catch {}
      }
  }
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.once(signal, () => {
      cleanup()
      setTimeout(() => process.exit(0), 1000)
    })
  process.once("exit", cleanup)
  const start = (name: string, args: string[], cwd: string, extra: Record<string, string> = {}) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...extra },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const log = createWriteStream(path.join(root, `${name}.log`))
    child.stdout!.pipe(log, { end: false })
    child.stderr!.pipe(log, { end: false })
    child.once("exit", () => log.end())
    children.push(child)
    console.log(`REVIEW_STACK_CHILD name=${name} pid=${child.pid}`)
  }
  await mkdir(root, { recursive: true })
  const cwd = path.resolve(import.meta.dirname, "..")
  start("api", ["run", "--conditions=browser", import.meta.path, "server"], cwd)
  start("llm", ["run", import.meta.path, "llm"], cwd)
  const deadline = Date.now() + 60000
  const healthy = () =>
    new Promise<boolean>((resolve) => {
      const request = get("http://127.0.0.1:4199/global/health", (response) => {
        response.resume()
        resolve(response.statusCode === 200)
      })
      request.setTimeout(2000, () => {
        request.destroy()
        resolve(false)
      })
      request.on("error", () => resolve(false))
    })
  while (!(await healthy())) {
    if (Date.now() > deadline) throw new Error("Isolated API did not start")
    await Bun.sleep(100)
  }
  start(
    "web",
    ["run", "dev", "--", "--host", "127.0.0.1", "--port", "4479", "--strictPort"],
    path.resolve(cwd, "../app"),
    { VITE_OPENCODE_SERVER_HOST: "127.0.0.1", VITE_OPENCODE_SERVER_PORT: "4199" },
  )
  if (process.env.FORK_REVIEW_NO_DESKTOP !== "1") start("desktop", ["run", import.meta.path, "desktop"], cwd)
  console.log(`REVIEW_STACK_READY root=${root}`)
  await new Promise(() => {})
} else if (mode === "desktop") {
  const child = Bun.spawn(["bun", "run", "electron-vite", "dev"], {
    cwd: path.resolve(import.meta.dirname, "../../desktop"),
    env: {
      ...process.env,
      HOME: path.join(root, "home"),
      OPENCODE_TEST_HOME: path.join(root, "home"),
      OPENCODE_TEST_ONBOARDING: "1",
      OPENCODE_CONFIG: path.join(root, "config/opencode/opencode.json"),
      OPENCODE_MODELS_PATH: path.resolve(import.meta.dirname, "../test/tool/fixtures/models-api.json"),
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_PORT: "4298",
      OPENCODE_RENDERER_PORT: "5199",
      OPENCODE_CDP_PORT: "9222",
      ELECTRON_EXEC_PATH:
        "/Users/lelouch/apps/opencode/packages/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    },
    stdout: "inherit",
    stderr: "inherit",
  })
  console.log(`FORK_REVIEW_DEV_CHILD pid=${child.pid}`)
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => child.kill(signal))
  process.exitCode = await child.exited
} else if (mode === "llm") {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 4299,
    async fetch(request) {
      const body = (await request.json()) as { messages?: unknown[] }
      console.log(`FIXTURE_LLM request=${request.method} messages=${body.messages?.length ?? 0}`)
      const chunk = (delta: unknown, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({ id: "chatcmpl-fork-fixture", object: "chat.completion.chunk", created: 1, model: "fork-test", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return new Response(
        chunk({ role: "assistant" }) + chunk({ content: "silver-47" }) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  console.log(`FIXTURE_LLM_READY ${server.url}`)
} else if (mode === "server") {
  for (const name of ["home", "project", "config/opencode", "data", "cache", "state"])
    await mkdir(path.join(root, name), { recursive: true })
  const config = path.join(root, "config/opencode/opencode.json")
  await Bun.write(
    config,
    JSON.stringify({
      plugin: [],
      formatter: false,
      lsp: false,
      model: "fixture/fork-test",
      small_model: "fixture/fork-test",
      provider: {
        fixture: {
          npm: "@ai-sdk/openai-compatible",
          name: "Local fork fixture",
          options: { baseURL: "http://127.0.0.1:4299/v1", apiKey: "fixture" },
          models: { "fork-test": { name: "Fork fixture", limit: { context: 32000, output: 1024 } } },
        },
      },
    }),
  )
  Object.assign(process.env, {
    HOME: path.join(root, "home"),
    OPENCODE_TEST_HOME: path.join(root, "home"),
    OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(root, "managed"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
    OPENCODE_CONFIG: config,
    OPENCODE_MODELS_PATH: path.resolve(import.meta.dirname, "../test/tool/fixtures/models-api.json"),
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
  })
  process.chdir(path.join(root, "project"))
  const { Log } = await import("@opencode-ai/core/util/log")
  await Log.init({ print: true, level: "DEBUG" })
  const { Server } = await import("../src/server/server")
  const server = await Server.listen({ hostname: "127.0.0.1", port: 4199 })
  const removed = new Map<string, import("../src/session/session").Info>()
  // Opt-in private-profile fixture control; never part of the production API.
  const control =
    process.env.FORK_REVIEW_CONTROL === "1"
      ? Bun.serve({
          hostname: "127.0.0.1",
          port: 4599,
          async fetch(request) {
            const { Database, eq } = await import("../src/storage/db")
            const { SessionTable } = await import("../src/session/session.sql")
            const { EventSequenceTable, SyncReplicaTable } = await import("../src/sync/event.sql")
            const { SessionID } = await import("../src/session/schema")
            const { WorkspaceID } = await import("../src/control-plane/schema")
            const { SessionLineage } = await import("../src/session/lineage")
            const { SyncCheckpoint } = await import("../src/sync/checkpoint")
            const { GlobalBus } = await import("../src/bus/global")
            const { Session } = await import("../src/session/session")
            const body = (await request.json()) as { sessionID: string; late?: boolean }
            const id = SessionID.make(body.sessionID)
            const saved = removed.get(id)
            if (body.late && saved) {
              GlobalBus.emit("event", {
                directory: saved.directory,
                project: saved.projectID,
                payload: { type: "session.updated", properties: { info: saved } },
              })
              return Response.json({ late: true })
            }
            const row = Database.use((db) => db.select().from(SessionTable).where(eq(SessionTable.id, id)).get())
            if (!row || (row.directory !== root + "/project" && !row.directory.startsWith(root + "/project/")))
              return new Response("Not a fixture session", { status: 403 })
            const owner = WorkspaceID.make("wrk_review_control")
            removed.set(id, Session.fromRow(row))
            Database.transaction((db) => {
              db.update(SessionTable).set({ workspace_id: owner }).where(eq(SessionTable.id, id)).run()
              db.update(EventSequenceTable)
                .set({ owner_id: owner })
                .where(eq(EventSequenceTable.aggregate_id, id))
                .run()
              SessionLineage.relocate(db, id, {
                projectID: row.project_id,
                workspaceID: owner,
                directory: row.directory,
                locationID: row.location_id ?? undefined,
              })
              db.insert(SyncReplicaTable)
                .values({
                  owner_id: owner,
                  project_id: row.project_id,
                  workspace_id: owner,
                  aggregates: [id],
                  hashes: {},
                  boundaries: [],
                })
                .onConflictDoUpdate({ target: SyncReplicaTable.owner_id, set: { aggregates: [id], hashes: {} } })
                .run()
            })
            SyncCheckpoint.apply(
              { projectID: row.project_id, workspaceID: owner },
              {
                version: 1,
                projectID: row.project_id,
                workspaceID: owner,
                manifest: {},
                sessions: [],
                forks: [],
                boundaries: [],
              },
            )
            console.log(`REVIEW_CONTROL_REVOKED sid=${id}`)
            return Response.json({ revoked: id })
          },
        })
      : undefined
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      void control?.stop(true)
      void server.stop(true).finally(() => process.exit(0))
    })
  console.log(`FORK_REVIEW_SERVER_READY ${server.url}`)
} else throw new Error("Choose stack, server, desktop or llm")
