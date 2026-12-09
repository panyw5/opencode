import type { RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk"
import * as Log from "@opencode-ai/core/util/log"
import { Effect, Fiber } from "effect"
import type { EffectBridge } from "@/effect/bridge"
import type { Permission } from "@/permission"
import type { Advisor } from "@/session/external-schema"

type ToolCall = RequestPermissionRequest["toolCall"]
type Ask = Omit<Permission.AskInput, "sessionID" | "ruleset">
const log = Log.create({ service: "agent-backend.acp.permission" })
const cancelled = { outcome: { outcome: "cancelled" as const } }

function merge(tool: ToolCall, previous?: ToolCall): ToolCall {
  const title = tool.title ?? previous?.title
  const kind = tool.kind ?? previous?.kind
  const locations = tool.locations ?? previous?.locations
  const rawInput = tool.rawInput ?? previous?.rawInput
  const content = tool.content ?? previous?.content
  return {
    toolCallId: tool.toolCallId,
    // This object becomes permission metadata, which the HTTP API encodes as JSON.
    ...(title !== undefined && { title }),
    ...(kind !== undefined && { kind }),
    ...(locations !== undefined && { locations }),
    ...(rawInput !== undefined && { rawInput }),
    ...(content !== undefined && { content }),
  }
}

/** A per-client, turn-local view of tool calls. Only used for approval display. */
export class ToolCalls {
  private readonly calls = new Map<string, ToolCall>()

  clear() {
    this.calls.clear()
  }

  update({ update }: SessionNotification) {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return
    const id = update.toolCallId
    const previous = this.calls.get(id)
    this.calls.delete(id)
    if (update.status === "completed" || update.status === "failed") return
    this.calls.set(id, merge(update, update.sessionUpdate === "tool_call" ? undefined : previous))
    const oldest = this.calls.keys().next().value
    if (this.calls.size > 64 && oldest !== undefined) this.calls.delete(oldest)
  }

  details(tool: ToolCall) {
    return merge(tool, this.calls.get(tool.toolCallId))
  }
}

export async function handle<E>(
  request: RequestPermissionRequest,
  signal: AbortSignal,
  toolCall: ToolCall,
  input: {
    advisor: Advisor
    policy: "ask" | "deny"
    bridge?: EffectBridge.Shape
    ask: (input: Ask) => Effect.Effect<void, E>
    onDeny?: () => void
  },
): Promise<RequestPermissionResponse> {
  if (signal.aborted) return cancelled
  const { advisor, policy, bridge } = input
  const reject = request.options.find((option) => option.kind === "reject_once")
  const allow = request.options.find((option) => option.kind === "allow_once")
  const deny = () => {
    input.onDeny?.()
    return reject ? { outcome: { outcome: "selected" as const, optionId: reject.optionId } } : cancelled
  }
  log.info("request", { advisor, session: request.sessionId, tool: toolCall.toolCallId, policy })
  if (policy !== "ask" || !allow || !bridge) return deny()

  log.debug("enqueue approval", {
    session: request.sessionId,
    tool: toolCall.toolCallId,
    hasLocations: toolCall.locations != null,
    hasContent: toolCall.content != null,
  })
  const fiber = bridge.fork(
    input.ask({
      permission: "external_agent_tool",
      // Keep the rule inputs exactly as sent in the permission request.
      patterns: request.toolCall.locations?.length
        ? request.toolCall.locations.map((item) => item.path)
        : [request.toolCall.toolCallId],
      always: [],
      metadata: { advisor, backend: "acp", toolCall },
    }),
  )
  const abort = () => {
    bridge.fork(Fiber.interrupt(fiber))
  }
  signal.addEventListener("abort", abort, { once: true })
  if (signal.aborted) abort()
  try {
    await bridge.promise(Fiber.join(fiber))
    return signal.aborted ? cancelled : { outcome: { outcome: "selected", optionId: allow.optionId } }
  } catch {
    if (signal.aborted) return cancelled
    log.info("rejected", { advisor, session: request.sessionId, tool: toolCall.toolCallId })
    return deny()
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

export * as AcpPermission from "./acp-permission"
