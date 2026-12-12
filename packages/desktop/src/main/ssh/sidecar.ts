import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { checkHealth } from "../server"
import { startWithPortRetry } from "../startup-retry"
import type { SshRemoteInfo } from "../../preload/types"
import { type SshCommandLine, type SshTarget, parseSshTarget, runSsh, sshArgs, summarize, withServerOptions } from "./exec"
import { type LocalBinarySource, type RemoteServe, ensureRemoteServe } from "./remote-daemon"

export type SshSidecar = {
  listener: {
    stop: () => void
    onExit: (cb: (code: number | null, signal: NodeJS.Signals | null) => void) => void
  }
  url: string
  username: string | null
  password: string
  remote?: SshRemoteInfo
}

export type SpawnSshSidecarOptions = {
  onLine?: (line: SshCommandLine & { source?: string }) => void
  onLog?: (message: string, meta?: Record<string, unknown>) => void
  /** Install/start progress: daemon | ensure | download | upload | start | forward */
  onProgress?: (detail: string) => void
  healthTimeoutMs?: number
  identityFile?: string | null
  sshOptions?: string[]
  /** Desktop version; the host runs the same OpenCode build */
  version: string
  /** Single-line JSON exported to the remote serve as OPENCODE_AUTH_CONTENT */
  authContent?: string | null
  /** Single-line JSON exported to the remote serve as OPENCODE_CONFIG_CONTENT */
  configContent?: string | null
  binary: LocalBinarySource
  idleHours?: number
  temporary?: { target: SshTarget; onExit(cb: () => void): void }
}

/**
 * Connect to the host's persistent OpenCode (started by opencode-remote) and
 * forward it to a local port. Stopping the sidecar only drops the forward;
 * the remote serve keeps running so sessions survive disconnects.
 */
export async function spawnSshSidecar(target: string, opts: SpawnSshSidecarOptions): Promise<SshSidecar> {
  const raw = parseSshTarget(target)
  if (!raw) throw new Error(`Invalid SSH target: ${target}`)
  const parsed = opts.temporary?.target ?? withServerOptions(raw, opts)
  const remote = await ensureRemoteServe(parsed, {
    version: opts.version,
    authContent: opts.authContent,
    configContent: opts.configContent,
    binary: opts.binary,
    idleHours: opts.idleHours,
    onProgress: opts.onProgress,
    log: opts.onLog,
  })
  opts.onProgress?.("forward")
  return startWithPortRetry({
    component: `SSH forward for ${target}`,
    allocatePort,
    start: (port) => opts.temporary ? forwardTemporary(parsed, port, remote, opts.temporary) : forwardRemoteServe(parsed, port, remote, opts),
  })
}

async function forwardTemporary(target: SshTarget, port: number, remote: RemoteServe, master: NonNullable<SpawnSshSidecarOptions["temporary"]>): Promise<SshSidecar> {
  const spec = `127.0.0.1:${port}:127.0.0.1:${remote.port}`
  const control = (command: string) => runSsh(target, null, { extraArgs: ["-O", command, "-L", spec], timeoutMs: 5000 })
  const result = await control("forward")
  if (result.code !== 0) throw new Error("Temporary SSH forwarding failed")
  const stop = () => { void control("cancel").catch(() => undefined) }
  const health = new AbortController()
  const timer = setTimeout(() => health.abort(), 30_000)
  master.onExit(() => health.abort())
  const url = `http://127.0.0.1:${port}`
  try {
    await pollHealth(() => checkHealth(url, remote.password), health.signal)
    if (health.signal.aborted) throw new Error("Temporary SSH server is unavailable")
  } catch (error) {
    stop()
    throw error
  } finally {
    clearTimeout(timer)
  }
  return { listener: { stop, onExit: (cb) => master.onExit(() => cb(null, null)) }, url, username: "opencode", password: remote.password }
}

async function forwardRemoteServe(
  target: SshTarget,
  port: number,
  remote: RemoteServe,
  opts: SpawnSshSidecarOptions,
): Promise<SshSidecar> {
  const forward = spawn(
    "ssh",
    sshArgs(target, null, ["-o", "ExitOnForwardFailure=yes", "-N", "-L", `127.0.0.1:${port}:127.0.0.1:${remote.port}`]),
    { stdio: ["ignore", "pipe", "pipe"] },
  )
  opts.onLog?.("ssh forward spawned", { target: target.raw, local: port, remote: remote.port, pid: remote.pid })

  const recentOutput: string[] = []
  const emit = (line: SshCommandLine) => {
    if (!line.text.trim()) return
    recentOutput.push(`[forward/${line.stream}] ${line.text}`)
    if (recentOutput.length > 12) recentOutput.shift()
    opts.onLine?.({ ...line, source: "forward" })
  }
  forwardLines(forward.stdout, "stdout", emit)
  forwardLines(forward.stderr, "stderr", emit)

  let stopped = false
  let exitNotified = false
  const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>()
  const kill = () => {
    try {
      forward.kill()
    } catch {
      /* ignore */
    }
  }
  const onFirstExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exitNotified) return
    exitNotified = true
    if (!stopped) opts.onLog?.("ssh forward unexpected exit", { target: target.raw, local: port, code, signal })
    kill()
    for (const listener of exitListeners) listener(code, signal)
  }
  forward.once("exit", (code, signal) => onFirstExit(code, signal))

  const exit = new Promise<never>((_, reject) => {
    exitListeners.add((code, signal) => {
      const suffix = recentOutput.length ? `\n${recentOutput.join("\n")}` : ""
      reject(new Error(`SSH forward for ${target.raw} exited (code=${code ?? "null"} signal=${signal ?? "null"})${suffix}`))
    })
  })

  const url = `http://127.0.0.1:${port}`
  const startup = new AbortController()
  const healthTimeoutMs = opts.healthTimeoutMs ?? 30_000
  const timeout = setTimeout(() => {
    recentOutput.push(`[health] timed out after ${healthTimeoutMs}ms`)
    onFirstExit(null, null)
  }, healthTimeoutMs)

  try {
    await Promise.race([pollHealth(() => checkHealth(url, remote.password), startup.signal), exit])
  } catch (error) {
    clearTimeout(timeout)
    startup.abort()
    stopped = true
    kill()
    const message = error instanceof Error ? error.message : String(error)
    if (/address already in use|eaddrinuse|cannot listen/i.test(message)) {
      throw new Error(`SSH forward for ${target.raw}: address already in use: ${summarize(message)}`)
    }
    if (/administratively prohibited/i.test(message)) {
      throw new Error(`${message}\nRemote sshd refuses TCP forwarding (AllowTcpForwarding) — enable it for this host`)
    }
    throw error
  }
  clearTimeout(timeout)
  startup.abort()
  opts.onLog?.("ssh forward ready", { target: target.raw, url, remoteVersion: remote.version, started: remote.started })

  return {
    listener: {
      stop: () => {
        stopped = true
        kill()
      },
      onExit: (cb) => exitListeners.add(cb),
    },
    url,
    username: "opencode",
    password: remote.password,
    remote: { version: remote.version, pid: remote.pid, started: remote.started, secretsStale: remote.secretsStale },
  }
}

export async function probeSshConnectivity(target: string, timeoutMs = 15_000) {
  const parsed = parseSshTarget(target)
  if (!parsed) throw new Error(`Invalid SSH target: ${target}`)
  const result = await runSsh(parsed, "true && printf ok", { timeoutMs })
  if (result.code === 0 && result.stdout.includes("ok")) return
  throw new Error(summarize(result.stderr || result.stdout) || `Cannot connect to ${target}`)
}

export async function allocatePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (typeof address !== "object" || !address) {
        server.close()
        reject(new Error("Failed to get port"))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

async function pollHealth(check: () => Promise<boolean>, signal: AbortSignal, interval = 100) {
  while (!signal.aborted) {
    if (await check()) return
    await abortableDelay(interval, signal)
  }
}

function abortableDelay(duration: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timeout)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timeout = setTimeout(done, duration)
    signal.addEventListener("abort", done, { once: true })
  })
}

function forwardLines(
  stream: NodeJS.ReadableStream,
  source: SshCommandLine["stream"],
  onLine: (line: SshCommandLine) => void,
) {
  let pending = ""
  stream.setEncoding("utf8")
  stream.on("data", (chunk: string) => {
    pending += chunk
    const lines = pending.split(/\r?\n/g)
    pending = lines.pop() ?? ""
    lines.forEach((text) => onLine({ stream: source, text }))
  })
  stream.on("end", () => {
    if (pending) onLine({ stream: source, text: pending })
  })
}
