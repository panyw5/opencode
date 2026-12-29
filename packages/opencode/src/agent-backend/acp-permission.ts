import type { RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk"
import * as Log from "@opencode-ai/core/util/log"
import { Effect, Fiber } from "effect"
import type { EffectBridge } from "@/effect/bridge"
import type { Permission } from "@/permission"
import { ScheduledTaskUnattended } from "@/scheduled-task/unattended"
import type { Advisor } from "@/session/external-schema"
import type { ConsultMode } from "@/tool/consult-permission"
import type { AcpPermissionPolicy } from "./schema"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"

type ToolCall = RequestPermissionRequest["toolCall"]
type ConsultScope = { mode: ConsultMode; cwd: string }
type Ask = Omit<Permission.AskInput, "sessionID" | "ruleset">
export type ScheduledMode = typeof ScheduledTaskUnattended.ModeRef.Service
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

/** Per-client details for approval display and sparse ACP permission requests. */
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

// Check the nearest existing ancestor for new files. Dangling links and inaccessible
// ancestors fail closed. This checks reported targets, not the adapter's filesystem.
function contains(root: string, target: string) {
  const relative = path.relative(root, target)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

async function inside(root: string, target: string) {
  if (!target.trim() || target.includes("\0") || target.split(/[\\/]/).includes("..") || /^\w+:\/\//.test(target))
    return false
  let current = path.resolve(root, target)
  if (!contains(root, current)) return false
  while (true) {
    try {
      await lstat(current)
      break
    } catch (error) {
      const parent = path.dirname(current)
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT" || parent === current) return false
      current = parent
    }
  }
  return contains(root, await realpath(current))
}

export async function consultDecision({ mode, cwd }: ConsultScope, tool: ToolCall) {
  const reading = tool.kind === "read" || tool.kind === "search"
  if (mode === "read-only" && !reading) return "deny"
  if (!tool.locations?.length) return "confirm"
  try {
    for (const location of tool.locations) {
      if (!(await inside(cwd, location.path))) return "deny"
    }
  } catch {
    return "deny"
  }
  // A command's working directory does not bound its effects. A move can hide a destination.
  return reading || tool.kind === "edit" || tool.kind === "delete" ? "normal" : "confirm"
}

export async function handle<E>(
  request: RequestPermissionRequest,
  signal: AbortSignal,
  toolCall: ToolCall,
  input: {
    advisor: Advisor
    policy: AcpPermissionPolicy
    consult?: ConsultScope
    scheduled?: { mode: ScheduledMode; cwd: string }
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
  if (policy !== "opencode" || !allow || !bridge) return deny()
  const decision = input.consult ? await consultDecision(input.consult, toolCall) : "normal"
  if (signal.aborted) return cancelled
  if (decision === "deny") return deny()
  const scheduled = input.scheduled
  const external: string[] = []
  if (scheduled?.mode) {
    // A path alone cannot bound commands, moves, or unknown operations.
    const { kind, locations } = toolCall
    const bounded = kind === "read" || kind === "search" || kind === "edit" || kind === "delete"
    if (scheduled.mode === "auto-internal" && (!bounded || !locations?.length)) return deny()
    if (locations?.length) {
      const cwd = await realpath(scheduled.cwd).catch(() => undefined)
      for (const location of locations) {
        if (!cwd || !(await inside(cwd, location.path).catch(() => false))) {
          external.push(path.resolve(scheduled.cwd, location.path))
        }
      }
    }
  }
  if (signal.aborted) return cancelled
  log.info("operation scope", {
    advisor,
    kind: toolCall.kind,
    decision,
    scheduledMode: scheduled?.mode,
    externalLocations: external.length,
  })

  log.debug("enqueue approval", {
    session: request.sessionId,
    tool: toolCall.toolCallId,
    hasLocations: toolCall.locations != null,
    hasContent: toolCall.content != null,
  })
  // Keep the rule inputs exactly as sent in the permission request.
  const patterns = request.toolCall.locations?.length
    ? request.toolCall.locations.map((item) => item.path)
    : [request.toolCall.toolCallId]
  const operation = decision === "confirm" && input.consult ? input.consult : undefined
  log.info("approval layers", {
    advisor,
    tool: toolCall.toolCallId,
    // A confirmed operation folds the tool rule into the explicit confirmation: one prompt, both rule sets.
    layers: operation ? "external_consult_operation+external_agent_tool" : "external_agent_tool",
  })
  const requires = external.length ? [{ permission: "external_directory", patterns: external }] : []
  const ask = operation
    ? input.ask({
        permission: "external_consult_operation",
        patterns: [`${advisor}:${toolCall.kind ?? "unknown"}:${operation.cwd}`],
        always: [],
        metadata: { advisor, backend: "acp", toolCall, working_directory: operation.cwd },
        requires: [...requires, { permission: "external_agent_tool", patterns }],
      })
    : input.ask({
        permission: "external_agent_tool",
        patterns,
        always: [],
        metadata: { advisor, backend: "acp", toolCall },
        ...(requires.length && { requires }),
      })
  const fiber = bridge.fork(
    scheduled ? ask.pipe(Effect.provideService(ScheduledTaskUnattended.ModeRef, scheduled.mode)) : ask,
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
