import { createHash } from "node:crypto"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { droid, readDroidHistory, readNativeFile, requireNativeDirectory } from "./cli-droid"
import { historyTools } from "./history-tools"

function invalidGrokHistory(): never {
  throw new Error("Invalid or incomplete Grok session history")
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function decode(buffer: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer)
}

function hasText(value: unknown): boolean {
  if (typeof value === "string") return !!value.trim()
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => {
      const block = record(item)
      return block?.type === "text" && typeof block.text === "string"
    }) &&
    value.some((item) => item.text.trim())
  )
}

function checkGrokHistory(history: Buffer) {
  if (history.at(-1) !== 10) invalidGrokHistory()
  const [first, ...lines] = decode(history).slice(0, -1).split("\n")
  const header = record(JSON.parse(first))
  if (header?.type !== "system" || !hasText(header.content)) invalidGrokHistory()

  let turn: "initial" | "prompt" | "answer" = "initial"
  let seenPrompt = false
  const tools = historyTools()
  for (const line of lines) {
    const item = record(JSON.parse(line))
    if (!item || item.error != null) invalidGrokHistory()
    if (item.type === "tool_result") {
      if (turn !== "prompt" || typeof item.content !== "string") invalidGrokHistory()
      tools.result(item.tool_call_id)
      continue
    }
    if (tools.pending) invalidGrokHistory()
    if (item.tool_calls != null) {
      if (turn !== "prompt" || item.type !== "assistant" || typeof item.content !== "string" ||
          !Array.isArray(item.tool_calls) || !item.tool_calls.length) invalidGrokHistory()
      for (const value of item.tool_calls) {
        const call = record(value)
        if (!call || typeof call.arguments !== "string") invalidGrokHistory()
        tools.call(call.id, call.name, JSON.parse(call.arguments))
      }
      continue
    }
    if (!hasText(item.content)) invalidGrokHistory()
    if (item.type === "user") {
      if (item.synthetic_reason !== undefined) {
        if (typeof item.synthetic_reason !== "string" || !item.synthetic_reason || item.prompt_index !== undefined)
          invalidGrokHistory()
        // A reminder can accompany a prompt, but a trailing reminder is not a finished turn.
        if (turn === "answer") turn = "initial"
        continue
      }
      // Grok writes an unindexed workspace preamble before the first real prompt.
      if (item.prompt_index === undefined && !seenPrompt) continue
      if (turn === "prompt") invalidGrokHistory()
      if (!Number.isSafeInteger(item.prompt_index) || Number(item.prompt_index) < 0) invalidGrokHistory()
      seenPrompt = true
      turn = "prompt"
      continue
    }
    if (item.type !== "assistant" || item.synthetic_reason !== undefined || turn !== "prompt") invalidGrokHistory()
    turn = "answer"
  }
  if (turn !== "answer") invalidGrokHistory()
}

async function readGrokHistory(home: string, cwd: string, id: string): Promise<Buffer> {
  if (!droid.validID(id)) throw new Error("Invalid Grok CLI session ID")
  await requireNativeDirectory(cwd, "Invalid Grok session directory")
  await requireNativeDirectory(home, "Invalid Grok session storage directory")
  const sessions = path.join(home, "sessions")
  const storageError = "Invalid Grok session storage directory"
  await requireNativeDirectory(sessions, storageError)

  const bucket = encodeURIComponent(cwd)
  let match: string | undefined
  for (const group of await readdir(sessions, { withFileTypes: true })) {
    if (group.isSymbolicLink()) throw new Error(storageError)
    if (!group.isDirectory()) continue
    const base = path.join(sessions, group.name)
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (entry.name.toLowerCase() !== id) continue
      if (match || entry.name !== id) throw new Error("Ambiguous Grok session ID")
      if (!entry.isDirectory()) throw new Error(storageError)
      match = path.join(base, entry.name)
    }
  }
  if (!match) throw new Error("Grok session record is missing")
  if (path.basename(path.dirname(match)) !== bucket) throw new Error("Grok session is in a different directory")
  await requireNativeDirectory(match, storageError)

  try {
    const summary = await readNativeFile(path.join(match, "summary.json"), 1024 * 1024, invalidGrokHistory)
    const info = record(record(JSON.parse(decode(summary)))?.info)
    if (info?.id !== id || info.cwd !== cwd) invalidGrokHistory()
    const history = await readNativeFile(path.join(match, "chat_history.jsonl"), 32 * 1024 * 1024, invalidGrokHistory)
    checkGrokHistory(history)
    return history
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) invalidGrokHistory()
    throw error
  }
}

/** Fingerprint the exact bytes of a validated, completed native transcript. */
export async function tailDigest(
  advisor: "grok" | "droid",
  home: string,
  directory: string,
  id: string,
): Promise<string> {
  const history = await (advisor === "grok"
    ? readGrokHistory(home, directory, id)
    : readDroidHistory(home, directory, id))
  return createHash("sha256").update(history).digest("hex")
}
