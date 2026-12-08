import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { createWriteStream } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import path from "node:path"
import { Database } from "bun:sqlite"

// Two credential-free production HTTP/SQLite servers; the proxy controls only
// patch transport timing. No production owner mutation or outcome is mocked.
if (process.argv[2] === "server") {
  await import("./validate-fork-sync")
} else {
  const root = await mkdtemp("/private/tmp/opencode-fork-sync-race-")
  const directory = path.join(root, "project")
  await mkdir(directory)
  const workspace = "wrk_fork_sync_fixture"
  const pkg = path.resolve(import.meta.dirname, "..")
  const running = new Set<ReturnType<typeof spawn>>()
  type Backend = { url: string; name: string; project: string }
  let target: Backend | undefined
  let held!: () => void
  let release!: () => void
  const arrived = new Promise<void>((resolve) => {
    held = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const proxy = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith("/vcs/diff/raw")) {
        held()
        await gate
        res.writeHead(200, { "content-type": "text/plain" }).end("")
        return
      }
      assert.ok(target)
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const response = await fetch(new URL(req.url!, target.url), {
        method: req.method,
        headers: req.headers as Record<string, string>,
        ...(body.length ? { body } : {}),
      })
      // Fetch decodes these bytes; do not forward the compressed wire headers.
      const headers = Object.fromEntries(response.headers)
      delete headers["content-encoding"]
      delete headers["content-length"]
      delete headers["transfer-encoding"]
      res.writeHead(response.status, headers).end(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      res.writeHead(500).end(String(error))
    }
  })
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
  const address = proxy.address()
  assert.ok(address && typeof address === "object")
  const proxyURL = `http://127.0.0.1:${address.port}`
  const start = async (name: string, selfRemote?: string): Promise<Backend> => {
    const base = path.join(root, name)
    await mkdir(path.join(base, "home"), { recursive: true })
    const env = {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      LANG: "en_US.UTF-8",
      HOME: `${base}/home`,
      OPENCODE_TEST_HOME: `${base}/home`,
      OPENCODE_DB: `${base}/data/opencode/state.db`,
      XDG_CONFIG_HOME: `${base}/config`,
      XDG_DATA_HOME: `${base}/data`,
      XDG_CACHE_HOME: `${base}/cache`,
      XDG_STATE_HOME: `${base}/state`,
      OPENCODE_TEST_MANAGED_CONFIG_DIR: `${base}/managed`,
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      OPENCODE_MODELS_PATH: path.join(pkg, "test/tool/fixtures/models-api.json"),
      OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
      OPENCODE_EXPERIMENTAL_EVENT_SYSTEM: "true",
      OPENCODE_WORKSPACE_ID: workspace,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ formatter: false, lsp: false }),
      FORK_SYNC_DIRECTORY: directory,
      FORK_SYNC_PORT: "0",
      ...(selfRemote ? { FORK_SYNC_SELF_REMOTE: selfRemote } : {}),
    }
    const child = spawn(
      process.execPath,
      [
        "run",
        "--conditions=browser",
        "--tsconfig-override",
        path.join(pkg, "tsconfig.json"),
        import.meta.path,
        "server",
      ],
      { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] },
    )
    running.add(child)
    const log = createWriteStream(`${root}/${name}.log`)
    child.stdout!.pipe(log, { end: false })
    child.stderr!.pipe(log, { end: false })
    child.once("exit", () => {
      running.delete(child)
      log.end()
    })
    const ready = await new Promise<{ url: string; project: string }>((resolve, reject) => {
      let output = ""
      const timer = setTimeout(() => reject(Error(`${name} startup timeout`)), 30_000)
      child.stdout!.on("data", (chunk) => {
        output = (output + chunk).slice(-32_768)
        const match = output.match(/SYNC_SERVER_READY (\{[^\n]+\})/)
        if (!match) return
        clearTimeout(timer)
        resolve(JSON.parse(match[1]))
      })
      child.once("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once("exit", (code) => {
        clearTimeout(timer)
        reject(Error(`${name} exited ${code}`))
      })
    })
    return { ...ready, name }
  }
  const call = async (backend: Backend, route: string, body: unknown) => {
    const response = await fetch(new URL(route, backend.url), {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencode-directory": directory },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
    return { status: response.status, body: response.status === 204 ? undefined : await response.json() }
  }
  const read = (backend: Backend, id: string) => {
    const db = new Database(path.join(root, backend.name, "data/opencode/state.db"), { readonly: true })
    try {
      return {
        sequence: db.query("SELECT owner_id,seq,verified_import FROM event_sequence WHERE aggregate_id=?").get(id) as {
          owner_id: string | null
          seq: number
          verified_import: string | null
        },
        session: db.query("SELECT workspace_id,title FROM session WHERE id=?").get(id) as {
          workspace_id: string | null
          title: string
        },
        events: db.query("SELECT id,seq,type,data FROM event WHERE aggregate_id=? ORDER BY seq").all(id),
      }
    } finally {
      db.close()
    }
  }
  try {
    target = await start("target", proxyURL)
    const source = await start("source")
    assert.equal(source.project, target.project)
    const created = await call(source, "/session", { title: "Persisted source survives late steal" })
    assert.equal(created.status, 200)
    const id = created.body.id as string
    const original = read(source, id)
    const events = (original.events as { id: string; seq: number; type: string; data: string }[]).map((row) => ({
      ...row,
      aggregateID: id,
      data: JSON.parse(row.data),
    }))
    const replay = await call(target, `/sync/replay?workspace=${workspace}`, {
      directory,
      expectedWorkspace: workspace,
      workspaceImport: true,
      events,
    })
    assert.equal(replay.status, 200, JSON.stringify(replay.body))
    assert.equal(replay.body.verified, true)
    console.log("STEAL_RACE verified replay")
    const detach = call(target, "/experimental/workspace/warp", { sessionID: id, id: null, copyChanges: true })
    // The request itself reaches the gate only after production claimChecked.
    await Promise.race([
      arrived,
      detach.then((result) => {
        throw Error(`Detach completed before gate: ${JSON.stringify(result)}`)
      }),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(Error("patch gate timeout")), 10_000)
        timer.unref()
      }),
    ])
    const before = read(target, id)
    assert.equal(before.sequence.owner_id, target.project)
    assert.equal(before.session.workspace_id, workspace)
    assert.equal(before.sequence.verified_import, null)
    console.log("STEAL_RACE checked local claim; patch HTTP held")
    const steal = await call(target, `/sync/steal?workspace=${workspace}`, {
      sessionID: id,
      expectedWorkspace: workspace,
      head: replay.body.head,
    })
    assert.equal(steal.status, 409)
    assert.equal(steal.body.code, "SYNC_REPLAY_CONFLICT")
    assert.deepEqual(read(target, id), before)
    assert.deepEqual(read(source, id), original)
    console.log("STEAL_RACE late HTTP steal rejected; both persisted histories unchanged")
    release()
    assert.equal((await detach).status, 204)
    assert.equal(read(target, id).session.workspace_id, null)
    assert.equal(read(target, id).sequence.owner_id, target.project)
    assert.deepEqual(read(source, id), original)
    const result = {
      root,
      sessionID: id,
      status: steal.status,
      sourceHistoryPreserved: true,
      targetHistoryPreserved: true,
      targetOwner: target.project,
      patchReleased: true,
    }
    await writeFile(`${root}/result.json`, JSON.stringify(result, null, 2))
    console.log(`STEAL_RACE_PASS ${JSON.stringify(result)}`)
  } finally {
    release()
    await Promise.all(
      [...running].map(
        (child) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => child.kill("SIGKILL"), 10_000)
            child.once("exit", () => {
              clearTimeout(timer)
              resolve()
            })
            child.kill("SIGTERM")
          }),
      ),
    )
    proxy.closeAllConnections()
    await new Promise<void>((resolve) => proxy.close(() => resolve()))
    console.log(`STEAL_RACE_LOGS ${root}`)
  }
}
