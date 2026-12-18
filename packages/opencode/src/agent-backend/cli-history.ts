import { spawn } from "node:child_process"
import { isDeepStrictEqual } from "node:util"
import { realpath } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { killTree } from "@/shell/shell"
import { which } from "@/util/which"
import type { cliBinding } from "./cli-identity"
import { validID } from "./cli-protocol"
import { unsupported } from "./native-cuts"
import { historyTools } from "./history-tools"

type Binding = ReturnType<typeof cliBinding>
type RecordValue = Record<string, unknown>
type Turn = { cut: string; content: unknown; entries?: string[] }
type History = { turns: Turn[]; modelProvider?: string; model?: string }
type RPC = (method: string, params?: RecordValue) => Promise<unknown>
const log = Log.create({ service: "agent-backend.cli-history" })

function record(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) unsupported()
  return value as RecordValue
}

function records(value: unknown): RecordValue[] {
  if (!Array.isArray(value)) unsupported()
  return value.map(record)
}

function nativeID(value: unknown) {
  if (typeof value !== "string" || !validID("codex", value)) unsupported()
  return value
}

async function checkDirectory(value: unknown, expected: string) {
  if (typeof value !== "string" || !path.isAbsolute(value) || await realpath(value).catch(() => undefined) !== expected)
    unsupported()
}

async function* lines(stdout: NodeJS.ReadableStream) {
  stdout.setEncoding("utf8")
  let buffer = ""
  for await (const chunk of stdout) {
    buffer += chunk
    let newline: number
    while ((newline = buffer.indexOf("\n")) !== -1) {
      if (newline > 16 * 1024 * 1024) unsupported()
      yield buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
    }
    if (buffer.length > 16 * 1024 * 1024) unsupported()
  }
  if (buffer.trim()) unsupported()
}

async function withRPC<T>(
  binding: Binding,
  command: string[],
  cwd: string,
  signal: AbortSignal,
  run: (call: RPC, notify: (method: string) => Promise<void>) => Promise<T>,
) {
  signal.throwIfAborted()
  const [binary, ...args] = command
  const env: NodeJS.ProcessEnv = { ...process.env, ...binding.local.env }
  delete env.OPENCODE_SERVER_PASSWORD
  delete env.OPENCODE_CONFIG_CONTENT
  delete env.OPENCODE_EXTERNAL_AGENTS
  const child = spawn(binary, args, {
    cwd, env, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  })
  const stopReading = () => {
    child.stdout.destroy()
    child.stdin.destroy()
  }
  const closed = new Promise<void>((resolve) => child.once("close", resolve))
  child.on("error", stopReading)
  child.stdin.on("error", stopReading)
  const reader = lines(child.stdout)
  signal.addEventListener("abort", stopReading, { once: true })
  let nextID = 0
  const send = (frame: RecordValue) => new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => error ? reject(new Error("CLI history request failed")) : resolve())
  })
  try {
    const result = await run(async (method, params) => {
      const id = ++nextID
      log.info("request", { advisor: binding.advisor, method })
      await send({ id, method, params })
      for (;;) {
        const line = await reader.next()
        signal.throwIfAborted()
        if (line.done) throw new Error(`${binding.advisor} CLI history process exited during ${method}`)
        const frame = record(JSON.parse(line.value))
        if (frame.id === undefined && typeof frame.method === "string") continue
        if (frame.id !== id || frame.method !== undefined || "error" in frame || !("result" in frame))
          throw new Error(`${binding.advisor} CLI history rejected ${method}`)
        return frame.result
      }
    }, (method) => send({ method }))
    signal.throwIfAborted()
    return result
  } catch (error) {
    signal.throwIfAborted()
    log.warn("request failed", { advisor: binding.advisor })
    throw error instanceof SyntaxError ? new Error("Invalid CLI history response") : error
  } finally {
    signal.removeEventListener("abort", stopReading)
    stopReading()
    await killTree(child).catch(() => child.kill("SIGKILL"))
    await closed
    await reader.return(undefined).catch(() => {})
  }
}

function text(value: unknown) {
  if (typeof value !== "string") unsupported()
  return value
}

// Codex v2 stores a tool call and its result in one thread item. Accept only agent
// calls with a terminal result. Declined calls, user shells, client-hosted tools and
// sub-agents depend on approvals or state outside the copied turn.
function codexTool(item: RecordValue, ids: Set<string>) {
  const reject = (reason: string): never => {
    log.warn("codex tool item rejected", { type: String(item.type), status: String(item.status), reason })
    return unsupported()
  }
  const id = text(item.id)
  if (!id.trim() || id.length > 256) reject("id")
  if (ids.has(id)) reject("duplicate-id")
  ids.add(id)
  if (item.type === "commandExecution") {
    const source = item.source === undefined ? "agent" : item.source
    if (source !== "agent" && source !== "unifiedExecStartup") reject("source")
    if (item.status !== "completed" && item.status !== "failed") reject("status")
    if (!Number.isInteger(item.exitCode) || (item.aggregatedOutput !== null && typeof item.aggregatedOutput !== "string"))
      reject("result")
    log.info("codex command verified", { source, status: item.status })
    return [item.type, id, source, text(item.command), text(item.cwd), item.status, item.exitCode, item.aggregatedOutput]
  }
  if (item.type === "fileChange") {
    if (item.status !== "completed" && item.status !== "failed") reject("status")
    const changes = records(item.changes).map((change) => [text(change.path), record(change.kind), text(change.diff)])
    if (!changes.length) reject("changes")
    return [item.type, id, item.status, changes]
  }
  if (item.type === "mcpToolCall") {
    const done = item.status === "completed" && item.result != null && item.error == null
    const failed = item.status === "failed" && item.error != null && item.result == null
    if (!done && !failed) reject("result")
    return [item.type, id, text(item.server), text(item.tool), item.status, item.arguments ?? null, item.result ?? null, item.error ?? null]
  }
  return reject("type")
}

function codexTurns(thread: RecordValue): Turn[] {
  const seen = new Set<string>()
  const tools = new Set<string>()
  return records(thread.turns).map((turn) => {
    const cut = nativeID(turn.id)
    if (seen.has(cut) || turn.status !== "completed" || turn.error != null || turn.itemsView !== "full") unsupported()
    seen.add(cut)
    const [user, ...answer] = records(turn.items)
    if (user?.type !== "userMessage" || !answer.length || answer.at(-1)?.type !== "agentMessage") unsupported()
    const prompt = records(user.content).map((item) => {
      if (item.type !== "text" || typeof item.text !== "string" || !Array.isArray(item.text_elements) || item.text_elements.length)
        unsupported()
      return item.text
    })
    if (!prompt.join("").trim()) unsupported()
    const response = answer.map((item) => {
      if (item.type === "reasoning" && Array.isArray(item.summary) && Array.isArray(item.content))
        return [item.type, item.summary, item.content]
      if (item.type !== "agentMessage") return codexTool(item, tools)
      if (typeof item.text !== "string" || item.questions != null || item.moderation != null)
        unsupported()
      return [item.type, item.text, item.phase ?? null]
    })
    const last = answer.at(-1)!
    if (last.type !== "agentMessage" || typeof last.text !== "string" || !last.text.trim() || (last.phase != null && last.phase !== "finalAnswer")) unsupported()
    return { cut, content: [prompt, response] }
  })
}

async function codexThread(value: unknown, id: string, directory: string) {
  const thread = record(record(value).thread)
  if (thread.id !== id || (thread.sessionId != null && thread.sessionId !== id) || thread.ephemeral !== false ||
    thread.attachedToThreadId != null || thread.parentThreadId != null) unsupported()
  await checkDirectory(thread.cwd, directory)
  return thread
}

// The SDK reads CLAUDE_CONFIG_DIR at startup. Keep it in a subprocess so bindings
// with different config roots can run concurrently without changing server env.
const claudeWorker = `
import { createInterface } from "node:readline"
const sdk = await import(process.argv[1])
const dir = process.cwd()
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, method, params } = JSON.parse(line)
  const { sessionId, cut } = params
  try {
    let result
    if (method === "read") {
      const info = await sdk.getSessionInfo(sessionId, { dir })
      const messages = info && await sdk.getSessionMessages(sessionId, { dir, includeSystemMessages: true })
      result = { info, messages }
    } else if (method === "fork") {
      result = await sdk.forkSession(sessionId, { dir, upToMessageId: cut })
    } else throw new Error()
    process.stdout.write(JSON.stringify({ id, result }) + "\\n")
  } catch {
    process.stdout.write(JSON.stringify({ id, error: true }) + "\\n")
  }
}
`

async function claudeCommand(binary: string) {
  const node = which("node")
  if (!node) throw new Error("Claude history requires Node.js")
  // Prefer the SDK installed with the configured CLI, then the SDK distributed with claude-agent-acp.
  for (const entry of [binary, which("claude-agent-acp")]) {
    if (!entry) continue
    const resolved = await realpath(entry).catch(() => undefined)
    if (!resolved) continue
    try {
      const sdk = createRequire(resolved).resolve("@anthropic-ai/claude-agent-sdk")
      return [node, "--input-type=module", "-e", claudeWorker, pathToFileURL(sdk).href]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error
    }
  }
  throw new Error("Claude history requires the Claude Agent SDK installed alongside the CLI or claude-agent-acp")
}

function claudeTurns(value: unknown, sessionId: string): Turn[] {
  const seen = new Set<string>()
  const responses = new Set<string>()
  const tools = historyTools()
  const messages = records(value).map((entry) => {
    const uuid = nativeID(entry.uuid)
    if (entry.session_id !== sessionId || seen.has(uuid) || entry.parent_tool_use_id !== null || entry.parent_agent_id != null)
      unsupported()
    seen.add(uuid)
    const message = record(entry.message)
    if ((entry.type !== "user" && entry.type !== "assistant") || entry.type !== message.role) unsupported()
    return { uuid, type: entry.type, message }
  })
  const turns: Turn[] = []
  for (let i = 0; i < messages.length;) {
    const user = messages[i++]
    if (user.type !== "user") unsupported()
    const prompt = typeof user.message.content === "string" ? [user.message.content] : records(user.message.content).map((item) => {
      if (item.type !== "text" || typeof item.text !== "string") unsupported()
      return item.text
    })
    if (!prompt.join("").trim()) unsupported()
    const response: RecordValue[][] = []
    const entries = [user.uuid]
    for (;;) {
      const id = messages[i]?.message.id
      if (typeof id !== "string" || !id || responses.has(id)) unsupported()
      responses.add(id)
      let hasText = false
      while (messages[i]?.type === "assistant") {
        const { uuid, message } = messages[i++]
        if (message.id !== id || (messages[i]?.type === "assistant" && message.stop_reason != null)) unsupported()
        const content = records(message.content)
        if (!content.length) unsupported()
        for (const block of content) {
          if (block.type === "text") hasText = !!text(block.text).trim() || hasText
          else if (block.type === "tool_use" && block.name !== "Agent" && block.name !== "Task")
            tools.call(block.id, block.name, block.input)
          else unsupported()
        }
        entries.push(uuid)
        response.push(content)
      }
      const reason = messages[i - 1].message.stop_reason
      if (!tools.pending) {
        if (!hasText || !claudeComplete(reason)) unsupported()
        break
      }
      if (reason !== "tool_use") unsupported()
      while (tools.pending) {
        const result = messages[i++]
        if (result?.type !== "user") unsupported()
        const blocks = records(result.message.content)
        if (!blocks.length) unsupported()
        for (const block of blocks) {
          if (block.type !== "tool_result" || (block.is_error !== undefined && typeof block.is_error !== "boolean")) unsupported()
          if (typeof block.content !== "string" && records(block.content).some(x => x.type !== "text" || typeof x.text !== "string")) unsupported()
          tools.result(block.tool_use_id)
        }
        response.push(blocks)
        entries.push(result.uuid)
      }
      log.info("verified Claude tool results", { entries: entries.length })
    }
    const last = messages[i - 1]
    turns.push({ cut: last.uuid, content: [prompt, response, last.message.stop_reason], entries })
  }
  return turns
}

function claudeComplete(reason: unknown) {
  return reason === "end_turn" || reason === "stop_sequence"
}

async function operation(binding: Binding, cut: string | undefined, inputSignal: AbortSignal) {
  const signal = AbortSignal.any([inputSignal, AbortSignal.timeout(30000)])
  signal.throwIfAborted()
  if (binding.advisor !== "codex" && binding.advisor !== "claude") unsupported()
  const id = nativeID(binding.id)
  if (cut !== undefined) nativeID(cut)
  if (!path.isAbsolute(binding.directory)) unsupported()
  await Effect.runPromise(binding.verify, { signal })
  const cwd = await realpath(binding.directory)
  const codex = binding.advisor === "codex"
  const command = codex ? [binding.local.binary, "app-server", "--stdio"] : await claudeCommand(binding.local.binary)
  return withRPC(binding, command, cwd, signal, async (call, notify) => {
    if (codex) {
      const init = record(await call("initialize", { clientInfo: { name: "opencode", version: "1.0" } }))
      await checkDirectory(init.codexHome, await realpath(binding.local.home))
      await notify("initialized")
    }
    const history = async (sessionId: string): Promise<History> => {
      if (codex) {
        const thread = await codexThread(await call("thread/read", { threadId: sessionId, includeTurns: true }), sessionId, cwd)
        const status = record(thread.status).type
        if (status !== "idle" && status !== "notLoaded") unsupported()
        if (typeof thread.modelProvider !== "string" || !thread.modelProvider.trim()) unsupported()
        return {
          turns: codexTurns(thread), modelProvider: thread.modelProvider,
          model: typeof thread.model === "string" && thread.model ? thread.model : undefined,
        }
      }
      const { info, messages } = record(await call("read", { sessionId }))
      const metadata = record(info)
      if (metadata.sessionId !== sessionId) unsupported()
      await checkDirectory(metadata.cwd, cwd)
      return { turns: claudeTurns(messages, sessionId) }
    }
    const source = await history(id)
    if (cut === undefined) return { turns: source.turns }
    const index = source.turns.findIndex((turn) => turn.cut === cut)
    if (index === -1) unsupported()
    if (codex) {
      // These are current thread state. Forking at a turn does not cut them.
      const goal = record(await call("thread/goal/get", { threadId: id }))
      const attachments = record(await call("thread/attachment/list", { threadId: id }))
      if (goal.goal !== null || attachments.nextCursor !== null || records(attachments.data).length) unsupported()
    }
    const result = record(codex
      ? await call("thread/fork", {
        threadId: id, lastTurnId: cut, cwd, modelProvider: source.modelProvider, model: source.model,
        sandbox: "read-only", approvalPolicy: "never",
      })
      : await call("fork", { sessionId: id, cut }))
    const child = nativeID(codex ? record(result.thread).id : result.sessionId)
    if (child === id) unsupported()
    if (codex) {
      const receipt = await codexThread(result, child, cwd)
      if (receipt.forkedFromId != null && receipt.forkedFromId !== id) unsupported()
    }
    const branch = await history(child)
    const prefix = branch.turns
    if (branch.modelProvider !== source.modelProvider ||
      !isDeepStrictEqual(prefix.map((turn) => turn.content), source.turns.slice(0, index + 1).map((turn) => turn.content)))
      unsupported()
    if (!codex) {
      const sourceEntries = new Set(source.turns.flatMap((turn) => turn.entries ?? []))
      if (prefix.some((turn) => turn.entries?.some((uuid) => sourceEntries.has(uuid)))) unsupported()
    }
    if (!isDeepStrictEqual(await history(id), source)) unsupported()
    log.info("verified fork prefix", { advisor: binding.advisor, turns: prefix.length })
    return { turns: source.turns, child }
  })
}

export async function cliHistory(binding: ReturnType<typeof cliBinding>, signal: AbortSignal): Promise<string[]> {
  const { turns } = await operation(binding, undefined, signal)
  return turns.map((turn) => turn.cut)
}

export async function forkCliHistory(binding: ReturnType<typeof cliBinding>, cut: string, signal: AbortSignal): Promise<string> {
  const { child } = await operation(binding, cut, signal)
  return child ?? unsupported()
}
