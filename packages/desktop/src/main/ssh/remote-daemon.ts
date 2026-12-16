import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type RunSshOptions, type SshTarget, remotePath, runSsh, shellEscape, summarize } from "./exec"
import { REMOTE_DAEMON_MARKER, REMOTE_DAEMON_SCRIPT } from "./remote-daemon-script"

export const REMOTE_ROOT = "~/.opencode-desktop"
const REMOTE_SCRIPT = `${REMOTE_ROOT}/bin/opencode-remote`
export const DEFAULT_RELEASE_REPO = "panyw5/opencode"

type Log = (message: string, meta?: Record<string, unknown>) => void

export type RemoteDaemonOutput =
  | {
      status: "ready"
      port: number
      password: string
      version: string
      pid: number
      started: boolean
      secretsStale: boolean
      asset: string
    }
  | { status: "need-binary"; asset: string; ext: "zip" | "tar.gz" }
  | { status: "installed"; version: string }
  | { status: "stopped" }
  | { status: "status"; running: boolean; version: string; pid: string; installed: string[] }
  | { status: "error"; message: string }

export type RemoteServe = Extract<RemoteDaemonOutput, { status: "ready" }>

/** Last `OPENCODE_REMOTE {json}` line; anything else on stdout is ignored. */
export function parseRemoteDaemonOutput(stdout: string): RemoteDaemonOutput | null {
  const line = stdout
    .split(/\r?\n/g)
    .filter((item) => item.startsWith(`${REMOTE_DAEMON_MARKER} `))
    .at(-1)
  if (!line) return null
  try {
    return JSON.parse(line.slice(REMOTE_DAEMON_MARKER.length + 1)) as RemoteDaemonOutput
  } catch {
    return null
  }
}

export function remoteDaemonScriptHash() {
  return createHash("sha256").update(REMOTE_DAEMON_SCRIPT).digest("hex")
}

/** Strip // and /* *\/ comments and trailing commas, leaving string contents intact. */
export function stripJsonc(text: string) {
  let out = ""
  let index = 0
  while (index < text.length) {
    const char = text[index]
    const next = text[index + 1]
    if (char === '"') {
      let end = index + 1
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1
      out += text.slice(index, end + 1)
      index = end + 1
      continue
    }
    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index++
      continue
    }
    if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    out += char
    index++
  }
  return out.replace(/,(\s*[}\]])/g, "$1")
}

const FORWARDED_CONFIG_KEYS = ["provider", "disabled_providers", "enabled_providers"] as const

/**
 * Provider definitions from the local global config, forwarded to the remote
 * serve as OPENCODE_CONFIG_CONTENT so custom providers (and the models the UI
 * picks from them) exist there too. Remote project config still applies.
 */
export function readRemoteConfigContent(configDir: string, log?: Log): string | null {
  const merged: Record<string, unknown> = {}
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const file = join(configDir, name)
    if (!existsSync(file)) continue
    try {
      const data = JSON.parse(stripJsonc(readFileSync(file, "utf8"))) as Record<string, unknown>
      for (const key of FORWARDED_CONFIG_KEYS) {
        const value = data[key]
        if (value === undefined) continue
        merged[key] =
          key === "provider" && typeof value === "object" && value
            ? { ...(merged[key] as object | undefined), ...(value as object) }
            : value
      }
    } catch (error) {
      log?.("ssh config content parse failed", {
        file,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const keys = Object.keys(merged)
  const providers = Object.keys((merged.provider as object | undefined) ?? {})
  log?.("ssh config content prepared", { configDir, keys, providers })
  return keys.length ? JSON.stringify(merged) : null
}

async function daemonCall(target: SshTarget, command: string, opts: RunSshOptions = {}) {
  const isolated = target.onceId ? `OPENCODE_REMOTE_ROOT=${remotePath(`${REMOTE_ROOT}/once/${target.onceId}`)} ` : ""
  const result = await runSsh(target, `${isolated}sh ${remotePath(REMOTE_SCRIPT)} ${command}`, opts)
  const parsed = parseRemoteDaemonOutput(result.stdout)
  if (!parsed) {
    throw new Error(
      summarize(result.stderr || result.stdout) || `opencode-remote ${command.split(" ")[0]} failed on ${target.raw}`,
    )
  }
  if (parsed.status === "error") throw new Error(parsed.message)
  return parsed
}

/** Install or refresh ~/.opencode-desktop/bin/opencode-remote when its hash differs. */
export async function ensureRemoteDaemonScript(target: SshTarget, log?: Log) {
  const want = remoteDaemonScriptHash()
  const check = await runSsh(
    target,
    `f=${remotePath(REMOTE_SCRIPT)}; [ -f "$f" ] && { shasum -a 256 "$f" 2>/dev/null || sha256sum "$f"; } | cut -c1-64`,
  )
  const have = check.stdout.trim()
  if (have === want) return false
  log?.("ssh daemon script install", { target: target.raw, have: have || null, want })
  const dir = remotePath(`${REMOTE_ROOT}/bin`)
  const tmp = remotePath(`${REMOTE_SCRIPT}.tmp`)
  const result = await runSsh(
    target,
    `umask 077 && mkdir -p ${dir} && cat > ${tmp} && chmod 700 ${tmp} && mv -f ${tmp} ${remotePath(REMOTE_SCRIPT)}`,
    { input: REMOTE_DAEMON_SCRIPT },
  )
  if (result.code !== 0) throw new Error(summarize(result.stderr) || `Failed to install opencode-remote on ${target.raw}`)
  return true
}

export type LocalBinarySource = {
  /** Directory for downloaded release archives */
  cacheDir: string
  /** Dev builds: packages/opencode/dist with one folder per asset */
  devDist?: string | null
  repo?: string
  fetch?: typeof fetch
}

function runLocal(command: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.once("error", reject)
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} failed (${code}): ${stderr.trim()}`)),
    )
  })
}

/**
 * Get the binary for `asset` on this machine: the matching GitHub release
 * archive (checksum verified when published), else a dev build in dist/.
 */
export async function obtainLocalBinary(
  input: { version: string; asset: string; ext: "zip" | "tar.gz" },
  source: LocalBinarySource,
  log?: Log,
) {
  const repo = source.repo ?? DEFAULT_RELEASE_REPO
  const dir = join(source.cacheDir, input.version, input.asset)
  const binary = join(dir, "opencode")
  if (existsSync(binary)) return { path: binary, origin: "cache" as const }

  const url = `https://github.com/${repo}/releases/download/v${input.version}/${input.asset}.${input.ext}`
  const request = source.fetch ?? fetch
  try {
    log?.("ssh binary download start", { url })
    const response = await request(url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const archive = Buffer.from(await response.arrayBuffer())
    const sum = await request(`${url}.sha256`).then((res) => (res.ok ? res.text() : null)).catch(() => null)
    if (sum) {
      const got = createHash("sha256").update(archive).digest("hex")
      if (sum.trim().slice(0, 64) !== got) throw new Error(`checksum mismatch for ${input.asset}`)
    }
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `archive.${input.ext}`)
    writeFileSync(file, archive)
    if (input.ext === "zip") await runLocal("unzip", ["-q", "-o", file, "-d", dir])
    else await runLocal("tar", ["-xzf", file, "-C", dir])
    rmSync(file, { force: true })
    if (!existsSync(binary)) throw new Error(`archive ${input.asset} has no opencode binary`)
    log?.("ssh binary download done", { url, bytes: archive.length })
    return { path: binary, origin: "release" as const }
  } catch (error) {
    log?.("ssh binary download failed", { url, message: error instanceof Error ? error.message : String(error) })
  }

  const dev = source.devDist ? join(source.devDist, input.asset, "bin", "opencode") : null
  if (dev && existsSync(dev)) {
    log?.("ssh binary using dev build", { path: dev, mtime: statSync(dev).mtime.toISOString() })
    return { path: dev, origin: "dev" as const }
  }
  throw new Error(
    `No OpenCode ${input.version} build for ${input.asset}: not in the ${repo} release` +
      (source.devDist ? ` and not in ${source.devDist}` : ""),
  )
}

/** Stream a local binary to the host, then let the daemon verify and install it. */
export async function uploadRemoteBinary(target: SshTarget, version: string, file: string, log?: Log) {
  const root = target.onceId ? `${REMOTE_ROOT}/once/${target.onceId}` : REMOTE_ROOT
  const tmp = `${root}/versions/.upload-${randomUUID().slice(0, 8)}`
  const bytes = statSync(file).size
  log?.("ssh binary upload start", { target: target.raw, file, bytes })
  const started = Date.now()
  const upload = await runSsh(
    target,
    `umask 077 && mkdir -p ${remotePath(`${root}/versions`)} && cat > ${remotePath(tmp)}`,
    { input: createReadStream(file), timeoutMs: 30 * 60_000 },
  )
  if (upload.code !== 0) throw new Error(summarize(upload.stderr) || `Upload to ${target.raw} failed`)
  log?.("ssh binary upload done", { target: target.raw, bytes, ms: Date.now() - started })
  await daemonCall(target, `install --version ${shellEscape(version)} --from ${remotePath(tmp)}`, {
    timeoutMs: 120_000,
  })
}

export type EnsureRemoteServeOptions = {
  version: string
  authContent?: string | null
  configContent?: string | null
  binary: LocalBinarySource
  idleHours?: number
  onProgress?: (detail: string) => void
  log?: Log
}

/** Make sure the daemon, the matching binary and one serve are on the host. */
export async function ensureRemoteServe(target: SshTarget, opts: EnsureRemoteServeOptions): Promise<RemoteServe> {
  opts.onProgress?.("daemon")
  await ensureRemoteDaemonScript(target, opts.log)
  const secrets = `${(opts.authContent ?? "").replace(/[\r\n]+/g, "")}\n${(opts.configContent ?? "").replace(/[\r\n]+/g, "")}\n`
  const command = `ensure --version ${shellEscape(opts.version)} --repo ${shellEscape(opts.binary.repo ?? DEFAULT_RELEASE_REPO)} --idle-hours ${shellEscape(String(opts.idleHours ?? 24))}`
  for (let attempt = 0; attempt < 2; attempt++) {
    opts.onProgress?.(attempt === 0 ? "ensure" : "start")
    const result = await daemonCall(target, command, { input: secrets, timeoutMs: 15 * 60_000 })
    opts.log?.("ssh daemon ensure", {
      target: target.raw,
      status: result.status,
      ...(result.status === "ready"
        ? { version: result.version, pid: result.pid, port: result.port, started: result.started, stale: result.secretsStale }
        : {}),
      ...(result.status === "need-binary" ? { asset: result.asset } : {}),
    })
    if (result.status === "ready") return result
    if (result.status !== "need-binary" || attempt > 0) throw new Error(`Unexpected opencode-remote status: ${result.status}`)
    opts.onProgress?.("download")
    const local = await obtainLocalBinary({ version: opts.version, asset: result.asset, ext: result.ext }, opts.binary, opts.log)
    opts.onProgress?.("upload")
    await uploadRemoteBinary(target, opts.version, local.path, opts.log)
  }
  throw new Error(`OpenCode did not start on ${target.raw}`)
}

export async function stopRemoteServe(target: SshTarget, log?: Log, timeoutMs = 30_000) {
  log?.("ssh daemon stop", { target: target.raw })
  if (!target.onceId) await ensureRemoteDaemonScript(target, log)
  await daemonCall(target, "stop", { timeoutMs })
}

export async function remoteServeStatus(target: SshTarget) {
  const result = await daemonCall(target, "status").catch(() => null)
  return result?.status === "status" ? result : null
}
