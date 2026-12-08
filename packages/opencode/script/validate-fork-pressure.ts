import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { createWriteStream } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"

// One visible command owns the writer and browser runner, including teardown.
const root = process.env.FORK_REPAIR_ROOT ?? ""
const base = process.env.FORK_TEST_URL ?? ""
const browser = process.env.PLAYWRIGHT_BASE_URL ?? ""
assert.ok(root?.startsWith("/private/tmp/"), "Use an isolated temporary root")
assert.ok(base && new URL(base).hostname === "127.0.0.1", "Use an isolated loopback backend")
assert.ok(browser && new URL(browser).hostname === "127.0.0.1", "Use an isolated loopback UI")
const manifest = JSON.parse(await readFile(path.join(root, "repair.json"), "utf8"))
assert.equal(manifest.base, base)
const logPath = process.env.FORK_REPAIR_WRITER_LOG ?? path.join(root, "pressure-writer.log")
const output = process.env.FORK_PRESSURE_OUTPUT ?? path.join(root, "pressure-results")
assert.ok(logPath.startsWith("/tmp/") || logPath.startsWith(root + "/"))
assert.ok(output.startsWith("/tmp/") || output.startsWith(root + "/"))
const children = new Set<ChildProcess>()
const start = (args: string[], cwd: string, env = process.env) => {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  children.add(child)
  const done = new Promise<number>((resolve, reject) => {
    child.once("error", (error) => {
      children.delete(child)
      reject(error)
    })
    child.once("exit", (code) => {
      children.delete(child)
      resolve(code ?? 1)
    })
  })
  return { child, done }
}
const stop = () => {
  for (const child of children) child.kill("SIGTERM")
}
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
const log = createWriteStream(logPath)
try {
  const writer = start(
    [path.join(import.meta.dirname, "validate-fork-repair.ts"), "writer"],
    path.resolve(import.meta.dirname, ".."),
  )
  writer.child.stdout!.pipe(log, { end: false })
  writer.child.stderr!.pipe(log, { end: false })
  await new Promise<void>((resolve, reject) => {
    let output = ""
    const timer = setTimeout(() => reject(new Error("Writer readiness deadline exceeded")), 30_000)
    const finish = () => {
      clearTimeout(timer)
      writer.child.stdout!.off("data", data)
    }
    const data = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-8192)
      if (!output.includes("WRITER_PROGRESS")) return
      finish()
      resolve()
    }
    writer.child.stdout!.on("data", data)
    writer.done.then(
      () => {
        finish()
        reject(new Error("Writer exited before readiness"))
      },
      (error) => {
        finish()
        reject(error)
      },
    )
  })
  console.log(`PRESSURE_READY writerLog=${logPath}`)
  const runner = start(
    [
      "x",
      "playwright",
      "test",
      "e2e/session/session-graph-repair.spec.ts",
      "--repeat-each=2",
      "--workers=1",
      "--reporter=line",
      `--output=${output}`,
    ],
    path.resolve(import.meta.dirname, "../../app"),
    { ...process.env, FORK_REPAIR_WRITER_LOG: logPath, PLAYWRIGHT_SERVER_PORT: new URL(base).port },
  )
  runner.child.stdout!.pipe(process.stdout)
  runner.child.stderr!.pipe(process.stderr)
  process.exitCode = await Promise.race([
    runner.done,
    writer.done.then(() => {
      throw new Error("Writer stopped during browser verification")
    }),
  ])
} finally {
  stop()
  const deadline = setTimeout(() => {
    for (const child of children) child.kill("SIGKILL")
  }, 5000)
  if (children.size)
    await new Promise<void>((resolve) => {
      let pending = children.size
      for (const child of children)
        child.once("exit", () => {
          if (--pending === 0) resolve()
        })
    })
  clearTimeout(deadline)
  log.end()
  process.off("SIGINT", stop)
  process.off("SIGTERM", stop)
  console.log("PRESSURE_CLEANUP own child processes stopped")
}
