import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createWriteStream } from "node:fs"
import { mkdir } from "node:fs/promises"
import { get } from "node:http"
import { connect } from "node:net"
import path from "node:path"

// Own only this isolated stack; one terminal can stop every service it starts.
const root = process.env.FORK_TEST_ROOT ?? ""
assert.ok(root.startsWith("/private/tmp/"), "Pass an isolated temporary root")
const pkg = path.resolve(import.meta.dirname, "..")
const desktop = path.resolve(pkg, "../desktop")
const children: ReturnType<typeof spawn>[] = []
const listening = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port })
    const finish = (value: boolean) => {
      socket.destroy()
      resolve(value)
    }
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
    socket.setTimeout(500, () => finish(false))
  })
for (const port of [4192, 4472, 5192, 4292, 9222]) {
  assert.ok(
    !(await listening("127.0.0.1", port)) && !(await listening("::1", port)),
    `Refuse to reuse existing port ${port}`,
  )
}
const cleanup = () => {
  for (const child of children) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue
    try {
      process.kill(-child.pid, "SIGTERM")
    } catch {}
  }
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.once(signal, () => {
    cleanup()
    setTimeout(() => process.exit(0), 1500)
  })
process.once("exit", cleanup)
await mkdir(root, { recursive: true })
const env = {
  ...process.env,
  HOME: `${root}/home`,
  OPENCODE_TEST_HOME: `${root}/home`,
  XDG_CONFIG_HOME: `${root}/config`,
  XDG_DATA_HOME: `${root}/data`,
  XDG_CACHE_HOME: `${root}/cache`,
  XDG_STATE_HOME: `${root}/state`,
  OPENCODE_TEST_MANAGED_CONFIG_DIR: `${root}/managed`,
  OPENCODE_CONFIG: `${root}/config/opencode/opencode.json`,
  OPENCODE_DB: `${root}/data/opencode/opencode.db`,
  OPENCODE_DISABLE_CHANNEL_DB: "true",
  OPENCODE_DISABLE_PROJECT_CONFIG: "true",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  OPENCODE_MODELS_PATH: path.join(pkg, "test/tool/fixtures/models-api.json"),
}
const start = (name: string, command: string, args: string[], cwd: string, extra = {}) => {
  const child = spawn(command, args, {
    cwd,
    env: { ...env, ...extra },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  children.push(child)
  const log = createWriteStream(`${root}/${name}.log`, { flags: "a" })
  log.write(`\nLIVE_STACK_START name=${name} pid=${child.pid} time=${new Date().toISOString()}\n`)
  child.stdout!.pipe(log, { end: false })
  child.stderr!.pipe(log, { end: false })
  child.once("close", () => log.end())
  console.log(`LIVE_STACK_CHILD name=${name} pid=${child.pid}`)
}
const json = (url: string) =>
  new Promise<any>((resolve) => {
    const request = get(url, (response) => {
      let text = ""
      response.on("data", (chunk) => {
        text += chunk
        if (text.length > 64_000) request.destroy()
      })
      response.on("end", () => {
        try {
          resolve(response.statusCode === 200 ? JSON.parse(text) : undefined)
        } catch {
          resolve(undefined)
        }
      })
      response.on("error", () => resolve(undefined))
    })
    request.setTimeout(2000, () => {
      request.destroy()
      resolve(undefined)
    })
    request.on("error", () => resolve(undefined))
  })
const until = async (check: () => Promise<boolean>) => {
  const deadline = Date.now() + 60_000
  while (true) {
    const ready = await check()
    assert.ok(
      !children.some((child) => child.exitCode !== null || child.signalCode !== null),
      "Own stack child exited during startup",
    )
    if (ready) return
    assert.ok(Date.now() < deadline, "Own stack startup deadline exceeded")
    await Bun.sleep(100)
  }
}
try {
  start(
    "backend",
    path.join(pkg, "dist/opencode-darwin-arm64/bin/opencode"),
    ["--print-logs", "serve", "--hostname", "127.0.0.1", "--port", "4192"],
    pkg,
  )
  await until(async () => (await json("http://127.0.0.1:4192/path"))?.home === `${root}/home`)
  start(
    "web",
    process.execPath,
    ["x", "vite", "preview", "--host", "127.0.0.1", "--port", "4472", "--strictPort", "--outDir", `${root}/web`],
    path.resolve(pkg, "../app"),
  )
  start("desktop", process.execPath, ["x", "electron-vite", "dev"], desktop, {
    OPENCODE_TEST_ONBOARDING: "1",
    OPENCODE_DB: ":memory:",
    OPENCODE_RENDERER_PORT: "5192",
    OPENCODE_CDP_PORT: "9222",
    OPENCODE_PORT: "4292",
  })
  await until(async () =>
    (await json("http://127.0.0.1:9222/json/list"))?.some(
      (tab: any) => tab.type === "page" && tab.url.startsWith("http://localhost:5192/"),
    ),
  )
  console.log(`LIVE_STACK_READY root=${root}`)
  await new Promise(() => {})
} finally {
  cleanup()
}
