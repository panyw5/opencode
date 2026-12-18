import path from "node:path"
import type { CommandInput, ParserState } from "./cli-protocol"

type Event = Record<string, unknown>

type Builder = {
  command(input: CommandInput): string[]
  parse(state: ParserState): (event: Event) => void
  encode?(text: string): string
  validID(id: string): boolean
}

function validID(id: string): boolean {
  return id.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function parseGrok(state: ParserState): (event: Event) => void {
  return (event) => {
    if (state.failure) return
    if (event.sessionId !== undefined && event.session_id !== undefined && event.sessionId !== event.session_id)
      return state.fail("Conflicting Grok CLI session identities")
    const id = event.sessionId === undefined ? event.session_id : event.sessionId
    if (id !== undefined) state.identify(id)
    if (state.failure) return

    switch (event.type) {
      case "text":
        if (!state.completed) state.append("assistant", text(event.data) ?? text(event.text) ?? "")
        return
      case "error":
        return state.fail(text(event.message) || text(event.error) || "Grok CLI turn failed")
      case "max_turns_reached":
        return state.fail("Grok CLI turn limit reached")
      case "end":
      case "result":
      case "done": {
        const reason = event.stopReason ?? event.stop_reason
        if (
          !["end_turn", "end-turn", "EndTurn", "endTurn"].includes(text(reason) ?? "") ||
          (event.stopReason !== undefined &&
            event.stop_reason !== undefined &&
            event.stopReason !== event.stop_reason) ||
          (event.error !== undefined && event.error !== null && event.error !== false) ||
          event.is_error === true
        )
          return state.fail("Grok CLI did not complete the turn successfully")
        if (!state.parts.get("assistant")) state.append("assistant", text(event.text) ?? text(event.data) ?? "")
        if (!state.parts.get("assistant")?.trim()) return state.fail("Grok CLI finished without an assistant message")
        return state.succeed()
      }
    }
  }
}

export const builders = {
  grok: {
    command({ cwd, prompt, sessionID, model, mode = "restricted" }: CommandInput) {
      if (!path.isAbsolute(cwd) || cwd.includes("\0")) throw new Error("CLI cwd must be an absolute path")
      if (!prompt.trim() || prompt.includes("\0")) throw new Error("Invalid CLI prompt")
      if (sessionID !== undefined && !validID(sessionID)) throw new Error("Invalid Grok CLI session ID")
      if (model !== undefined && (model !== model.trim() || !/^[\w][\w./:@+-]{0,199}$/.test(model)))
        throw new Error("Invalid CLI model")

      const args = [
        "grok",
        "--single",
        "--cwd",
        cwd,
        "--output-format",
        "streaming-json",
        "--verbatim",
      ]
      if (!["restricted", "vendor-default", "full-access"].includes(mode)) throw new Error("Unsupported Grok permission mode")
      if (mode === "full-access") args.push("--sandbox", "disabled", "--permission-mode", "bypassPermissions")
      if (mode === "restricted") args.push(
        "--sandbox",
        "read-only",
        "--permission-mode",
        "dontAsk",
        "--deny",
        "*",
        "--tools",
        "read_file,list_dir,grep",
        "--disallowed-tools",
        "search_tool,use_tool",
        "--disable-web-search",
        "--no-subagents",
        "--no-plan",
        "--no-memory",
      )
      if (sessionID) args.push(`--resume=${sessionID}`)
      if (model) args.push("--model", model)
      return args
    },
    parse: parseGrok,
    // Grok interprets a leading slash command on stdin even with --verbatim.
    encode: (text) => `User message:\n${text}`,
    validID,
  },
} satisfies Partial<Record<"grok" | "droid" | "qoder", Builder>>
