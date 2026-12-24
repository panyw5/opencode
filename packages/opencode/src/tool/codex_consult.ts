import path from "path"
import { Effect, Fiber, Schema, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import * as Tool from "./tool"
import DESCRIPTION from "./codex_consult.txt"
import { InstanceState } from "@/effect/instance-state"
import { assertExternalDirectoryEffect } from "./external-directory"
import { Config } from "@/config/config"
import { externalTurnFailure, pickModel, resolveExternalCli } from "./external-cli"
import { resolveAgentProfileRuntime } from "@/agent-backend/agent-profiles"
import { registerAdvisorIntervention } from "./advisor-intervention"
import { askConsult, ConsultModeSchema, frameConsult, type ConsultMode } from "./consult-permission"
import { attachExternalTranscript, type TranscriptItem } from "@/session/external"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "tool.codex_consult" })

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TIMEOUT_MS = 30 * 60 * 1000
const MIN_TIMEOUT_MS = 30 * 1000
const METADATA_THROTTLE_MS = 120
const MAX_TRANSCRIPT_ITEMS = 80
const MAX_TRANSCRIPT_TEXT = 8_000

export const Parameters = Schema.Struct({
  permission_mode: ConsultModeSchema,
  prompt: Schema.String.annotate({
    description:
      "Self-contained consultation prompt for Codex. Include goal, absolute paths, constraints, and the exact form of answer you need. Codex cannot see this conversation.",
  }),
  working_directory: Schema.optional(Schema.String).annotate({
    description:
      "Absolute directory Codex should run in. Defaults to the current project directory. Must stay inside an allowed workspace path.",
  }),
  model: Schema.optional(Schema.String).annotate({
    description: "Optional Codex model override (passed to `codex exec -m`).",
  }),
  profile: Schema.optional(Schema.String).annotate({
    description:
      "Optional Codex account profile ID or display name configured in Settings > External agents. Defaults to the configured default profile.",
  }),
  timeout_ms: Schema.optional(Schema.Number).annotate({
    description: `Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
  }),
})

export type CodexConsultParams = Schema.Schema.Type<typeof Parameters>

export type CodexExecBuildInput = {
  prompt: string
  workingDirectory: string
  model?: string
  mode?: ConsultMode
}

function buildCodexArgs(input: CodexExecBuildInput & { threadId?: string }): string[] {
  const mode = input.mode ?? "read-only"
  const args = [
    "exec",
    "--sandbox",
    mode,
    "--skip-git-repo-check",
    "-C",
    input.workingDirectory,
    // Do not request elevated execution from the headless CLI.
    "-c",
    'approval_policy="never"',
  ]
  if (mode === "workspace-write") {
    args.push(
      "-c",
      "sandbox_workspace_write.writable_roots=[]",
      "-c",
      "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      "-c",
      "sandbox_workspace_write.exclude_slash_tmp=true",
      "-c",
      "sandbox_workspace_write.network_access=false",
    )
  }
  // The sandbox option belongs to the parent exec command.
  if (input.threadId) args.push("resume")
  args.push("--json")
  if (input.model?.trim()) args.push("-m", input.model.trim())
  if (input.threadId) args.push(input.threadId)
  args.push(frameConsult(input.prompt, mode))
  return args
}

export function buildCodexResumeArgs(input: CodexExecBuildInput & { threadId: string }): string[] {
  return buildCodexArgs(input)
}

export type CodexTranscriptItem = {
  id: string
  kind:
    | "message"
    | "user"
    | "command"
    | "reasoning"
    | "file_change"
    | "web_search"
    | "todo"
    | "error"
    | "status"
    | "mcp"
  title?: string
  text?: string
  status?: string
}

export type CodexLiveState = {
  completed?: boolean
  onTranscript?: (item: TranscriptItem) => void
  threadId?: string
  usage?: {
    input_tokens: number
    cached_input_tokens: number
    output_tokens: number
    reasoning_output_tokens: number
  }
  error?: string
  agentMessages: string[]
  transcript: CodexTranscriptItem[]
  preview?: string
  /**
   * Monotonic counter for each process run. `codex exec resume --json` restarts
   * item ids at item_0 for every turn, so without a run prefix a follow-up
   * turn's items would overwrite (not append) the first turn's transcript rows.
   */
  runSeq?: number
}

export function buildCodexExecArgs(input: CodexExecBuildInput): string[] {
  return buildCodexArgs(input)
}

export type CodexJsonlParseResult = {
  completed?: boolean
  finalResponse: string
  threadId?: string
  usage?: CodexLiveState["usage"]
  error?: string
  agentMessages: string[]
  transcript: CodexTranscriptItem[]
  preview?: string
}

export function createCodexLiveState(): CodexLiveState {
  return { agentMessages: [], transcript: [] }
}

/** Namespace transcript ids per process run so resume turns never clobber prior rows. */
export function codexSeqId(state: Pick<CodexLiveState, "runSeq">, id: string): string {
  return state.runSeq ? `${state.runSeq}:${id}` : id
}

/** Apply one `codex exec --json` JSONL event into live state (for streaming + final parse). */
export function applyCodexJsonlLine(state: CodexLiveState, rawLine: string): boolean {
  const line = rawLine.trim()
  if (!line) return false
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    return false
  }
  if (!event || typeof event !== "object") return false
  const e = event as Record<string, unknown>
  const type = typeof e.type === "string" ? e.type : ""
  let changed = false

  if (type === "thread.started" && typeof e.thread_id === "string") {
    if (state.threadId !== e.thread_id) {
      state.threadId = e.thread_id
      upsertTranscript(state, {
        id: codexSeqId(state, `thread:${e.thread_id}`),
        kind: "status",
        title: "Thread started",
        text: e.thread_id,
      })
      changed = true
    }
    return changed
  }

  if (type === "turn.started") {
    state.error = undefined
    state.completed = false
    upsertTranscript(state, {
      id: codexSeqId(state, `turn-start:${state.transcript.length}`),
      kind: "status",
      title: "Turn started",
    })
    return true
  }

  if (type === "turn.completed") {
    state.completed = true
    state.error = undefined
    if (e.usage && typeof e.usage === "object") {
      const u = e.usage as Record<string, unknown>
      state.usage = {
        input_tokens: num(u.input_tokens),
        cached_input_tokens: num(u.cached_input_tokens),
        output_tokens: num(u.output_tokens),
        reasoning_output_tokens: num(u.reasoning_output_tokens),
      }
    }
    const text = completedTurnText(e)
    if (text && !state.agentMessages.includes(text)) {
      state.agentMessages.push(text)
      state.preview = text
      upsertTranscript(state, {
        id: codexSeqId(state, `turn-message:${state.transcript.length}`),
        kind: "message",
        title: "Assistant",
        text: state.onTranscript ? text : clip(text, MAX_TRANSCRIPT_TEXT),
        status: "completed",
      })
    }
    upsertTranscript(state, {
      id: codexSeqId(state, `turn-complete:${state.transcript.length}`),
      kind: "status",
      title: "Turn completed",
      text: state.usage ? `in=${state.usage.input_tokens} out=${state.usage.output_tokens}` : undefined,
    })
    return true
  }

  if (type === "turn.failed") {
    state.completed = false
    const err = e.error
    if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
      state.error = (err as { message: string }).message
    } else if (typeof err === "string") {
      state.error = err
    } else {
      state.error = "Codex turn failed"
    }
    upsertTranscript(state, {
      id: codexSeqId(state, `turn-failed:${state.transcript.length}`),
      kind: "error",
      title: "Turn failed",
      text: state.error,
    })
    return true
  }

  if (type === "error") {
    state.error = typeof e.message === "string" ? e.message : "Codex stream error"
    upsertTranscript(state, {
      id: codexSeqId(state, "error:" + state.transcript.length),
      kind: "error",
      title: "Error",
      text: state.error,
    })
    return true
  }

  if (type === "item.completed" || type === "item.updated" || type === "item.started") {
    const item = e.item
    if (!item || typeof item !== "object") return false
    const it = item as Record<string, unknown>
    const id = typeof it.id === "string" && it.id ? codexSeqId(state, it.id) : `item:${state.transcript.length}`
    const itemType = typeof it.type === "string" ? it.type : ""

    if (itemType === "agent_message" && typeof it.text === "string" && it.text.trim()) {
      if (!state.agentMessages.includes(it.text)) state.agentMessages.push(it.text)
      state.preview = it.text
      upsertTranscript(state, {
        id,
        kind: "message",
        title: "Assistant",
        text: state.onTranscript ? it.text : clip(it.text, MAX_TRANSCRIPT_TEXT),
        status: type === "item.started" ? "running" : "completed",
      })
      return true
    }

    if (itemType === "reasoning" && typeof it.text === "string" && it.text.trim()) {
      upsertTranscript(state, {
        id,
        kind: "reasoning",
        title: "Reasoning",
        text: state.onTranscript ? it.text : clip(it.text, MAX_TRANSCRIPT_TEXT),
        status: type === "item.started" ? "running" : "completed",
      })
      return true
    }

    if (itemType === "command_execution") {
      const command = typeof it.command === "string" ? it.command : "command"
      const output = typeof it.aggregated_output === "string" ? it.aggregated_output : ""
      const status = typeof it.status === "string" ? it.status : type === "item.started" ? "running" : "completed"
      upsertTranscript(state, {
        id,
        kind: "command",
        title: command,
        text: state.onTranscript ? output : clip(output, MAX_TRANSCRIPT_TEXT),
        status,
      })
      return true
    }

    if (itemType === "file_change") {
      const status = typeof it.status === "string" ? it.status : "completed"
      const changes = Array.isArray(it.changes) ? it.changes : []
      const summary = changes
        .map((change) => {
          if (!change || typeof change !== "object") return ""
          const c = change as Record<string, unknown>
          return `${String(c.kind ?? "update")} ${String(c.path ?? "")}`.trim()
        })
        .filter(Boolean)
        .join("\n")
      upsertTranscript(state, {
        id,
        kind: "file_change",
        title: "File changes",
        text: state.onTranscript ? summary || status : clip(summary || status, MAX_TRANSCRIPT_TEXT),
        status,
      })
      return true
    }

    if (itemType === "web_search") {
      const query = typeof it.query === "string" ? it.query : "web search"
      upsertTranscript(state, {
        id,
        kind: "web_search",
        title: "Web search",
        text: query,
        status: type === "item.started" ? "running" : "completed",
      })
      return true
    }

    if (itemType === "todo_list") {
      const items = Array.isArray(it.items) ? it.items : []
      const text = items
        .map((entry) => {
          if (!entry || typeof entry !== "object") return ""
          const t = entry as Record<string, unknown>
          const done = t.completed === true ? "[x]" : "[ ]"
          return `${done} ${String(t.text ?? "")}`.trim()
        })
        .filter(Boolean)
        .join("\n")
      upsertTranscript(state, {
        id,
        kind: "todo",
        title: "Todo",
        text: state.onTranscript ? text : clip(text, MAX_TRANSCRIPT_TEXT),
      })
      return true
    }

    if (itemType === "mcp_tool_call") {
      const server = typeof it.server === "string" ? it.server : "mcp"
      const tool = typeof it.tool === "string" ? it.tool : "tool"
      const status = typeof it.status === "string" ? it.status : type === "item.started" ? "running" : "completed"
      const err =
        it.error && typeof it.error === "object" && typeof (it.error as { message?: unknown }).message === "string"
          ? (it.error as { message: string }).message
          : undefined
      upsertTranscript(state, {
        id,
        kind: "mcp",
        title: `${server}/${tool}`,
        text: err,
        status,
      })
      return true
    }

    if (itemType === "error" && typeof it.message === "string" && it.message.trim()) {
      state.error = it.message
      upsertTranscript(state, {
        id,
        kind: "error",
        title: "Error",
        text: it.message,
      })
      return true
    }
  }

  return changed
}

/** Parse full `codex exec --json` JSONL stdout. */
export function parseCodexJsonl(stdout: string): CodexJsonlParseResult {
  const state = createCodexLiveState()
  for (const raw of stdout.split(/\r?\n/)) {
    applyCodexJsonlLine(state, raw)
  }
  const finalResponse = state.agentMessages.at(-1)?.trim() ?? ""
  return {
    finalResponse,
    completed: state.completed,
    threadId: state.threadId,
    usage: state.usage,
    error: state.error,
    agentMessages: state.agentMessages,
    transcript: state.transcript,
    preview: state.preview ?? finalResponse,
  }
}

export function resolveTimeoutMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(value)))
}

export const CodexConsultTool = Tool.define(
  "codex_consult",
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner
    const configs = yield* Config.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: CodexConsultParams, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const ins = yield* InstanceState.context
          const workingDirectory = resolveWorkingDirectory(params.working_directory, ins.directory)

          const runtime = resolveExternalCli("codex", (yield* configs.get()).external_agents?.codex)
          const profileRuntime = yield* Effect.promise(() =>
            resolveAgentProfileRuntime({
              advisor: "codex",
              profileID: params.profile,
              fallbackHome: runtime.home,
              strict: Boolean(params.profile?.trim()),
            }),
          )
          const bin = runtime.binary
          const model = pickModel(params.model, runtime.model)
          const profileID = profileRuntime.profile.id
          const profileName = profileRuntime.profile.displayName
          log.info(
            "runtime resolved advisor=codex binary=" +
              bin +
              " profile=" +
              profileID +
              " isolated=" +
              profileRuntime.isolated +
              " home=" +
              profileRuntime.home,
          )

          const mode = params.permission_mode ?? "read-only"
          const enforcement = "sandbox"
          log.info("authorizing Codex consultation", { cwd: workingDirectory, mode, enforcement, profile: profileID })
          yield* askConsult(ctx, "codex", workingDirectory, mode, enforcement, {
            model,
            profile: profileID,
            profile_name: profileName,
            prompt_preview: params.prompt.slice(0, 200),
          })

          yield* assertExternalDirectoryEffect(ctx, workingDirectory, { kind: "directory" })

          const prompt = params.prompt.trim()
          if (!prompt) {
            throw new Error("prompt must be a non-empty string")
          }

          const timeoutMs = resolveTimeoutMs(params.timeout_ms)
          const args = buildCodexExecArgs({
            prompt,
            workingDirectory,
            model,
            mode,
          })

          const live = createCodexLiveState()
          attachExternalTranscript(ctx, live)
          let lastMetaAt = 0

          const publishMetadata = (force = false) =>
            Effect.gen(function* () {
              const now = Date.now()
              if (!force && now - lastMetaAt < METADATA_THROTTLE_MS) return
              lastMetaAt = now
              yield* ctx.metadata({
                title: live.preview
                  ? `Codex: ${clip(live.preview, 80).replace(/\s+/g, " ")}`
                  : `Consulting Codex (${mode})`,
                metadata: {
                  bin,
                  working_directory: workingDirectory,
                  model,
                  profile: profileID,
                  profile_name: profileName,
                  config_home: profileRuntime.home,
                  timeout_ms: timeoutMs,
                  permission_mode: mode,
                  enforcement,
                  sandbox: mode,
                  prompt,
                  thread_id: live.threadId,
                  preview: live.preview,
                  transcript: live.transcript.slice(),
                  usage: live.usage,
                  intervention: intervention?.snapshot(),
                },
              })
            })

          const intervention = ctx.callID
            ? registerAdvisorIntervention({
                sessionID: ctx.sessionID,
                callID: ctx.callID,
                advisor: "codex",
                onChange: () => void Effect.runPromise(publishMetadata(true)),
              })
            : undefined

          yield* publishMetadata(true)

          log.info("starting codex consult", {
            bin,
            cwd: workingDirectory,
            model,
            profile: profileID,
            isolated: profileRuntime.isolated,
            timeoutMs,
          })

          const runProcess = (runArgs: string[]) =>
            Effect.scoped(
              Effect.gen(function* () {
                live.error = undefined
                live.completed = false
                log.info("process starting advisor=codex run=" + ((live.runSeq ?? 0) + 1))
                const handle = yield* spawner.spawn(
                  ChildProcess.make(bin, runArgs, {
                    cwd: workingDirectory,
                    extendEnv: false,
                    env: profileRuntime.env,
                    stdin: "ignore",
                  }),
                )

                // Each process run gets its own namespace so resume turns cannot
                // overwrite the first turn's transcript rows (ids restart at item_0).
                live.runSeq = (live.runSeq ?? 0) + 1

                let stdout = ""
                let stderr = ""
                let lineBuffer = ""

                const stdoutFiber = yield* Effect.forkScoped(
                  Stream.runForEach(Stream.decodeText(handle.stdout), (chunk) =>
                    Effect.gen(function* () {
                      stdout += chunk
                      lineBuffer += chunk
                      const parts = lineBuffer.split(/\r?\n/)
                      lineBuffer = parts.pop() ?? ""
                      let dirty = false
                      for (const part of parts) {
                        if (applyCodexJsonlLine(live, part)) dirty = true
                      }
                      if (dirty) yield* publishMetadata()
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

                // Process exit can win the race before stdout's final JSONL chunk is consumed.
                yield* Fiber.join(stdoutFiber).pipe(
                  Effect.timeout("10 seconds"),
                  Effect.orElseSucceed(() => void 0),
                )
                yield* Fiber.join(stderrFiber).pipe(
                  Effect.timeout("10 seconds"),
                  Effect.orElseSucceed(() => void 0),
                )

                // Flush a final unterminated JSONL event, then make it visible immediately.
                if (lineBuffer.trim()) applyCodexJsonlLine(live, lineBuffer)

                // Safety net: replay every JSONL row from the captured stdout so a
                // fast-exiting resume process can never drop the final agent_message.
                // Replay is idempotent: agentMessages dedups by text and transcript
                // rows are namespaced by runSeq (same id => update, no duplicates).
                for (const raw of stdout.split(/\r?\n/)) {
                  if (raw.trim()) applyCodexJsonlLine(live, raw)
                }
                yield* publishMetadata(true)

                log.info("process drained advisor=codex exit=" + exit.code + " completed=" + live.completed)
                return { exit, stdout, stderr }
              }),
            ).pipe(Effect.orDie)

          const result = yield* runProcess(args)

          if (result.exit.kind === "abort") {
            upsertTranscript(live, {
              id: `aborted:${Date.now()}`,
              kind: "status",
              title: "Stopped",
              text: "Codex consultation was aborted",
            })
            yield* publishMetadata(true)
            throw new Error("Codex consultation was aborted")
          }
          if (result.exit.kind === "timeout") {
            throw new Error(`Codex consultation timed out after ${timeoutMs}ms`)
          }

          // Prefer streamed state; re-parse full stdout as a safety net.
          const parsed = parseCodexJsonl(result.stdout)
          const exitCode = result.exit.code
          let threadId = live.threadId ?? parsed.threadId
          let usage = live.usage ?? parsed.usage
          let transcript = live.transcript.length ? live.transcript : parsed.transcript
          const failure = externalTurnFailure({
            advisor: "Codex",
            exitCode,
            completed: parsed.completed,
            error: parsed.error,
            answer: parsed.finalResponse,
            stderr: result.stderr,
          })
          log.info("turn validated advisor=codex success=" + !failure + " exit=" + exitCode)
          if (failure) throw new Error(failure)
          let body = parsed.finalResponse

          const started = intervention?.isActive() ?? false
          log.info("codex consult turn completed", {
            sessionID: ctx.sessionID,
            callID: ctx.callID,
            exitCode,
            interventionActive: started,
          })
          while (started && intervention?.isActive()) {
            const command = yield* Effect.promise(() => intervention.wait(ctx.abort))
            if (command.type === "abort") throw new Error("Codex consultation was aborted")
            if (command.type !== "message") break
            if (!threadId) throw new Error("Codex did not return a thread id for intervention")

            upsertTranscript(live, {
              id: `intervention-user:${Date.now()}`,
              kind: "user",
              title: "User",
              text: command.message,
              status: "completed",
            })
            intervention.setBusy(true)
            let next: { exit: { kind: string; code: number | null }; stdout: string; stderr: string }
            try {
              next = yield* runProcess(
                buildCodexResumeArgs({
                  threadId,
                  prompt: command.message,
                  mode,
                  workingDirectory,
                  model,
                }),
              )
            } finally {
              intervention.setBusy(false)
              yield* publishMetadata(true)
            }
            if (next.exit.kind === "abort") throw new Error("Codex consultation was aborted")
            if (next.exit.kind === "timeout") throw new Error(`Codex consultation timed out after ${timeoutMs}ms`)
            const nextParsed = parseCodexJsonl(next.stdout)
            const nextBody = nextParsed.finalResponse
            const nextError = externalTurnFailure({
              advisor: "Codex",
              exitCode: next.exit.code,
              completed: nextParsed.completed,
              error: nextParsed.error,
              answer: nextBody,
              stderr: next.stderr,
            })
            log.info("followup validated advisor=codex success=" + !nextError + " exit=" + next.exit.code)
            if (nextError) {
              upsertTranscript(live, {
                id: `intervention-error:${Date.now()}`,
                kind: "error",
                title: "Error",
                text: clip(`Codex failed: ${nextError}`, MAX_TRANSCRIPT_TEXT),
                status: "error",
              })
              yield* publishMetadata(true)
              continue
            }
            if (!nextBody) {
              upsertTranscript(live, {
                id: `intervention-error:${Date.now()}`,
                kind: "error",
                title: "Error",
                text: "Codex returned an empty response",
                status: "error",
              })
              yield* publishMetadata(true)
              continue
            }
            if (!live.agentMessages.includes(nextBody)) live.agentMessages.push(nextBody)
            live.preview = nextBody
            if (
              !live.transcript.some(
                (item) => item.kind === "message" && item.text === clip(nextBody, MAX_TRANSCRIPT_TEXT),
              )
            ) {
              upsertTranscript(live, {
                id: `intervention-assistant:${Date.now()}`,
                kind: "message",
                title: "Assistant",
                text: nextBody,
                status: "completed",
              })
            }
            body = nextBody
            threadId = live.threadId ?? nextParsed.threadId ?? threadId
            usage = live.usage ?? nextParsed.usage ?? usage
            transcript = live.transcript.length ? live.transcript : nextParsed.transcript
            yield* publishMetadata(true)
          }

          intervention?.close()

          const header = [
            "<codex_consult>",
            `sandbox: ${mode}`,
            `working_directory: ${workingDirectory}`,
            `profile: ${profileID}`,
            threadId ? `thread_id: ${threadId}` : undefined,
            model ? `model: ${model}` : undefined,
            usage
              ? `tokens: in=${usage.input_tokens} out=${usage.output_tokens} reasoning=${usage.reasoning_output_tokens}`
              : undefined,
            "</codex_consult>",
          ]
            .filter(Boolean)
            .join("\n")

          return {
            title: `Codex consult (${mode})`,
            output: `${header}\n\n${body}`,
            metadata: {
              permission_mode: mode,
              enforcement,
              sandbox: mode,
              working_directory: workingDirectory,
              prompt,
              thread_id: threadId,
              profile: profileID,
              profile_name: profileName,
              config_home: profileRuntime.home,
              model,
              usage,
              exit_code: exitCode,
              preview: body,
              transcript,
            },
          }
        }),
    }
  }),
)

function upsertTranscript(state: CodexLiveState, item: CodexTranscriptItem) {
  state.onTranscript?.(item)
  item = { ...item, text: item.text === undefined ? undefined : clip(item.text, MAX_TRANSCRIPT_TEXT) }
  const idx = state.transcript.findIndex((entry) => entry.id === item.id)
  if (idx >= 0) {
    state.transcript[idx] = { ...state.transcript[idx], ...item }
  } else {
    state.transcript.push(item)
    if (state.transcript.length > MAX_TRANSCRIPT_ITEMS) {
      state.transcript.splice(0, state.transcript.length - MAX_TRANSCRIPT_ITEMS)
    }
  }
}

function resolveWorkingDirectory(input: string | undefined, projectDirectory: string): string {
  if (!input?.trim()) return projectDirectory
  const resolved = path.isAbsolute(input) ? path.normalize(input) : path.resolve(projectDirectory, input)
  return resolved
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** Some Codex CLI versions attach the final assistant text to turn.completed. */
function completedTurnText(event: Record<string, unknown>): string | undefined {
  const keys = new Set(["text", "output", "result", "message", "final_response", "finalResponse", "last_agent_message"])
  const visit = (value: unknown, depth: number): string | undefined => {
    if (!value || typeof value !== "object" || depth === 0) return undefined
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (keys.has(key) && typeof nested === "string" && nested.trim()) return nested.trim()
      if (nested && typeof nested === "object") {
        const text = visit(nested, depth - 1)
        if (text) return text
      }
    }
    return undefined
  }
  return visit(event, 3)
}
