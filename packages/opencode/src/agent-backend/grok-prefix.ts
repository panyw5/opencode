import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, rmdir, unlink } from "node:fs/promises"
import path from "node:path"
import { readNativeFile, requireNativeDirectory } from "./cli-droid"
import { tailDigest } from "./cli-tail"
import { historyTools } from "./history-tools"

type Turn = { user: string; assistant: string; tools?: string[] }
type Text = string | [{ type: "text"; text: string }]
type NativeTurn = { user: Text; assistant: Text; events: unknown[]; tools: string[] }
const historyLimit = 32 * 1024 * 1024

function unsupported(): never {
  throw new Error("Unsupported Grok session history: expected complete plain-text turns")
}

function changed(): never {
  throw new Error("Grok session history changed since it was verified")
}

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) unsupported()
  if (Object.keys(value).some((key) => !allowed.includes(key))) unsupported()
  return value as Record<string, unknown>
}

function body(text: Text): string {
  return typeof text === "string" ? text : text[0].text
}

function plain(value: unknown): Text {
  const content = typeof value === "string" ? value : undefined
  if (content !== undefined && content.trim() && !content.includes("\0")) return content
  if (!Array.isArray(value) || value.length !== 1) unsupported()
  const block = fields(value[0], ["type", "text"])
  if (block.type !== "text" || typeof block.text !== "string" || !block.text.trim() || block.text.includes("\0"))
    unsupported()
  return [{ type: "text", text: block.text }]
}

function parse(history: Buffer): NativeTurn[] {
  const [first, ...lines] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(history)
    .slice(0, -1)
    .split("\n")
  const system = fields(JSON.parse(first), ["type", "content"])
  if (system.type !== "system") unsupported()
  plain(system.content)

  const turns: NativeTurn[] = []
  let user: Text | undefined
  let preamble = false
  const tracker = historyTools()
  let events: unknown[] = []
  let tools: string[] = []
  for (const line of lines) {
    const row = JSON.parse(line)
    if (row?.type === "tool_result") {
      const item = fields(row, ["type", "tool_call_id", "content"])
      if (!user || typeof item.content !== "string") unsupported()
      tracker.result(item.tool_call_id)
      events.push(item)
      continue
    }
    if (tracker.pending) unsupported()
    if (row?.type === "assistant" && row.tool_calls !== undefined) {
      const item = fields(row, ["type", "content", "tool_calls", "model_id"])
      if (!user || typeof item.content !== "string" || !Array.isArray(item.tool_calls) || !item.tool_calls.length) unsupported()
      for (const value of item.tool_calls) {
        const call = fields(value, ["id", "name", "arguments"])
        if (typeof call.id !== "string" || typeof call.arguments !== "string") unsupported()
        tracker.call(call.id, call.name, JSON.parse(call.arguments))
        tools.push(call.id)
      }
      events.push({ type: item.type, content: item.content, tool_calls: item.tool_calls })
      continue
    }
    const item = fields(row, ["type", "content", "prompt_index", "synthetic_reason", "model_id"])
    const content = plain(item.content)
    if (item.type === "user") {
      if (Object.hasOwn(item, "model_id")) unsupported()
      if (item.synthetic_reason === "system_reminder" && item.prompt_index === undefined) continue
      if (Object.hasOwn(item, "synthetic_reason")) unsupported()
      if (
        item.prompt_index === undefined &&
        !preamble &&
        !user &&
        turns.length === 0 &&
        body(content).startsWith("<user_info>\n")
      ) {
        preamble = true
        continue
      }
      // Grok can restart prompt numbering when it resumes an imported transcript.
      if (user || !Number.isSafeInteger(item.prompt_index) || Number(item.prompt_index) < 0) unsupported()
      user = content
      continue
    }
    if (
      item.type !== "assistant" ||
      !user ||
      Object.hasOwn(item, "prompt_index") ||
      Object.hasOwn(item, "synthetic_reason") ||
      (Object.hasOwn(item, "model_id") && (typeof item.model_id !== "string" || !item.model_id))
    )
      unsupported()
    turns.push({ user, assistant: content, events, tools })
    events = []
    tools = []
    user = undefined
  }
  if (user || !turns.length) unsupported()
  return turns
}

async function verifiedTurns(home: string, directory: string, id: string, expectedDigest?: string) {
  const digest = await tailDigest("grok", home, directory, id)
  if (expectedDigest !== undefined && digest !== expectedDigest) changed()
  const bucket = path.join(home, "sessions", encodeURIComponent(directory))
  const history = await readNativeFile(path.join(bucket, id, "chat_history.jsonl"), historyLimit, unsupported)
  if (createHash("sha256").update(history).digest("hex") !== digest) changed()
  return { bucket, turns: parse(history) }
}

/** Return the native bodies in order, including the CLI builder's user-message prefix. */
export async function grokTurns(home: string, directory: string, id: string): Promise<Turn[]> {
  const { turns } = await verifiedTurns(home, directory, id)
  return turns.map((turn) => ({ user: body(turn.user), assistant: body(turn.assistant), ...(turn.tools.length && { tools: turn.tools }) }))
}

/** Create an immediately resumable Grok CLI record from verified plain-text turns. */
export async function grokPrefix(
  home: string,
  directory: string,
  id: string,
  count: number,
  expectedDigest: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid Grok prefix turn count")
  if (!/^[0-9a-f]{64}$/.test(expectedDigest)) throw new Error("Invalid Grok source digest")
  const { bucket, turns } = await verifiedTurns(home, directory, id, expectedDigest)
  if (count > turns.length) throw new Error("Grok prefix extends beyond the verified turns")

  const child = randomUUID()
  const destination = path.join(bucket, child)
  const historyFile = path.join(destination, "chat_history.jsonl")
  const summaryFile = path.join(destination, "summary.json")
  const lines = [JSON.stringify({ type: "system", content: "You are Grok." })]
  for (const [prompt_index, turn] of turns.slice(0, count).entries()) {
    lines.push(JSON.stringify({ type: "user", content: turn.user, prompt_index }))
    for (const event of turn.events) lines.push(JSON.stringify(event))
    lines.push(JSON.stringify({ type: "assistant", content: turn.assistant }))
  }
  const history = lines.join("\n") + "\n"
  if (Buffer.byteLength(history) > historyLimit) throw new Error("Grok prefix transcript is too large")
  const now = new Date().toISOString()
  // Grok's v1 loader requires these fields even for a record without a title or selected model.
  const summary = JSON.stringify({
    info: { id: child, cwd: directory },
    session_summary: "",
    created_at: now,
    updated_at: now,
    num_messages: lines.length,
    num_chat_messages: lines.length,
    current_model_id: "",
    chat_format_version: 1,
  })
  await requireNativeDirectory(bucket, "Invalid Grok session storage directory")
  signal.throwIfAborted()
  await mkdir(destination, { mode: 0o700 })
  const created: string[] = []
  try {
    const write = async (file: string, content: string) => {
      // Track the file as soon as exclusively opened, including on partial write failure.
      const handle = await open(file, "wx", 0o600)
      created.push(file)
      try {
        await handle.writeFile(content)
      } finally {
        await handle.close()
      }
    }
    await write(historyFile, history)
    // Recheck the entire source just before making the child discoverable by its summary.
    if ((await tailDigest("grok", home, directory, id)) !== expectedDigest) changed()
    signal.throwIfAborted()
    await write(summaryFile, summary)
    signal.throwIfAborted()
    return child
  } catch (error) {
    for (const file of created.reverse()) await unlink(file)
    await rmdir(destination)
    throw error
  }
}

export * as GrokPrefix from "./grok-prefix"
