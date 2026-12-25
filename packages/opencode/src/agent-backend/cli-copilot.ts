import type { CommandInput, ParserState } from "./cli-protocol"

type Event = Record<string, unknown>

function record(value: unknown): Event | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Event) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

// Shared by both transports: no update downloads, no question form, no extra temp-dir access.
const base = ["--output-format", "json", "--no-ask-user", "--no-auto-update", "--no-color", "--disallow-temp-dir"]

export const copilot = {
  /** Non-interactive `copilot` run reading the prompt from stdin, emitting JSONL events. */
  command({ prompt, sessionID, model, mode = "restricted", stdin }: CommandInput): string[] {
    const args = ["copilot", ...base]
    // Non-interactive Copilot denies every request no rule approves.
    if (mode === "restricted") args.push("--available-tools=", "--disable-builtin-mcps")
    if (mode === "workspace-write") args.push("--allow-tool=write", "--deny-tool=shell", "--deny-tool=memory")
    if (mode === "full-access") args.push("--allow-all")
    if (sessionID) args.push(`--resume=${sessionID}`)
    if (model) args.push("--model", model)
    if (!stdin) args.push(`--prompt=${prompt}`)
    return args
  },
  parse(state: ParserState): (event: Event) => void {
    return (event) => {
      if (state.failure) return
      const data = record(event.data)
      switch (event.type) {
        case "session.start":
          return state.identify(data?.sessionId)
        case "assistant.message_delta": {
          const id = text(data?.messageId)
          const delta = text(data?.deltaContent)
          if (id && delta) state.append(id, delta)
          return
        }
        case "assistant.message": {
          const id = text(data?.messageId)
          const content = text(data?.content)
          if (id && content !== undefined) state.parts.set(id, content)
          return
        }
        case "session.error":
          return state.fail(text(data?.message) ?? "GitHub Copilot session error")
        case "result": {
          if (event.sessionId !== undefined) state.identify(event.sessionId)
          if (state.failure) return
          if (event.exitCode !== 0) return state.fail(`GitHub Copilot exited with code ${String(event.exitCode)}`)
          return state.succeed()
        }
      }
    }
  },
}
