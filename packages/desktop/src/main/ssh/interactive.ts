import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Socket } from "node:net"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { runSsh, sshDestination, type SshTarget } from "./exec"

export type Ask = (kind: "host" | "password", fingerprint?: string) => Promise<string | boolean | null>

const helper = `const net = require('node:net');
const socket = net.createConnection(process.env.OC_ASK_SOCKET);
socket.on('connect', () => socket.write(JSON.stringify([process.env.OC_ASK_TOKEN, process.env.SSH_ASKPASS_PROMPT, process.argv[2]])+'\\n'));
socket.on('data', data => process.stdout.write(data));
socket.on('error', () => process.exit(1));
socket.on('end', () => { if (!process.stdout.bytesWritten) process.exitCode = 1 });
socket.setTimeout(125000, () => socket.destroy());
`

export function directPasswordTarget(target: SshTarget) {
  if (!target.user || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(target.user) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(target.host))
    throw new Error("Password authentication requires an explicit account and direct hostname or IPv4 address")
  if (target.port !== null && (target.port < 1 || target.port > 65535)) throw new Error("Invalid SSH port")
  const sshOptions = target.sshOptions ?? []
  if (sshOptions.some((opt) => !/^IPQoS=(?:none|af[1-4][1-3]|cs[0-7]|ef|lowdelay|throughput|reliability)$/i.test(opt)))
    throw new Error("Password authentication supports only the IPQoS SSH option")
  return { ...target, identityFile: undefined, sshOptions }
}

export async function openInteractiveSsh(raw: SshTarget, ask: Ask, signal: AbortSignal) {
  if (process.platform === "win32") throw new Error("Password authentication is currently available on macOS and Linux")
  const target = directPasswordTarget(raw)
  const dir = await mkdtemp("/tmp/oc-ssh-")
  const controlPath = join(dir, "m")
  const socketPath = join(dir, "a")
  const token = randomUUID()
  let passwordAsked = false
  let hostAsked = false
  let closed = false
  let child: ReturnType<typeof spawn> | undefined
  let exited = false
  let errorText = ""
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => socket.destroy())
    socket.setTimeout(125_000, () => socket.destroy())
    let request = ""
    socket.setEncoding("utf8")
    socket.on("data", async function receive(chunk: string) {
      request += chunk
      if (request.length > 4096) return socket.destroy()
      if (!request.endsWith("\n")) return
      socket.off("data", receive)
      try {
        const [secret, hint, prompt] = JSON.parse(request)
        if (secret !== token || typeof prompt !== "string" || closed) return socket.destroy()
        const fp = /(?:^|\s)(SHA256:[A-Za-z0-9+/]{43})(?:[.\s]|$)/.exec(prompt)?.[1]
        if (hint === "confirm" && fp && !hostAsked && !passwordAsked) {
          hostAsked = true
          socket.end((await ask("host", fp)) === true ? "yes\n" : "no\n")
          return
        }
        if (hint || passwordAsked || !/password:\s*$/i.test(prompt)) return socket.destroy()
        passwordAsked = true
        const answer = await ask("password")
        if (typeof answer === "string" && answer.length && !/[\r\n\0]/.test(answer) && !closed) socket.end(`${answer}\n`)
        else socket.destroy()
      } catch {
        socket.destroy()
      }
    })
  })
  const stopAskpass = () => {
    for (const socket of sockets) socket.destroy()
    server.close()
  }
  const close = async () => {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", abort)
    stopAskpass()
    if (child && !exited && child.pid) {
      const wait = new Promise<void>((resolve) => child!.once("close", () => resolve()))
      child.kill()
      await Promise.race([wait, delay(1000)])
      if (!exited) child.kill("SIGKILL")
    }
    await rm(dir, { force: true, recursive: true })
  }
  const abort = () => { void close().catch(() => undefined) }
  try {
    const script = join(dir, "ask")
    const js = join(dir, "ask.cjs")
    await writeFile(js, helper, { mode: 0o600 })
    await writeFile(script, '#!/bin/sh\nexec "$OC_ASK_NODE" "$OC_ASK_JS" "$@"\n', { mode: 0o700 })
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(socketPath, resolve)
    })
    signal.throwIfAborted()
    signal.addEventListener("abort", abort, { once: true })
    child = spawn("ssh", [
      "-F", "/dev/null", "-M", "-N", "-S", controlPath,
      ...["ControlPersist=no", "BatchMode=no", "StrictHostKeyChecking=ask", "NumberOfPasswordPrompts=1",
        "PreferredAuthentications=password", "PubkeyAuthentication=no", "ConnectTimeout=8", "ServerAliveInterval=15",
        "ServerAliveCountMax=4", "ForwardAgent=no", ...target.sshOptions].flatMap((option) => ["-o", option]),
      ...(target.port ? ["-p", String(target.port)] : []), "--", sshDestination(target),
    ], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, LC_ALL: "C", DISPLAY: ":0", SSH_ASKPASS: script, SSH_ASKPASS_REQUIRE: "force",
        SSH_ASKPASS_PROMPT: undefined, ELECTRON_RUN_AS_NODE: "1", OC_ASK_NODE: process.execPath, OC_ASK_JS: js,
        OC_ASK_TOKEN: token, OC_ASK_SOCKET: socketPath },
    })
    child.stderr?.on("data", (data: Buffer) => { errorText = (errorText + data.toString()).slice(-4096) })
    child.once("error", () => { exited = true })
    child.once("close", () => { exited = true; abort() })
    const connected = { ...target, controlPath }
    const deadline = Date.now() + 250_000
    while (!exited && !closed && Date.now() < deadline) {
      const result = await runSsh(connected, null, { extraArgs: ["-O", "check"], timeoutMs: 1500, signal }).catch(() => null)
      if (!closed && !exited && result?.code === 0) {
        stopAskpass()
        return { target: connected, close, onExit(cb: () => void) { if (exited || closed) cb(); else child!.once("close", cb) } }
      }
      await delay(200, undefined, { signal })
    }
    throw new Error(/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(errorText) ? "SSH host key has changed; verify it outside OpenCode" : "SSH password connection failed or was cancelled")
  } catch (error) {
    await close()
    throw error
  }
}
