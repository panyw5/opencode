import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import * as Log from "@opencode-ai/core/util/log"
import { killTree } from "@/shell/shell"
import { cliCommand, cliInput, createCliParser, type CliAdvisor } from "./cli-protocol"
import { createCliToolEvents } from "./cli-tool-events"
import type { AgentEvent } from "./backend"

const log = Log.create({ service: "agent-backend.cli" })

export async function runCli(input: {
  advisor: CliAdvisor
  binary: string
  env: NodeJS.ProcessEnv
  cwd: string
  model?: string
  mode?: string
  approve?: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<boolean>
  tools?: (events: AgentEvent[]) => Promise<void>
  sessionID?: string
  forkFrom?: string
  transcript?: string
  prompt: string
  signal: AbortSignal
  timeout: number
  bind: (id: string) => Promise<void>
  publish: (text: string) => Promise<void>
  beforeSend?: () => string | undefined
}) {
  const parser = createCliParser(input.advisor, { sessionID: input.sessionID })
  const tools = createCliToolEvents(input.advisor)
  const interactive = input.advisor === "claude" && input.mode === "ask"
  const requests = new Set<string>()
  const exited = new AbortController()
  // Keep prompts and reference history out of the process list and argv limits.
  const args = cliCommand({ ...input, stdin: true }).slice(1)
  const env: NodeJS.ProcessEnv = { ...process.env, ...input.env }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key]
  }
  delete env.OPENCODE_SERVER_PASSWORD
  delete env.OPENCODE_CONFIG_CONTENT
  delete env.OPENCODE_EXTERNAL_AGENTS
  if (!Number.isSafeInteger(input.timeout) || input.timeout < 1 || input.timeout > 2147483647)
    throw new Error("Invalid CLI timeout")
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeout)])
  signal.throwIfAborted()
  // The prompt travels over stdin, so argv holds only flags, the model and the native session ID.
  log.info(`CLI spawn advisor=${input.advisor} binary=${input.binary} args=${JSON.stringify(args)}`)
  const child = spawn(input.binary, args, {
    cwd: input.cwd, env, shell: false, detached: process.platform !== "win32", windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  })
  let drain: ReturnType<typeof setTimeout> | undefined
  let finish!: (code: number | null) => void
  const closed = new Promise<number | null>((resolve) => {
    finish = resolve
    child.once("error", () => { resolve(null); child.stdout.destroy() })
    child.once("exit", (code) => {
      exited.abort()
      resolve(code)
      // A descendant may inherit stdout. Bound the wait for EOF after exit.
      drain = setTimeout(stop, 1000)
    })
  })
  let stopping: Promise<void> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  function stop() {
    if (stopping) return
    lines.close()
    child.stdout.destroy()
    child.stdin.destroy()
    if (process.platform === "win32" && child.exitCode !== null) return
    stopping = new Promise<void>((resolve) => {
      deadline = setTimeout(() => {
        log.warn(`CLI terminate deadline advisor=${input.advisor} pid=${child.pid}`)
        try { child.kill("SIGKILL") } catch {}
        finish(null)
        resolve()
      }, 3000)
      void killTree(child).catch(() => log.warn(`CLI termination failed advisor=${input.advisor}`))
      void closed.then(() => resolve())
    })
  }
  signal.addEventListener("abort", stop, { once: true })
  if (signal.aborted) stop()
  let bound: string | undefined
  let last = ""
  let next = 0
  try {
    child.stdin.on("error", () => stop())
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve)
      child.once("error", () => reject(new Error(`${input.advisor} CLI could not start`)))
    })
    signal.throwIfAborted()
    const seed = input.beforeSend?.()
    const content = cliInput(input.advisor, seed ? `${seed}\n\n${input.prompt}` : input.prompt)
    if (interactive) child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n")
    else child.stdin.end(content)
    for await (const line of lines) {
      if (signal.aborted) break
      if (line.length > 8 * 1024 * 1024) throw new Error("CLI event exceeded size limit")
      const raw = parser.push(line)
      if (!raw) continue
      const event = parser.snapshot()
      if (event.error === "Unexpected CLI session identity") throw new Error(event.error)
      if (event.sessionID && event.sessionID !== bound) {
        if (bound || (input.sessionID && event.sessionID !== input.sessionID)) throw new Error("Unexpected CLI session identity")
        if (input.forkFrom === event.sessionID) throw new Error("CLI reused its fork source identity")
        if (!input.forkFrom) await input.bind(event.sessionID)
        bound = event.sessionID
      }
      if (interactive && raw.type === "control_request") {
        const id = raw.request_id
        const request = raw.request
        if (typeof id !== "string" || !id || requests.has(id) || !request || typeof request !== "object") throw new Error("Invalid CLI permission request")
        requests.add(id)
        const { subtype, tool_name, input: args } = request as Record<string, unknown>
        const approval = AbortSignal.any([signal, exited.signal])
        const allow = !!bound && !event.completed && subtype === "can_use_tool" && typeof tool_name === "string" && !!args && typeof args === "object" && !Array.isArray(args) &&
          await input.approve?.(tool_name, args as Record<string, unknown>, approval)
        approval.throwIfAborted()
        const response = allow ? { behavior: "allow", updatedInput: args } : { behavior: "deny", message: "Tool use denied" }
        child.stdin.write(JSON.stringify({type:"control_response",response:{subtype:"success",request_id:id,response}}) + "\n")
      }
      if (interactive && raw.type === "result") child.stdin.end()
      if (tools.push(raw) && bound && input.tools) await input.tools(tools.snapshot())
      if (bound && event.text && event.text !== last && Date.now() >= next) {
        last = event.text
        next = Date.now() + 120
        await input.publish(last)
      }
    }
    const exit = await closed
    if (signal.aborted) throw new Error(input.signal.aborted ? "CLI cancelled" : "CLI timed out")
    const result = parser.snapshot()
    if (bound && input.tools && tools.snapshot().length) await input.tools(tools.snapshot())
    if (exit !== 0 || result.error || !result.completed || !result.text.trim() || !bound) {
      log.warn(
        `CLI turn rejected advisor=${input.advisor} exit=${exit ?? "unavailable"} completed=${result.completed} ` +
          `bound=${!!bound} textLength=${result.text.length} error=${(result.error ?? "none").slice(0, 500)}`,
      )
      throw new Error(`${input.advisor} CLI failed (exit ${exit ?? "unavailable"}). Check installation, login and session availability.`)
    }
    if (input.forkFrom) await input.bind(bound)
    return result.text
  } finally {
    signal.removeEventListener("abort", stop)
    lines.close()
    if (child.pid && child.exitCode === null && child.signalCode === null) stop()
    await stopping
    await closed
    clearTimeout(drain)
    clearTimeout(deadline)
  }
}
