import path from "node:path"
import { realpath } from "node:fs/promises"
import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { attachExternalTranscript } from "@/session/external"
import { registerAdvisorIntervention } from "@/tool/advisor-intervention"
import { pickModel, resolveAdvisorConfig } from "@/tool/external-cli"
import { assertExternalDirectoryEffect } from "@/tool/external-directory"
import type { Advisor } from "@/session/external-schema"
import type { Config } from "@/config/config"
import type { AgentBackend } from "./backend"
import { normalizeAcpPermissionPolicy, type AcpConfig, type AcpPermissionPolicy } from "./schema"
import { AcpAgentClient, AcpPromptAborted } from "./acp-client"
import { AcpPermission } from "./acp-permission"
import { askConsult, frameConsult, type ConsultMode } from "@/tool/consult-permission"
import { AcpTranscript } from "./acp-transcript"
import { acpMcpServers, type McpConfig } from "./mcp-servers"
import { AgentToolHost } from "./tool-host"
import { AgentDelegation, type Delegation } from "./delegation"

const log = Log.create({ service: "agent-backend" })

export function deniedToolsNudge(policy: AcpPermissionPolicy, mode: ConsultMode): string {
  if (policy === "opencode" && mode === "read-only") {
    return "Your previous tool calls were denied because read-only mode only permits direct file read and search tools within the working directory (shell commands, subagents, edits, and other tools are blocked). Continue by using direct file read/search tools to inspect the codebase, or answer directly from the provided context if no further inspection is needed."
  }
  return "Your tool calls were denied by the host permission policy. Answer the request directly from the provided context without using tools."
}

/** Account requested by a consult call. DSH names it `account` because `profile` is its boot profile. */
function accountProfile(advisor: Advisor, input: object) {
  const record = input as { profile?: unknown; account?: unknown }
  const value = advisor === "dsh" ? record.account : record.profile
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export function acpBackend(
  advisor: Advisor,
  config: AcpConfig,
  info?: Pick<Config.Info, "mcp" | "agent_channels" | "external_agents">,
  delegation: Delegation = AgentDelegation.create(advisor),
): AgentBackend {
  return {
    advisor,
    kind: "acp",
    execute: (input, ctx) =>
      Effect.scoped(
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const bridge = yield* EffectBridge.make()
          const prompt = input.prompt.trim()
          if (!prompt) throw new Error("prompt must be a non-empty string")
          const mode = input.permission_mode ?? "workspace-write"
          const policy = normalizeAcpPermissionPolicy(config.permission)
          const directory = path.resolve(instance.directory, input.working_directory?.trim() || ".")
          const cwd = yield* Effect.promise(() => realpath(directory))
          const timeout = Number.isFinite(input.timeout_ms)
            ? Math.min(1800000, Math.max(1000, Math.floor(input.timeout_ms!)))
            : 600000
          log.info(`authorize advisor=${advisor} backend=acp session=${ctx.sessionID} cwd=${cwd}`)
          yield* askConsult(ctx, advisor, cwd, mode, "prompt", {
            backend: "acp",
            command: config.command,
            policy,
          })
          yield* assertExternalDirectoryEffect(ctx, cwd, { kind: "directory" })
          const live = new AcpTranscript()
          attachExternalTranscript(ctx, live)
          // Bridged tool calls from this consultation land in the consult tool's own reply.
          const sink = () => Effect.succeed(ctx.messageID)
          AgentToolHost.registerSink(ctx.sessionID, sink)
          yield* Effect.addFinalizer(() => Effect.sync(() => AgentToolHost.unregisterSink(ctx.sessionID, sink)))
          // The bridge token lets bridged tool calls prove which delegation they belong to.
          const binding = AgentDelegation.bind(delegation, ctx.sessionID)
          yield* Effect.addFinalizer(() => Effect.sync(() => binding.release()))
          let closed = false
          let publishing = Promise.resolve()
          let publicationError: unknown
          let timer: ReturnType<typeof setTimeout> | undefined
          let currentTurnAbort: AbortController | undefined
          let interruptedByIntervention = false
          const intervention = ctx.callID
            ? registerAdvisorIntervention({
                sessionID: ctx.sessionID,
                callID: ctx.callID,
                advisor,
                onChange: () => queuePublish(),
                onInterrupt: () => {
                  if (!currentTurnAbort || currentTurnAbort.signal.aborted) {
                    log.info(
                      `skipping intervention interrupt advisor=${advisor} session=${client.sessionID} activeTurn=${!!currentTurnAbort}`,
                    )
                    return
                  }
                  interruptedByIntervention = true
                  log.info(
                    `interrupting active ACP turn for user intervention advisor=${advisor} session=${client.sessionID}`,
                  )
                  currentTurnAbort.abort()
                },
              })
            : undefined
          const model = pickModel(config.model, resolveAdvisorConfig(advisor, info)?.model)
          const acpConfig: AcpConfig = model ? { ...config, model } : config
          const metadata = () => ({
            backend: "acp",
            working_directory: cwd,
            session_id: client.sessionID,
            model: client.model ?? input.model ?? acpConfig.model ?? "default",
            timeout_ms: timeout,
            timeout_kind: "idle",
            permission: policy,
            permission_mode: mode,
            enforcement: "prompt",
            capabilities: client.capabilities,
            commands: live.commands.map((item) => ({ name: item.name, description: item.description })),
            preview: live.text.slice(-8000),
            transcript: live.transcript.slice(-80),
            intervention: intervention?.snapshot(),
          })
          const publish = () => ctx.metadata({ title: `Consulting ${advisor} (ACP)`, metadata: metadata() })
          const queuePublish = () => {
            if (closed || timer) return
            timer = setTimeout(() => {
              timer = undefined
              publishing = publishing
                .then(() => bridge.promise(publish()))
                .catch((error) => {
                  publicationError = error
                  log.warn(`publication failed advisor=${advisor} error=${String(error)}`)
                })
            }, 120)
          }
          let deniedPermissions = 0
          const client = new AcpAgentClient({
            config: acpConfig,
            cwd,
            advisor,
            profileID: accountProfile(advisor, input),
            model: input.model?.trim() || undefined,
            keepAlive: true,
            mcpServers: (capabilities) =>
              acpMcpServers({
                servers: info?.mcp as McpConfig | undefined,
                allow: mode === "read-only" ? false : info?.agent_channels?.mcp,
                capabilities,
                bridge: {
                  advisor,
                  sessionID: ctx.sessionID,
                  directory: instance.directory,
                  depth: typeof ctx.extra?.bridgeDepth === "number" ? ctx.extra.bridgeDepth : 0,
                  tools: mode === "read-only" ? [] : config.tools,
                  connection: binding.token,
                },
              }),
            onEvent: (event) => {
              live.apply(event)
              queuePublish()
            },
            requestPermission: (request, signal, details) =>
              AcpPermission.handle(request, AbortSignal.any([signal, ctx.abort]), details, {
                advisor,
                policy,
                consult: { mode, cwd },
                bridge,
                ask: ctx.ask,
                onDeny: () => {
                  deniedPermissions++
                },
              }),
          })
          yield* Effect.addFinalizer(() =>
            Effect.promise(async () => {
              closed = true
              clearTimeout(timer)
              intervention?.close()
              await client.stop()
              await publishing
            }),
          )
          yield* Effect.promise(() => client.start(ctx.abort))
          const run = (message: string) =>
            Effect.gen(function* () {
              live.beginTurn(message)
              const turnAbort = new AbortController()
              currentTurnAbort = turnAbort
              interruptedByIntervention = false
              const turnSignal = AbortSignal.any([ctx.abort, turnAbort.signal])
              const outcome = yield* Effect.promise(() =>
                client.prompt(frameConsult(message, mode), turnSignal, timeout, "idle").then(
                  (response) => ({ kind: "response" as const, response }),
                  (error: unknown) => {
                    if (
                      error instanceof AcpPromptAborted &&
                      interruptedByIntervention &&
                      !ctx.abort.aborted
                    ) {
                      return { kind: "interrupted" as const, settled: error.settled }
                    }
                    throw error
                  },
                ),
              ).pipe(
                Effect.ensuring(
                  Effect.gen(function* () {
                    if (currentTurnAbort === turnAbort) currentTurnAbort = undefined
                    clearTimeout(timer)
                    timer = undefined
                    yield* Effect.promise(() => publishing)
                    yield* publish()
                  }),
                ),
              )
              if (outcome.kind === "interrupted") {
                log.info(
                  `ACP turn interrupted by user intervention advisor=${advisor} session=${client.sessionID} settled=${outcome.settled}`,
                )
                if (!outcome.settled) {
                  throw new Error("ACP agent did not settle after intervention cancel")
                }
                return { interrupted: true }
              }
              if (outcome.response.stopReason === "cancelled" && interruptedByIntervention && !ctx.abort.aborted) {
                log.info(
                  `ACP turn cancelled by user intervention advisor=${advisor} session=${client.sessionID}`,
                )
                return { interrupted: true }
              }
              if (outcome.response.stopReason !== "end_turn")
                throw new Error(`ACP turn stopped: ${outcome.response.stopReason}`)
              if (publicationError) throw publicationError
              return { interrupted: false }
            })
          const emptyResponseError = () => {
            const tools = live.transcript.filter((item) => item.kind === "tool")
            const last = tools.at(-1)
            const detail = last
              ? ` Last tool call "${last.title ?? last.id}"${last.status ? ` (${last.status})` : ""}: ${(last.text ?? "").slice(0, 300).trim() || "no output"}.`
              : live.transcript.length
                ? ` Transcript recorded ${live.transcript.length} event(s) but no agent message.`
                : ""
            const denied = deniedPermissions
              ? ` ${deniedPermissions} permission request(s) denied by policy "${policy}".`
              : ""
            return new Error(`ACP agent ended the turn without a response.${detail}${denied}`)
          }
          // Some agents end the turn silently after a denied tool call. Give them
          // one explicit chance to continue within the allowed policy before failing.
          const runExpectingAnswer = (message: string) =>
            Effect.gen(function* () {
              const deniedBefore = deniedPermissions
              const first = yield* run(message)
              if (first.interrupted) return
              if (live.text.trim()) return
              if (deniedPermissions > deniedBefore) {
                const deniedCount = deniedPermissions - deniedBefore
                const nudge = deniedToolsNudge(policy, mode)
                log.info("empty answer after denied tools; nudging", {
                  advisor,
                  policy,
                  mode,
                  deniedCount,
                })
                const nudged = yield* run(nudge)
                if (nudged.interrupted) return
              }
              if (!live.text.trim()) throw emptyResponseError()
            })
          yield* runExpectingAnswer(prompt)
          while (intervention?.isActive()) {
            log.info(`waiting advisor=${advisor} backend=acp session=${client.sessionID}`)
            const command = yield* Effect.promise(() => intervention.wait(ctx.abort))
            if (command.type === "abort") throw new Error("ACP consultation aborted")
            if (command.type !== "message") break
            intervention.setBusy(true)
            yield* runExpectingAnswer(command.message).pipe(
              Effect.ensuring(Effect.sync(() => intervention.setBusy(false))),
            )
          }
          log.info(`finished advisor=${advisor} backend=acp session=${client.sessionID} chars=${live.text.length}`)
          const commands = live.commands.slice(0, 24)
          const hint = commands.length
            ? `\n\n<${advisor}-commands>\n${commands.map((item) => `/${item.name}${item.description ? ` — ${item.description}` : ""}`).join("\n")}\nInvoke these by including "/name args" in a future ${advisor} consult prompt.\n</${advisor}-commands>`
            : ""
          return { title: `${advisor} consultation (ACP)`, output: live.text + hint, metadata: metadata() }
        }),
      ).pipe(
        Effect.tapCause((cause) =>
          Effect.sync(() => log.warn(`failed advisor=${advisor} backend=acp cause=${String(cause)}`)),
        ),
        Effect.orDie,
      ),
  }
}
