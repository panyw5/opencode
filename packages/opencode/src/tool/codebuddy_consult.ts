import path from "path"
import { randomUUID } from "node:crypto"
import { Effect, Fiber, Schema, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import * as Tool from "./tool"
import DESCRIPTION from "./codebuddy_consult.txt"
import { InstanceState } from "@/effect/instance-state"
import { assertExternalDirectoryEffect } from "./external-directory"
import { Config } from "@/config/config"
import { externalTurnFailure, pickModel, resolveExternalCli } from "./external-cli"
import { accountParameterDescription, withAccount } from "@/agent-backend/agent-profiles"
import { registerAdvisorIntervention } from "./advisor-intervention"
import { askConsult, ConsultModeSchema, frameConsult, type ConsultMode } from "./consult-permission"
import { attachExternalTranscript, type TranscriptItem } from "@/session/external"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "tool.codebuddy_consult" })

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TIMEOUT_MS = 30 * 60 * 1000
const MIN_TIMEOUT_MS = 30 * 1000
const METADATA_THROTTLE_MS = 120
const MAX_TRANSCRIPT_ITEMS = 80
const MAX_TRANSCRIPT_TEXT = 8_000

const ENFORCEMENT = "tools"
const READ_ONLY_TOOLS = "Read,Glob,Grep"

function codebuddyPermissions(mode: ConsultMode) {
  return mode === "workspace-write"
    ? { permissionMode: "acceptEdits", tools: `${READ_ONLY_TOOLS},Edit,Write` }
    : { permissionMode: "dontAsk", tools: READ_ONLY_TOOLS }
}

export const Parameters = Schema.Struct({
  permission_mode: ConsultModeSchema,
  prompt: Schema.String.annotate({
    description:
      "Self-contained consultation prompt for local CodeBuddy Code. Include goal, absolute paths, constraints, and the exact form of answer you need. CodeBuddy Code cannot see this conversation.",
  }),
  working_directory: Schema.optional(Schema.String).annotate({
    description:
      "Absolute directory CodeBuddy Code should run in. Defaults to the current project directory. Must stay inside an allowed workspace path.",
  }),
  model: Schema.optional(Schema.String).annotate({
    description: "Optional CodeBuddy Code model alias override (passed to `codebuddy --model`).",
  }),
  profile: Schema.optional(Schema.String).annotate({
    description: accountParameterDescription("codebuddy"),
  }),
  timeout_ms: Schema.optional(Schema.Number).annotate({
    description: `Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
  }),
})

export type CodebuddyConsultParams = Schema.Schema.Type<typeof Parameters>

export type CodebuddyExecBuildInput = {
  prompt: string
  workingDirectory: string
  mode?: ConsultMode
  model?: string
  sessionId?: string
}

export type CodebuddyTranscriptItem = {
  id: string
  kind: "message" | "user" | "tool_use" | "tool_result" | "status" | "error" | "thinking"
  title?: string
  text?: string
  status?: string
}

export type CodebuddyLiveState = {
  onTranscript?: (item: TranscriptItem) => void
  runSeq?: number
  sessionId?: string
  error?: string
  /** Accumulated plain-text stdout of the current `codebuddy -p` run. */
  output: string
  transcript: CodebuddyTranscriptItem[]
  preview?: string
}

export function createCodebuddyLiveState(sessionId?: string): CodebuddyLiveState {
  return { sessionId, output: "", transcript: [] }
}

function sharedArgs(input: { workingDirectory: string; mode?: ConsultMode; model?: string }): string[] {
  const { permissionMode, tools } = codebuddyPermissions(input.mode ?? "read-only")
  const args = [
    "-p",
    "--output-format",
    "text",
    "--permission-mode",
    permissionMode,
    "--strict-mcp-config",
    "--tools",
    tools,
  ]
  if (input.model?.trim()) args.push("--model", input.model.trim())
  return args
}

/** Build argv for a one-shot `codebuddy -p` execution. */
export function buildCodebuddyExecArgs(input: CodebuddyExecBuildInput): string[] {
  const args = sharedArgs(input)
  if (input.sessionId) args.push("--session-id", input.sessionId)
  // `--` keeps a prompt starting with "-" from being parsed as an option.
  return [...args, "--", frameConsult(input.prompt, input.mode ?? "read-only")]
}

/** Build argv to continue a CodeBuddy Code session for an intervention follow-up. */
export function buildCodebuddyResumeArgs(input: CodebuddyExecBuildInput & { sessionId: string }): string[] {
  return [...sharedArgs(input), "--resume", input.sessionId, "--", frameConsult(input.prompt, input.mode ?? "read-only")]
}

export function resolveTimeoutMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(value)))
}

export const CodebuddyConsultTool = Tool.define(
  "codebuddy_consult",
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner
    const configs = yield* Config.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: CodebuddyConsultParams, ctx: Tool.Context) => {
        let intervention: ReturnType<typeof registerAdvisorIntervention> | undefined
        return Effect.gen(function* () {
          const ins = yield* InstanceState.context
          const workingDirectory = resolveWorkingDirectory(params.working_directory, ins.directory)

          const agentConfig = (yield* configs.get()).external_agents?.codebuddy
          const runtime = withAccount("codebuddy", resolveExternalCli("codebuddy", agentConfig), params.profile)
          const bin = runtime.binary
          const model = pickModel(params.model, runtime.model)
          log.info("runtime resolved advisor=codebuddy binary=" + bin + " home=" + runtime.home)

          const mode = params.permission_mode ?? "read-only"
          const tools = codebuddyPermissions(mode).tools
          yield* askConsult(ctx, "codebuddy", workingDirectory, mode, ENFORCEMENT, {
            model,
            tools,
            prompt_preview: params.prompt.slice(0, 200),
          })

          yield* assertExternalDirectoryEffect(ctx, workingDirectory, { kind: "directory" })

          const prompt = params.prompt.trim()
          if (!prompt) {
            throw new Error("prompt must be a non-empty string")
          }

          const timeoutMs = resolveTimeoutMs(params.timeout_ms)
          const sessionId = randomUUID()
          const args = buildCodebuddyExecArgs({ prompt, workingDirectory, mode, model, sessionId })

          const live = createCodebuddyLiveState(sessionId)
          attachExternalTranscript(ctx, live)
          let lastMetaAt = 0

          const publishMetadata = (force = false) =>
            Effect.gen(function* () {
              const now = Date.now()
              if (!force && now - lastMetaAt < METADATA_THROTTLE_MS) return
              lastMetaAt = now
              yield* ctx.metadata({
                title: live.preview
                  ? `CodeBuddy Code: ${clip(live.preview, 80).replace(/\s+/g, " ")}`
                  : "Running CodeBuddy Code",
                metadata: {
                  bin,
                  config_home: runtime.home,
                  working_directory: workingDirectory,
                  model,
                  timeout_ms: timeoutMs,
                  tools,
                  permission_mode: mode,
                  enforcement: ENFORCEMENT,
                  prompt,
                  session_id: live.sessionId,
                  preview: live.preview,
                  transcript: live.transcript.slice(),
                  intervention: intervention?.snapshot(),
                },
              })
            })

          intervention = ctx.callID
            ? registerAdvisorIntervention({
                sessionID: ctx.sessionID,
                callID: ctx.callID,
                advisor: "codebuddy",
                onChange: () => void Effect.runPromise(publishMetadata(true)),
              })
            : undefined

          yield* publishMetadata(true)

          log.info("starting codebuddy consult", {
            bin,
            cwd: workingDirectory,
            model,
            timeoutMs,
            mode,
            enforcement: ENFORCEMENT,
            sessionId,
            argCount: args.length,
            promptLength: prompt.length,
          })

          const runProcess = (runArgs: string[]) =>
            Effect.scoped(
              Effect.gen(function* () {
                live.error = undefined
                live.output = ""
                live.runSeq = (live.runSeq ?? 0) + 1
                const messageID = `message:${live.runSeq}`
                const handle = yield* spawner.spawn(
                  ChildProcess.make(bin, runArgs, {
                    cwd: workingDirectory,
                    extendEnv: true,
                    env: runtime.env,
                    stdin: "ignore",
                  }),
                )
                upsertTranscript(live, {
                  id: messageID,
                  kind: "message",
                  title: "Assistant",
                  text: "",
                  status: "running",
                })

                let stderr = ""
                const stdoutFiber = yield* Effect.forkScoped(
                  Stream.runForEach(Stream.decodeText(handle.stdout), (chunk) =>
                    Effect.gen(function* () {
                      live.output += chunk
                      if (live.output.trim()) live.preview = live.output.trim()
                      upsertTranscript(live, {
                        id: messageID,
                        kind: "message",
                        title: "Assistant",
                        text: live.onTranscript ? live.output : clip(live.output, MAX_TRANSCRIPT_TEXT),
                        status: "running",
                      })
                      yield* publishMetadata()
                    }),
                  ),
                )
                const stderrFiber = yield* Effect.forkScoped(
                  Stream.runForEach(Stream.decodeText(handle.stderr), (chunk) =>
                    Effect.sync(() => {
                      stderr += chunk
                    }),
                  ),
                )

                const abort = Effect.callback<void>((resume) => {
                  if (ctx.abort.aborted) return resume(Effect.void)
                  const handler = () => resume(Effect.void)
                  ctx.abort.addEventListener("abort", handler, { once: true })
                  return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
                })

                const timeout = Effect.sleep(`${timeoutMs} millis`)

                const exit = yield* Effect.raceAll([
                  handle.exitCode.pipe(
                    Effect.map((code) => ({ kind: "exit" as const, code: Number(code) })),
                    Effect.orDie,
                  ),
                  abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null as number | null }))),
                  timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null as number | null }))),
                ])

                if (exit.kind === "abort" || exit.kind === "timeout") {
                  yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
                }

                yield* Fiber.join(stdoutFiber).pipe(
                  Effect.timeout("10 seconds"),
                  Effect.orElseSucceed(() => void 0),
                )
                yield* Fiber.join(stderrFiber).pipe(
                  Effect.timeout("10 seconds"),
                  Effect.orElseSucceed(() => void 0),
                )

                upsertTranscript(live, {
                  id: messageID,
                  kind: "message",
                  title: "Assistant",
                  text: live.onTranscript ? live.output : clip(live.output, MAX_TRANSCRIPT_TEXT),
                  status: exit.kind === "exit" && exit.code === 0 ? "completed" : "error",
                })
                yield* publishMetadata(true)

                log.info("codebuddy process finished", {
                  kind: exit.kind,
                  code: exit.code,
                  stdoutLength: live.output.length,
                  stderrLength: stderr.length,
                  stderrPreview: stripAnsi(stderr).trim().slice(0, 500),
                  sessionId: live.sessionId,
                })

                return { exit, stdout: live.output, stderr }
              }),
            ).pipe(Effect.orDie)

          let result = yield* runProcess(args)

          if (result.exit.kind === "abort") {
            upsertTranscript(live, {
              id: `aborted:${Date.now()}`,
              kind: "status",
              title: "Stopped",
              text: "CodeBuddy Code consultation was aborted",
            })
            yield* publishMetadata(true)
            throw new Error("CodeBuddy Code consultation was aborted")
          }
          if (result.exit.kind === "timeout") {
            throw new Error(`CodeBuddy Code consultation timed out after ${timeoutMs}ms`)
          }

          const exitCode = result.exit.code
          const transcript = live.transcript
          const body = result.stdout.trim()
          const failure = externalTurnFailure({
            advisor: "CodeBuddy Code",
            exitCode,
            completed: true,
            answer: body,
            stderr: result.stderr,
          })
          log.info("turn validated advisor=codebuddy success=" + !failure + " exit=" + exitCode)
          if (failure) throw new Error(failure)
          let answer = body

          const started = intervention?.isActive() ?? false
          const activeIntervention = intervention
          while (started && activeIntervention?.isActive()) {
            const command = yield* Effect.promise(() => activeIntervention.wait(ctx.abort))
            if (command.type === "abort") throw new Error("CodeBuddy Code consultation was aborted")
            if (command.type !== "message") break
            upsertTranscript(live, {
              id: `intervention-user:${Date.now()}`,
              kind: "user",
              title: "User",
              text: command.message,
              status: "completed",
            })
            activeIntervention.setBusy(true)
            try {
              result = yield* runProcess(
                buildCodebuddyResumeArgs({
                  sessionId,
                  workingDirectory,
                  prompt: command.message,
                  mode,
                  model,
                }),
              )
            } finally {
              activeIntervention.setBusy(false)
              yield* publishMetadata(true)
            }
            if (result.exit.kind === "abort") throw new Error("CodeBuddy Code consultation was aborted")
            if (result.exit.kind === "timeout") throw new Error(`CodeBuddy Code consultation timed out after ${timeoutMs}ms`)
            const nextBody = result.stdout.trim()
            const nextError = externalTurnFailure({
              advisor: "CodeBuddy Code",
              exitCode: result.exit.code,
              completed: true,
              answer: nextBody,
              stderr: result.stderr,
            })
            log.info("followup validated advisor=codebuddy success=" + !nextError + " exit=" + result.exit.code)
            if (nextError) {
              upsertTranscript(live, {
                id: `intervention-error:${Date.now()}`,
                kind: "error",
                title: "Error",
                text: nextError,
                status: "error",
              })
              yield* publishMetadata(true)
              continue
            }
            answer = nextBody
            yield* publishMetadata(true)
          }

          intervention?.close()
          const header = [
            "<codebuddy_consult>",
            `tools: ${tools}`,
            `permission_mode: ${mode}`,
            `enforcement: ${ENFORCEMENT}`,
            `working_directory: ${workingDirectory}`,
            `session_id: ${sessionId}`,
            model ? `model: ${model}` : undefined,
            "</codebuddy_consult>",
          ]
            .filter(Boolean)
            .join("\n")
          return {
            title: "CodeBuddy Code execution",
            output: `${header}\n\n${answer}`,
            metadata: {
              tools,
              permission_mode: mode,
              enforcement: ENFORCEMENT,
              working_directory: workingDirectory,
              prompt,
              session_id: sessionId,
              config_home: runtime.home,
              model,
              exit_code: result.exit.code,
              preview: answer,
              transcript,
            },
          }
        }).pipe(Effect.ensuring(Effect.sync(() => intervention?.close())))
      },
    }
  }),
)

function upsertTranscript(state: CodebuddyLiveState, item: CodebuddyTranscriptItem) {
  state.onTranscript?.({ ...item, id: `${state.runSeq ?? 0}:${item.id}` })
  item = { ...item, text: item.text === undefined ? undefined : clip(item.text, MAX_TRANSCRIPT_TEXT) }
  const index = state.transcript.findIndex((entry) => entry.id === item.id)
  if (index >= 0) state.transcript[index] = { ...state.transcript[index], ...item }
  else {
    state.transcript.push(item)
    if (state.transcript.length > MAX_TRANSCRIPT_ITEMS)
      state.transcript.splice(0, state.transcript.length - MAX_TRANSCRIPT_ITEMS)
  }
}

function resolveWorkingDirectory(input: string | undefined, projectDirectory: string): string {
  if (!input?.trim()) return projectDirectory
  return path.isAbsolute(input) ? path.normalize(input) : path.resolve(projectDirectory, input)
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "")
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}...`
}
