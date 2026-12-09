import { open, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import * as Log from "@opencode-ai/core/util/log"
import type { AcpTranscript } from "./acp-transcript"

const log = Log.create({ service: "agent-backend.kiro-narration" })

/** Live transcript items keep at most this many characters, so lookups use the same prefix. */
const KEY_CHARS = 8000

const key = (text: string) => text.slice(0, KEY_CHARS)

/**
 * Reads the block kind stored in a Claude reasoning signature. The signature is
 * a base64 protobuf whose early length-delimited field 8 (tag byte 0x42) names
 * the block: "thinking" for private reasoning, "narration" for text meant for
 * the user.
 */
export function signatureKind(signature: unknown) {
  if (typeof signature !== "string" || !signature) return undefined
  const bytes = Buffer.from(signature, "base64").subarray(0, 64)
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] !== 0x42) continue
    const size = bytes[i + 1]
    if (size === 0 || i + 2 + size > bytes.length) continue
    const value = bytes.subarray(i + 2, i + 2 + size).toString("latin1")
    if (/^[a-z_]+$/.test(value)) return value
  }
  return undefined
}

/**
 * Reasoning blocks in one Kiro session-file line: the V3 engine writes
 * `payload.{content, reasoningSignature}`, the V2 engine writes
 * `data.content[].data.{text, signature}`.
 */
export function reasoningBlocks(line: unknown): { text: string; kind?: string }[] {
  if (!line || typeof line !== "object") return []
  const record = line as Record<string, any>
  const payload = record.payload
  if (payload?.type === "assistant" && payload.operationType === "Reasoning" && typeof payload.content === "string")
    return [{ text: payload.content, kind: signatureKind(payload.reasoningSignature) }]
  const content = record.data?.content
  if (!Array.isArray(content)) return []
  return content.flatMap((item) => {
    const data = item?.data
    if (typeof data?.text !== "string" || typeof data?.signature !== "string") return []
    return [{ text: data.text, kind: signatureKind(data.signature) }]
  })
}

async function isFile(file: string) {
  return stat(file).then(
    (info) => info.isFile(),
    () => false,
  )
}

/**
 * Kiro streams Claude "narration" blocks (progress notes and answers written
 * for the user) as ACP agent_thought_chunk, exactly like private thinking.
 * Kiro's own session file keeps each block's signature, which names the block
 * kind. A Reader follows that file and relabels matching thought chunks as
 * messages.
 */
export class Reader {
  private file?: string
  private offset = 0
  private rest = Buffer.alloc(0)
  /** Persisted reasoning block text → signature kind. */
  private kinds = new Map<string, string>()

  constructor(
    readonly sessionID: string,
    private readonly root = path.join(homedir(), ".kiro"),
  ) {}

  private async locate() {
    if (this.file) return this.file
    const sessions = path.join(this.root, "sessions")
    const v2 = path.join(sessions, "cli", `${this.sessionID}.jsonl`)
    if (await isFile(v2)) return (this.file = v2)
    for (const dir of await readdir(sessions, { withFileTypes: true }).catch(() => [])) {
      if (!dir.isDirectory()) continue
      const candidate = path.join(sessions, dir.name, this.sessionID, "messages.jsonl")
      if (await isFile(candidate)) return (this.file = candidate)
    }
    return undefined
  }

  /** Reads complete lines appended since the last call. */
  private async refresh() {
    const file = await this.locate()
    if (!file) {
      log.debug(`session file not found session=${this.sessionID} root=${this.root}`)
      return
    }
    const size = (await stat(file)).size
    if (size < this.offset) {
      log.info(`session file shrank, rereading session=${this.sessionID} size=${size} offset=${this.offset}`)
      this.offset = 0
      this.rest = Buffer.alloc(0)
    }
    if (size === this.offset) return
    const chunk = Buffer.alloc(size - this.offset)
    const handle = await open(file, "r")
    try {
      await handle.read(chunk, 0, chunk.length, this.offset)
    } finally {
      await handle.close()
    }
    this.offset = size
    const data = Buffer.concat([this.rest, chunk])
    const end = data.lastIndexOf(0x0a)
    this.rest = end === -1 ? data : data.subarray(end + 1)
    if (end === -1) return
    let blocks = 0
    for (const line of data.subarray(0, end).toString("utf8").split("\n")) {
      if (!line.trim()) continue
      const parsed = (() => {
        try {
          return JSON.parse(line) as unknown
        } catch {
          return undefined
        }
      })()
      for (const block of reasoningBlocks(parsed)) {
        if (!block.text) continue
        this.kinds.set(key(block.text), block.kind ?? "unknown")
        blocks++
      }
    }
    log.debug(
      `session file read session=${this.sessionID} file=${file} bytes=${chunk.length} blocks=${blocks} known=${this.kinds.size}`,
    )
  }

  /**
   * Relabels reasoning items Kiro recorded as narration. Returns how many closed
   * reasoning items Kiro has not persisted yet, so the caller can retry.
   */
  async relabel(transcript: AcpTranscript, final: boolean) {
    await this.refresh().catch((error) =>
      log.warn(`session file read failed session=${this.sessionID} error=${String(error)}`),
    )
    const last = transcript.transcript.at(-1)
    let pending = 0
    for (const item of [...transcript.transcript]) {
      if (item.kind !== "reasoning" || !item.text) continue
      const kind = this.kinds.get(key(item.text))
      if (kind === "narration") {
        transcript.relabel(item.id, "message")
        log.info(`relabeled narration session=${this.sessionID} item=${item.id} chars=${item.text.length}`)
      } else if (kind === undefined && (final || item !== last)) pending++
    }
    if (pending) log.debug(`narration unresolved session=${this.sessionID} items=${pending} final=${final}`)
    return pending
  }

  /** Final pass for a finished turn: waits briefly for Kiro to flush its last blocks. */
  async settle(transcript: AcpTranscript, attempts = 8, delayMs = 100) {
    for (let attempt = 1; ; attempt++) {
      const pending = await this.relabel(transcript, true)
      if (!pending) return
      if (attempt >= attempts) {
        log.warn(`narration unresolved after settle session=${this.sessionID} items=${pending} attempts=${attempt}`)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

export * as KiroNarration from "./kiro-narration"
