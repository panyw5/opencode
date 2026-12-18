import { createHash, randomUUID } from "node:crypto"
import { link, mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { readDroidHistory, requireNativeDirectory } from "./cli-droid"
import { tailDigest } from "./cli-tail"
import { historyTools } from "./history-tools"

type Turn = { user: string; assistant: string; tools?: string[]; events?: Entry[] }
type Entry = Record<string, unknown>

function unsupported(): never {
  throw new Error("Unsupported Droid history: expected complete plain-text turns")
}

function hasOnlyKeys(entry: Entry, keys: string[]) {
  return Object.keys(entry).every((key) => keys.includes(key))
}

function parseTurns(history: Buffer, count?: number): Turn[] {
  const [, ...lines] = history.toString("utf8").slice(0, -1).split("\n")
  const turns: Turn[] = []
  let previous: string | undefined
  const tracker = historyTools()
  let events: Entry[] = []
  let tools: string[] = []
  let pending: { id: string; user: string; assistant?: string } | undefined
  for (const line of lines) {
    // readDroidHistory already validated the JSON and the basic record shapes.
    const entry: Entry = JSON.parse(line)
    if (entry.type === "agent_turn_outcome") {
      if (
        !pending?.assistant ||
        entry.turnId !== pending.id ||
        entry.reason !== "completed" ||
        entry.resultKind !== "text"
      )
        unsupported()
      turns.push({ user: pending.user, assistant: pending.assistant, ...(tools.length && { tools, events }) })
      events = []
      tools = []
      if (turns.length === count) return turns
      pending = undefined
      continue
    }
    if (
      entry.type !== "message" ||
      typeof entry.id !== "string" ||
      !hasOnlyKeys(entry, ["type", "id", "parentId", "timestamp", "message", "seq"]) ||
      (entry.parentId !== undefined && entry.parentId !== previous) ||
      (entry.seq !== undefined && previous !== undefined && entry.parentId !== previous)
    )
      unsupported()
    previous = entry.id

    const message = entry.message as Entry
    const content = message.content as Entry[]
    if (pending && !pending.assistant && message.role === "assistant" && content.some(b => b.type === "tool_use")) {
      if (tracker.pending || !hasOnlyKeys(message, ["role", "content", "modelId", "reasoningEffort", "openaiMessageId"])) unsupported()
      for (const block of content) {
        if (block.type === "text" && typeof block.text === "string" && hasOnlyKeys(block, ["type", "text"])) continue
        if (block.type !== "tool_use" || typeof block.id !== "string" || !hasOnlyKeys(block, ["type", "id", "name", "input"])) unsupported()
        tracker.call(block.id, block.name, block.input)
        tools.push(block.id)
      }
      events.push({ role: "assistant", content })
      continue
    }
    if (tracker.pending) {
      if (message.role !== "user" || !content.length || !hasOnlyKeys(message, ["role", "content"])) unsupported()
      for (const block of content) {
        if (block.type !== "tool_result" || typeof block.is_error !== "boolean" || typeof block.content !== "string" ||
          !hasOnlyKeys(block, ["type", "tool_use_id", "is_error", "content"])) unsupported()
        tracker.result(block.tool_use_id)
      }
      events.push({ role: "user", content })
      continue
    }
    if (
      !content.length ||
      content.some(
        (block) => block.type !== "text" || typeof block.text !== "string" || !hasOnlyKeys(block, ["type", "text"]),
      )
    )
      unsupported()
    if (
      message.role === "user" &&
      ((message.visibility === "user_only" && message.systemNotice === true) ||
        (message.visibility === "llm_only" && message.systemNotice === undefined && entry.id.startsWith("context-"))) &&
      hasOnlyKeys(message, ["role", "content", "visibility", "systemNotice"])
    )
      continue

    const text = content[0].text as string
    if (content.length !== 1 || !text.trim()) unsupported()
    if (message.role === "user" && hasOnlyKeys(message, ["role", "content", "interactionMode"])) {
      if (pending) unsupported()
      pending = { id: entry.id, user: text }
      continue
    }
    if (
      message.role !== "assistant" ||
      !pending ||
      pending.assistant !== undefined ||
      !hasOnlyKeys(message, ["role", "content", "modelId", "reasoningEffort", "openaiMessageId"])
    )
      unsupported()
    pending.assistant = text
  }
  if (pending || !turns.length) unsupported()
  if (count !== undefined) throw new Error("Droid prefix exceeds the available complete turns")
  return turns
}

/** Read the native user and assistant text with whitespace intact. */
export async function droidTurns(home: string, directory: string, id: string): Promise<Turn[]> {
  return parseTurns(await readDroidHistory(home, directory, id))
}

/** Materialize a v2 Droid record with fresh identities and only the selected text. */
export async function droidPrefix(
  home: string,
  directory: string,
  id: string,
  count: number,
  expectedDigest: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(count) || count <= 0) throw new Error("Invalid Droid prefix turn count")
  const history = await readDroidHistory(home, directory, id)
  if (createHash("sha256").update(history).digest("hex") !== expectedDigest)
    throw new Error("Droid source history changed")
  const turns = parseTurns(history, count)

  const child = randomUUID()
  const records: Entry[] = [
    { type: "session_start", id: child, version: 2, cwd: directory, title: "Forked session", owner: "unknown" },
  ]
  const timestamp = new Date().toISOString()
  let parentId: string | undefined
  let seq = 0
  for (const turn of turns) {
    const turnId = randomUUID()
    const messages = [{ role: "user", content: [{ type: "text", text: turn.user }] }, ...(turn.events ?? []),
      { role: "assistant", content: [{ type: "text", text: turn.assistant }] }]
    for (const [index, message] of messages.entries()) {
      const messageId = index === 0 ? turnId : randomUUID()
      records.push({
        type: "message",
        id: messageId,
        parentId,
        timestamp,
        seq: seq++,
        message,
      })
      parentId = messageId
    }
    records.push({ type: "agent_turn_outcome", turnId, reason: "completed", resultKind: "text" })
  }

  const contents = records.map((entry) => JSON.stringify(entry)).join("\n") + "\n"
  if (Buffer.byteLength(contents) > 32 * 1024 * 1024) throw new Error("Droid prefix history is too large")
  const bucket = path.join(home, "sessions", directory.replaceAll(path.sep, "-"))
  await requireNativeDirectory(bucket, "Invalid Droid session storage directory")
  signal.throwIfAborted()
  const stage = await mkdtemp(path.join(bucket, ".opencode-prefix-"))
  try {
    const file = path.join(stage, "transcript")
    await writeFile(file, contents, { flag: "wx", mode: 0o600, signal })
    if ((await tailDigest("droid", home, directory, id)) !== expectedDigest)
      throw new Error("Droid source history changed")
    await requireNativeDirectory(bucket, "Invalid Droid session storage directory")
    signal.throwIfAborted()
    // Publish the complete record atomically. link fails if the destination already exists.
    await link(file, path.join(bucket, `${child}.jsonl`))
    return child
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
