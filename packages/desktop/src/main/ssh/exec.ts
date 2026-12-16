import { type ChildProcessByStdio, spawn } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"

export type SshTarget = {
  /** Raw target string as configured by the user. */
  raw: string
  user: string | null
  host: string
  port: number | null
  /** Local private key path for `ssh -i` */
  identityFile?: string | null
  /** Extra `-o Key=Value` options, e.g. `IPQoS=none` */
  sshOptions?: string[]
  controlPath?: string
  onceId?: string
}

export type SshCommandLine = {
  stream: "stdout" | "stderr"
  text: string
}

export type SshCommandResult = {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

export type RunSshOptions = {
  signal?: AbortSignal
  /** Data written to the remote command's stdin (secrets, scripts, binaries) */
  input?: string | Buffer | NodeJS.ReadableStream
  /**
   * Ceiling on how long we wait for the ssh process to exit. Every invocation
   * must be bounded: an unreachable host with BatchMode=yes fails fast, but a
   * half-open connection can otherwise hang startup flows forever. Default is
   * 20s; callers can override for long-running jobs (installs).
   */
  timeoutMs?: number
}

const DEFAULT_SSH_TIMEOUT_MS = 20_000
const DEFAULT_SSH_INSTALL_TIMEOUT_MS = 15 * 60_000
const SSH_CONNECT_TIMEOUT_SECONDS = 8

export function parseSshTarget(raw: string): SshTarget | null {
  const value = (raw ?? "").trim()
  if (!value || /\s/.test(value)) return null

  // "user@host:2222"
  const userHostPort = value.match(/^([^@\s]+)@([^@\s:]+):(\d+)$/)
  if (userHostPort) {
    return { raw: value, user: userHostPort[1], host: userHostPort[2], port: Number.parseInt(userHostPort[3], 10) }
  }

  // "user@host"
  const userHost = value.match(/^([^@\s]+)@([^@\s]+)$/)
  if (userHost) {
    return { raw: value, user: userHost[1], host: userHost[2], port: null }
  }

  // "host:2222"
  const hostPort = value.match(/^([^@\s:]+):(\d+)$/)
  if (hostPort) {
    return { raw: value, user: null, host: hostPort[1], port: Number.parseInt(hostPort[2], 10) }
  }

  // "host" or a bare ~/.ssh/config alias — passed through as-is.
  return { raw: value, user: null, host: value, port: null }
}

const SSH_OPTION_PATTERN = /^[A-Za-z][A-Za-z0-9]*=\S+$/

/**
 * Accepts `Key=Value` or `-oKey=Value` / `-o Key=Value` tokens. Returns the
 * normalized `Key=Value` list, or throws naming the first invalid token.
 */
export function normalizeSshOptions(input?: readonly string[] | string | null): string[] {
  const tokens = (typeof input === "string" ? input.split(/\s+/) : (input ?? []).flatMap((item) => item.split(/\s+/)))
    .map((token) => token.trim())
    .filter(Boolean)
  const result: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    let token = tokens[index]
    if (token === "-o") {
      token = tokens[++index] ?? ""
    } else if (token.startsWith("-o")) {
      token = token.slice(2)
    }
    if (!SSH_OPTION_PATTERN.test(token)) throw new Error(`Invalid SSH option: ${token || "-o"} (use Key=Value)`)
    result.push(token)
  }
  return result
}

export function withServerOptions(
  target: SshTarget,
  config?: { identityFile?: string | null; sshOptions?: readonly string[] | null },
): SshTarget {
  const identityFile = config?.identityFile?.trim()
  const sshOptions = normalizeSshOptions(config?.sshOptions)
  return {
    ...target,
    ...(identityFile ? { identityFile } : {}),
    ...(sshOptions.length ? { sshOptions } : {}),
  }
}

export function expandLocalHome(path: string) {
  if (path === "~") return homedir()
  if (path.startsWith("~/")) return join(homedir(), path.slice(2))
  return path
}

/**
 * Directory for ControlMaster sockets. Kept short because macOS caps unix
 * socket paths at 104 bytes; %C expands to a 40-char hash.
 */
let controlDir: string | undefined
export function sshControlDir() {
  if (controlDir) return controlDir
  const dir = `/tmp/opencode-ssh-${userInfo().uid}`
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  controlDir = dir
  return dir
}

/**
 * Short-lived commands (probe, ls, validate) share one master connection so
 * remote path completion costs a channel open instead of a full handshake.
 */
export function sshMultiplexArgs(target?: SshTarget) {
  if (target?.controlPath) return ["-o", "ControlMaster=no", "-S", target.controlPath]
  if (process.platform === "win32") return []
  // %C only hashes host/user/port; suffix the connection-affecting settings so
  // editing the key or options never reuses a master opened with old ones.
  const extra = [target?.identityFile ?? "", ...(target?.sshOptions ?? [])].join("\n")
  const suffix = extra.trim() ? `-${createHash("sha1").update(extra).digest("hex").slice(0, 8)}` : ""
  return ["-o", "ControlMaster=auto", "-o", `ControlPath=${sshControlDir()}/%C${suffix}`, "-o", "ControlPersist=120"]
}

export function sshDestination(target: SshTarget) {
  return target.user ? `${target.user}@${target.host}` : target.host
}

/**
 * Build the local argv for an ssh invocation. The remote script is passed as a
 * single argv element; ssh hands it to the remote shell, so every value
 * interpolated into it must go through shellEscape. Nothing here is ever run
 * through a local shell.
 */
export function sshArgs(target: SshTarget, remoteScript?: string | null, extraArgs: string[] = []) {
  return [
    ...(target.controlPath ? ["-F", "/dev/null", "-o", "ProxyCommand=false"] : []),
    // ssh keeps the first value it sees for an option, so user options go
    // first and override the defaults below (and ~/.ssh/config).
    ...(target.sshOptions ?? []).flatMap((option) => ["-o", option]),
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    // Trust-on-first-use: unknown hosts are recorded, changed keys still fail.
    "-o",
    "StrictHostKeyChecking=accept-new",
    ...(target.identityFile ? ["-i", expandLocalHome(target.identityFile), "-o", "IdentitiesOnly=yes"] : []),
    ...extraArgs,
    ...(target.port ? ["-p", String(target.port)] : []),
    "--",
    sshDestination(target),
    ...(remoteScript ? [remoteScript] : []),
  ]
}

export function shellEscape(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

/**
 * Keep the home expansion quoted as data, and shell-escape the literal suffix.
 */
export function remotePath(path: string) {
  if (path === "~") return '"$HOME"'
  if (path.startsWith("~/")) return `"$HOME"/${shellEscape(path.slice(2))}`
  return shellEscape(path)
}

export function runSsh(
  target: SshTarget,
  remoteScript: string | null,
  opts: RunSshOptions & { extraArgs?: string[]; multiplex?: boolean } = {},
): Promise<SshCommandResult> {
  const mux = target.controlPath || opts.multiplex !== false ? sshMultiplexArgs(target) : []
  return runCommand("ssh", sshArgs(target, remoteScript, [...mux, ...(opts.extraArgs ?? [])]), opts)
}

function runCommand(command: string, args: string[], opts: RunSshOptions): Promise<SshCommandResult> {
  return new Promise<SshCommandResult>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      signal: opts.signal,
    }) as ChildProcessByStdio<Writable | null, Readable, Readable>
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => undefined)
      if (typeof opts.input === "string" || Buffer.isBuffer(opts.input)) child.stdin.end(opts.input)
      else opts.input.pipe(child.stdin)
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_SSH_TIMEOUT_MS
    const timeoutId = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      reject(new Error(`${command} timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })

    child.once("error", (error) => {
      clearTimeout(timeoutId)
      reject(error)
    })
    child.once("close", (code, signal) => {
      clearTimeout(timeoutId)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

export function summarize(value: string) {
  return value
    .split(/\r?\n/g)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
}

export async function probeSshHost(
  target: SshTarget,
  opts?: RunSshOptions,
): Promise<{ reachable: boolean; error: string | null }> {
  const result = await runSsh(target, "true && printf ok", opts).catch((error) => ({
    code: 1,
    signal: null,
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
  }))
  if (result.code === 0 && result.stdout.includes("ok")) {
    return { reachable: true, error: null }
  }
  return {
    reachable: false,
    error: summarize(result.stderr || result.stdout) || `Cannot connect to ${target.raw}`,
  }
}

export async function readRemoteHome(target: SshTarget, opts?: RunSshOptions): Promise<string> {
  const result = await runSsh(target, 'printf "%s\\n" "$HOME"', opts)
  const home = result.code === 0 ? firstLine(result.stdout) : null
  if (!home) throw new Error(summarize(result.stderr) || `Failed to read $HOME on ${target.raw}`)
  return home
}

const OPENCODE_LOOKUP_SCRIPT = `
for candidate in "$HOME/.opencode/bin/opencode" "$HOME/.local/bin/opencode" "/usr/local/bin/opencode" "/opt/homebrew/bin/opencode"; do
  if [ -x "$candidate" ]; then
    printf "%s\\n" "$candidate"
    exit 0
  fi
done
if command -v opencode >/dev/null 2>&1; then
  command -v opencode
  exit 0
fi
exit 1
`.trim()

export async function resolveRemoteOpencode(
  target: SshTarget,
  opts?: RunSshOptions,
  desktopVersion?: string,
): Promise<string | null> {
  // The build opencode-remote installed for this desktop version wins.
  const managed = desktopVersion
    ? `f=${remotePath(`~/.opencode-desktop/versions/${desktopVersion}/opencode`)}; if [ -x "$f" ]; then printf "%s\\n" "$f"; exit 0; fi\n`
    : ""
  const result = await runSsh(target, managed + OPENCODE_LOOKUP_SCRIPT, opts)
  // 255 = ssh itself failed (unreachable, auth): unknown, not "not installed".
  if (result.code === 255) throw new Error(summarize(result.stderr) || `Cannot connect to ${target.raw}`)
  return result.code === 0 ? firstLine(result.stdout) : null
}

export async function readRemoteOpencodeVersion(target: SshTarget, path: string, opts?: RunSshOptions) {
  const result = await runSsh(target, `${shellEscape(path)} --version 2>/dev/null || true`, opts)
  return firstLine(result.stdout)
}

export function installRemoteOpencode(target: SshTarget, version: string, opts?: RunSshOptions) {
  const script = `curl -fsSL https://opencode.ai/install | bash -s -- --version ${shellEscape(version)}`
  return runSsh(target, script, withTimeout(opts, DEFAULT_SSH_INSTALL_TIMEOUT_MS))
}

const LIST_DIRECTORY_SCRIPT_PREFIX = "ls -1Ap -- "

export async function listRemoteDirectory(
  target: SshTarget,
  path: string,
  opts?: RunSshOptions,
): Promise<Array<{ name: string; path: string; kind: "directory" | "file" }>> {
  const result = await runSsh(target, `${LIST_DIRECTORY_SCRIPT_PREFIX}${remotePath(path)}`, opts)
  if (result.code !== 0) {
    throw new Error(summarize(result.stderr) || `Failed to list ${path} on ${target.raw}`)
  }
  return parseDirectoryListing(result.stdout, path)
}

export function parseDirectoryListing(stdout: string, basePath: string) {
  const base = basePath.replace(/\/+$/, "")
  return stdout
    .split(/\r?\n/g)
    .map((line) => {
      const isDirectory = line.endsWith("/")
      return { name: line.replace(/\/+$/, ""), isDirectory }
    })
    .filter(({ name }) => name.length > 0 && name !== "." && name !== "..")
    .map(({ name, isDirectory }) => {
      // `ls -1Ap` may render a leading path for odd entries; names only.
      const leaf = name.split("/").pop() ?? name
      return {
        name: leaf,
        path: `${base}/${leaf}`,
        kind: isDirectory ? ("directory" as const) : ("file" as const),
      }
    })
}

const DIRECTORY_NOT_FOUND_CODE = 3

export async function validateRemoteDirectory(
  target: SshTarget,
  path: string,
  opts?: RunSshOptions,
): Promise<string | null> {
  const escaped = remotePath(path)
  const script = `if [ -d ${escaped} ]; then cd ${escaped} && pwd -P; else exit ${DIRECTORY_NOT_FOUND_CODE}; fi`
  const result = await runSsh(target, script, opts)
  if (result.code === 0) {
    const canonical = firstLine(result.stdout)
    return canonical || null
  }
  if (result.code === DIRECTORY_NOT_FOUND_CODE) return null
  throw new Error(summarize(result.stderr) || `Failed to inspect ${path} on ${target.raw}`)
}

function firstLine(value: string) {
  return (
    value
      .split(/\r?\n/g)
      .map((line) => line.trim())
      .find(Boolean) ?? null
  )
}

function withTimeout(opts: RunSshOptions | undefined, timeoutMs: number): RunSshOptions {
  return {
    ...opts,
    timeoutMs: opts?.timeoutMs ?? timeoutMs,
  }
}
