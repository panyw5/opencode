import { Cause, Effect, Exit } from "effect"
import { ulid } from "ulid"
import * as Log from "@opencode-ai/core/util/log"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { ModelID, ProviderID } from "@/provider/schema"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { ToolRegistry } from "@/tool/registry"
import { ToolJsonSchema } from "@/tool/json-schema"
import type { Tool } from "@/tool/tool"
import { ToolExposure } from "./tool-exposure"
import { AcpTurn } from "./turn"
import { AgentDelegation, type Delegation } from "./delegation"

const log = Log.create({ service: "agent-backend.tool-host" })

export type ListedTool = { name: string; description: string; inputSchema: unknown }
export type CatalogTool = { id: string; group: ToolExposure.ToolGroup; description: string }
export type CallResult = {
  isError: boolean
  text: string
  images: Array<{ mimeType: string; data: string }>
}

/**
 * Message that should receive host-executed tool parts for a session, so a
 * bridged call lands inside the external agent's own reply. Owners (the channel
 * runtime) register while a turn is live.
 */
const sinks = new Map<string, () => Effect.Effect<MessageID>>()

export function registerSink(sessionID: SessionID, resolve: () => Effect.Effect<MessageID>) {
  sinks.set(sessionID, resolve)
  log.info("sink registered", { sessionID })
}

export function unregisterSink(sessionID: SessionID, resolve?: () => Effect.Effect<MessageID>) {
  if (resolve && sinks.get(sessionID) !== resolve) return
  sinks.delete(sessionID)
  log.info("sink removed", { sessionID })
}

/** Exposable tools that exist in the registry right now, for the settings UI. */
export const catalog = Effect.fn("AgentToolHost.catalog")(function* () {
  const registry = yield* ToolRegistry.Service
  const defs = new Map((yield* registry.all()).map((item) => [item.id, item] as const))
  const result: CatalogTool[] = []
  for (const item of ToolExposure.EXPOSABLE_TOOLS) {
    const def = defs.get(item.id)
    if (!def) continue
    result.push({ id: item.id, group: item.group, description: def.description.split("\n", 1)[0]?.trim() ?? "" })
  }
  log.info("catalog built", { exposable: ToolExposure.EXPOSABLE_TOOLS.length, available: result.length })
  return result
})

// Only limits observed on ACP-injected stdio calls belong here. Native MCP
// configuration and startup timeouts may have different semantics.
export function mcpTimeout(advisor: string, configuredMs?: string) {
  if (advisor === "antigravity") return 180_000
  if (advisor === "codex") return 300_000
  if (advisor === "dsh") return 60_000
  if (advisor === "claude") {
    const ms = Number(configuredMs)
    if (Number.isSafeInteger(ms) && ms > 0) return ms
  }
  return Infinity
}

const selection = Effect.fn("AgentToolHost.selection")(function* (
  advisor: string,
  sessionID: SessionID,
  depth: number,
) {
  const config = yield* Config.Service
  const sessions = yield* Session.Service
  const info = yield* config.get()
  const backend = info.agent_backends?.[advisor as keyof typeof info.agent_backends]
  const session = yield* sessions.get(sessionID)
  const nested = session.parentID !== undefined || depth > 0
  const allowed = ToolExposure.allowedTools({
    selected: backend?.type === "acp" ? backend.tools : undefined,
    nested,
  })
  log.info("selection resolved", {
    advisor,
    sessionID,
    backend: backend?.type ?? "none",
    selected: backend?.type === "acp" ? (backend.tools?.length ?? 0) : 0,
    allowed: allowed.length,
    nested,
    depth,
  })
  return { session, allowed, env: backend?.type === "acp" ? backend.env : undefined }
})

export const list = Effect.fn("AgentToolHost.list")(function* (input: {
  advisor: string
  sessionID: SessionID
  depth: number
}) {
  const registry = yield* ToolRegistry.Service
  const { allowed } = yield* selection(input.advisor, input.sessionID, input.depth)
  const defs = new Map((yield* registry.all()).map((item) => [item.id, item] as const))
  const tools: ListedTool[] = []
  for (const id of allowed) {
    const def = defs.get(id)
    if (!def) {
      log.warn("exposed tool missing from registry", { advisor: input.advisor, tool: id })
      continue
    }
    tools.push({ name: id, description: def.description, inputSchema: ToolJsonSchema.fromTool(def) })
  }
  log.info("tools listed", { advisor: input.advisor, sessionID: input.sessionID, count: tools.length })
  return tools
})

const failure = (text: string): CallResult => ({ isError: true, text, images: [] })

function images(attachments: Tool.ExecuteResult["attachments"]) {
  const out: CallResult["images"] = []
  for (const item of attachments ?? []) {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/s.exec(item.url ?? "")
    if (match) out.push({ mimeType: match[1], data: match[2] })
  }
  return out
}

type CallInput = {
  advisor: string
  sessionID: SessionID
  depth: number
  name: string
  arguments: unknown
  startedAt?: number
  /** Bridge process token; matches the channel connection that spawned the bridge. */
  connection?: string
}

/**
 * Entry point for opencode-tools bridge calls. Calls for a session bound to an
 * ACP channel run only inside that session's open turn and are interrupted
 * when the turn closes, even if the agent never cancels its MCP request.
 * Other sessions (external consults) keep the standalone path.
 */
export const call = Effect.fn("AgentToolHost.call")(function* (input: CallInput) {
  const sessions = yield* Session.Service
  const session = yield* sessions.get(input.sessionID)
  if (!session.channel) {
    // Only external consults bridge into non-channel sessions. Requests must
    // stay attributed to that delegation, never to the hosting session.
    const delegation =
      AgentDelegation.resolve(input.connection, input.sessionID) ?? AgentDelegation.unbound(input.advisor)
    log.info("consult bridge call", {
      advisor: input.advisor,
      sessionID: input.sessionID,
      tool: input.name,
      delegation: delegation.id,
    })
    return yield* execute(input, sinks.get(input.sessionID), undefined, delegation)
  }
  const admission = AcpTurn.admit(input.sessionID, input.connection)
  if (!("turn" in admission)) {
    log.warn("call refused: no open turn", {
      advisor: input.advisor,
      sessionID: input.sessionID,
      tool: input.name,
      reason: admission.reason,
      connection: input.connection === undefined ? "unknown" : "present",
    })
    return failure(
      admission.reason === "foreign-connection"
        ? "This tool call came from a retired agent connection and was not run."
        : "The OpenCode turn has ended; this tool call was not run.",
    )
  }
  const turn = admission.turn
  log.info("call admitted", { sessionID: input.sessionID, turn: turn.id, tool: input.name })
  const exit = yield* AcpTurn.track(turn, execute(input, turn.sink, turn.expiresAt))
  if (Exit.isSuccess(exit)) return exit.value
  if (Cause.hasInterruptsOnly(exit.cause)) {
    log.info("call interrupted by turn close", { sessionID: input.sessionID, turn: turn.id, tool: input.name })
    return failure("The OpenCode turn ended before this tool returned a result.")
  }
  return yield* Effect.failCause(exit.cause)
})

const execute = Effect.fn("AgentToolHost.execute")(function* (
  input: CallInput,
  sink: (() => Effect.Effect<MessageID>) | undefined,
  turnDeadline?: number,
  delegation?: Delegation,
) {
  const registry = yield* ToolRegistry.Service
  const sessions = yield* Session.Service
  const permission = yield* Permission.Service
  const plugin = yield* Plugin.Service
  const agents = yield* Agent.Service
  const started = Date.now()
  log.info("call start", { advisor: input.advisor, sessionID: input.sessionID, tool: input.name })

  const { session, allowed, env } = yield* selection(input.advisor, input.sessionID, input.depth)
  if (!allowed.includes(input.name)) {
    log.warn("call rejected: tool not exposed", { advisor: input.advisor, tool: input.name })
    return failure(`Tool ${input.name} is not exposed to ${input.advisor}.`)
  }
  const def = (yield* registry.all()).find((item) => item.id === input.name)
  if (!def) {
    log.warn("call rejected: tool missing", { tool: input.name })
    return failure(`Tool ${input.name} is unavailable.`)
  }
  const args =
    input.arguments && typeof input.arguments === "object" ? (input.arguments as Record<string, unknown>) : {}

  const messageID = sink
    ? yield* sink()
    : (yield* Effect.acquireRelease(
        sessions.updateMessage({
          id: MessageID.ascending(),
          role: "assistant",
          parentID: MessageID.ascending(),
          sessionID: input.sessionID,
          mode: input.advisor,
          agent: input.advisor,
          path: { cwd: session.directory, root: session.directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: ModelID.make("default"),
          providerID: ProviderID.make(`external-${input.advisor}`),
          time: { created: Date.now() },
        }),
        (message) =>
          Effect.gen(function* () {
            yield* sessions.updateMessage({
              ...message,
              finish: "stop",
              time: { ...message.time, completed: Date.now() },
            })
            log.info("standalone tool message finalized", { sessionID: input.sessionID, messageID: message.id })
          }),
      )).id
  log.info("call target message", { messageID, sink: Boolean(sink) })

  const callID = ulid()
  let part: MessageV2.ToolPart = yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID,
    sessionID: input.sessionID,
    type: "tool",
    callID,
    tool: def.id,
    state: { status: "running", input: args, time: { start: started } },
  })
  const abort = new AbortController()
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (part.state.status !== "running") return
      abort.abort()
      yield* sessions.updatePart({
        ...part,
        state: {
          status: "error",
          error: "Tool call ended before returning a result",
          input: args,
          metadata: part.state.metadata,
          time: { start: started, end: Date.now() },
        },
      } satisfies MessageV2.ToolPart)
      log.warn("unfinished tool part finalized", { sessionID: input.sessionID, messageID, callID })
    }),
  )
  yield* plugin.trigger("tool.execute.before", { tool: def.id, sessionID: input.sessionID, callID }, { args })

  const agent = yield* agents.defaultAgent()
  const agentInfo = yield* agents.get(agent)
  const ruleset = Permission.merge(agentInfo.permission, session.permission ?? [])
  let error: Error | undefined
  let questionDeadline: number | undefined
  if (def.id === "question") {
    const toolTimeout = mcpTimeout(input.advisor, env?.MCP_TOOL_TIMEOUT ?? process.env.MCP_TOOL_TIMEOUT)
    const callStart = Math.min(input.startedAt ?? started, started)
    const limit = Math.min(turnDeadline ?? Infinity, callStart + toolTimeout)
    // Leave time for the one-second expiry sweep and the MCP response.
    if (Number.isFinite(limit)) {
      questionDeadline = limit - 2000
      log.info("question deadline bounded", { advisor: input.advisor, toolTimeout, turnDeadline, questionDeadline })
    }
  }
  const result = yield* def
    .execute(args, {
      sessionID: input.sessionID,
      messageID,
      agent,
      abort: abort.signal,
      callID,
      extra: { bridgeDepth: input.depth + 1, questionDeadline },
      messages: [],
      metadata: (value) =>
        Effect.gen(function* () {
          if (part.state.status !== "running") return
          part = yield* sessions.updatePart({
            ...part,
            state: {
              ...part.state,
              ...(value.title === undefined ? {} : { title: value.title }),
              ...(value.metadata === undefined ? {} : { metadata: { ...part.state.metadata, ...value.metadata } }),
            },
          } satisfies MessageV2.ToolPart)
        }),
      ask: (req) => {
        // A nested consult tags its own delegation; otherwise the bridge's delegation applies.
        const owner = req.delegation ?? delegation
        log.info("permission requested", { tool: def.id, permission: req.permission, delegation: owner?.id })
        return permission
          .ask({
            ...req,
            ...(owner && { delegation: owner }),
            sessionID: input.sessionID,
            tool: { messageID, callID },
            ruleset,
          })
          .pipe(Effect.orDie)
      },
    })
    .pipe(
      Effect.catchCause((cause) => {
        const defect = Cause.squash(cause)
        error = defect instanceof Error ? defect : new Error(String(defect))
        log.error("call failed", { tool: def.id, sessionID: input.sessionID, error })
        return Effect.void
      }),
      Effect.onInterrupt(() => Effect.sync(() => abort.abort())),
    )

  if (!result) {
    const message = error?.message ?? "Tool execution failed"
    part = yield* sessions.updatePart({
      ...part,
      state: {
        status: "error",
        error: `Tool execution failed: ${message}`,
        input: args,
        metadata: part.state.status === "running" ? part.state.metadata : undefined,
        time: { start: started, end: Date.now() },
      },
    } satisfies MessageV2.ToolPart)
    return failure(message)
  }

  const attachments = result.attachments?.map((attachment) => ({
    ...attachment,
    id: PartID.ascending(),
    sessionID: input.sessionID,
    messageID,
  }))
  yield* plugin.trigger("tool.execute.after", { tool: def.id, sessionID: input.sessionID, callID, args }, result)
  part = yield* sessions.updatePart({
    ...part,
    state: {
      status: "completed",
      input: args,
      title: result.title,
      metadata: result.metadata,
      output: result.output,
      attachments,
      time: { start: started, end: Date.now() },
    },
  } satisfies MessageV2.ToolPart)
  log.info("call completed", {
    tool: def.id,
    sessionID: input.sessionID,
    ms: Date.now() - started,
    outputBytes: result.output.length,
    attachments: attachments?.length ?? 0,
  })
  return { isError: false, text: result.output, images: images(result.attachments) } satisfies CallResult
}, Effect.scoped)

export * as AgentToolHost from "./tool-host"
