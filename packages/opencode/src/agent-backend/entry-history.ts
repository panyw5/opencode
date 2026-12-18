import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { piTranscript, type cliBinding } from "./cli-identity"
import { validID } from "./cli-protocol"
import { historyTools } from "./history-tools"

type Binding = ReturnType<typeof cliBinding>
type Row = Record<string, unknown>
const limit = 32 * 1024 * 1024
const utf8 = new TextDecoder("utf-8", { fatal: true })

function requireHistory(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`Cannot verify native entry history: ${reason}`)
}

function record(value: unknown): Row {
  requireHistory(value && typeof value === "object" && !Array.isArray(value), "expected an object")
  return value as Row
}

function lines(text: string) {
  requireHistory(text.endsWith("\n"), "incomplete log record")
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => record(JSON.parse(line)))
}

function jsonl(rows: Row[]) {
  return rows.map((row) => JSON.stringify(row) + "\n").join("")
}

async function snapshot(file: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat()
    requireHistory(before.isFile() && before.size > 0 && before.size <= limit, "invalid log file size or type")
    const bytes = Buffer.alloc(before.size)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    const after = await lstat(file)
    requireHistory(
      bytesRead === bytes.length &&
        before.ino === after.ino &&
        before.dev === after.dev &&
        before.size === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs,
      "log changed during read",
    )
    signal.throwIfAborted()
    return bytes
  } finally {
    await handle.close()
  }
}

async function header(row: Row, version: number, id: string, cwd: string) {
  requireHistory(
    row.type === "session" &&
      row.version === version &&
      row.id === id &&
      typeof row.cwd === "string" &&
      path.isAbsolute(row.cwd) &&
      (await realpath(row.cwd)) === cwd,
    "session identity, version or working directory differs",
  )
}

const piStateEntries = new Set(["model_change", "thinking_level_change", "session_info", "usage"])

function piBranch(entries: Row[]) {
  const byID = new Map<string, Row>()
  for (const entry of entries) {
    requireHistory(
      typeof entry.id === "string" &&
        entry.id.length > 0 &&
        !byID.has(entry.id) &&
        (byID.size === 0 ? entry.parentId === null : typeof entry.parentId === "string" && byID.has(entry.parentId)),
      "invalid Pi entry ancestry",
    )
    byID.set(entry.id, entry)
  }
  const branch: Row[] = []
  for (let entry = entries.at(-1); entry; entry = byID.get(entry.parentId as string)) branch.push(entry)
  return branch.reverse()
}

function textBlocks(content: unknown, thinking = false) {
  requireHistory(Array.isArray(content) && content.length > 0, "missing message content")
  return content.map((item) => {
    const block = record(item)
    if (block.type === "text" && typeof block.text === "string") return { type: "text", text: block.text }
    if (thinking && block.type === "thinking" && typeof block.thinking === "string")
      return { type: "thinking", thinking: block.thinking }
    throw new Error("Cannot verify native entry history: unsupported content block")
  })
}

async function piHistory(binding: Binding, id: string, cwd: string, signal: AbortSignal) {
  const file = await piTranscript(binding.local.home, cwd, id)
  const bytes = await snapshot(file, signal)
  const [session, ...entries] = lines(utf8.decode(bytes))
  await header(session, 3, id, cwd)
  const branch = piBranch(entries)
  const tools = historyTools()
  const cuts = new Map<string, number>()
  let pending = false
  for (const [index, entry] of branch.entries()) {
    if (piStateEntries.has(entry.type as string)) continue
    requireHistory(entry.type === "message", "unsupported Pi entry")
    const message = record(entry.message)
    if (message.role === "toolResult") {
      requireHistory(pending && typeof message.isError === "boolean" && typeof message.toolName === "string", "invalid Pi result")
      tools.result(message.toolCallId, message.toolName)
      textBlocks(message.content)
      continue
    }
    requireHistory(!tools.pending, "unresolved Pi tool call")
    if (message.role === "assistant" && message.stopReason === "toolUse") {
      requireHistory(pending && Array.isArray(message.content), "invalid Pi tool step")
      for (const item of message.content) {
        const block = record(item)
        if (block.type === "toolCall") tools.call(block.id, block.name, block.arguments)
        else textBlocks([block], true)
      }
      requireHistory(tools.pending, "missing Pi tool call")
      continue
    }
    if (message.role === "system") {
      requireHistory(typeof message.content === "string", "invalid Pi system message")
      continue
    }
    if (message.role === "user") {
      requireHistory(!pending, "overlapping Pi user turns")
      if (typeof message.content !== "string") textBlocks(message.content)
      pending = true
      continue
    }
    requireHistory(
      pending && message.role === "assistant" && message.stopReason === "stop",
      "incomplete or unsupported Pi answer",
    )
    requireHistory(
      textBlocks(message.content, true).some((block) => block.type === "text" && block.text?.trim()),
      "missing final Pi answer",
    )
    pending = false
    cuts.set(entry.id as string, index + 1)
  }
  return { file, bytes, session, branch, cuts }
}

async function piForkState(binding: Binding, source: string, stage: string, signal: AbortSignal) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...binding.local.env, PI_TELEMETRY: "0" }
  delete env.OPENCODE_SERVER_PASSWORD
  delete env.OPENCODE_CONFIG_CONTENT
  delete env.OPENCODE_EXTERNAL_AGENTS
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  deadline.throwIfAborted()
  const child = spawn(
    binding.local.binary,
    [
      "--mode",
      "rpc",
      "--fork",
      source,
      "--session-dir",
      stage,
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--no-approve",
      "--offline",
    ],
    {
      cwd: binding.directory,
      env,
      stdio: ["pipe", "pipe", "ignore"],
      signal: deadline,
      killSignal: "SIGKILL",
      windowsHide: true,
    },
  )
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve())
    child.once("error", () => {
      child.stdout.destroy()
      if (!child.pid) resolve()
    })
  })
  child.stdin.on("error", () => child.stdout.destroy())
  try {
    const request = randomUUID()
    child.stdin.write(JSON.stringify({ id: request, type: "get_state" }) + "\n")
    const decoder = new TextDecoder()
    let text = ""
    let size = 0
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      deadline.throwIfAborted()
      size += chunk.byteLength
      requireHistory(size <= limit, "Pi RPC output exceeds size limit")
      text += decoder.decode(chunk, { stream: true })
      const parts = text.split("\n")
      text = parts.pop() ?? ""
      for (const line of parts) {
        if (!line.startsWith("{")) continue
        const response = record(JSON.parse(line))
        if (response.id !== request) continue
        requireHistory(
          response.type === "response" && response.command === "get_state" && response.success === true,
          "Pi RPC did not confirm the fork",
        )
        return record(response.data)
      }
    }
    deadline.throwIfAborted()
    throw new Error("Cannot verify native entry history: Pi RPC closed before returning the fork identity")
  } finally {
    child.stdin.destroy()
    child.stdout.destroy()
    child.kill("SIGKILL")
    await exited
  }
}

async function forkPi(binding: Binding, id: string, cwd: string, cut: string, signal: AbortSignal) {
  const history = await piHistory(binding, id, cwd, signal)
  const end = history.cuts.get(cut)
  requireHistory(end !== undefined, "unknown Pi cut")
  const prefix = history.branch.slice(0, end)
  const directory = path.dirname(history.file)
  const stage = await mkdtemp(path.join(directory, ".opencode-fork-"))
  try {
    // --fork copies every physical entry. Supply just the validated active prefix,
    // and publish only after checking what the installed Pi actually created.
    const source = path.join(stage, "source.jsonl")
    await writeFile(source, jsonl([history.session, ...prefix]), { flag: "wx", mode: 0o600, signal })
    const state = await piForkState(binding, source, stage, signal)
    const child = state.sessionId
    const file = state.sessionFile
    requireHistory(
      typeof child === "string" &&
        child !== id &&
        validID("pi", child) &&
        typeof file === "string" &&
        path.dirname(file) === (await realpath(stage)) &&
        path.basename(file).endsWith(`_${child}.jsonl`),
      "Pi returned an invalid fork identity or location",
    )
    const [session, ...entries] = lines(utf8.decode(await snapshot(file, signal)))
    await header(session, 3, child, cwd)
    requireHistory(
      session.parentSession === (await realpath(source)) && isDeepStrictEqual(entries, prefix),
      "Pi returned a different history prefix",
    )
    const publish = path.join(stage, "publish.jsonl")
    await writeFile(publish, jsonl([{ ...session, parentSession: history.file }, ...entries]), {
      flag: "wx",
      mode: 0o600,
      signal,
    })
    requireHistory((await snapshot(history.file, signal)).equals(history.bytes), "Pi source changed during fork")
    signal.throwIfAborted()
    await link(publish, path.join(directory, path.basename(file)))
    return child
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

const dshFile = "session.v4.jsonl.zstd"
// These records describe the original runtime. They never enter the child log.
const dshMetadata = new Set([
  "permission/preset",
  "sandbox/mode",
  "approval/policy",
  "agent/inbox/spliced",
  "request/header",
  "request/context",
  "session/title",
  "session/title-llm-request",
  "session-log-deepseek/delivery-accepted",
  "session/end-seed",
  "model/selection",
  "job/registered",
  "job/settled",
])

function dshRows(bytes: Buffer, signal: AbortSignal) {
  const rows: Row[] = []
  let size = 0
  for (let offset = 0; offset < bytes.length; ) {
    signal.throwIfAborted()
    const frame = zstdDecompressSync(bytes.subarray(offset), { info: true, maxOutputLength: limit }) as unknown as {
      buffer: Buffer
      engine: { bytesWritten: number }
    }
    size += frame.buffer.length
    const consumed = frame.engine.bytesWritten
    requireHistory(consumed > 0 && consumed <= bytes.length - offset && size <= limit, "invalid DSH frame size")
    const batch = lines(utf8.decode(frame.buffer))
    requireHistory(offset !== 0 || batch.length === 1, "DSH header must be in its own frame")
    for (const row of batch) rows.push(row)
    offset += consumed
  }
  return rows
}

function dshReplay(events: Row[]) {
  const cuts = new Map<string, number>()
  const replay: Row[] = []
  const ids = new Set<string>()
  let turn = 1
  let state: "start" | "step" | "head" | "user" | "assistant" | "tools" | "step-end" | "end" = "start"
  let step = 1
  const tools = historyTools()
  const calls = new Map<string, Row>()
  let answer: string | undefined
  for (const [seq, event] of events.entries()) {
    requireHistory(
      seq === event.seq &&
        typeof event.time === "number" &&
        Number.isFinite(event.time) &&
        typeof event.type === "string" &&
        /^[a-z][a-z0-9/-]{0,95}$/.test(event.type),
      "invalid DSH event envelope",
    )
    const messageEvent =
      event.type === "user/message" || event.type === "assistant/message" || event.type === "system/message" || event.type === "tool/result"
    requireHistory(event.surfaceOp === (messageEvent ? "append" : undefined), "unsupported DSH event surface operation")
    if (dshMetadata.has(event.type)) continue
    const data = record(event.data)
    let saved: Row
    switch (event.type) {
      case "turn/start":
        requireHistory(state === "start" && data.turn === turn, "invalid DSH turn start")
        state = "step"
        step = 1
        saved = { turn }
        break
      case "step/start":
        requireHistory(state === "step" && data.turn === turn && data.step === step, "unsupported DSH step")
        state = step > 1 ? "assistant" : turn === 1 ? "head" : "user"
        saved = { turn, step }
        break
      case "system/message": {
        const message = record(data.message)
        requireHistory(
          (state === "head" || state === "user" || state === "assistant") &&
            data.turn === turn &&
            data.step === 1 &&
            message.role === "system" &&
            record(message.source).kind === "system-prompt" &&
            typeof message.id === "string" &&
            message.id.length > 0 &&
            !ids.has(message.id),
          "invalid DSH system message",
        )
        ids.add(message.id)
        if (state !== "head") continue
        state = "user"
        // DSH requires the protected head on reload. Its runtime builds the current system prompt separately.
        saved = {
          turn,
          step: 1,
          message: { id: message.id, role: "system", source: { kind: "system-prompt" }, content: [] },
        }
        break
      }
      case "user/message": {
        const source = record(data.source)
        if (source.kind === "runtime-context") {
          requireHistory(
            state === "assistant" && data.role === "user" && source.form === "snapshot",
            "invalid DSH runtime context",
          )
          continue
        }
        requireHistory(
          state === "user" &&
            data.role === "user" &&
            source.kind === "user" &&
            typeof data.id === "string" &&
            data.id.length > 0 &&
            !ids.has(data.id),
          "ambiguous DSH user message or missing first surface head",
        )
        ids.add(data.id)
        state = "assistant"
        saved = { id: data.id, role: "user", source: { kind: "user" }, content: textBlocks(data.content) }
        break
      }
      case "assistant/message": {
        const message = record(data.message)
        const source = record(message.source)
        requireHistory(
          state === "assistant" &&
            data.turn === turn &&
            data.step === step &&
            message.role === "assistant" &&
            source.kind === "model" &&
            typeof source.provider === "string" &&
            typeof source.model === "string" &&
            typeof message.id === "string" &&
            message.id.length > 0 &&
            !ids.has(message.id),
          "ambiguous DSH assistant message",
        )
        requireHistory(Array.isArray(message.content), "invalid DSH content")
        const content = message.content.map(item => {
          const block = record(item)
          if (block.type !== "tool-call") return textBlocks([block])[0]
          const { id, name, arguments: args } = block
          requireHistory(typeof args === "string" && typeof id === "string", "invalid DSH tool call")
          tools.call(id, name, JSON.parse(args))
          calls.set(id, { turn, step, callId: id, name, arguments: args })
          return { type: "tool-call", id, name, arguments: args }
        })
        requireHistory(tools.pending || content.some(block => "text" in block && block.text?.trim()), "missing final DSH answer")
        answer = message.id
        ids.add(answer)
        state = tools.pending ? "tools" : "step-end"
        const usage = record(data.usage)
        const tokens = [usage.inputTokens, usage.outputTokens, usage.totalTokens]
        requireHistory(
          tokens.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0),
          "invalid DSH assistant usage",
        )
        saved = {
          turn,
          step,
          message: {
            id: answer,
            role: "assistant",
            content,
            source: { kind: "model", provider: source.provider, model: source.model },
          },
          usage: { inputTokens: tokens[0], outputTokens: tokens[1], totalTokens: tokens[2] },
          stream: [],
        }
        break
      }
      case "tool/call": {
        const call = calls.get(String(data.callId))
        requireHistory(state === "tools" && call && isDeepStrictEqual(call, data), "mismatched DSH tool call")
        calls.delete(String(data.callId))
        saved = call
        break
      }
      case "tool/result": {
        requireHistory(data.turn === turn && data.step === step, "mismatched DSH result step")
        const {id, toolCallId, isError, role, source, content} = record(data.message)
        requireHistory(state === "tools" && role === "tool" && typeof id === "string" && !!id && !ids.has(id) &&
          typeof isError === "boolean" && !calls.has(String(toolCallId)) && record(source).kind === "tool" &&
          record(source).callId === toolCallId, "unsupported DSH event: invalid result")
        tools.result(toolCallId)
        ids.add(id)
        saved = { turn, step, message: { id, role, toolCallId, isError, source: { kind: "tool", callId: toolCallId }, content: textBlocks(content) } }
        break
      }
      case "step/end":
        requireHistory((state === "step-end" || state === "tools") && !tools.pending && data.turn === turn && data.step === step, "invalid DSH step end")
        saved = { turn, step }
        state = state === "tools" ? "step" : "end"
        step++
        break
      case "turn/end":
        requireHistory(
          state === "end" && data.turn === turn && record(data.reason).kind === "completed" && answer,
          "DSH turn did not complete",
        )
        cuts.set(answer, replay.length + 1)
        state = "start"
        saved = { turn, reason: { kind: "completed" } }
        turn++
        break
      default:
        throw new Error(`Cannot verify native entry history: unsupported DSH event (${event.type})`)
    }
    replay.push({
      seq: replay.length,
      time: event.time,
      type: event.type,
      data: saved,
      ...(messageEvent ? { surfaceOp: "append" } : {}),
    })
  }
  return { cuts, replay }
}

async function dshHistory(binding: Binding, id: string, cwd: string, signal: AbortSignal) {
  const encoded = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
  const directory = path.join(await realpath(binding.local.home), "sessions", encoded)
  const sessionDir = path.join(directory, id)
  requireHistory((await realpath(sessionDir)) === sessionDir, "redirected DSH session directory")
  const file = path.join(sessionDir, dshFile)
  const bytes = await snapshot(file, signal)
  const [session, ...events] = dshRows(bytes, signal)
  await header(session, 4, id, cwd)
  requireHistory(
    session.isSeeded === false && session.delegationDepth === 0 && typeof session.createdAt === "number",
    "unsupported DSH session origin",
  )
  return { file, bytes, directory, ...dshReplay(events) }
}

async function forkDsh(binding: Binding, id: string, cwd: string, cut: string, signal: AbortSignal) {
  const history = await dshHistory(binding, id, cwd, signal)
  const end = history.cuts.get(cut)
  requireHistory(end !== undefined, "unknown DSH cut")
  const child = `session-${randomUUID()}`
  const session = {
    type: "session",
    version: 4,
    id: child,
    cwd,
    createdAt: Date.now(),
    isSeeded: false,
    delegationDepth: 0,
  }
  const frames = [session, ...history.replay.slice(0, end)].map((row) => zstdCompressSync(Buffer.from(jsonl([row]))))
  const stage = await mkdtemp(path.join(history.directory, ".opencode-fork-"))
  try {
    await writeFile(path.join(stage, dshFile), Buffer.concat(frames), { flag: "wx", mode: 0o600, signal })
    requireHistory((await snapshot(history.file, signal)).equals(history.bytes), "DSH source changed during fork")
    signal.throwIfAborted()
    await rename(stage, path.join(history.directory, child))
    return child
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function identity(binding: Binding, signal: AbortSignal) {
  signal.throwIfAborted()
  requireHistory(
    (binding.advisor === "pi" || binding.advisor === "dsh") && binding.id && validID(binding.advisor, binding.id),
    "invalid or unsupported native identity",
  )
  return { id: binding.id, cwd: await realpath(binding.directory) }
}

export async function entryHistory(binding: Binding, signal: AbortSignal): Promise<string[]> {
  const { id, cwd } = await identity(binding, signal)
  const history =
    binding.advisor === "pi" ? await piHistory(binding, id, cwd, signal) : await dshHistory(binding, id, cwd, signal)
  signal.throwIfAborted()
  return [...history.cuts.keys()]
}

export async function forkEntryHistory(binding: Binding, cut: string, signal: AbortSignal): Promise<string> {
  const { id, cwd } = await identity(binding, signal)
  return binding.advisor === "pi" ? forkPi(binding, id, cwd, cut, signal) : forkDsh(binding, id, cwd, cut, signal)
}
