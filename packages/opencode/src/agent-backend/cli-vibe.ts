import path from "node:path"
import type { CommandInput, ParserState } from "./cli-protocol"

type Event = Record<string, unknown>

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function record(value: unknown): Event | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Event) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function validID(id: string): boolean {
  return id.length === 36 && uuid.test(id)
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const chunks: string[] = []
  for (const raw of content) {
    const block = record(raw)
    if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      chunks.push(block.text)
    }
  }
  return chunks.join("")
}

export const vibe = {
  command({ cwd, prompt, sessionID, model, mode = "restricted", stdin }: CommandInput): string[] {
    if (!["restricted", "workspace-write", "vendor-default", "full-access"].includes(mode))
      throw new Error("Unsupported Mistral Vibe permission mode")
    if (!path.isAbsolute(cwd) || cwd.includes("\0")) throw new Error("CLI cwd must be an absolute path")
    if (!prompt.trim() || prompt.includes("\0")) throw new Error("Invalid CLI prompt")
    if (sessionID !== undefined && !validID(sessionID)) throw new Error("Invalid Mistral Vibe CLI session ID")
    if (model !== undefined && (model !== model.trim() || !/^[\w][\w./:@+-]{0,199}$/.test(model)))
      throw new Error("Invalid CLI model")

    const args = ["vibe", "--workdir", cwd, "--output", "streaming"]
    if (mode === "restricted") args.push("--disabled-tools", "*", "--approval-policy", "ask")
    if (mode === "workspace-write") args.push("--approval-policy", "accept-edits")
    if (mode === "full-access") args.push("--approval-policy", "auto-approve")
    if (sessionID) args.push("--resume", sessionID)
    if (model) args.push("--model", model)
    args.push("-p")
    if (!stdin) args.push(prompt)
    return args
  },

  parse(state: ParserState): (event: Event) => void {
    let messageIndex = 0
    return (event) => {
      if (state.failure) return
      const sessionId = event.sessionId ?? event.session_id
      if (sessionId !== undefined && sessionId !== null) {
        state.identify(sessionId)
        if (state.failure) return
      }

      if (event.type === "error") {
        const message = text(event.message) ?? text(record(event.error)?.message) ?? "Mistral Vibe CLI run failed"
        return state.fail(message)
      }

      const outcome = record(event.outcome)
      const outcomeType = text(outcome?.type)
      if (outcomeType && ["failed", "error", "cancelled", "aborted"].includes(outcomeType)) {
        const detail =
          text(outcome?.message) ?? text(outcome?.reason) ?? text(event.error) ?? `Mistral Vibe turn ${outcomeType}`
        return state.fail(detail)
      }

      if (event.type === "message" && event.role === "assistant") {
        const key = text(event.id) ?? `assistant:${++messageIndex}`
        const body = extractText(event.content)
        if (body) state.parts.set(key, body)
        if (event.generationStatus === "completed" && (!outcomeType || outcomeType === "committed")) {
          if (state.snapshot().text.trim()) state.succeed()
        }
      }
    }
  },

  validID,
}
