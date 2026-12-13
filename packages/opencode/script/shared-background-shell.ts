import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Info } from "../src/background/shell"

const root = await realpath(await mkdtemp(join(tmpdir(), "oc-shared-background-shell-")))
const project = join(root, "project")
const password = crypto.randomUUID()
const route = "/background-shell"
const children: Bun.Subprocess[] = []
const logs = new Map<string, string>()
const abort = new AbortController()
const env = {
  PATH: process.env.PATH,
  HOME: root,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_STATE_HOME: join(root, "state"),
  OPENCODE_TEST_HOME: root,
  OPENCODE_DB: join(root, "shared.db"),
  OPENCODE_SERVER_PASSWORD: password,
  OPENCODE_CONFIG_CONTENT: JSON.stringify({ shell: "/bin/sh", snapshot: false, formatter: false, lsp: false }),
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
  OPENCODE_DISABLE_EXTENSIONS: "true",
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
  OPENCODE_DISABLE_PROJECT_CONFIG: "true",
  npm_config_offline: "true",
}

const interrupt = () => abort.abort(new Error("Interrupted"))
process.once("SIGINT", interrupt)
process.once("SIGTERM", interrupt)

async function wait<T>(label: string, read: () => T | undefined | Promise<T | undefined>) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    abort.signal.throwIfAborted()
    const result = await read()
    if (result !== undefined) return result
    await Bun.sleep(75)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function start(name: string) {
  // The CLI tries port 4096 first for --port 0. Select a free port explicitly.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = String(probe.port)
  await probe.stop(true)
  const url = `http://127.0.0.1:${port}`
  const child = Bun.spawn(
    [
      ...(process.env.OC_TEST_SERVER_BIN
        ? [process.env.OC_TEST_SERVER_BIN]
        : [process.execPath, "--conditions=browser", join(import.meta.dir, "../src/index.ts")]),
      "--print-logs",
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      port,
    ],
    { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  )
  children.push(child)
  logs.set(name, "")
  for (const stream of [child.stdout, child.stderr]) {
    void (async () => {
      const reader = stream.pipeThrough(new TextDecoderStream()).getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        logs.set(name, ((logs.get(name) ?? "") + value).slice(-32_000))
      }
    })().catch((error) => console.error(`[${name}] log stream`, error))
  }
  await wait(`${name} to listen at ${url}`, () => {
    assert.equal(child.exitCode, null, `${name} exited during startup`)
    assert.equal(child.signalCode, null, `${name} was signaled during startup`)
    return logs.get(name)?.includes(`server listening on ${url}`) || undefined
  })
  console.log(`[${name}] Listening at ${url} (PID ${child.pid})`)

  return async function request<T>(method: string, path: string, body?: object, signal = abort.signal): Promise<T> {
    const response = await fetch(url + path, {
      method,
      headers: {
        authorization: `Basic ${btoa(`opencode:${password}`)}`,
        "content-type": "application/json",
        "x-opencode-directory": encodeURIComponent(project),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    }).catch((error) => {
      throw new Error(`[${name}] ${method} ${path}`, { cause: error })
    })
    const text = await response.text()
    assert(response.ok, `[${name}] ${method} ${path} returned ${response.status}: ${text}`)
    return JSON.parse(text)
  }
}

type Backend = Awaited<ReturnType<typeof start>>

function list(backend: Backend, sessionID: string) {
  return backend<Info[]>("GET", `${route}?sessionID=${encodeURIComponent(sessionID)}`)
}

function observe(name: string, backend: Backend, job: Info, status: Info["status"], marker: string) {
  return wait(`${name} to report ${job.id} as ${status} with output ${marker}`, async () => {
    const current = (await list(backend, job.sessionID)).find((item) => item.id === job.id)
    if (!current) return undefined
    assert.equal(current.sessionID, job.sessionID, `${name} returned the wrong session`)
    assert.equal(current.command, job.command, `${name} returned the wrong command`)
    assert.equal(current.background, true, `${name} returned a foreground command in the list`)
    assert(current.status === "running" || current.status === status, `${name} reported ${current.status} for ${job.id}`)
    return current.status === status && current.outputTail?.includes(marker) ? current : undefined
  })
}

async function terminal(a: Backend, b: Backend, job: Info, status: "stopped" | "completed", marker: string) {
  const [owner, reader] = await Promise.all([observe("A", a, job, status, marker), observe("B", b, job, status, marker)])
  assert(owner.endedAt !== undefined && owner.endedAt >= job.startedAt, `${job.id} has no valid end time`)
  assert.equal(reader.endedAt, owner.endedAt)
  assert.equal(reader.exitCode, owner.exitCode)
  assert.equal(reader.outputTail, owner.outputTail)
  if (status === "completed") assert.equal(owner.exitCode, 0)
}

try {
  await mkdir(project)
  const git = Bun.spawnSync(["git", "init", "--quiet"], { cwd: project, env })
  assert.equal(git.exitCode, 0, git.stderr.toString())
  const a = await start("A")
  const b = await start("B")
  const session = await a<{ id: string }>("POST", "/session", { title: "Background shell owner" })
  const other = await b<{ id: string }>("POST", "/session", { title: "Background shell isolation" })
  assert.notEqual(session.id, other.id)
  assert.equal((await b<{ id: string }>("GET", `/session/${session.id}`)).id, session.id)
  assert.equal((await a<{ id: string }>("GET", `/session/${other.id}`)).id, other.id)
  console.log("PASS both backends read sessions created by their peer")

  const failures: string[] = []
  for (const scenario of ["stop", "complete", "promote"] as const) {
    abort.signal.throwIfAborted()
    const marker = `shared-shell-${scenario}-ready`
    const final = `shared-shell-${scenario}-done`
    const gate = `.release-${scenario}`
    let job: Info | undefined
    try {
      console.log(`[${scenario}] Creating command on A`)
      // Keep the PTY running until the test releases it, with a deadline if the harness exits early.
      const command = [
        `printf '%s\\n' '${marker}'`,
        "n=0",
        `while [ ! -f '${gate}' ]; do n=$((n + 1)); [ "$n" -lt 600 ] || exit 1; sleep 0.1; done`,
        `printf '%s\\n' '${final}'`,
      ].join("; ")
      const created = await a<Info>("POST", route, {
        sessionID: session.id,
        command,
        ...(scenario === "promote" ? { background: false } : {}),
      })
      job = created
      assert(job.id)
      assert.equal(job.sessionID, session.id)
      assert.equal(job.status, "running")
      assert.equal(job.background, scenario !== "promote")

      if (scenario === "promote") {
        for (const backend of [a, b]) {
          assert(!(await list(backend, session.id)).some((item) => item.id === created.id), "Foreground command was listed")
        }
        console.log(`[${scenario}] Sending ${job.id} to the background from B`)
        const promoted = await b<Info>("POST", `${route}/${job.id}/background`)
        assert.equal(promoted.id, job.id)
        assert.equal(promoted.status, "running")
        assert.equal(promoted.background, true)
      }

      if (scenario === "stop") {
        await observe("B", b, job, "running", marker)
        for (const backend of [a, b]) assert.deepEqual(await list(backend, other.id), [], "Another session saw the job")
        console.log(`[${scenario}] B read live output and both backends filtered out the job for the other session`)
        console.log(`[${scenario}] Stopping ${job.id} from B`)
        assert.equal(await b<boolean>("DELETE", `${route}/${job.id}`), true)
        await terminal(a, b, job, "stopped", marker)
      } else {
        await observe("A", a, job, "running", marker)
        console.log(`[${scenario}] Releasing ${job.id} to finish naturally`)
        await writeFile(join(project, gate), "")
        await terminal(a, b, job, "completed", final)
      }
      console.log(`PASS ${scenario}`)
    } catch (error) {
      failures.push(scenario)
      console.error(`[${scenario}]`, error)
      if (job) {
        const cleanupPath = `${route}/${job.id}`
        try {
          assert.equal(await a<boolean>("DELETE", cleanupPath, undefined, AbortSignal.timeout(3000)), true)
        } catch (cleanupError) {
          console.error(`[${scenario}] Owner cleanup failed for ${cleanupPath}`, cleanupError)
        }
      }
    }
  }
  if (failures.length) throw new Error(`Shared background shell integration failed: ${failures.join(", ")}`)
  const marker = "owner-crash-test"
  const orphan = await a<Info>("POST", route, { sessionID: session.id, command: `printf ${marker}; sleep 8` })
  await observe("B", b, orphan, "running", marker)
  const owner = children[0]
  owner.kill("SIGKILL")
  await owner.exited
  assert.deepEqual(await list(b, session.id), [], "Dead owner left stale shell entries")
  assert.equal(await b<boolean>("DELETE", `${route}/${orphan.id}`), false)
  console.log("PASS owner crash removes stale entries without transferring control")
} catch (error) {
  for (const [name, log] of logs) {
    const lines = log.replaceAll(password, "[redacted]").split("\n")
    const relevant = lines.filter((line) => /service=(background-shell|pty)\b|ERROR/.test(line))
    console.error(`[${name}] Backend log tail\n${(relevant.length ? relevant : lines).slice(-24).join("\n")}`)
  }
  throw error
} finally {
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill("SIGTERM")
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000)
      try {
        await child.exited
      } finally {
        clearTimeout(timer)
      }
    }),
  )
  await rm(root, { recursive: true, force: true })
  process.removeListener("SIGINT", interrupt)
  process.removeListener("SIGTERM", interrupt)
}
