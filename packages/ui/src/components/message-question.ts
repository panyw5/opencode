import type { Part, ToolPart } from "@opencode-ai/sdk/v2"

type QuestionState = { tool: string; state: { status: string; error?: string } }

function timeout(error: string) {
  return /\b(?:timed out|deadline exceeded|timeout error)\b/i.test(error.split("\n", 1)[0])
}

export function isTimedOutQuestion(input: QuestionState) {
  return input.tool === "question" && input.state.status === "error" && timeout(input.state.error ?? "")
}

// Older ACP adapters recorded the deadline on the agent's echo and the options
// on the host call, using different call IDs. Only merge unambiguous pairs.
export function questionHistory(parts: Part[]) {
  let pairs: Map<ToolPart, ToolPart> | undefined
  for (const echo of parts) {
    if (echo.type !== "tool" || echo.tool !== "external_command" || echo.state.status !== "error") continue
    if (echo.state.metadata?.title !== "MCP Tool question" || !timeout(echo.state.error)) continue
    const start = echo.state.time.start
    const matches = parts.filter(
      (part): part is ToolPart =>
        part.type === "tool" &&
        part.tool === "question" &&
        part.messageID === echo.messageID &&
        part.state.status === "error" &&
        Array.isArray(part.state.input.questions) &&
        part.state.input.questions.length > 0 &&
        (isTimedOutQuestion(part) || part.state.error === "Tool call ended before returning a result") &&
        Math.abs(part.state.time.start - start) < 1000,
    )
    if (matches.length !== 1) continue
    pairs ??= new Map()
    if (!pairs.has(matches[0])) pairs.set(matches[0], echo)
  }
  if (!pairs) return parts
  const echoes = new Set(pairs.values())
  return parts
    .filter((part) => part.type !== "tool" || !echoes.has(part))
    .map((part) => {
      if (part.type !== "tool" || part.state.status !== "error") return part
      const echo = pairs.get(part)
      if (echo?.state.status !== "error" || isTimedOutQuestion(part)) return part
      return { ...part, state: { ...part.state, error: echo.state.error } }
    })
}

export function isDismissedQuestion(input: QuestionState): boolean {
  return (
    input.tool === "question" &&
    input.state.status === "error" &&
    typeof input.state.error === "string" &&
    (input.state.error.includes("dismissed this question") || isTimedOutQuestion(input))
  )
}
