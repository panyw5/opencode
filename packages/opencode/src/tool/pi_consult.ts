import path from "node:path"
import { homedir } from "node:os"
import { Effect, Schema } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { Config } from "@/config/config"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { PiRpcClient, object } from "@/pi/rpc"
import { PiTranscript } from "@/pi/transcript"
import { attachExternalTranscript } from "@/session/external"
import { which } from "@/util/which"
import { registerAdvisorIntervention } from "./advisor-intervention"
import { askConsult, ConsultModeSchema, frameConsult, type ConsultMode } from "./consult-permission"
import { pickModel, resolveAdvisorConfig } from "./external-cli"
import { accountParameterDescription, withAccount } from "@/agent-backend/agent-profiles"
import { assertExternalDirectoryEffect } from "./external-directory"
import * as Tool from "./tool"
import DESCRIPTION from "./pi_consult.txt"

const log = Log.create({ service: "tool.pi_consult" })

export const Parameters = Schema.Struct({
  permission_mode: ConsultModeSchema,
  prompt: Schema.String.annotate({
    description: "Self-contained request for the local Pi advisor, including paths and constraints.",
  }),
  working_directory: Schema.optional(Schema.String).annotate({
    description: "Working directory; defaults to the current project. Must be an allowed workspace path.",
  }),
  model: Schema.optional(Schema.String).annotate({
    description: "Optional Pi model selector, e.g. provider/model-id.",
  }),
  profile: Schema.optional(Schema.String).annotate({
    description: accountParameterDescription("pi"),
  }),
  timeout_ms: Schema.optional(Schema.Number).annotate({
    description: "Per-turn timeout in milliseconds, default 600000, maximum 1800000.",
  }),
})

function piTools(mode: ConsultMode) {
  return mode === "workspace-write" ? "read,grep,find,ls,edit,write" : "read,grep,find,ls"
}

export function buildPiArgs(model?: string, mode: ConsultMode = "read-only") {
  const args = [
    "--no-session",
    "--no-approve",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--tools",
    piTools(mode),
  ]
  if (model?.trim()) args.push("--model", model.trim())
  return args
}

export const PiConsultTool = Tool.define(
  "pi_consult",
  Effect.gen(function* () {
    const configs = yield* Config.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: typeof Parameters.Type, ctx: Tool.Context) =>
        Effect.scoped(
          Effect.gen(function* () {
            const instance = yield* InstanceState.context
            const bridge = yield* EffectBridge.make()
            const config = resolveAdvisorConfig("pi", yield* configs.get())
            if (config?.enabled === false) throw new Error("Pi integration is disabled")
            const model = pickModel(params.model, config?.model)
            const prompt = params.prompt.trim()
            if (!prompt) throw new Error("prompt must be a non-empty string")
            const cwd = params.working_directory?.trim()
              ? path.resolve(instance.directory, params.working_directory.trim())
              : instance.directory
            const mode = params.permission_mode ?? "read-only"
            const enforcement = "tools"
            log.info("authorizing Pi consultation", {
              session: ctx.sessionID,
              cwd,
              mode,
              enforcement,
              tools: piTools(mode),
            })
            yield* askConsult(ctx, "pi", cwd, mode, enforcement, { model, prompt_preview: prompt.slice(0, 200) })
            yield* assertExternalDirectoryEffect(ctx, cwd, { kind: "directory" })
            const expand = (value: string) => (value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value)
            const executable = config?.binaryPath?.trim() || process.env.OPENCODE_PI_BIN?.trim() || which("pi")
            const binary = executable ? expand(executable) : undefined
            if (!binary)
              throw new Error(
                "Pi CLI not found. Install Pi or set its executable path in Settings > External agents > Pi.",
              )
            const timeout = Number.isFinite(params.timeout_ms)
              ? Math.min(1800000, Math.max(1000, Math.floor(params.timeout_ms!)))
              : 600000
            const host = path.resolve(
              expand(config?.configHome?.trim() || process.env.PI_CODING_AGENT_DIR?.trim() || path.join(homedir(), ".pi/agent")),
            )
            const account = withAccount("pi", { home: host, env: {} }, params.profile)
            log.info("account resolved advisor=pi", { profile: account.profile.id, isolated: account.isolated, home: account.home })
            const client = new PiRpcClient({
              binary,
              cwd,
              args: buildPiArgs(model, mode),
              env: account.env,
            })
            yield* Effect.addFinalizer(() => Effect.promise(() => client.stop()))
            const live = new PiTranscript()
            attachExternalTranscript(ctx, live)
            let sessionID: string | undefined
            let actualModel = model ?? "default"
            let lastPublish = 0
            let publishing = Promise.resolve()
            let publicationError: unknown
            let closed = false
            let publishTimer: ReturnType<typeof setTimeout> | undefined
            const metadata = () => ({
              bin: binary,
              working_directory: cwd,
              model: actualModel,
              session_id: sessionID,
              timeout_ms: timeout,
              permission_mode: mode,
              enforcement,
              tools: piTools(mode),
              safe_mode: true,
              preview: live.text.slice(-8000),
              transcript: live.transcript.slice(),
              intervention: intervention?.snapshot(),
            })
            const publish = () => ctx.metadata({ title: `Consulting Pi (${mode})`, metadata: metadata() })
            const queuePublish = (force = false) => {
              if (closed) return
              if (!force && Date.now() - lastPublish < 120) {
                publishTimer ??= setTimeout(() => {
                  publishTimer = undefined
                  queuePublish(true)
                }, 120)
                return
              }
              clearTimeout(publishTimer)
              publishTimer = undefined
              lastPublish = Date.now()
              publishing = publishing
                .then(() => bridge.promise(publish()))
                .catch((error) => {
                  publicationError = error
                  log.warn(`publish failed session=${ctx.sessionID} error=${String(error)}`)
                })
            }
            const intervention = ctx.callID
              ? registerAdvisorIntervention({
                  sessionID: ctx.sessionID,
                  callID: ctx.callID,
                  advisor: "pi",
                  onChange: () => queuePublish(true),
                })
              : undefined
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed = true
                clearTimeout(publishTimer)
                intervention?.close()
              }),
            )
            const unlisten = client.onEvent((event) => {
              live.apply(event)
              queuePublish()
            })
            yield* Effect.addFinalizer(() => Effect.sync(unlisten))
            log.info(`start session=${ctx.sessionID} binary=${binary} cwd=${cwd} timeout=${timeout}`)
            const state = yield* Effect.promise(() => client.start(ctx.abort))
            const data = object(state.data)
            if (typeof data?.sessionId === "string") sessionID = data.sessionId
            const selected = object(data?.model)
            if (typeof selected?.provider === "string" && typeof selected.id === "string") {
              actualModel = `${selected.provider}/${selected.id}`
            }
            yield* publish()
            const run = (message: string) =>
              Effect.gen(function* () {
                live.beginTurn()
                log.info(`prompt session=${ctx.sessionID} piSession=${sessionID} chars=${message.length}`)
                yield* Effect.promise(() =>
                  client.prompt(frameConsult(message, mode), { signal: ctx.abort, timeoutMs: timeout }),
                )
                yield* Effect.promise(() => publishing)
                if (publicationError) throw publicationError
                if (!live.text.trim()) throw new Error("Pi returned an empty response")
                yield* publish()
                log.info(`turn completed session=${ctx.sessionID} chars=${live.text.length}`)
              })
            yield* run(prompt)
            while (intervention?.isActive()) {
              log.info(`waiting for intervention session=${ctx.sessionID}`)
              const command = yield* Effect.promise(() => intervention.wait(ctx.abort))
              if (command.type === "abort") throw new Error("Pi consultation was aborted")
              if (command.type !== "message") break
              intervention.setBusy(true)
              yield* run(command.message).pipe(Effect.ensuring(Effect.sync(() => intervention.setBusy(false))))
            }
            yield* Effect.promise(() => publishing)
            closed = true
            intervention?.close()
            log.info(`finished session=${ctx.sessionID} piSession=${sessionID}`)
            return {
              title: `Pi consultation (${mode})`,
              output: `<pi_consult>\nmodel: ${actualModel}\nsession_id: ${sessionID ?? "unknown"}\npermission_mode: ${mode}\n</pi_consult>\n\n${live.text}`,
              metadata: metadata(),
            }
          }),
        ).pipe(
          Effect.tapCause((cause) =>
            Effect.sync(() => log.warn(`failed session=${ctx.sessionID} cause=${String(cause)}`)),
          ),
          Effect.orDie,
        ),
    }
  }),
)
