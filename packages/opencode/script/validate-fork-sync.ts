import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { createWriteStream } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import path from "node:path"

// Opt-in, credential-free two-process integration check. Never attaches to an
// existing app, modifies its profile, or calls a model/adapter.
const workspace = "wrk_fork_sync_fixture"
const packageRoot = path.resolve(import.meta.dirname, "..")

if (process.argv[2] === "server") {
  const directory = process.env.FORK_SYNC_DIRECTORY!
  assert.ok(directory.startsWith("/private/tmp/opencode-fork-sync-"))
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    assert.ok(process.env[key]?.startsWith(path.dirname(directory) + path.sep), `Isolated ${key} is required`)
  }
  const { Server } = await import("../src/server/server")
  const { Log } = await import("@opencode-ai/core/util/log")
  await Log.init({ print: true, level: "DEBUG" })
  const response = await Server.Default().app.request("/project/current", {
    headers: { "x-opencode-directory": directory },
  })
  assert.equal(response.status, 200)
  const project = (await response.json()) as { id: string }
  const remote = process.env.FORK_SYNC_REMOTE ?? process.env.FORK_SYNC_SELF_REMOTE
  if (remote) {
    const { registerAdapter } = await import("../src/control-plane/adapters")
    const { Database } = await import("../src/storage/db")
    const { WorkspaceTable } = await import("../src/control-plane/workspace.sql")
    const { WorkspaceID } = await import("../src/control-plane/schema")
    const { ProjectID } = await import("../src/project/schema")
    registerAdapter(ProjectID.make(project.id), "fork-sync-fixture", {
      name: "Fork sync fixture",
      description: "Own isolated authority",
      configure: (info) => info,
      create: async () => {},
      remove: async () => {},
      target: () => ({ type: "remote", url: remote }),
    })
    Database.use((db) =>
      db
        .insert(WorkspaceTable)
        .values({
          id: WorkspaceID.make(workspace),
          project_id: ProjectID.make(project.id),
          type: "fork-sync-fixture",
          directory,
        })
        .onConflictDoNothing()
        .run(),
    )
  }
  const server = await Server.listen({ hostname: "127.0.0.1", port: Number(process.env.FORK_SYNC_PORT ?? 0) })
  const stop = () => {
    void server.stop(true).finally(() => process.exit(0))
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  console.log(`SYNC_SERVER_READY ${JSON.stringify({ url: server.url.href, project: project.id })}`)
} else {
  const root = await mkdtemp("/private/tmp/opencode-fork-sync-")
  const directory = path.join(root, "project")
  await mkdir(directory)
  const running = new Set<ChildProcess>()
  type Backend = { child: ChildProcess; url: string; project: string; stop(): Promise<void> }
  const start = async (name: string, remote?: string, port?: number): Promise<Backend> => {
    const home = path.join(root, name, "home")
    await mkdir(home, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      LANG: "en_US.UTF-8",
      HOME: home,
      XDG_CONFIG_HOME: path.join(root, name, "config"),
      XDG_DATA_HOME: path.join(root, name, "data"),
      XDG_CACHE_HOME: path.join(root, name, "cache"),
      XDG_STATE_HOME: path.join(root, name, "state"),
      OPENCODE_TEST_HOME: home,
      OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(root, name, "managed"),
      OPENCODE_MODELS_PATH: path.join(packageRoot, "test/tool/fixtures/models-api.json"),
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
      OPENCODE_EXPERIMENTAL_EVENT_SYSTEM: "true",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ formatter: false, lsp: false }),
      FORK_SYNC_DIRECTORY: directory,
      FORK_SYNC_REMOTE: remote,
      FORK_SYNC_PORT: port?.toString(),
      ...(!remote ? { OPENCODE_WORKSPACE_ID: workspace } : {}),
    }
    const child = spawn(
      process.execPath,
      [
        "run",
        "--conditions=browser",
        "--tsconfig-override",
        path.join(packageRoot, "tsconfig.json"),
        import.meta.path,
        "server",
      ],
      { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] },
    )
    running.add(child)
    const log = createWriteStream(path.join(root, `${name}.log`), { flags: "a" })
    child.stdout!.pipe(log, { end: false })
    child.stderr!.pipe(log, { end: false })
    child.once("exit", () => {
      running.delete(child)
      log.end()
    })
    const ready = await new Promise<{ url: string; project: string }>((resolve, reject) => {
      let output = ""
      const timer = setTimeout(() => reject(new Error(`${name} startup timed out; see ${root}`)), 30_000)
      const data = (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-32_768)
        const match = output.match(/SYNC_SERVER_READY (\{[^\n]+\})/)
        if (!match) return
        clearTimeout(timer)
        child.stdout!.off("data", data)
        resolve(JSON.parse(match[1]))
      }
      child.stdout!.on("data", data)
      child.once("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once("exit", (code) => {
        clearTimeout(timer)
        reject(new Error(`${name} exited ${code}; see ${root}`))
      })
    })
    console.log(`SYNC_READY name=${name} project=${ready.project}`)
    return {
      ...ready,
      child,
      async stop() {
        if (child.exitCode !== null || child.signalCode !== null) return
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => child.kill("SIGKILL"), 10_000)
          child.once("exit", () => {
            clearTimeout(timer)
            resolve()
          })
          child.kill("SIGTERM")
        })
      },
    }
  }
  const call = async (backend: Backend, route: string, body?: unknown, method?: string, dir = directory) => {
    const response = await fetch(new URL(route, backend.url), {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "content-type": "application/json", "x-opencode-directory": dir },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    if (route === "/experimental/workspace/warp") console.log(`SYNC_WARP_HEADERS status=${response.status}`)
    const data = response.status === 204 ? undefined : await response.json()
    return { status: response.status, data }
  }
  const api = async (...args: Parameters<typeof call>) => {
    const result = await call(...args)
    assert.equal(result.status, 200, `${args[1]}: ${JSON.stringify(result.data)}`)
    return result.data
  }
  const until = async <T>(label: string, check: () => Promise<T | undefined>, timeout = 30_000): Promise<T> => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const result = await check()
      if (result) {
        console.log(`SYNC_CHECK ${label}`)
        return result
      }
      await Bun.sleep(100)
    }
    throw new Error(`${label} timed out; logs ${root}`)
  }
  const graph = async (replica: Backend, focus: string) => {
    const result = await call(replica, `/session/graph?workspace=${workspace}&focus=${focus}`)
    return result.status === 200 ? result.data : undefined
  }
  let authority: Backend | undefined
  let replica: Backend | undefined
  const feedAbort = new AbortController()
  try {
    authority = await start("authority", undefined, Number(process.env.FORK_SYNC_AUTHORITY_PORT ?? 0))
    replica = await start("replica", authority.url, Number(process.env.FORK_SYNC_REPLICA_PORT ?? 0))
    assert.equal(authority.project, replica.project)
    await api(replica, "/sync/start", {})
    await until(
      "connected",
      async () =>
        (await api(replica!, "/experimental/workspace/status")).some(
          (item: any) => item.workspaceID === workspace && item.status === "connected",
        ) || undefined,
    )
    const source = await api(authority, "/session", { title: "Sync source" })
    const branch = await api(authority, `/session/${source.id}/fork`, { requestID: "sync-branch" })
    const tail = await api(authority, `/session/${branch.id}/fork`, { requestID: "sync-tail" })
    const detached = await api(authority, "/session", { title: "Plain remote takeover" })
    await until(
      "plain-session-replicated",
      async () => (await graph(replica!, detached.id))?.nodes.some((node: any) => node.id === detached.id) || undefined,
    )
    const detach = (id: string, label: string) =>
      until(label, async () => {
        const warp = await call(replica!, "/experimental/workspace/warp", { sessionID: id, id: null })
        if (warp.status === 204) return true
        assert.equal(warp.status, 400, JSON.stringify(warp.data))
        assert.match(
          warp.data?.data?.message ?? "",
          /Final authoritative checkpoint|Source ownership or checkpoint changed/,
        )
        assert.equal(
          (await api(replica!, `/session/${id}`)).workspaceID,
          workspace,
          "A rejected fence must not claim ownership",
        )
        console.log("SYNC_CHECK concurrent-fence-rejected-with-owner-preserved")
        return undefined
      })
    await detach(detached.id, "plain-session-handoff")
    await api(replica, `/session/${detached.id}`, { title: "Locally owned takeover" }, "PATCH")
    assert.equal((await api(replica, `/session/${detached.id}`)).workspaceID, undefined)
    await api(authority, `/session/${detached.id}`, { title: "Old authority must not overwrite takeover" }, "PATCH")
    await until("streamed-forks", async () => {
      const page = await graph(replica!, branch.id)
      return page?.nodes.length === 3 && page.edges.length === 2 ? page : undefined
    })
    await api(authority, `/session/${branch.id}/message`, {
      noReply: true,
      model: { providerID: "opencode", modelID: "minimax-m2.5-free" },
      parts: [{ type: "text", text: "Independent sync input marker" }],
    })
    await until("branch-input-replayed", async () => {
      const messages = await api(replica!, `/session/${branch.id}/message`)
      return (
        messages.some((message: any) =>
          message.parts.some((part: any) => part.text === "Independent sync input marker"),
        ) || undefined
      )
    })
    assert.equal((await api(authority, `/session/${source.id}/message`)).length, 0)
    assert.equal((await api(authority, `/session/${tail.id}/message`)).length, 0)
    await api(authority, `/session/${branch.id}`, { title: "Renamed branch" }, "PATCH")
    await until("streamed-rename", async () => {
      const page = await graph(replica!, branch.id)
      return page?.nodes.find((node: any) => node.id === branch.id)?.title === "Renamed branch" ? page : undefined
    })
    assert.equal((await api(replica, `/session/${detached.id}`)).title, "Locally owned takeover")
    await replica.stop()
    await api(authority, `/session/${source.id}`, undefined, "DELETE")
    await api(authority, `/session/${tail.id}`, { time: { archived: Date.now() } }, "PATCH")
    const next = await api(authority, `/session/${tail.id}/fork`, { requestID: "sync-offline-fork" })
    replica = await start("replica", authority.url, Number(process.env.FORK_SYNC_REPLICA_PORT ?? 0))
    await api(replica, "/sync/start", {})
    const reconciled = await until("offline-delete-archive-create", async () => {
      const page = await graph(replica!, branch.id)
      if (page?.nodes.find((node: any) => node.id === source.id)?.access !== "deleted") return
      if (!page.nodes.find((node: any) => node.id === tail.id)?.archived) return
      return page.nodes.some((node: any) => node.id === next.id) && page.edges.length === 3 ? page : undefined
    })
    assert.equal((await api(replica, `/session/${detached.id}`)).title, "Locally owned takeover")
    assert.equal((await api(replica, `/session/${detached.id}`)).workspaceID, undefined)
    console.log("SYNC_CHECK detached-ownership-survived-checkpoint-and-replica-restart")
    const authorityPort = Number(new URL(authority.url).port)
    await authority.stop()
    authority = await start("authority", undefined, authorityPort)
    await until(
      "authority-reconnected",
      async () =>
        (await api(replica!, "/experimental/workspace/status")).some(
          (item: any) => item.workspaceID === workspace && item.status === "connected",
        ) || undefined,
    )
    await api(authority, `/session/${branch.id}`, { title: "After authority restart" }, "PATCH")
    await until(
      "post-restart-delta",
      async () =>
        (await graph(replica!, branch.id))?.nodes.some(
          (node: any) => node.id === branch.id && node.title === "After authority restart",
        ) || undefined,
    )
    // Observe the real relay, not only its SQL projection. The authority can
    // have other projects; their metadata must not be forwarded by this link.
    const seen: unknown[] = []
    const stream = await fetch(new URL("/global/event", replica.url), { signal: feedAbort.signal })
    const { parseSSE } = await import("../src/control-plane/sse")
    const reading = parseSSE(stream.body!, feedAbort.signal, (event) => {
      seen.push(event)
    })
    await until("relay-observer-ready", async () => (seen.length ? true : undefined))
    await api(authority, `/session/${detached.id}`, { title: "Excluded old grant metadata" }, "PATCH")
    const foreign = path.join(root, "foreign-project")
    await mkdir(foreign)
    const secret = await api(authority, "/session", { title: "Foreign scoped metadata" }, undefined, foreign)
    await api(authority, `/session/${branch.id}`, { title: "Relay boundary marker" }, "PATCH")
    await until(
      "relay-boundary-marker",
      async () => JSON.stringify(seen).includes("Relay boundary marker") || undefined,
    )
    assert.ok(!JSON.stringify(seen).includes(secret.id), "Foreign project event leaked through workspace relay")
    assert.ok(!JSON.stringify(seen).includes(detached.id), "Old grant metadata leaked after ownership handoff")
    assert.equal((await api(replica, `/session/${detached.id}`)).title, "Locally owned takeover")
    await api(authority, `/session/${tail.id}`, undefined, "DELETE")
    await until(
      "connected-source-tombstone",
      async () => {
        const page = await graph(replica!, branch.id)
        return page?.nodes.find((node: any) => node.id === tail.id)?.access === "deleted" &&
          page.nodes.find((node: any) => node.id === next.id)?.access === "live"
          ? page
          : undefined
      },
      10_000,
    )
    feedAbort.abort()
    await reading
    const conflict = await call(replica, "/experimental/workspace/warp", { sessionID: detached.id, id: workspace })
    assert.equal(conflict.status, 400, "A divergent return must not acknowledge import/steal")
    assert.match(JSON.stringify(conflict.data), /SYNC_REPLAY_CONFLICT/)
    assert.equal((await api(replica, `/session/${detached.id}`)).workspaceID, undefined)
    assert.equal((await api(replica, `/session/${detached.id}`)).title, "Locally owned takeover")
    assert.equal((await api(authority, `/session/${detached.id}`)).title, "Excluded old grant metadata")
    console.log("SYNC_CHECK divergent-return-refused-with-both-histories-preserved")
    const clean = await api(authority, "/session", { title: "Clean remote return" })
    await until(
      "clean-session-replicated",
      async () => (await graph(replica!, clean.id))?.nodes.some((node: any) => node.id === clean.id) || undefined,
    )
    await detach(clean.id, "clean-session-handoff")
    const markers = ["Clean return input 1", "Clean return input 2", "Clean return input 3"]
    for (const text of markers)
      await api(replica, `/session/${clean.id}/message`, {
        noReply: true,
        model: { providerID: "opencode", modelID: "minimax-m2.5-free" },
        parts: [{ type: "text", text }],
      })
    await api(replica, `/session/${clean.id}`, { title: "Clean return marker" }, "PATCH")
    const returned = await call(replica, "/experimental/workspace/warp", { sessionID: clean.id, id: workspace })
    assert.equal(returned.status, 204, JSON.stringify(returned.data))
    assert.equal((await api(replica, `/session/${clean.id}`)).workspaceID, workspace)
    assert.equal((await api(authority, `/session/${clean.id}`)).workspaceID, workspace)
    assert.equal((await api(authority, `/session/${clean.id}`)).title, "Clean return marker")
    const messages = await api(authority, `/session/${clean.id}/message`)
    for (const text of markers)
      assert.ok(messages.some((message: any) => message.parts.some((part: any) => part.text === text)))
    console.log("SYNC_CHECK verified-multibatch-return-preserves-local-inputs")
    await api(authority, `/session/${clean.id}`, { title: "Authoritative update after return" }, "PATCH")
    await until(
      "returned-session-reconciles-authoritative-update",
      async () =>
        (await graph(replica!, clean.id))?.nodes.some(
          (node: any) => node.id === clean.id && node.title === "Authoritative update after return",
        ) || undefined,
    )
    await replica.stop()
    replica = await start("replica", authority.url, Number(process.env.FORK_SYNC_REPLICA_PORT ?? 0))
    await api(replica, "/sync/start", {})
    await until(
      "returned-session-survives-replica-restart",
      async () =>
        (await graph(replica!, clean.id))?.nodes.some(
          (node: any) => node.id === clean.id && node.title === "Authoritative update after return",
        ) || undefined,
    )
    await api(authority, `/session/${clean.id}`, { title: "Returned session after restart" }, "PATCH")
    await until(
      "returned-session-resumes-after-restart",
      async () =>
        (await graph(replica!, clean.id))?.nodes.some(
          (node: any) => node.id === clean.id && node.title === "Returned session after restart",
        ) || undefined,
    )
    const result = {
      root,
      directory,
      authorityURL: authority.url,
      replicaURL: replica.url,
      workspace,
      source: source.id,
      branch: branch.id,
      nodes: reconciled.nodes.length,
      edges: reconciled.edges.length,
      sourceDeleted: true,
      authorityRestart: true,
      isolatedRelay: true,
      onlineSourceDeleted: true,
      detachedIndependent: true,
      detachedID: detached.id,
      divergentReturnRefused: true,
      cleanReturn: clean.id,
      reconciledAfterReturn: true,
      restartedAfterReturn: true,
    }
    await writeFile(path.join(root, "result.json"), JSON.stringify(result, null, 2))
    console.log(`SYNC_PASS ${JSON.stringify(result)}`)
    if (process.env.FORK_SYNC_KEEP === "1")
      await new Promise<void>((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop)
          process.off("SIGTERM", stop)
          resolve()
        }
        process.on("SIGINT", stop)
        process.on("SIGTERM", stop)
      })
  } finally {
    feedAbort.abort()
    await replica?.stop()
    await authority?.stop()
    for (const child of running) child.kill("SIGKILL")
    console.log(`SYNC_LOGS ${root}`)
  }
}
