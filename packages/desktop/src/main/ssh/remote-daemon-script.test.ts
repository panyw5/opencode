import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseRemoteDaemonOutput } from "./remote-daemon"
import { REMOTE_DAEMON_SCRIPT } from "./remote-daemon-script"

// Fake `opencode`: `--version` works; `serve` starts a tiny HTTP server via bun
// on a random port and prints the same "listening" line as the real CLI.
const FAKE_OPENCODE = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi
exec bun -e '
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
  const want = "Basic " + btoa("opencode:" + process.env.OPENCODE_SERVER_PASSWORD)
  if (req.headers.get("authorization") !== want) return new Response("no", { status: 401 })
  const url = new URL(req.url)
  if (url.pathname === "/env") return Response.json({ auth: process.env.OPENCODE_AUTH_CONTENT ?? null, config: process.env.OPENCODE_CONFIG_CONTENT ?? null })
  if (url.pathname === "/session/status") return Response.json({})
  return Response.json({ healthy: true })
}})
console.log("opencode server listening on http://127.0.0.1:" + server.port)
setInterval(() => {}, 1 << 30)
'
`

let root: string
let script: string

function run(args: string[], stdin = "\n\n", env: Record<string, string> = {}) {
  const result = spawnSync("sh", [script, ...args], {
    input: stdin,
    env: { ...process.env, OPENCODE_REMOTE_ROOT: root, ...env },
    encoding: "utf8",
    timeout: 30_000,
  })
  return { ...result, parsed: parseRemoteDaemonOutput(result.stdout) }
}

function installFake(version: string) {
  const file = join(root, "upload.bin")
  writeFileSync(file, FAKE_OPENCODE)
  return run(["install", "--version", version, "--from", file])
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "opencode-remote-test-"))
  script = join(root, "opencode-remote")
  mkdirSync(root, { recursive: true })
  writeFileSync(script, REMOTE_DAEMON_SCRIPT)
  chmodSync(script, 0o755)
})

afterAll(() => {
  run(["stop"])
  rmSync(root, { recursive: true, force: true })
})

describe("opencode-remote daemon script", () => {
  test("reports need-binary when the release asset cannot be downloaded", () => {
    const result = run(["ensure", "--version", "0.0.0-missing", "--repo", "panyw5/does-not-exist"])
    expect(result.parsed?.status).toBe("need-binary")
    expect(result.parsed?.asset).toMatch(/^opencode-(darwin|linux)-(x64|arm64)/)
  }, 60_000)

  test("rejects an uploaded binary that does not run", () => {
    const file = join(root, "bad.bin")
    writeFileSync(file, "not a program")
    const result = run(["install", "--version", "1.0.0", "--from", file])
    expect(result.parsed?.status).toBe("error")
  })

  test("install, start, reuse across calls, flag stale secrets, restart on version change, stop", async () => {
    expect(installFake("1.0.0").parsed?.status).toBe("installed")

    const first = run(["ensure", "--version", "1.0.0"], '{"a":{"type":"api","key":"k"}}\n{"provider":{}}\n')
    expect(first.parsed?.status).toBe("ready")
    if (first.parsed?.status !== "ready") throw new Error(first.stdout + first.stderr)
    expect(first.parsed.started).toBe(true)
    expect(first.parsed.secretsStale).toBe(false)

    const env = await fetch(`http://127.0.0.1:${first.parsed.port}/env`, {
      headers: { authorization: "Basic " + btoa(`opencode:${first.parsed.password}`) },
    }).then((res) => res.json())
    expect(env).toEqual({ auth: '{"a":{"type":"api","key":"k"}}', config: '{"provider":{}}' })

    const same = run(["ensure", "--version", "1.0.0"], '{"a":{"type":"api","key":"k"}}\n{"provider":{}}\n')
    expect(same.parsed?.status === "ready" && same.parsed.started).toBe(false)
    expect(same.parsed?.status === "ready" && same.parsed.port).toBe(first.parsed.port)

    const stale = run(["ensure", "--version", "1.0.0"], '{"a":{"type":"api","key":"NEW"}}\n{"provider":{}}\n')
    expect(stale.parsed?.status === "ready" && stale.parsed.secretsStale).toBe(true)

    // Secrets never reach argv or the state file in plain form.
    expect(readFileSync(join(root, "run", "state"), "utf8")).not.toContain("NEW")

    expect(installFake("2.0.0").parsed?.status).toBe("installed")
    const upgraded = run(["ensure", "--version", "2.0.0"])
    expect(upgraded.parsed?.status === "ready" && upgraded.parsed.started).toBe(true)
    expect(upgraded.parsed?.status === "ready" && upgraded.parsed.version).toBe("2.0.0")
    expect(spawnSync("kill", ["-0", String(first.parsed.pid)]).status).not.toBe(0)

    const status = run(["status"])
    expect(status.parsed?.status === "status" && status.parsed.running).toBe(true)

    expect(run(["stop"]).parsed?.status).toBe("stopped")
    expect(run(["status"]).parsed?.status === "status" && run(["status"]).parsed).toMatchObject({ running: false })
  }, 60_000)
})
