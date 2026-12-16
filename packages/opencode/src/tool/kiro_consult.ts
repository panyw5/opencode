import path from "node:path"
import { Effect, Schema, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import * as Log from "@opencode-ai/core/util/log"
import { Config } from "@/config/config"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { attachExternalTranscript, type TranscriptItem } from "@/session/external"
import { registerAdvisorIntervention } from "./advisor-intervention"
import { askConsult, ConsultModeSchema, frameConsult, type ConsultMode } from "./consult-permission"
import { externalTurnFailure, pickModel, resolveExternalCli } from "./external-cli"
import { assertExternalDirectoryEffect } from "./external-directory"
import DESCRIPTION from "./kiro_consult.txt"
import * as Tool from "./tool"

const log = Log.create({ service: "tool.kiro_consult" })
const DEFAULT_TIMEOUT_MS = 600_000
const MAX_TIMEOUT_MS = 1_800_000
const MAX_TEXT = 256_000
const MAX_LINE = 1_000_000
const MAX_PREVIEW = 8_000
const TRUNCATION = "\n\n[Kiro output truncated]"

export const Parameters = Schema.Struct({
  permission_mode: ConsultModeSchema,
  prompt: Schema.String.annotate({ description: "Self-contained prompt for the local Kiro CLI." }),
  working_directory: Schema.optional(Schema.String).annotate({
    description: "Directory Kiro should run in. Defaults to the current project directory.",
  }),
  model: Schema.optional(Schema.String).annotate({ description: "Optional Kiro model override (passed to --model)." }),
  timeout_ms: Schema.optional(Schema.Number).annotate({
    description: `Timeout per turn in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}). For ACP this is the maximum time without activity, not a total turn limit.`,
  }),
})

function kiroTrustedTools(mode: ConsultMode) {
  return mode === "workspace-write" ? "fs_write" : ""
}

export function buildKiroArgs(input: { prompt: string; model?: string; sessionId?: string; mode?: ConsultMode }) {
  const mode = input.mode ?? "read-only"
  const args = ["chat", "--v3", "--no-interactive", "--output-format", "stream-json"]
  args.push(`--trust-tools=${kiroTrustedTools(mode)}`)
  if (input.model) args.push("--model", input.model)
  if (input.sessionId) args.push("--resume-id", input.sessionId)
  return [...args, "--", frameConsult(input.prompt, mode)]
}

export type KiroRun = {
  sessionId?: string
  answer: string
  truncated: boolean
  completed: boolean
  error?: string
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function applyKiroEvent(run: KiroRun, line: string): boolean {
  if (line.length > MAX_LINE) return false
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    return false
  }
  if (!isObject(event) || !isObject(event.data) || run.error) return false
  const data = event.data

  switch (event.type) {
    case "runError": {
      const stage = typeof data.stage === "string" ? ` (${data.stage.slice(0, 128)})` : ""
      const message = typeof data.message === "string" ? data.message.slice(0, 2_000) : "Kiro reported a run error"
      run.completed = false
      run.error = `${message}${stage}`
      return true
    }
    case "runStarted":
    case "runFinished": {
      if (run.completed) return false
      if (typeof data.sessionId === "string" && data.sessionId.trim() && data.sessionId.length <= 256) {
        if (run.sessionId && run.sessionId !== data.sessionId) {
          run.error = "Kiro reported a different session ID during the turn"
          return true
        }
        run.sessionId = data.sessionId
      }
      if (event.type === "runStarted") return true
      if (typeof data.stopReason === "string" && data.stopReason !== "end_turn") {
        run.error = `Kiro turn stopped: ${data.stopReason.slice(0, 128)}`
        return true
      }
      run.completed = true
      // A complete final snapshot replaces streamed chunks; a truncated one may be shorter than the chunks.
      if (
        typeof data.finalText === "string" &&
        data.finalText.trim() &&
        (data.finalTextTruncated !== true || data.finalText.length > run.answer.length)
      ) {
        run.answer = data.finalText.slice(0, MAX_TEXT)
        run.truncated = data.finalTextTruncated === true || data.finalText.length > MAX_TEXT
      }
      return true
    }
    case "sessionUpdate": {
      if (run.completed || (run.sessionId && data.sessionId !== undefined && data.sessionId !== run.sessionId))
        return false
      const update = data.update
      if (!isObject(update) || update.sessionUpdate !== "agent_message_chunk") return false
      const content = update.content
      if (!isObject(content) || content.type !== "text" || typeof content.text !== "string") return false
      const remaining = MAX_TEXT - run.answer.length
      run.answer += content.text.slice(0, remaining)
      run.truncated ||= content.text.length > remaining
      return true
    }
    default:
      return false
  }
}

// Keep only an incomplete line; drop oversized records through their next newline.
export function kiroEventReader(run: KiroRun) {
  let pending = ""
  let discarding = false
  return {
    push(chunk: string) {
      let changed = false
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf("\n", start)
        const end = newline < 0 ? chunk.length : newline
        if (!discarding && pending.length + end - start <= MAX_LINE) pending += chunk.slice(start, end)
        else {
          discarding = true
          pending = ""
        }
        if (newline < 0) break
        if (!discarding) changed = applyKiroEvent(run, pending) || changed
        pending = ""
        discarding = false
        start = newline + 1
      }
      return changed
    },
    finish() {
      if (!discarding && pending) applyKiroEvent(run, pending)
    },
  }
}

export const KiroConsultTool = Tool.define(
  "kiro_consult",
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner
    const configs = yield* Config.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const prompt = params.prompt.trim()
          if (!prompt) throw new Error("prompt must be a non-empty string")
          const directory = yield* InstanceState.directory
          const cwd = path.resolve(directory, params.working_directory?.trim() || ".")
          const runtime = resolveExternalCli("kiro", (yield* configs.get()).external_agents?.kiro)
          const model = pickModel(params.model, runtime.model)
          const timeout =
            params.timeout_ms !== undefined && Number.isFinite(params.timeout_ms)
              ? Math.min(MAX_TIMEOUT_MS, Math.max(30_000, Math.floor(params.timeout_ms)))
              : DEFAULT_TIMEOUT_MS

          const mode = params.permission_mode ?? "read-only"
          // Kiro's trust list grants tools in addition to its existing policy and is not path-scoped.
          const enforcement = "prompt"
          const trustedTools = kiroTrustedTools(mode)
          log.info("authorizing Kiro consultation", {
            cwd,
            binary: runtime.binary,
            model,
            timeout,
            mode,
            enforcement,
            trustedTools,
          })
          yield* askConsult(ctx, "kiro", cwd, mode, enforcement, {
            model,
            prompt_preview: prompt.slice(0, 200),
            trusted_tools: trustedTools,
          })
          yield* assertExternalDirectoryEffect(ctx, cwd, { kind: "directory" })

          const bridge = yield* EffectBridge.make()
          const live: { onTranscript?: (item: TranscriptItem) => void } = {}
          attachExternalTranscript(ctx, live)
          const transcript: TranscriptItem[] = []
          let intervention: ReturnType<typeof registerAdvisorIntervention> | undefined
          let run: KiroRun = { answer: "", truncated: false, completed: false }
          let turn = 0
          let lastPublish = 0
          const metadata = () => ({
            mode: "kiro",
            permission_mode: mode,
            enforcement,
            trusted_tools: trustedTools,
            working_directory: cwd,
            model,
            timeout_ms: timeout,
            session_id: run.sessionId,
            preview: run.answer.slice(0, MAX_PREVIEW),
            transcript: transcript.slice(),
            intervention: intervention?.snapshot(),
          })
          const publish = () => ctx.metadata({ title: `Kiro consultation (${mode})`, metadata: metadata() })
          const record = (item: TranscriptItem) => {
            live.onTranscript?.(item)
            const clipped = { ...item, text: item.text?.slice(0, MAX_PREVIEW) }
            const index = transcript.findIndex((entry) => entry.id === item.id)
            if (index >= 0) transcript[index] = clipped
            else transcript.push(clipped)
            if (transcript.length > 80) transcript.shift()
          }
          const publishTurn = (status: "running" | "completed" | "error") => {
            if (run.answer.trim())
              record({
                id: `kiro:${turn}:reply`,
                kind: "message",
                text: run.answer + (run.truncated ? TRUNCATION : ""),
                status,
              })
            return publish()
          }

          if (ctx.callID) {
            intervention = registerAdvisorIntervention({
              advisor: "kiro",
              sessionID: ctx.sessionID,
              callID: ctx.callID,
              onChange: () => {
                void bridge.promise(publish()).catch((cause) => {
                  log.warn("could not publish Kiro intervention metadata", { cause: String(cause) })
                })
              },
            })
            yield* Effect.addFinalizer(() => Effect.sync(() => intervention?.close()))
          }

          const runTurn = (message: string, sessionId?: string) =>
            Effect.scoped(
              Effect.gen(function* () {
                turn++
                run = { sessionId, answer: "", truncated: false, completed: false }
                if (sessionId) record({ id: `kiro:${turn}:user`, kind: "user", text: message, status: "completed" })
                if (ctx.abort.aborted) throw new Error("Kiro consultation was aborted")
                yield* publish()
                log.info("starting Kiro turn", { turn, cwd, sessionId })
                const handle = yield* spawner.spawn(
                  ChildProcess.make(runtime.binary, buildKiroArgs({ prompt: message, model, sessionId, mode }), {
                    cwd,
                    extendEnv: true,
                    env: runtime.env,
                    stdin: "ignore",
                  }),
                )
                const reader = kiroEventReader(run)
                let stderr = ""
                const drain = Effect.all(
                  [
                    handle.exitCode,
                    Stream.runForEach(Stream.decodeText(handle.stdout), (chunk) => {
                      if (!reader.push(chunk) || Date.now() - lastPublish < 120) return Effect.void
                      lastPublish = Date.now()
                      return publishTurn("running")
                    }),
                    Stream.runForEach(Stream.decodeText(handle.stderr), (chunk) =>
                      Effect.sync(() => {
                        stderr += chunk.slice(0, 2_000 - stderr.length)
                      }),
                    ),
                  ],
                  { concurrency: "unbounded" },
                )
                const abort = Effect.callback<"abort">((resume) => {
                  const handler = () => resume(Effect.succeed("abort"))
                  if (ctx.abort.aborted) return handler()
                  ctx.abort.addEventListener("abort", handler, { once: true })
                  return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
                })
                const stop = Effect.raceFirst(
                  abort,
                  Effect.sleep(`${timeout} millis`).pipe(Effect.as("timeout" as const)),
                )
                const exit = yield* Effect.raceFirst(drain, stop)
                if (exit === "abort" || exit === "timeout") {
                  log.info("stopping Kiro turn", { turn, reason: exit })
                  yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.ignore)
                  yield* publishTurn("error")
                  throw new Error(
                    exit === "abort"
                      ? "Kiro consultation was aborted"
                      : `Kiro consultation timed out after ${timeout}ms`,
                  )
                }

                reader.finish()
                const exitCode = Number(exit[0])
                const failure = externalTurnFailure({ advisor: "Kiro", exitCode, ...run, stderr })
                log.info("Kiro turn finished", {
                  turn,
                  exitCode,
                  sessionId: run.sessionId,
                  completed: run.completed,
                  failed: !!failure,
                })
                yield* publishTurn(failure ? "error" : "completed")
                if (failure) throw new Error(failure)
                return { answer: run.answer.trim() + (run.truncated ? TRUNCATION : ""), exitCode }
              }),
            )

          let result = yield* runTurn(prompt)
          while (intervention?.isActive()) {
            const command = yield* Effect.promise(() => intervention.wait(ctx.abort))
            if (command.type === "abort") throw new Error("Kiro consultation was aborted")
            if (command.type !== "message") break
            if (!run.sessionId) throw new Error("Kiro did not report a session ID for intervention")
            intervention.setBusy(true)
            result = yield* runTurn(command.message, run.sessionId).pipe(
              Effect.ensuring(Effect.sync(() => intervention.setBusy(false))),
            )
          }
          return {
            title: `Kiro consultation (${mode})`,
            output: result.answer,
            metadata: { ...metadata(), exit_code: result.exitCode },
          }
        }).pipe(
          Effect.scoped,
          Effect.tapCause((cause) => Effect.sync(() => log.warn("Kiro consultation failed", { cause: String(cause) }))),
          Effect.orDie,
        ),
    }
  }),
)
