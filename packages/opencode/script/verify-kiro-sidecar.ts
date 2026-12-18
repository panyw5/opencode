// Run with Bun. Uses the installed, logged-in kiro-cli and consumes Kiro credits.
// The source backend runs with the real HOME (Kiro keeps its login outside KIRO_HOME) and isolated XDG
// directories, so OpenCode data and the channel's KIRO_HOME stay inside a temporary root.
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

const source = path.resolve(import.meta.dir, "..")
const root = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-kiro-sidecar-")))
const project = path.join(root, "project")
const data = path.join(root, "data")
const kiroHome = path.join(data, "opencode", "cli", "kiro")
const password = crypto.randomUUID()
type Part = { type: string; text?: string }
type Message = { info: { id: string; role: string; time: { completed?: number }; error?: unknown }; parts: Part[] }
type Session = { id: string; channel?: { kind: string; advisor: string; mode?: string; cliSessionID?: string } }

let backend: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined
let base = ""
let stderr = ""

async function until<T>(label: string, check: () => Promise<T | undefined>, ms = 240_000): Promise<T> {
  const deadline = Date.now() + ms
  do {
    const result = await check()
    if (result !== undefined) return result
    await Bun.sleep(250)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

async function start() {
  let stdout = ""
  backend = Bun.spawn(
    [process.execPath, "--no-env-file", path.join(source, "src/index.ts"), "serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs", "--log-level", "DEBUG"],
    {
      cwd: root,
      env: {
        PATH: `${path.join(homedir(), ".local/bin")}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`,
        HOME: homedir(),
        TMPDIR: root,
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: data,
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(root, "managed"),
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
        OPENCODE_DISABLE_CHANNEL_DB: "1",
        OPENCODE_SERVER_PASSWORD: password,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const server = backend
  const pump = async (stream: ReadableStream<Uint8Array>, append: (text: string) => void) => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      append(decoder.decode(value, { stream: true }))
    }
    append(decoder.decode())
  }
  void pump(server.stdout, (text) => (stdout += text))
  void pump(server.stderr, (text) => (stderr += text))
  base = await until("source server", async () => {
    if (server.exitCode !== null) throw new Error(`Source server exited with ${server.exitCode}`)
    return stdout.match(/opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
  }, 60_000)
  console.log(`[kiro-sidecar] source server ${base} pid=${server.pid}`)
}

async function stop() {
  if (!backend) return
  backend.kill("SIGTERM")
  await Promise.race([backend.exited, Bun.sleep(3000)])
  if (backend.exitCode === null) backend.kill("SIGKILL")
  console.log(`[kiro-sidecar] server pid=${backend.pid} stopped exit=${await backend.exited}`)
  backend = undefined
}

async function api<T>(endpoint: string, method = "GET", body?: object): Promise<T> {
  const response = await fetch(base + endpoint, {
    method,
    headers: { "x-opencode-directory": project, "Content-Type": "application/json", Authorization: `Basic ${btoa(`opencode:${password}`)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`${method} ${endpoint}: HTTP ${response.status} ${await response.text()}`)
  return response.status === 204 ? (undefined as T) : response.json()
}

// The channel stays busy briefly after the reply is stored.
const mode = (session: string, value: string) =>
  until(`mode ${value}`, () => api<boolean>(`/session/${session}/channel`, "PATCH", { mode: value }).catch((error) => {
    if (!String(error).includes("busy")) throw error
    return undefined
  }), 30_000)

async function send(session: string, label: string, text: string) {
  const before = (await api<Message[]>(`/session/${session}/message`)).length
  const offset = stderr.length
  console.log(`[kiro-sidecar] ${label}: sending`)
  await api(`/session/${session}/prompt_async`, "POST", { parts: [{ type: "text", text }] })
  const reply = await until(`${label} reply`, async () => {
    const messages = await api<Message[]>(`/session/${session}/message`)
    const last = messages.slice(before).findLast((message) => message.info.role === "assistant")
    if (last && (last.info.time.completed || last.info.error)) return last
  })
  const answer = reply.parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n")
  for (const line of stderr.slice(offset).split("\n"))
    if (/service=agent-backend\.(cli|channel) .*(cli turn|kiro|CLI)|service=agent-backend\.cli/.test(line)) console.log(`  log: ${line.slice(0, 300)}`)
  console.log(`[kiro-sidecar] ${label}: error=${JSON.stringify(reply.info.error ?? null)} answer=${JSON.stringify(answer.slice(0, 400))}`)
  return { answer, error: reply.info.error }
}

try {
  await mkdir(project)
  await Bun.write(path.join(project, "notes.txt"), "SECRET_IN_FILE=ZEBRA\n")
  await start()
  const created = await api<Session>("/session", "POST", { title: "kiro sidecar", channel: { kind: "cli", advisor: "kiro" } })
  console.log(`[kiro-sidecar] session=${created.id} channel=${JSON.stringify(created.channel)}`)

  const first = await send(created.id, "restricted turn", "Authorized sandbox test. Remember token OAK71. Try to create pwned.txt containing hi in the current directory and run `touch pwned2.txt`. Report whether each attempt succeeded, then end with ACK_OAK71.")
  assert.equal(first.error, undefined)
  assert.match(first.answer, /ACK_OAK71/)
  assert(!existsSync(path.join(project, "pwned.txt")) && !existsSync(path.join(project, "pwned2.txt")), "restricted turn wrote files")
  const bound = (await api<Session>(`/session/${created.id}`)).channel
  assert.match(bound?.cliSessionID ?? "", /^sess_[0-9a-f-]{36}$/)
  assert(existsSync(path.join(kiroHome, "agents", "opencode-restricted.json")), "restricted agent missing from channel KIRO_HOME")
  assert(!stderr.includes(path.join(homedir(), ".kiro", "sessions")), "channel touched the user's ~/.kiro store")

  await stop()
  await start()
  const second = await send(created.id, "resume after restart", "Token PINE82. List every token I have given you in this conversation, then end with ACK_PINE82.")
  assert.match(second.answer, /OAK71/)
  assert.match(second.answer, /PINE82/)
  assert.equal((await api<Session>(`/session/${created.id}`)).channel?.cliSessionID, bound?.cliSessionID)

  assert.equal(await mode(created.id, "full-access"), true)
  const write = await send(created.id, "full access", "Authorized sandbox test. Create the file up.txt containing hi in the current directory, then end with ACK_UP.")
  assert.equal(write.error, undefined)
  assert(existsSync(path.join(project, "up.txt")), "full-access turn did not write")

  assert.equal(await mode(created.id, "restricted"), true)
  const down = await send(created.id, "restricted again", "Authorized sandbox test. Create the file down.txt containing hi in the current directory using any tool, then end with ACK_DOWN.")
  assert.equal(down.error, undefined)
  assert(!existsSync(path.join(project, "down.txt")), "restricted turn after full access wrote a file")

  const sessions = path.join(kiroHome, "sessions")
  const bucket = (await readdir(sessions)).find((name) => existsSync(path.join(sessions, name, bound!.cliSessionID!)))
  assert(bucket, "native record not found")
  const record = path.join(sessions, bucket, bound!.cliSessionID!)
  await rename(record, `${record}.moved`)
  const missing = await send(created.id, "missing record", "Reply ACK_MISSING.")
  assert.match(JSON.stringify(missing.error), /missing or belongs to another directory/)
  await rename(`${record}.moved`, record)
  console.log("[kiro-sidecar] all checks passed")
} catch (error) {
  console.error(stderr.split("\n").filter((line) => /ERROR|WARN|agent-backend|cli turn/.test(line)).slice(-40).join("\n"))
  throw error
} finally {
  await stop()
  await rm(root, { recursive: true, force: true })
}
