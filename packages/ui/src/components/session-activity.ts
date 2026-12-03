import type { AssistantMessage, Message, SessionStatus } from "@opencode-ai/sdk/v2"

/**
 * The single definition of "is this session running", shared by the prompt
 * box, sidebar, tabs, subagent menu and task cards.
 *
 * `SessionStatus` is the authority: the backend publishes busy/retry for the
 * whole run loop and drops the entry on idle, so a missing status is idle.
 * Messages only correct it where the two streams are known to race:
 *
 * | status    | last message                         | running |
 * | --------- | ------------------------------------ | ------- |
 * | non-idle  | none / user / incomplete assistant   | yes     |
 * | non-idle  | completed assistant, `tool-calls`    | yes     |
 * | non-idle  | completed assistant, any other finish| no      |
 * | idle      | incomplete assistant                 | yes     |
 * | idle      | anything else                        | no      |
 *
 * Row 2 is the gap between two steps of one turn: the step's assistant
 * message is already completed, the next one is not created yet. Row 3 is an
 * idle event that is still in flight after the turn ended (or was aborted or
 * failed), so the stale busy is ignored.
 */
const idle = { type: "idle" as const }

/** The last message, when it is an assistant message that has not completed. */
export function active(list: readonly Message[] | undefined): AssistantMessage | undefined {
  const last = list?.at(-1)
  if (!last || last.role !== "assistant") return
  if (typeof last.time.completed === "number") return
  return last
}

/** True when the completed assistant message will be followed by another step. */
function continues(last: Message | undefined): boolean {
  return last?.role === "assistant" && last.finish === "tool-calls"
}

export function working(status: SessionStatus | undefined, list: readonly Message[] | undefined): boolean {
  if (active(list) !== undefined) return true
  if ((status ?? idle).type === "idle") return false
  const last = list?.at(-1)
  if (!last || last.role !== "assistant") return true
  return continues(last)
}
