import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Database } from "bun:sqlite"

const root = await realpath(await mkdtemp(join(tmpdir(), "oc-shared-session-")))
const project = join(root, "project")
const database = join(root, "shared.db")
const pkg = resolve(import.meta.dir, "..")
const password = crypto.randomUUID()
const children: Bun.Subprocess[] = []
const logs: string[] = []
const endpoints: string[] = []
const eventStream = new AbortController()
const config = {
  snapshot: false,
  formatter: false,
  lsp: false,
  permission: { "*": "allow" },
  external_agents: { antigravity: { enabled: true }, codex: { enabled: true } },
  agent_backends: {
    codex: {
      type: "acp",
      command: [process.execPath, join(pkg, "test/fixture/acp-desktop-lifecycle.mjs"), join(root, "trace")],
      tools: ["question"],
    },
    antigravity: {
      type: "acp",
      command: [process.execPath, join(pkg, "test/fixture/acp-agent.mjs")],
      env: { ACP_FIXTURE_SPARSE_PERMISSION: "true" },
      permission: "ask",
    },
  },
}

async function wait<T>(label: string, read: () => Promise<T | undefined>) {
  const until = Date.now() + 20000
  while (Date.now() < until) {
    const result = await read()
    if (result !== undefined) return result
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function server(binary = process.env.OC_TEST_SERVER_BIN) {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = String(probe.port)
  await probe.stop(true)
  const url = `http://127.0.0.1:${port}`
  endpoints.push(url)
  const index = children.length
  const proc = Bun.spawn(
    [
      ...(binary ? [binary] : [process.execPath, "--conditions=browser", join(pkg, "src/index.ts")]),
      "--print-logs",
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      port,
    ],
    {
      cwd: project,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH,
        npm_config_offline: "true",
        npm_config_audit: "false",
        HOME: root,
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_STATE_HOME: join(root, "state"),
        OPENCODE_TEST_HOME: root,
        OPENCODE_DB: database,
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
        OPENCODE_DISABLE_EXTENSIONS: "true",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      },
    },
  )
  children.push(proc)
  logs[index] = ""
  for (const stream of [proc.stdout, proc.stderr])
    void (async () => {
      const reader = stream.pipeThrough(new TextDecoderStream()).getReader()
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        logs[index] = (logs[index] + chunk.value).slice(-65000)
      }
    })()
  await wait("owned backend", async () => {
    assert.equal(proc.exitCode, null)
    return logs[index].includes(`server listening on ${url}`) ? true : undefined
  })
  return async <T>(route: string, body?: object): Promise<T> => {
    const response = await fetch(url + route, {
      keepalive: false,
      headers: {
        authorization: `Basic ${btoa(`opencode:${password}`)}`,
        "content-type": "application/json",
        "x-opencode-directory": encodeURIComponent(project),
      },
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    }).catch((error) => {
      throw new Error(`backend ${index} ${route}: ${String(error)}`)
    })
    assert(response.ok, `${route}: ${response.status}`)
    return JSON.parse((await response.text()) || "null")
  }
}

let db: Database | undefined
try {
  await mkdir(project)
  assert.equal(Bun.spawnSync(["git", "init", "--quiet"], { cwd: project }).exitCode, 0)
  const legacyWriter = process.env.OC_TEST_LEGACY_WRITER
  const legacyReader = process.env.OC_TEST_LEGACY_READER
  const a = await server(legacyWriter)
  const b = await server(legacyReader)
  const { id } = await a<{ id: string }>("/session", {
    title: "shared ACP",
    channel: { kind: "acp", advisor: "antigravity" },
  })
  const route = `/session/${id}`
  const statuses: string[] = []
  const mirrored = new Set<string>()
  if (!legacyWriter && !legacyReader) {
    await b("/config")
    const response = await fetch(`${endpoints[1]}/global/event`, {
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
      signal: eventStream.signal,
    })
    assert(response.ok && response.body)
    const stream = response.body.pipeThrough(new TextDecoderStream()).getReader()
    void (async () => {
      let pending = ""
      while (!eventStream.signal.aborted) {
        const { value, done } = await stream.read()
        if (done) break
        const lines = (pending + value).split("\n")
        pending = lines.pop() ?? ""
        for (const line of lines) {
          if (!line.startsWith("data:")) continue
          const { payload } = JSON.parse(line.slice(5))
          if (payload?.type === "session.status" && payload.properties.sessionID === id)
            statuses.push(payload.properties.status.type)
          if (
            payload?.type === "message.updated" &&
            payload.properties.sessionID === id &&
            payload.properties.info.role === "assistant"
          )
            mirrored.add(payload.properties.info.time.completed ? "completed" : "running")
          if (
            payload?.type === "message.part.updated" &&
            payload.properties.sessionID === id &&
            payload.properties.part.type === "tool"
          )
            mirrored.add("tool")
        }
      }
    })().catch((error) => {
      if (!eventStream.signal.aborted) console.error(String(error))
    })
  }
  await a(`${route}/prompt_async`, { parts: [{ type: "text", text: "permission" }] })
  const approval = await wait("ACP approval", async () =>
    (await a<{ id: string; sessionID: string }[]>("/permission")).find((r) => r.sessionID === id),
  )
  db = new Database(database, { readonly: true })
  const read = db.query<{ id: string; completed: number | null; error: string | null }, [string]>(
    `SELECT id, json_extract(data,'$.time.completed') completed, json_extract(data,'$.error.name') error FROM message WHERE session_id=? AND json_extract(data,'$.role')='assistant' ORDER BY time_created DESC LIMIT 1`,
  )
  const before = await wait("assistant projection", async () => read.get(id) ?? undefined)
  assert(before && !before.completed && !before.error)
  const parts = db.query("SELECT id,data FROM part WHERE message_id = ? ORDER BY id")
  const initialParts = await wait("tool projection", async () => {
    const rows = parts.all(before.id)
    return rows.length ? rows : undefined
  })
  const status = async () => (await b<Record<string, { type: string }>>("/session/status"))[id]?.type
  if (!legacyReader && !legacyWriter) assert.equal(await status(), "busy")
  let denied = 0
  const iterations = legacyReader ? 2 : 100
  for (let i = 0; i < iterations; i++) {
    const path = `${route}/${i % 2 ? "overview" : "message"}?limit=20`
    try {
      await b(path)
    } catch (error) {
      if (
        !legacyReader ||
        !(error instanceof Error) ||
        error.message !== `${path}: 500` ||
        !logs[1].includes("source=orphan-finalizer")
      )
        throw error
      denied++
    }
    assert.deepEqual(read.get(id), before, `reader changed active reply at iteration ${i}`)
    assert.deepEqual(parts.all(before.id), initialParts, `reader changed active parts at iteration ${i}`)
  }
  const responder = legacyReader || legacyWriter ? a : b
  if (!legacyReader && !legacyWriter) {
    for (let batch = 0; batch < 10; batch++) {
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          (i % 2 ? b : a)(`${route}/${i % 4 < 2 ? "message" : "overview"}?limit=20`),
        ),
      )
      assert.deepEqual(read.get(id), before)
      assert.deepEqual(parts.all(before.id), initialParts)
    }
    console.log("PASS 200 concurrent history and overview reads in batches of 20")
  }
  if (!legacyReader && !legacyWriter)
    await wait("observer SSE busy", async () => statuses.includes("busy") || undefined)
  const otherRequests = await responder<{ id: string }[]>("/permission")
  assert(
    otherRequests.some((r) => r.id === approval.id),
    "reader failed to see the owner's approval",
  )
  await responder(`/permission/${approval.id}/reply`, { reply: "once" })
  const final = await wait("owner completion", async () => (read.get(id)?.completed ? read.get(id) : undefined))
  assert.equal(final?.id, before.id)
  assert.equal(final?.error, null)
  await wait("shared status released", async () => ((await status()) === "busy" ? undefined : true))
  if (!legacyReader && !legacyWriter) {
    await wait("observer SSE idle", async () => statuses.at(-1) === "idle" || undefined)
    assert.deepEqual(statuses, ["busy", "idle"])
    assert.deepEqual(mirrored, new Set(["running", "tool", "completed"]))
    console.log("PASS observer SSE received a single busy and idle transition")
    eventStream.abort()
  }
  assert.equal(db.query<{ n: number }, []>("SELECT count(*) n FROM session_run_write_guard").get()?.n, 0)
  console.log(
    `PASS shared run integrity: ${iterations - denied} successful reads, ${denied} legacy read attempts rejected (HTTP 500), approval and normal completion`,
  )
  if (legacyReader) {
    await b(`${route}/message?limit=20`)
    console.log("PASS legacy reader can read completed history")
    children[0].kill("SIGTERM")
    await children[0].exited
    await b(`${route}/prompt_async`, { parts: [{ type: "text", text: "after rollback" }] })
    await wait("legacy-only reply", async () => {
      const latest = read.get(id)
      if (!latest?.completed || latest.id === before.id) return
      assert.equal(latest.error, null)
      return true
    })
    const upgraded = await server()
    const history = await upgraded<{ info: { role: string; error?: unknown } }[]>(`${route}/message`)
    const replies = history.filter((item) => item.info.role === "assistant")
    assert.equal(replies.length, 2)
    assert(replies.every((item) => !item.info.error))
    assert.deepEqual(db.query("PRAGMA integrity_check").all(), [{ integrity_check: "ok" }])
    console.log("PASS legacy-only continuation after rollback, then upgraded reader and integrity check")
  }
  if (!legacyReader && !legacyWriter) {
    await b("/config")
    const q = await a<{ id: string }>("/session", {
      title: "shared question",
      channel: { kind: "acp", advisor: "codex" },
    })
    await a(`/session/${q.id}/prompt_async`, { parts: [{ type: "text", text: "ACP_FIXTURE_QUESTION" }] })
    const question = await wait("remote question", async () =>
      (await b<{ id: string; sessionID: string }[]>("/question")).find((r) => r.sessionID === q.id),
    )
    await b(`/question/${question.id}/reply`, { answers: [["Review fixture"]] })
    await wait("question answer reached ACP", async () =>
      JSON.stringify(await a(`/session/${q.id}/message`)).includes("FIXTURE REPLY QUESTION") ? true : undefined,
    )
    console.log("PASS remote question answered through ACP bridge")
    const concurrent = await a<{ id: string }>("/session", {
      title: "two senders",
      channel: { kind: "acp", advisor: "antigravity" },
    })
    const send = `/session/${concurrent.id}/prompt_async`
    await a(send, { parts: [{ type: "text", text: "permission" }] })
    const firstRequest = await wait("first sender waiting", async () =>
      (await b<{ id: string; sessionID: string }[]>("/permission")).find((r) => r.sessionID === concurrent.id),
    )
    const transient = await server()
    const envelope = { messageID: "msg_queued_fixture", parts: [{ type: "text", text: "second sender" }] }
    await transient(send, envelope)
    const third = { messageID: "msg_queued_third", parts: [{ type: "text", text: "third sender" }] }
    await b(send, third)
    const queue = db.query<{ n: number }, [string]>("SELECT count(*) n FROM session_run_submission WHERE message_id=?")
    assert.equal(queue.get(envelope.messageID)?.n, 1)
    children[2].kill("SIGKILL")
    await children[2].exited
    const users = db.query<{ n: number }, [string]>(
      `SELECT COUNT(*) n FROM message WHERE session_id=? AND json_extract(data,'$.role')='user'`,
    )
    assert.equal(users.get(concurrent.id)?.n, 1)
    const replies = await Promise.allSettled([
      a(`/permission/${firstRequest.id}/reply`, { reply: "once" }),
      b(`/permission/${firstRequest.id}/reply`, { reply: "once" }),
    ])
    assert.equal(replies.filter((r) => r.status === "fulfilled").length, 1)
    const completions = db.query<{ n: number }, [string]>(
      `SELECT COUNT(*) n FROM message WHERE session_id=? AND json_extract(data,'$.role')='assistant' AND json_extract(data,'$.time.completed') IS NOT NULL AND json_extract(data,'$.error') IS NULL`,
    )
    await wait("queued submissions complete", async () => (completions.get(concurrent.id)?.n === 3 ? true : undefined))
    const order = db.query<{ id: string }, [string]>(
      `SELECT id FROM message WHERE session_id=? AND json_extract(data,'$.role')='user' ORDER BY rowid`,
    )
    assert.deepEqual(
      order
        .all(concurrent.id)
        .slice(1)
        .map((row) => row.id),
      [envelope.messageID, third.messageID],
    )
    await b(send, envelope)
    assert.equal(queue.get(envelope.messageID)?.n, 0)
    assert.equal(users.get(concurrent.id)?.n, 3)
    console.log("PASS concurrent senders, sender crash after 204, single approval winner, idempotent replay")
    await a(`${route}/prompt_async`, { parts: [{ type: "text", text: "permission" }] })
    const stopped = await wait("approval before remote stop", async () =>
      (await b<{ id: string; sessionID: string }[]>("/permission")).find((r) => r.sessionID === id),
    )
    await b(`${route}/abort`, {})
    await wait("remote stop released owner", async () => ((await status()) === "busy" ? undefined : true))
    assert(!(await a<{ id: string }[]>("/permission")).some((r) => r.id === stopped.id))
    await assert.rejects(b(`/permission/${stopped.id}/reply`, { reply: "once" }), /404/)
    console.log("PASS remote stop withdrew approval and rejected stale reply")
    console.log("Starting next turn after remote stop")
    await a(`${route}/prompt_async`, { parts: [{ type: "text", text: "permission" }] })
    await wait("second approval", async () =>
      (await a<{ id: string; sessionID: string }[]>("/permission")).find((r) => r.sessionID === id),
    )
    const interrupted = await wait("second reply", async () => {
      const row = read.get(id)
      return row && row.id !== before.id && !row.completed ? row : undefined
    })
    const epoch = db.query<{ epoch: number; released_at: number | null }, [string]>(
      "SELECT epoch, released_at FROM session_run_owner WHERE session_id=?",
    )
    const prior = epoch.get(id)
    assert(prior && prior.released_at === null)
    const c = await server()
    await c("/config")
    const fixtureDB = new Database(database)
    try {
      fixtureDB
        .query(`UPDATE message SET data=json_set(data,'$.time.created',?) WHERE id=?`)
        .run(Date.now() - 25 * 60 * 60 * 1000, interrupted.id)
    } finally {
      fixtureDB.close()
    }
    await c(`${route}/message`)
    assert.deepEqual(read.get(id), interrupted)
    assert.deepEqual(epoch.get(id), prior)
    console.log("PASS 25-hour old live reply survived full history query")
    if (process.platform !== "win32") {
      const owner = children[0]
      process.kill(owner.pid, "SIGSTOP")
      try {
        // Hold through two monitor ticks to verify that suspension is not death.
        await Bun.sleep(2200)
        assert.equal(await status(), "busy")
        assert.deepEqual(read.get(id), interrupted)
        assert.deepEqual(epoch.get(id), prior)
      } finally {
        process.kill(owner.pid, "SIGCONT")
      }
      console.log("PASS suspended owner retained its run")
    }
    children[0].kill("SIGKILL")
    await children[0].exited
    await wait("recovery without any history request", async () => (epoch.get(id)?.released_at ? true : undefined))
    assert.equal(epoch.get(id)?.epoch, prior.epoch + 1)
    assert.equal(read.get(id)?.id, interrupted.id)
    assert.equal(read.get(id)?.error, "MessageAbortedError")
    assert.notEqual(await status(), "busy")
    console.log("PASS two observers recovered one dead owner exactly once")
    const restarted = await server()
    await restarted(`${route}/prompt_async`, { parts: [{ type: "text", text: "permission" }] })
    const req = await wait("approval after owner restart", async () =>
      (await c<{ id: string; sessionID: string }[]>("/permission")).find((item) => item.sessionID === id),
    )
    const active = epoch.get(id)
    assert(active && active.epoch > prior.epoch + 1 && active.released_at === null)
    children[1].kill("SIGTERM")
    await children[1].exited
    const restartedReader = await server()
    await restartedReader(`${route}/overview?limit=20`)
    assert.deepEqual(epoch.get(id), active)
    await restartedReader(`/permission/${req.id}/reply`, { reply: "once" })
    await wait("restart completion", async () => (epoch.get(id)?.released_at ? true : undefined))
    assert.equal(read.get(id)?.error, null)
    assert.notEqual(read.get(id)?.id, interrupted.id)
    console.log("PASS replacement owner, observer restart and subsequent approval")
  }
  if (process.env.OC_TEST_COMPAT_CLI) {
    const ownerRow = db.query("SELECT * FROM session_run_owner WHERE session_id=?")
    const priorOwner = ownerRow.get(id)
    const executable = process.env.OC_TEST_COMPAT_CLI
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      OPENCODE_TEST_HOME: root,
      XDG_DATA_HOME: join(root, "data"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_STATE_HOME: join(root, "state"),
      OPENCODE_DB: database,
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      npm_config_offline: "true",
    }
    const cli = (...args: string[]) => {
      const result = Bun.spawnSync([executable, "db", ...args], { env, cwd: project, timeout: 20000 })
      assert.equal(result.exitCode, 0, result.stderr.toString().slice(-400))
      return result.stdout.toString().trim()
    }
    assert.equal(cli("path"), database)
    assert(cli(`SELECT id FROM session WHERE id='${id}'`).includes(id))
    cli(`UPDATE session SET title='compatibility fixture' WHERE id='${id}'`)
    const reader = await server()
    assert.equal((await reader<{ title: string }>(route)).title, "compatibility fixture")
    assert.deepEqual(ownerRow.get(id), priorOwner)
    console.log("PASS independent CLI read and write on migrated fixture database")
  }
} catch (error) {
  console.error(
    "owner snapshots",
    db?.query("SELECT session_id,pid,epoch,kind,released_at FROM session_run_owner").all(),
    db?.query("SELECT kind,session_id,epoch FROM session_run_request").all(),
    children.map((c) => [c.pid, c.exitCode, c.signalCode]),
  )
  console.error(logs[0]?.split("\n").slice(-15).join("\n").replaceAll(password, "[redacted]"))
  console.error(
    "fixture state",
    db
      ?.query(
        `SELECT session_id,id,json_extract(data,'$.role') role,json_extract(data,'$.time.completed') completed,json_extract(data,'$.error.name') error FROM message ORDER BY time_created DESC LIMIT 6`,
      )
      .all(),
  )
  for (const log of logs)
    console.error(
      log
        .split("\n")
        .filter((l) =>
          /projection|orphan-finalizer|agent-backend.channel|session.run-|turn opened|permission.*asking|session\/prompt/.test(
            l,
          ),
        )
        .slice(-14)
        .join("\n")
        .replaceAll(password, "[redacted]"),
    )
  throw error
} finally {
  eventStream.abort()
  db?.close()
  for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill()
  await Promise.all(
    children.map(async (child) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
      await child.exited
      clearTimeout(timer)
    }),
  )
  await rm(root, { recursive: true, force: true })
}
