import path from "path"
import os from "os"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { SessionPromptCompletion } from "./prompt-completion"
import * as Log from "@opencode-ai/core/util/log"
import { SessionRevert } from "./revert"
import * as Session from "./session"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "../provider/schema"
import { type Tool as AITool, tool, jsonSchema } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { SessionCompaction } from "./compaction"
import { Bus } from "../bus"
import { Issue } from "@/issue/issue"
import { ScheduledTaskUnattended } from "@/scheduled-task/unattended"
import { SystemPrompt } from "./system"
import { CodeModeState } from "./code-mode-state"
import { SessionInstructionState } from "./instruction-state"
import { Instruction } from "./instruction"
import { Plugin } from "../plugin"
import { ProjectTask } from "@/project-task/service"
import {
  decideProjectTaskInject,
  hasProjectTaskInjectionPart,
  PROJECT_TASK_INJECTION_KIND,
} from "@/project-task/context"
import { listTaskWorkspaceFiles, taskFilesAnchor } from "@/project-task/description-file"
import { getTaskContextInjectState, setTaskContextInjectState } from "@/project-task/inject-state"
import MAX_STEPS from "../session/prompt/max-steps.txt"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Stream from "effect/Stream"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { NamedError } from "@opencode-ai/core/util/error"
import { SessionProcessor } from "./processor"
import { MAX_OUTPUT_LIMIT_CONTINUATIONS, OUTPUT_LIMIT_PROMPT, outputLimitStreak } from "./output-limit"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { SessionStatus } from "./status"
import { SessionLineage } from "./lineage"
import { LLM } from "./llm"
import { Shell } from "@/shell/shell"
import { ShellID } from "@/tool/shell/id"
import { BackgroundShell } from "@/background/shell"
import { PromptTemplate } from "./prompt-template"
import { BackgroundGptPro, notificationKind as gptProNotificationKind } from "@/background/gpt-pro"
import { Browser } from "@/browser"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Process } from "@/util/process"
import { Cause, Effect, Exit, Latch, Layer, Option, Scope, Context, Schema, Types } from "effect"
import * as EffectLogger from "@opencode-ai/core/effect/logger"
import { InstanceState } from "@/effect/instance-state"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import {
  buildConsultMentionGuidance,
  CONSULT_MENTION_GUIDANCE_KIND,
  gptProBackgroundChoice,
  gptProMentionFiles,
  isAnyConsultMention,
} from "@/tool/consult-mention"
import { SessionChannel } from "@/agent-backend/channel"
import { SessionRunState } from "./run-state"
import * as RunScope from "./run-scope"
import * as RunRequest from "./run-request"
import { SessionHistory } from "./history"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionEvent } from "@opencode-ai/core/session-event"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { AgentAttachment, FileAttachment, ReferenceAttachment, Source } from "@opencode-ai/core/session-prompt"
import { Reference } from "@/reference/reference"
import * as DateTime from "effect/DateTime"
import { eq } from "@/storage/db"
import * as Database from "@/storage/db"
import { IMAttachmentTable } from "@/im/inbox.sql"
import { SessionTable } from "./session.sql"
import { SessionInput } from "./input"
import { getContextLocale } from "./context-locale"
import { projectTaskContextLocale } from "@/project-task/context-copy"
import { referencePromptMetadata, referenceTextPart } from "./prompt/reference"
import { SessionReminders } from "./reminders"
import { SessionTools } from "./tools"
import { Question } from "@/question"
import { LLMEvent } from "@opencode-ai/llm"
import { isScheduledSessionTitle, markScheduledSessionTitle } from "@/scheduled-task/title"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

const decodeMessageInfo = Schema.decodeUnknownExit(MessageV2.Info)
const decodeMessagePart = Schema.decodeUnknownExit(MessageV2.Part)

const MAX_COMPACTION_RETRIES = 3

function latestUserIsTerminallyHandled(input: {
  lastUser: MessageV2.User
  lastAssistant?: MessageV2.Assistant
  hasToolCalls: boolean
  pendingSessionInputCount: number
  pendingTaskCount: number
}) {
  const assistant = input.lastAssistant
  return (
    assistant !== undefined &&
    assistant.parentID === input.lastUser.id &&
    typeof assistant.time.completed === "number" &&
    assistant.finish !== undefined &&
    assistant.finish !== "tool-calls" &&
    (assistant.finish !== "length" || assistant.error !== undefined) &&
    !input.hasToolCalls &&
    input.pendingSessionInputCount === 0 &&
    input.pendingTaskCount === 0 &&
    MessageV2.compareMessageInfo(input.lastUser, assistant) < 0
  )
}

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

const log = Log.create({ service: "session.prompt" })
const elog = EffectLogger.create({ service: "session.prompt" })

type CompletionModelRef = { providerID: ProviderID; modelID: ModelID }
export type CompleteInput = {
  text: string
  sessionID?: SessionID
  /** Explicit model chosen in settings. When set, only this model is tried. */
  model?: CompletionModelRef
  /** The composer's current model, used by the automatic choice. */
  sessionModel?: CompletionModelRef
  /** Suggestions already shown; a refresh asks for something different. */
  avoid?: readonly string[]
}
export type CompleteErrorCode = "unavailable" | "timeout" | "failed"
export type CompleteError = {
  code: CompleteErrorCode
  message: string
}
export type CompleteResult = {
  text: string
  providerID?: string
  modelID?: string
  error?: CompleteError
}
export interface Interface {
  readonly cancel: (sessionID: SessionID, opts?: { readonly mode?: SessionRunState.StopMode }) => Effect.Effect<void>
  readonly flush: (sessionID: SessionID) => Effect.Effect<void>
  readonly drain: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (input: PromptInput) => Effect.Effect<MessageV2.WithParts, Image.Error>
  readonly loop: (input: LoopInput) => Effect.Effect<MessageV2.WithParts>
  readonly shell: (input: ShellInput) => Effect.Effect<MessageV2.WithParts, Session.BusyError>
  readonly command: (input: CommandInput) => Effect.Effect<MessageV2.WithParts, Image.Error>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
  readonly generateTitle: (input: {
    sessionID: SessionID
    force?: boolean
  }) => Effect.Effect<Session.Info, Session.NotFound | InstanceType<typeof NamedError.Unknown>>
  readonly complete: (input: CompleteInput) => Effect.Effect<CompleteResult>
  readonly prepareStopAfterStep: (sessionID: SessionID, messageID?: string) => Effect.Effect<void>
  readonly clearStopAfterStep: (sessionID: SessionID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrompt") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const fsys = yield* AppFileSystem.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const channel = yield* SessionChannel.Service
    const truncate = yield* Truncate.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const state = yield* SessionRunState.Service
    const history = yield* SessionHistory.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const references = yield* Reference.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const question = yield* Question.Service
    const projectTasks = yield* ProjectTask.Service
    const inbox = yield* SessionInput.Service
    const backgroundPro = yield* BackgroundGptPro.Service
    const browser = yield* Browser.Service
    type InboxRecoveryState = { initialized: boolean }
    const inboxRecovery = yield* InstanceState.make<InboxRecoveryState>(() => Effect.succeed({ initialized: false }))
    let promoteInbox: (sessionID: SessionID) => Effect.Effect<number> = () => Effect.succeed(0)
    let drainStep: SessionRunState.DrainHandler = () => Effect.void
    const ensureDrainRegistered = () => state.registerDrain((sessionID, source) => drainStep(sessionID, source))
    const scheduleDrain = (sessionID: SessionID, source: string) =>
      ensureDrainRegistered().pipe(Effect.andThen(state.scheduleDrain(sessionID, source)))
    const requestDrain = (sessionID: SessionID, source = "explicit-drain") =>
      ensureDrainRegistered().pipe(Effect.andThen(state.drainNow(sessionID, source)))
    const claimMaterializedInboxOnCancel = Effect.fn("SessionPrompt.claimMaterializedInboxOnCancel")(function* (
      sessionID: SessionID,
    ) {
      const unacked = yield* inbox.promotedUnacked(sessionID)
      if (unacked.length === 0) return
      const materializedIDs: SessionInput.Info["id"][] = []
      for (const row of unacked) {
        const messageID = MessageID.ascending(`msg_inbox_${row.id}`)
        const partID = PartID.ascending(`prt_inbox_${row.id}`)
        const existing = yield* MessageV2.get({ sessionID, messageID }).pipe(Effect.option)
        if (Option.isSome(existing) && existing.value.parts.some((part) => part.id === partID)) {
          materializedIDs.push(row.id)
        }
      }
      if (materializedIDs.length === 0) {
        yield* elog.info("cancel found unmaterialized promoted inbox inputs; leaving for recovery", {
          sessionID,
          unackedCount: unacked.length,
        })
        return
      }
      const claimed = yield* inbox.claim(sessionID, materializedIDs)
      yield* elog.info("cancel claimed already-materialized inbox inputs", {
        sessionID,
        unackedCount: unacked.length,
        materializedCount: materializedIDs.length,
        claimedCount: claimed.rows.length,
        consumedSeq: claimed.consumedSeq,
      })
    })

    const sessionOwnerMatch = Effect.fn("SessionPrompt.sessionOwnerMatch")(function* (sessionID: SessionID) {
      const [ctx, session] = yield* Effect.all([InstanceState.context, sessions.get(sessionID).pipe(Effect.orDie)])
      const ambientDirectory = AppFileSystem.resolve(ctx.directory)
      const ownerDirectory = AppFileSystem.resolve(session.directory)
      return {
        ctx,
        session,
        ambientDirectory,
        ownerDirectory,
        owned: ambientDirectory === ownerDirectory,
      }
    })

    const requireSessionOwner = Effect.fn("SessionPrompt.requireSessionOwner")(function* (
      sessionID: SessionID,
      source: string,
    ) {
      const match = yield* sessionOwnerMatch(sessionID)
      if (match.owned) return { ctx: match.ctx, session: match.session }
      yield* elog.error("session instance ownership mismatch", {
        sessionID,
        source,
        ambientDirectory: match.ambientDirectory,
        ownerDirectory: match.ownerDirectory,
        ambientProjectID: match.ctx.project.id,
        sessionProjectID: match.session.projectID,
      })
      return yield* Effect.die(
        new Error(
          `Session ${sessionID} belongs to ${match.ownerDirectory}, but ${source} ran in ${match.ambientDirectory}`,
        ),
      )
    })
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        requestDrain: (sessionID: SessionID) => requestDrain(sessionID, "background-task"),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        prompt: (input: PromptInput) => prompt(input).pipe(Effect.catch(Effect.die)),
        loop: (input: LoopInput) => loop(input),
      } satisfies TaskPromptOps
    })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (
      sessionID: SessionID,
      opts?: { readonly mode?: SessionRunState.StopMode },
    ) {
      const mode: SessionRunState.StopMode = opts?.mode ?? "full"
      if (yield* RunRequest.forward(sessionID, { action: mode })) return
      yield* ensureDrainRegistered()
      if (mode === "full") {
        yield* backgroundPro.suppress(sessionID, true)
      }
      yield* elog.info("cancel start", { sessionID, mode })
      const target = yield* sessions.get(sessionID).pipe(Effect.option)
      if (Option.isSome(target) && target.value.channel) {
        yield* elog.info("cancel external channel", {
          sessionID,
          advisor: target.value.channel.advisor,
          mode,
        })
        yield* channel.cancel(sessionID)
        return
      }
      const match = yield* sessionOwnerMatch(sessionID)
      if (mode === "full") {
        const cancelDesktopConsultations = browser.cancelGptProOwner(match.ownerDirectory, sessionID).pipe(
          Effect.tap((cancelled) =>
            elog.info("gpt-pro owner cancellation persisted", {
              sessionID,
              ownerDirectory: match.ownerDirectory,
              consultations: cancelled,
            }),
          ),
          Effect.tapError((error) =>
            elog.warn("gpt-pro owner cancellation bridge unavailable; local session stop continues", {
              sessionID,
              ownerDirectory: match.ownerDirectory,
              error: String(error),
            }),
          ),
          Effect.ignore,
        )
        yield* cancelDesktopConsultations.pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
      }
      yield* state.cancel(sessionID, {
        mode,
        cleanup: Effect.gen(function* () {
          yield* sessions.finalizeOrphanedAssistant(sessionID, {
            abortSource: mode === "pause" ? "user-pause" : "user-cancel",
          })
          yield* claimMaterializedInboxOnCancel(sessionID)
        }),
      })
      yield* elog.info("cancel finalize done", {
        sessionID,
        mode,
        owned: match.owned,
        ambientDirectory: match.ambientDirectory,
        ownerDirectory: match.ownerDirectory,
      })
    })

    // Queue flush / intervention: interrupt the in-flight step (the loop cannot
    // consume queued prompts mid-step) and restart the run so pending user
    // prompts are served immediately. The abort is graceful — the assistant
    // message finalizes as a plain completion, without the aborted error event
    // or "interrupted" marker. The restart keeps every caller coalesced on the
    // interrupted run attached to the replacement run, so a parent task tool
    // blocked on a subagent session receives the restarted run's final result
    // instead of the interrupted turn's partial output.
    const flush = Effect.fn("SessionPrompt.flush")(function* (sessionID: SessionID) {
      yield* ensureDrainRegistered()
      const target = yield* sessions.get(sessionID).pipe(Effect.option)
      if (Option.isSome(target) && target.value.channel) {
        yield* elog.info("flush external channel", { sessionID })
        yield* channel.cancel(sessionID)
        return
      }
      yield* elog.info("flush start", { sessionID })
      yield* state.gracefulRestart(sessionID, lastAssistant(sessionID), runLoop(sessionID))
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      const mentionSource = (match: RegExpMatchArray) => {
        const start = match.index ?? 0
        return { value: match[0], start, end: start + match[0].length }
      }
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return
          if (seen.has(name)) return
          seen.add(name)

          const slash = name.indexOf("/")
          const alias = slash === -1 ? name : name.slice(0, slash)
          const reference = yield* references.get(alias)
          if (reference) {
            const source = mentionSource(match)
            if (reference.kind === "invalid") {
              parts.push(
                referenceTextPart({ reference, source, target: slash === -1 ? undefined : name.slice(slash + 1) }),
              )
              return
            }

            yield* references.ensure(reference.path)
            if (slash === -1) {
              parts.push(referenceTextPart({ reference, source }))
              return
            }

            const target = name.slice(slash + 1)
            const targetPath = path.resolve(reference.path, target)
            if (!AppFileSystem.contains(reference.path, targetPath)) {
              parts.push(
                referenceTextPart({
                  reference,
                  source,
                  target,
                  targetPath,
                  problem: `Path escapes configured reference @${alias}: ${target}`,
                }),
              )
              return
            }

            const info = yield* fsys.stat(targetPath).pipe(Effect.option)
            if (Option.isNone(info)) {
              parts.push(
                referenceTextPart({
                  reference,
                  source,
                  target,
                  targetPath,
                  problem: `Path does not exist inside configured reference @${alias}: ${target}`,
                }),
              )
              return
            }

            parts.push({
              type: "file",
              url: pathToFileURL(targetPath).href,
              filename: name,
              mime: info.value.type === "Directory" ? "application/x-directory" : "text/plain",
            })
            return
          }

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            if (isAnyConsultMention(name)) {
              parts.push({ type: "agent", name, source: mentionSource(match) })
              return
            }
            const found = yield* agents.get(name)
            if (found) parts.push({ type: "agent", name: found.name })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const runTitleGeneration = Effect.fn("SessionPrompt.runTitleGeneration")(function* (input: {
      session: Session.Info
      history: MessageV2.WithParts[]
      providerID: ProviderID
      modelID: ModelID
      force?: boolean
      /** Non-default titles that may still be overwritten (ACP agent echoes of the first prompt). */
      replaceable?: (title: string) => boolean
    }) {
      const locked = (title: string) => !Session.isDefaultTitle(title) && !input.replaceable?.(title)
      if (!input.force) {
        if (input.session.parentID) return undefined as string | undefined
        if (locked(input.session.title)) return undefined as string | undefined
      }

      const real = (m: MessageV2.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const users = input.history.filter(real)
      yield* elog.info("title generation history collected", {
        sessionID: input.session.id,
        historyCount: input.history.length,
        userPromptCount: users.length,
        force: input.force ?? false,
        mountedTaskID: input.session.mountedTaskID,
      })
      if (users.length === 0) return undefined as string | undefined
      if (!input.force && users.length !== 1) return undefined as string | undefined

      const firstUser = users[0]
      if (!firstUser || firstUser.info.role !== "user") return undefined as string | undefined
      const firstInfo = firstUser.info
      const idx = input.history.findIndex((m) => m.info.id === firstUser.info.id)
      // Auto path keeps only the first user turn. Forced regeneration uses all
      // non-synthetic user prompts so the title reflects the conversation topic.
      const context = input.force ? users : input.history.slice(0, idx + 1)

      const subtasks = firstUser.parts.filter((p): p is MessageV2.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return undefined as string | undefined

      const mountedTask = input.session.mountedTaskID
        ? yield* projectTasks.detail(input.session.mountedTaskID).pipe(Effect.option)
        : Option.none()
      if (input.session.mountedTaskID && Option.isNone(mountedTask)) {
        yield* elog.warn("title generation mounted task unavailable", {
          sessionID: input.session.id,
          mountedTaskID: input.session.mountedTaskID,
        })
      }
      const taskContext = Option.match(mountedTask, {
        onNone: () => "",
        onSome: (task) =>
          [
            "Mounted project task:",
            `ID: ${task.id}`,
            `Title: ${task.title}`,
            `Status: ${task.status}`,
            ...(task.description.trim() ? ["Description:", task.description.trim()] : []),
          ].join("\n"),
      })
      yield* elog.info("title generation mounted task collected", {
        sessionID: input.session.id,
        mountedTaskID: input.session.mountedTaskID,
        included: taskContext.length > 0,
        taskContextLength: taskContext.length,
      })

      // Prefer models that already work for chat. getSmallModel alone can pick a
      // catalog entry that the upstream API does not actually serve (e.g.
      // axonhub/gpt-5-nano → model not found), so try candidates in order.
      const candidates: Provider.Model[] = []

      const add = (model?: Provider.Model) => {
        if (!model) return
        if (candidates.some((item) => item.providerID === model.providerID && item.id === model.id)) return
        candidates.push(model)
      }
      const optionalModel = (providerID: ProviderID, modelID: ModelID) =>
        provider
          .getModel(providerID, modelID)
          .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))

      if (ag.model) add(yield* optionalModel(ag.model.providerID, ag.model.modelID))
      add(yield* provider.getSmallModel(input.providerID))
      const sessionModel = yield* optionalModel(input.providerID, input.modelID)
      add(sessionModel)
      if (!sessionModel) {
        const fallback = yield* provider.defaultModel().pipe(Effect.option)
        if (Option.isSome(fallback)) {
          yield* elog.info("ensureTitle using default model fallback for unresolved session provider", {
            sessionID: input.session.id,
            sessionProviderID: input.providerID,
            sessionModelID: input.modelID,
            fallbackProviderID: fallback.value.providerID,
            fallbackModelID: fallback.value.modelID,
          })
          add(yield* provider.getSmallModel(fallback.value.providerID))
          add(yield* optionalModel(fallback.value.providerID, fallback.value.modelID))
        } else {
          yield* elog.warn("ensureTitle default model fallback unavailable", {
            sessionID: input.session.id,
            sessionProviderID: input.providerID,
            sessionModelID: input.modelID,
          })
        }
      }

      if (candidates.length === 0) {
        yield* elog.warn("ensureTitle no model candidates", {
          sessionID: input.session.id,
          providerID: input.providerID,
          modelID: input.modelID,
        })
        return undefined as string | undefined
      }

      yield* elog.info("ensureTitle candidates resolved", {
        sessionID: input.session.id,
        force: input.force ?? false,
        candidates: candidates.map((m) => `${m.providerID}/${m.id}`),
      })

      for (const mdl of candidates) {
        const attempt = yield* Effect.gen(function* () {
          const plainUserText = (messages: MessageV2.WithParts[]) => {
            const chunks: string[] = []
            for (const message of messages) {
              if (message.info.role !== "user") continue
              for (const part of message.parts) {
                if (part.type === "text" && !part.ignored && !part.synthetic && part.text.trim()) {
                  chunks.push(part.text.trim())
                }
                if (part.type === "subtask" && part.prompt.trim()) {
                  chunks.push(part.prompt.trim())
                }
              }
            }
            return chunks.join("\n\n")
          }

          const forceText = input.force ? plainUserText(context) : ""
          yield* elog.info("title generation model context prepared", {
            sessionID: input.session.id,
            providerID: mdl.providerID,
            modelID: mdl.id,
            userPromptCount: users.length,
            userTextLength: forceText.length,
            mountedTaskID: input.session.mountedTaskID,
            taskContextLength: taskContext.length,
          })
          const msgs =
            onlySubtasks && !input.force
              ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
              : input.force
                ? [{ role: "user" as const, content: forceText || "Untitled conversation" }]
                : yield* MessageV2.toModelMessagesEffect(context, mdl)
          const taskMsgs = taskContext ? [{ role: "user" as const, content: taskContext }] : []

          const text = yield* llm
            .stream({
              agent: ag,
              user: firstInfo,
              system: [],
              small: true,
              tools: {},
              model: mdl,
              sessionID: input.session.id,
              retries: 1,
              messages: [{ role: "user", content: "Generate a title for this conversation:\n" }, ...msgs, ...taskMsgs],
            })
            .pipe(
              Stream.filter(LLMEvent.is.textDelta),
              Stream.map((e) => e.text),
              Stream.mkString,
            )
          const cleaned = text
            .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
            .split("\n")
            .map((line) => line.trim())
            .find((line) => line.length > 0)
          if (!cleaned) {
            yield* elog.warn("ensureTitle empty output", {
              sessionID: input.session.id,
              providerID: mdl.providerID,
              modelID: mdl.id,
            })
            return undefined as string | undefined
          }
          return cleaned.length > 100 ? cleaned.substring(0, 97) + "..." : cleaned
        }).pipe(
          Effect.catchCause((cause) =>
            elog
              .warn("ensureTitle attempt failed", {
                sessionID: input.session.id,
                providerID: mdl.providerID,
                modelID: mdl.id,
                error: Cause.squash(cause),
              })
              .pipe(Effect.as(undefined as string | undefined)),
          ),
        )
        if (attempt) {
          if (!input.force) {
            const latest = yield* sessions.get(input.session.id).pipe(Effect.option)
            if (Option.isSome(latest) && locked(latest.value.title)) {
              yield* elog.info("ensureTitle skipped write because session title already changed", {
                sessionID: input.session.id,
                currentTitle: latest.value.title,
                generatedTitle: attempt,
              })
              return latest.value.title
            }
          }
          const next = isScheduledSessionTitle(input.session.title) ? markScheduledSessionTitle(attempt) : attempt
          yield* elog.info("ensureTitle applying generated title", {
            sessionID: input.session.id,
            providerID: mdl.providerID,
            modelID: mdl.id,
            force: input.force ?? false,
            title: next,
          })
          yield* sessions.setTitle({ sessionID: input.session.id, title: next })
          return next
        }
      }

      yield* elog.error("ensureTitle all candidates failed", {
        sessionID: input.session.id,
        candidates: candidates.map((m) => `${m.providerID}/${m.id}`),
      })
      return undefined as string | undefined
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: MessageV2.WithParts[]
      providerID: ProviderID
      modelID: ModelID
      replaceable?: (title: string) => boolean
    }) {
      yield* runTitleGeneration(input)
    })

    const generateTitle = Effect.fn("SessionPrompt.generateTitle")(function* (input: {
      sessionID: SessionID
      force?: boolean
    }) {
      const session = yield* sessions.get(input.sessionID)
      const history = yield* sessions.messages({ sessionID: input.sessionID }).pipe(Effect.orDie)
      const real = (m: MessageV2.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const users = history.filter(real)
      yield* elog.info("generateTitle start", {
        sessionID: input.sessionID,
        channelAdvisor: session.channel?.advisor,
        force: input.force ?? true,
        userPromptCount: users.length,
      })
      if (users.length === 0) {
        return yield* Effect.fail(new NamedError.Unknown({ message: "No user prompts found to generate a title" }))
      }
      const lastUser = users[users.length - 1]
      if (!lastUser || lastUser.info.role !== "user") {
        return yield* Effect.fail(new NamedError.Unknown({ message: "No user prompts found to generate a title" }))
      }
      const providerID = lastUser.info.model.providerID
      const modelID = lastUser.info.model.modelID
      const next = yield* runTitleGeneration({
        session,
        history,
        providerID,
        modelID,
        force: input.force ?? true,
      })
      if (!next) {
        return yield* Effect.fail(new NamedError.Unknown({ message: "Failed to generate session title" }))
      }
      return yield* sessions.get(input.sessionID)
    })

    const complete = Effect.fn("SessionPrompt.complete")(function* (input: CompleteInput) {
      const started = Date.now()
      const draft = input.text.replace(/\r\n?/g, "\n")
      yield* elog.info("complete start", {
        sessionID: input.sessionID,
        draftLength: draft.length,
        avoid: input.avoid?.length ?? 0,
        model: input.model ? `${input.model.providerID}/${input.model.modelID}` : "auto",
        sessionModel: input.sessionModel ? `${input.sessionModel.providerID}/${input.sessionModel.modelID}` : undefined,
      })
      const base = yield* agents.get("title")
      if (!base) {
        yield* elog.warn("complete skipped: title agent unavailable", { sessionID: input.sessionID })
        return {
          text: "",
          error: { code: "unavailable", message: "Autocomplete agent unavailable" },
        } satisfies CompleteResult
      }
      const agent: Agent.Info = {
        ...base,
        name: "autocomplete",
        temperature: input.avoid?.length ? 0.8 : 0.2,
        prompt: SessionPromptCompletion.SYSTEM,
      }
      const history = input.sessionID
        ? yield* sessions
            .messages({ sessionID: input.sessionID, limit: SessionPromptCompletion.HISTORY_LIMIT })
            .pipe(Effect.orElseSucceed(() => [] as MessageV2.WithParts[]))
        : []
      const context = SessionPromptCompletion.transcript(history)
      const tools = SessionPromptCompletion.toolSummary(history)
      const optionalModel = (ref: CompletionModelRef) =>
        provider
          .getModel(ref.providerID, ref.modelID)
          .pipe(Effect.catchCause(() => Effect.succeed(undefined as Provider.Model | undefined)))
      const candidates: Provider.Model[] = []
      const add = (model?: Provider.Model) => {
        if (!model) return
        if (candidates.some((item) => item.providerID === model.providerID && item.id === model.id)) return
        candidates.push(model)
      }
      if (input.model) {
        add(yield* optionalModel(input.model))
      } else {
        if (input.sessionModel) {
          add(yield* provider.getSmallModel(input.sessionModel.providerID))
          add(yield* optionalModel(input.sessionModel))
        }
        if (candidates.length === 0) {
          const fallback = yield* provider.defaultModel().pipe(Effect.option)
          if (Option.isSome(fallback)) {
            add(yield* provider.getSmallModel(fallback.value.providerID))
            add(yield* optionalModel(fallback.value))
          }
        }
      }
      yield* elog.info("complete context prepared", {
        sessionID: input.sessionID,
        historyCount: history.length,
        contextLength: context.length,
        toolSummaryLength: tools.length,
        toolSummaryLines: tools ? tools.split("\n").length : 0,
        toolSummaryPreview: tools.slice(-600).replaceAll("\n", " | "),
        candidates: candidates.map((m) => `${m.providerID}/${m.id}`),
      })
      if (candidates.length === 0) {
        yield* elog.warn("complete no model candidates", { sessionID: input.sessionID })
        return {
          text: "",
          error: {
            code: "unavailable",
            message: input.model
              ? `${input.model.providerID}/${input.model.modelID} is unavailable`
              : "No autocomplete model available",
          },
        } satisfies CompleteResult
      }
      const sessionID = input.sessionID ?? SessionID.descending()
      const COMPLETE_TIMEOUT = "10 seconds" as const
      let lastError: CompleteError | undefined
      // Two attempts at most: completion is latency-sensitive.
      for (const mdl of candidates.slice(0, 2)) {
        const user: MessageV2.User = {
          id: MessageID.ascending(),
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: agent.name,
          model: { providerID: mdl.providerID, modelID: mdl.id },
        }
        const raw = yield* llm
          .stream({
            agent,
            user,
            system: [],
            small: true,
            tools: {},
            model: mdl,
            sessionID,
            retries: 0,
            messages: [{ role: "user", content: SessionPromptCompletion.request(draft, context, input.avoid, tools) }],
          })
          .pipe(
            Stream.filter(LLMEvent.is.textDelta),
            Stream.map((e) => e.text),
            Stream.mkString,
            Effect.map((text) => ({ ok: true as const, text })),
            Effect.timeoutOrElse({
              duration: COMPLETE_TIMEOUT,
              orElse: () =>
                elog
                  .warn("complete attempt timed out", {
                    sessionID: input.sessionID,
                    providerID: mdl.providerID,
                    modelID: mdl.id,
                    timeout: COMPLETE_TIMEOUT,
                  })
                  .pipe(
                    Effect.as({
                      ok: false as const,
                      error: {
                        code: "timeout" as const,
                        message: `${mdl.providerID}/${mdl.id} timed out`,
                      },
                    }),
                  ),
            }),
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
              const err = Cause.squash(cause)
              const message = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 200)
              return elog
                .warn("complete attempt failed", {
                  sessionID: input.sessionID,
                  providerID: mdl.providerID,
                  modelID: mdl.id,
                  error: err,
                })
                .pipe(
                  Effect.as({
                    ok: false as const,
                    error: {
                      code: "failed" as const,
                      message: message || `${mdl.providerID}/${mdl.id} failed`,
                    },
                  }),
                )
            }),
          )
        if (!raw.ok) {
          lastError = raw.error
          continue
        }
        const cleaned = SessionPromptCompletion.clean(raw.text, draft)
        const text = input.avoid?.includes(cleaned) ? "" : cleaned
        yield* elog.info("complete finished", {
          sessionID: input.sessionID,
          providerID: mdl.providerID,
          modelID: mdl.id,
          rawLength: raw.text.length,
          textLength: text.length,
          elapsedMs: Date.now() - started,
        })
        return { text, providerID: mdl.providerID, modelID: mdl.id } satisfies CompleteResult
      }
      yield* elog.warn("complete all candidates failed", {
        sessionID: input.sessionID,
        elapsedMs: Date.now() - started,
        error: lastError,
      })
      return {
        text: "",
        error: lastError ?? { code: "failed", message: "Autocomplete request failed" },
      } satisfies CompleteResult
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: MessageV2.SubtaskPart
      model: Provider.Model
      lastUser: MessageV2.User
      sessionID: SessionID
      session: Session.Info
      msgs: MessageV2.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      const selectedModel = task.model
        ? yield* provider.getModel(task.model.providerID, task.model.modelID).pipe(Effect.exit)
        : Exit.succeed(model)
      const taskModel = Exit.isSuccess(selectedModel) ? selectedModel.value : model
      const assistantMessage: MessageV2.Assistant = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      yield* state.startStep(assistantMessage)
      let part: MessageV2.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      const taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.id },
        { args: taskArgs },
      )

      const taskAgent = yield* agents.get(task.agent)

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* (
        Exit.isFailure(selectedModel)
          ? Effect.failCause(selectedModel.cause).pipe(Effect.orDie)
          : taskTool.execute(taskArgs, {
              agent: task.agent,
              messageID: assistantMessage.id,
              sessionID,
              abort: taskAbort.signal,
              callID: part.callID,
              extra: { bypassAgentCheck: true, promptOps },
              messages: msgs,
              metadata: (val: { title?: string; metadata?: Record<string, unknown> }) =>
                Effect.gen(function* () {
                  if (part.state.status !== "running") return
                  part = yield* sessions.updatePart({
                    ...part,
                    type: "tool",
                    state: {
                      ...part.state,
                      ...(val.title === undefined ? {} : { title: val.title }),
                      ...(val.metadata === undefined ? {} : { metadata: { ...part.state.metadata, ...val.metadata } }),
                    },
                  } satisfies MessageV2.ToolPart)
                }),
              ask: (req: any) =>
                permission
                  .ask({
                    ...req,
                    sessionID,
                    ruleset: Permission.merge(taskAgent?.permission ?? [], session.permission ?? []),
                  })
                  .pipe(Effect.orDie),
            })
      ).pipe(
        Effect.catchCause((cause) => {
          const defect = Cause.squash(cause)
          error = defect instanceof Error ? defect : new Error(String(defect))
          log.error("subtask execution failed", { error, agent: task.agent, description: task.description })
          return Effect.void
        }),
        Effect.onInterrupt(() =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.abortToolPart({
                  sessionID,
                  messageID: assistantMessage.id,
                  partID: part.id,
                  source: "tool-specific-interrupt",
                  error: "Cancelled",
                  ownerMessageID: assistantMessage.id,
                })
              }
            }),
          ),
        ),
      )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies MessageV2.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies MessageV2.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: MessageV2.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.updateMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies MessageV2.TextPart)
    })

    const shellImpl = Effect.fn("SessionPrompt.shellImpl")(function* (input: ShellInput, ready?: Latch.Latch) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const markReady = ready ? ready.open.pipe(Effect.asVoid) : Effect.void
          const { msg, part, cwd } = yield* Effect.gen(function* () {
            const { ctx, session } = yield* requireSessionOwner(input.sessionID, "shell")
            if (session.revert) {
              yield* revert.cleanup(session)
            }
            const agent = yield* agents.get(input.agent)
            if (!agent) {
              const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
              const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
              const error = new NamedError.Unknown({ message: `Agent not found: "${input.agent}".${hint}` })
              yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
              throw error
            }
            const model = input.model ?? agent.model ?? (yield* currentModel(input.sessionID))
            const userMsg: MessageV2.User = {
              id: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              time: { created: Date.now() },
              role: "user",
              agent: input.agent,
              model: { providerID: model.providerID, modelID: model.modelID },
            }
            yield* sessions.updateMessage(userMsg)
            const userPart: MessageV2.Part = {
              type: "text",
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: input.sessionID,
              text: "The following tool was executed by the user",
              synthetic: true,
            }
            yield* sessions.updatePart(userPart)

            const msg: MessageV2.Assistant = {
              id: MessageID.ascending(),
              sessionID: input.sessionID,
              parentID: userMsg.id,
              mode: input.agent,
              agent: input.agent,
              cost: 0,
              path: { cwd: ctx.directory, root: ctx.worktree },
              time: { created: Date.now() },
              role: "assistant",
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
            }
            yield* sessions.updateMessage(msg)
            yield* state.startStep(msg)
            const started = Date.now()
            const part: MessageV2.ToolPart = {
              type: "tool",
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: input.sessionID,
              tool: ShellID.ToolID,
              callID: ulid(),
              state: {
                status: "running",
                time: { start: started },
                input: { command: input.command },
              },
            }
            yield* sessions.updatePart(part)
            if (flags.experimentalEventSystem) {
              yield* events.publish(SessionEvent.Shell.Started, {
                sessionID: input.sessionID,
                timestamp: DateTime.makeUnsafe(started),
                callID: part.callID,
                command: input.command,
              })
            }
            return { msg, part, cwd: ctx.directory }
          }).pipe(Effect.ensuring(markReady))

          const cfg = yield* config.get()
          const sh = Shell.preferred(cfg.shell)
          const args = Shell.args(sh, input.command, cwd)
          let output = ""
          let aborted = false

          const finish = Effect.uninterruptible(
            Effect.gen(function* () {
              if (aborted) {
                output += "\n\n" + ["<metadata>", "User aborted the command", "</metadata>"].join("\n")
              }
              const completed = Date.now()
              if (flags.experimentalEventSystem) {
                yield* events.publish(SessionEvent.Shell.Ended, {
                  sessionID: input.sessionID,
                  timestamp: DateTime.makeUnsafe(completed),
                  callID: part.callID,
                  output,
                })
              }
              if (!msg.time.completed) {
                msg.time.completed = completed
                yield* sessions.updateMessage(msg)
              }
              if (part.state.status === "running") {
                part.state = {
                  status: "completed",
                  time: { ...part.state.time, end: completed },
                  input: part.state.input,
                  title: "",
                  metadata: { output, description: "" },
                  output,
                }
                yield* sessions.updatePart(part)
              }
            }),
          )

          const exit = yield* restore(
            Effect.gen(function* () {
              const shellEnv = yield* plugin.trigger(
                "shell.env",
                { cwd, sessionID: input.sessionID, callID: part.callID },
                { env: {} },
              )
              const cmd = ChildProcess.make(sh, args, {
                cwd,
                extendEnv: true,
                env: { ...shellEnv.env, TERM: "dumb" },
                stdin: "ignore",
                forceKillAfter: "3 seconds",
              })
              const handle = yield* spawner.spawn(cmd)
              yield* Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
                Effect.gen(function* () {
                  output += chunk
                  if (part.state.status === "running") {
                    part.state.metadata = { output, description: "" }
                    yield* sessions.updatePart(part)
                  }
                }),
              )
              yield* handle.exitCode
            }).pipe(Effect.scoped, Effect.orDie),
          ).pipe(Effect.exit)

          if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause)) {
            aborted = true
          }
          yield* finish

          if (Exit.isFailure(exit) && !aborted && !Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.failCause(exit.cause)
          }

          return { info: msg, parts: [part] }
        }),
      )
    })

    const getModel = Effect.fn("SessionPrompt.getModel")(function* (
      providerID: ProviderID,
      modelID: ModelID,
      sessionID: SessionID,
    ) {
      const exit = yield* provider.getModel(providerID, modelID).pipe(Effect.exit)
      if (Exit.isSuccess(exit)) return exit.value
      if (Cause.hasInterruptsOnly(exit.cause)) {
        yield* elog.info("model lookup cancelled", { sessionID, providerID, modelID })
        return yield* Effect.interrupt
      }
      const err = Cause.squash(exit.cause)
      if (Provider.ModelNotFoundError.isInstance(err)) {
        const hint = err.suggestions?.length ? ` Did you mean: ${err.suggestions.join(", ")}?` : ""
        yield* bus.publish(Session.Event.Error, {
          sessionID,
          error: new NamedError.Unknown({
            message: `Model not found: ${err.providerID}/${err.modelID}.${hint}`,
          }).toObject(),
        })
      }
      return yield* Effect.die(err)
    })

    const currentModel = Effect.fnUntraced(function* (sessionID: SessionID) {
      const current = Database.use((db) =>
        db.select({ model: SessionTable.model }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
      )
      if (current?.model) {
        return {
          providerID: ProviderID.make(current.model.providerID),
          modelID: ModelID.make(current.model.id),
          ...(current.model.variant && current.model.variant !== "default" ? { variant: current.model.variant } : {}),
        }
      }
      const match = yield* sessions
        .findMessage(sessionID, (m) => m.info.role === "user" && !!m.info.model)
        .pipe(Effect.orDie)
      if (Option.isSome(match) && match.value.info.role === "user") return match.value.info.model
      return yield* provider.defaultModel().pipe(Effect.orDie)
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (input: PromptInput) {
      const agentName = input.agent
      const ag = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!ag) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const current = Database.use((db) =>
        db
          .select({ agent: SessionTable.agent, model: SessionTable.model })
          .from(SessionTable)
          .where(eq(SessionTable.id, input.sessionID))
          .get(),
      )
      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !input.variant && ag.variant && same
          ? yield* provider
              .getModel(model.providerID, model.modelID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined
      const variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)

      const info: MessageV2.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
      }

      if (current?.agent !== info.agent) {
        yield* events.publish(SessionEvent.AgentSwitched, {
          sessionID: input.sessionID,
          timestamp: DateTime.makeUnsafe(info.time.created),
          agent: info.agent,
        })
      }
      if (
        current?.model?.providerID !== info.model.providerID ||
        current.model.id !== info.model.modelID ||
        (current.model.variant === "default" ? undefined : current.model.variant) !== info.model.variant
      ) {
        yield* events.publish(SessionEvent.ModelSwitched, {
          sessionID: input.sessionID,
          timestamp: DateTime.makeUnsafe(info.time.created),
          model: {
            id: ModelV2.ID.make(info.model.modelID),
            providerID: ProviderV2.ID.make(info.model.providerID),
            variant: ModelV2.VariantID.make(info.model.variant ?? "default"),
          },
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends MessageV2.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<MessageV2.Part>): MessageV2.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })
      const hookInjectionMetadata = (metadata?: Record<string, any>) => {
        const next: Record<string, any> = {
          ...metadata,
          kind: "hook-injection",
        }
        if (typeof next.hook !== "string" || !next.hook.trim()) delete next.hook
        return next
      }
      const markHookInjectedText = (part: Draft<MessageV2.TextPart>): Draft<MessageV2.TextPart> => ({
        ...part,
        synthetic: true,
        metadata: hookInjectionMetadata(part.metadata),
      })
      const injectedTextSegments = (original: string, next: string) => {
        if (next === original) return { before: "", after: "", replacement: false }
        if (next.startsWith(original)) return { before: "", after: next.slice(original.length), replacement: false }
        if (next.endsWith(original)) {
          return { before: next.slice(0, next.length - original.length), after: "", replacement: false }
        }
        const index = original ? next.indexOf(original) : -1
        if (index >= 0) {
          return {
            before: next.slice(0, index),
            after: next.slice(index + original.length),
            replacement: false,
          }
        }
        return { before: "", after: next, replacement: true }
      }
      const separateHookInjectedText = (
        before: Draft<MessageV2.Part>[],
        after: Draft<MessageV2.Part>[],
      ): Draft<MessageV2.Part>[] => {
        const originalText = new Map<string, string>()
        const originalPartIDs = new Set<string>()
        for (const part of before) {
          if (part.id) originalPartIDs.add(part.id)
          if (part.type === "text" && part.id && !part.synthetic) originalText.set(part.id, part.text)
        }

        const next: Draft<MessageV2.Part>[] = []
        for (const part of after) {
          if (part.type !== "text") {
            next.push(part)
            continue
          }

          const original = part.id ? originalText.get(part.id) : undefined
          if (original !== undefined && part.text !== original) {
            const { before, after, replacement } = injectedTextSegments(original, part.text)
            const { id: _id, ...injectedPart } = part
            if (before) {
              next.push(
                markHookInjectedText({
                  ...injectedPart,
                  text: before,
                }),
              )
            }
            next.push({ ...part, text: original, ...(replacement ? { ignored: true } : {}) })
            if (after) {
              next.push(
                markHookInjectedText({
                  ...injectedPart,
                  text: after,
                }),
              )
            }
            continue
          }

          const addedByHook = !part.synthetic && (!part.id || !originalPartIDs.has(part.id))
          next.push(addedByHook ? markHookInjectedText(part) : part)
        }
        return next
      }

      const referenceContextFromFilePart = Effect.fnUntraced(function* (
        part: Extract<PromptInput["parts"][number], { type: "file" }>,
        filepath: string,
      ) {
        const name = part.filename?.replace(/#\d+(?:-\d*)?$/, "")
        if (!name) return
        const slash = name.indexOf("/")
        if (slash === -1) return

        const reference = yield* references.get(name.slice(0, slash))
        if (!reference || reference.kind === "invalid") return
        if (!AppFileSystem.contains(reference.path, filepath)) return

        const target = path.relative(reference.path, filepath).split(path.sep).join("/")
        if (!target || target.startsWith("../") || target === "..") return

        return referenceTextPart({
          reference,
          source: part.source?.text ?? { value: `@${name}`, start: 0, end: name.length + 1 },
          target,
          targetPath: filepath,
        })
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<MessageV2.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            log.info("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<MessageV2.Part>[] = [
              {
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Reading MCP resource: ${part.filename} (${uri})`,
              },
            ]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if ("text" in c && c.text) {
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: c.text,
                  })
                } else if ("blob" in c && c.blob) {
                  const mime = "mimeType" in c ? c.mimeType : part.mime
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `[Binary content: ${mime}]`,
                  })
                }
              }
              pieces.push({ ...part, messageID: info.id, sessionID: input.sessionID })
            } else {
              const error = Cause.squash(exit.cause)
              log.error("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              yield* Issue.report({
                source: "attachment:mcp",
                scope: "tool",
                code: "attachment.read_failed",
                state: "recorded",
                sessionID: input.sessionID,
                messageID: info.id,
                key: `${info.id}:${uri}`,
                message,
                details: uri,
              })
              pieces.push({
                messageID: info.id,
                sessionID: input.sessionID,
                type: "text",
                synthetic: true,
                text: `Failed to read MCP resource ${part.filename}: ${message}`,
              })
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: decodeDataUrl(part.url),
                  },
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              log.info("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              const referenceContext = yield* referenceContextFromFilePart(part, filepath)
              const mime = (yield* fsys.isDir(filepath)) ? "application/x-directory" : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                log.debug("attachment read begin", { sessionID: input.sessionID, filepath, mime })
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<MessageV2.Part>[] = [
                  ...(referenceContext
                    ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                    : []),
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  log.debug("attachment read completed", { sessionID: input.sessionID, filepath, mime })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: result.output,
                  })
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  const message = error instanceof Error ? error.message : String(error)
                  log.warn("attachment read failed; continuing with failure context", {
                    sessionID: input.sessionID,
                    filepath,
                    mime,
                    error: message,
                    recovery: "model-context",
                  })
                  yield* Issue.report({
                    source: "attachment",
                    scope: "tool",
                    code: "attachment.read_failed",
                    state: "recorded",
                    sessionID: input.sessionID,
                    messageID: info.id,
                    key: `${info.id}:${filepath}`,
                    message,
                    details: filepath,
                  })
                  pieces.push({
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                  })
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  const message = error instanceof Error ? error.message : String(error)
                  log.warn("attachment read failed; continuing with failure context", {
                    sessionID: input.sessionID,
                    filepath,
                    mime,
                    error: message,
                    recovery: "model-context",
                  })
                  yield* Issue.report({
                    source: "attachment",
                    scope: "tool",
                    code: "attachment.read_failed",
                    state: "recorded",
                    sessionID: input.sessionID,
                    messageID: info.id,
                    key: `${info.id}:${filepath}`,
                    message,
                    details: filepath,
                  })
                  return [
                    ...(referenceContext
                      ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                      : []),
                    {
                      messageID: info.id,
                      sessionID: input.sessionID,
                      type: "text",
                      synthetic: true,
                      text: `Read tool failed to read ${filepath} with the following error: ${message}`,
                    },
                  ]
                }
                log.debug("attachment read completed", { sessionID: input.sessionID, filepath, mime })
                return [
                  ...(referenceContext
                    ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                    : []),
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: `Called the Read tool with the following input: ${JSON.stringify(args)}`,
                  },
                  {
                    messageID: info.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    text: exit.value.output,
                  },
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              return [
                ...(referenceContext ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }] : []),
                {
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "text",
                  synthetic: true,
                  text: `Called the Read tool with the following input: {"filePath":"${filepath}"}`,
                },
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url:
                    `data:${mime};base64,` +
                    Buffer.from(yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))).toString("base64"),
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          // External advisors are not subagents; never inject task-tool guidance for them.
          if (isAnyConsultMention(part.name)) {
            return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
          }
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            {
              messageID: info.id,
              sessionID: input.sessionID,
              type: "text",
              synthetic: true,
              text:
                " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            },
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      const resolvedParts = yield* Effect.forEach(input.parts, resolvePart, { concurrency: "unbounded" }).pipe(
        Effect.map((x) => x.flat().map(assign)),
      )
      const mentionNames = resolvedParts.flatMap((part) => (part.type === "agent" ? [part.name] : []))
      const gptProMentioned = mentionNames.includes("gpt-pro")
      const gptProFiles = gptProMentioned ? gptProMentionFiles(input.parts) : undefined
      const gptProBackground = gptProMentioned ? gptProBackgroundChoice(input.parts) : undefined
      const consultGuidance = buildConsultMentionGuidance(mentionNames, { gptProFiles, gptProBackground })
      if (consultGuidance) {
        log.info("injecting external consult guidance", {
          sessionID: input.sessionID,
          messageID: info.id,
          mentions: mentionNames.join(","),
          gptProFiles: gptProFiles?.paths.length ?? 0,
          gptProPasted: gptProFiles?.pasted.length ?? 0,
          gptProBackground: gptProBackground ?? "unset",
        })
        resolvedParts.push(
          assign({
            type: "text",
            synthetic: true,
            text: consultGuidance,
            messageID: info.id,
            sessionID: input.sessionID,
            metadata: { kind: CONSULT_MENTION_GUIDANCE_KIND },
          }),
        )
      }
      const beforeChatMessageHook = structuredClone(resolvedParts)
      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )
      const hookSeparatedParts = separateHookInjectedText(beforeChatMessageHook, resolvedParts).map(assign)

      const parts = yield* Effect.forEach(hookSeparatedParts, (part) =>
        part.type === "file" && part.mime.startsWith("image/")
          ? image.normalize(part).pipe(
              Effect.catchIf(
                (error) => error instanceof Image.ResizerUnavailableError,
                () => Effect.succeed(part),
              ),
            )
          : Effect.succeed(part),
      )

      const parsed = decodeMessageInfo(info, { errors: "all", propertyOrder: "original" })
      if (Exit.isFailure(parsed)) {
        log.error("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      parts.forEach((part, index) => {
        const p = decodeMessagePart(part, { errors: "all", propertyOrder: "original" })
        if (Exit.isSuccess(p)) return
        log.error("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      })

      yield* sessions.updateMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)
      const nextPrompt = parts.reduce(
        (result, part) => {
          if (part.type === "text") {
            if (part.synthetic) result.synthetic.push(part.text)
            else result.text.push(part.text)
            const reference = referencePromptMetadata(part.metadata?.reference)
            if (reference) {
              result.references.push(
                new ReferenceAttachment({
                  name: reference.name,
                  kind: reference.kind,
                  uri: reference.path ? pathToFileURL(reference.path).href : undefined,
                  repository: reference.repository,
                  branch: reference.branch,
                  target: reference.target,
                  targetUri: reference.targetPath ? pathToFileURL(reference.targetPath).href : undefined,
                  problem: reference.problem,
                  source: new Source({
                    start: reference.source.start,
                    end: reference.source.end,
                    text: reference.source.value,
                  }),
                }),
              )
            }
          }
          if (part.type === "file") {
            result.files.push(
              new FileAttachment({
                uri: part.url,
                mime: part.mime,
                name: part.filename,
                source: part.source
                  ? new Source({
                      start: part.source.text.start,
                      end: part.source.text.end,
                      text: part.source.text.value,
                    })
                  : undefined,
              }),
            )
          }
          if (part.type === "agent") {
            result.agents.push(
              new AgentAttachment({
                name: part.name,
                source: part.source
                  ? new Source({
                      start: part.source.start,
                      end: part.source.end,
                      text: part.source.value,
                    })
                  : undefined,
              }),
            )
          }
          return result
        },
        {
          text: [] as string[],
          files: [] as FileAttachment[],
          agents: [] as AgentAttachment[],
          references: [] as ReferenceAttachment[],
          synthetic: [] as string[],
        },
      )
      // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
      if (flags.experimentalEventSystem) {
        yield* events.publish(SessionEvent.Prompted, {
          sessionID: input.sessionID,
          timestamp: DateTime.makeUnsafe(info.time.created),
          prompt: {
            text: nextPrompt.text.join("\n"),
            files: nextPrompt.files,
            agents: nextPrompt.agents,
            references: nextPrompt.references,
          },
        })
      }
      for (const text of nextPrompt.synthetic) {
        // TODO(v2): Temporary dual-write while migrating session messages to v2 events.
        if (flags.experimentalEventSystem) {
          yield* events.publish(SessionEvent.Synthetic, {
            sessionID: input.sessionID,
            timestamp: DateTime.makeUnsafe(info.time.created),
            text,
          })
        }
      }

      return { info, parts }
    }, Effect.scoped)

    const sessionInputIDs = (messages: MessageV2.WithParts[]) => [
      ...new Set(
        messages.flatMap((item) =>
          item.parts.flatMap((part) => {
            if (!("metadata" in part)) return []
            const id = part.metadata?.sessionInputID
            return typeof id === "string" ? [id] : []
          }),
        ),
      ),
    ]

    const materializeInbox = Effect.fn("SessionPrompt.materializeInbox")(function* (input: SessionInput.Info) {
      const parent = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      // Inbox IDs are source-event keys. They can be `evt_` IDs, whereas
      // persisted history messages must satisfy the `msg_` schema.
      const messageID = MessageID.ascending(`msg_inbox_${input.id}`)
      const existing = yield* MessageV2.get({ sessionID: input.sessionID, messageID }).pipe(Effect.option)
      const partID = PartID.ascending(`prt_inbox_${input.id}`)

      if (Option.isNone(existing)) {
        const latestUser = yield* sessions
          .findMessage(input.sessionID, (item) => item.info.role === "user")
          .pipe(Effect.orDie)
        const defaultAgent = yield* agents.defaultInfo()
        const agent =
          input.prompt.agent ?? parent.agent ?? (Option.isSome(latestUser) ? latestUser.value.info.agent : undefined)
        const storedModel = input.prompt.model
        const model = storedModel
          ? {
              providerID: ProviderID.make(storedModel.providerID),
              modelID: ModelID.make(storedModel.modelID),
              ...(storedModel.variant ? { variant: storedModel.variant } : {}),
            }
          : parent.model
            ? {
                providerID: parent.model.providerID,
                modelID: parent.model.id,
                ...(parent.model.variant ? { variant: parent.model.variant } : {}),
              }
            : Option.isSome(latestUser) && latestUser.value.info.role === "user"
              ? latestUser.value.info.model
              : yield* currentModel(input.sessionID)
        if (!agent && !defaultAgent) {
          yield* elog.error("inbox materialization deferred — no parent agent", {
            sessionID: input.sessionID,
            inputID: input.id,
            source: "session-input",
          })
          return false
        }
        const info: MessageV2.User = {
          id: messageID,
          role: "user",
          sessionID: input.sessionID,
          // The source event time is diagnostic data, not conversation order.
          // A deferred input becomes actionable when it is materialized.
          // Keep a subsequently submitted real user prompt strictly newer even
          // when both writes land in the same millisecond.
          time: { created: Math.max(0, Date.now() - 1) },
          agent: agent ?? defaultAgent!.name,
          model,
        }
        yield* elog.info("inbox message create start", {
          sessionID: input.sessionID,
          inputID: input.id,
          source: "session-input",
          promotedSeq: input.promotedSeq,
        })
        yield* sessions.updateMessage(info)
      }

      const after = yield* MessageV2.get({ sessionID: input.sessionID, messageID }).pipe(Effect.option)
      if (Option.isNone(after)) return false
      if (!after.value.parts.some((part) => part.id === partID)) {
        yield* sessions.updatePart({
          id: partID,
          messageID,
          sessionID: input.sessionID,
          type: "text",
          text: input.prompt.text,
          synthetic: true,
          metadata: {
            ...input.prompt.metadata,
            sessionInputID: input.id,
            sessionInputSeq: input.admittedSeq,
            sessionInputCreatedAt: input.timeCreated,
          },
        })
      }
      for (const [index, file] of (input.prompt.files ?? []).entries()) {
        const filePartID = PartID.ascending(`prt_inbox_${input.id}_file_${index}`)
        if (
          (yield* MessageV2.get({ sessionID: input.sessionID, messageID }).pipe(Effect.orDie)).parts.some(
            (part) => part.id === filePartID,
          )
        )
          continue
        let url = file.uri
        if (url.startsWith("im-attachment:")) {
          const attachmentID = url.slice("im-attachment:".length)
          const attachment = Database.use((db) =>
            db
              .select({ data: IMAttachmentTable.data })
              .from(IMAttachmentTable)
              .where(eq(IMAttachmentTable.id, attachmentID))
              .get(),
          )
          if (!attachment?.data) continue
          url = `data:${file.mime};base64,${attachment.data.toString("base64")}`
        }
        yield* sessions.updatePart({
          id: filePartID,
          messageID,
          sessionID: input.sessionID,
          type: "file",
          mime: file.mime,
          filename: file.name,
          url,
        })
      }
      yield* elog.info("inbox message committed", {
        sessionID: input.sessionID,
        inputID: input.id,
        source: "session-input",
        promotedSeq: input.promotedSeq,
      })
      return true
    })

    promoteInbox = Effect.fn("SessionPrompt.promoteInbox")(function* (sessionID: SessionID) {
      const replay = yield* inbox.promotedUnacked(sessionID)
      const claimed: SessionInput.Info[] = []
      while (true) {
        const batch = yield* inbox.promote(sessionID)
        if (batch.length === 0) break
        claimed.push(...batch)
      }
      const rows = [...replay, ...claimed].sort((a, b) => {
        const aSeq = a.promotedSeq ?? Number.MAX_SAFE_INTEGER
        const bSeq = b.promotedSeq ?? Number.MAX_SAFE_INTEGER
        return aSeq - bSeq || a.admittedSeq - b.admittedSeq
      })
      if (rows.length === 0) return 0
      let materialized = 0
      for (const row of rows) {
        if (yield* materializeInbox(row)) materialized++
      }
      yield* elog.info("inbox promotion committed", {
        sessionID,
        source: "session-input",
        count: rows.length,
        materialized,
      })
      return materialized
    })

    drainStep = Effect.fn("SessionPrompt.drainStep")(function* (sessionID: SessionID, source: string) {
      const match = yield* sessionOwnerMatch(sessionID)
      if (!match.owned) {
        // Math-worker sessions live in problem workspaces while the parent HTTP
        // API runs in the project root. Skip non-owner drain cleanly unless
        // explicitly invoked by an owner-scoped caller.
        if (source === "explicit-drain") {
          yield* requireSessionOwner(sessionID, "inbox-drain")
        }
        yield* elog.info("inbox drain skipped for non-owner instance", {
          sessionID,
          source,
          ambientDirectory: match.ambientDirectory,
          ownerDirectory: match.ownerDirectory,
        })
        return
      }
      if (match.session.time.archived) return
      const outstanding = [...(yield* inbox.pending(sessionID)), ...(yield* inbox.promotedUnacked(sessionID))]
      if (outstanding.length === 0) return
      const onlyPro =
        outstanding.length > 0 && outstanding.every((row) => row.prompt.metadata?.kind === gptProNotificationKind)
      if (onlyPro && (yield* backgroundPro.suppressed(sessionID))) return
      return yield* RunScope.execute(sessionID, "native", drainOwned(sessionID, source))
    })

    const drainOwned = Effect.fn("SessionPrompt.drainOwned")(function* (sessionID: SessionID, source: string) {
      const { ctx, session } = yield* requireSessionOwner(sessionID, "inbox-drain")
      if (session.time.archived) return
      yield* elog.info("inbox drain owner verified", {
        sessionID,
        source,
        directory: ctx.directory,
        projectID: ctx.project.id,
      })

      while (true) {
        const runnerBusy = yield* state.isBusy(sessionID)
        const currentStatus = yield* status.get(sessionID)
        // drainOwned already holds the run lease. Historical rows cannot own it.
        if (runnerBusy || currentStatus.type !== "idle") {
          const inputs = [...(yield* inbox.pending(sessionID)), ...(yield* inbox.promotedUnacked(sessionID))]
          const hasPro = inputs.some((row) => row.prompt.metadata?.kind === gptProNotificationKind)
          if (hasPro) {
            const pendingQuestion = (yield* question.list()).some((item) => item.sessionID === sessionID)
            if (pendingQuestion) {
              // The next loop boundary or idle drain will consume these rows.
              yield* elog.info("inbox drain deferred", { sessionID, source, reason: "pending-question" })
              return
            }
            const materialized = yield* promoteInbox(sessionID)
            yield* elog.info("background Pro progress materialized without interrupting active run", {
              sessionID,
              materialized,
            })
          }
          yield* elog.info("inbox drain deferred", {
            sessionID,
            source,
            reason: "busy",
          })
          return
        }

        // Full stop pauses automatic inbox wake-ups until the next explicit
        // user prompt or direct drain call.
        if (source !== "explicit-drain" && (yield* state.getDrainPolicy(sessionID)) === "paused") {
          yield* elog.info("inbox drain skipped while paused after full stop", { sessionID, source })
          return
        }

        const materialized = yield* promoteInbox(sessionID)
        if (materialized === 0) return
        yield* elog.info("inbox loop started", {
          sessionID,
          source,
          reason: "idle-drain",
        })
        const exit = yield* state
          .ensureRunning(sessionID, lastAssistant(sessionID), runLoop(sessionID))
          .pipe(Effect.exit)
        if (Exit.isFailure(exit)) {
          yield* elog.warn("inbox loop failed; pending notifications retained", {
            sessionID,
            source,
            reason: Cause.pretty(exit.cause),
          })
          return
        }
        if ((yield* inbox.promotedUnacked(sessionID)).length > 0) {
          yield* elog.warn("inbox loop ended with unclaimed notifications", {
            sessionID,
            source,
          })
          return
        }
      }
    })

    const ensureInboxRecovery = Effect.fn("SessionPrompt.ensureInboxRecovery")(function* (exclude?: SessionID) {
      yield* ensureDrainRegistered()
      const data = yield* InstanceState.get(inboxRecovery)
      if (data.initialized) return
      data.initialized = true
      const ctx = yield* InstanceState.context
      const sessionsWithPending = yield* inbox.pendingSessions(ctx.directory)
      yield* elog.info("inbox recovery pending sessions", {
        source: "session-input",
        directory: ctx.directory,
        projectID: ctx.project.id,
        count: sessionsWithPending.length,
      })
      for (const sessionID of sessionsWithPending) {
        if (sessionID === exclude) continue
        yield* sessions.finalizeOrphanedAssistant(sessionID, {}).pipe(Effect.ignore)
        yield* scheduleDrain(sessionID, "startup-recovery")
      }
    })

    yield* Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      yield* Effect.logInfo("initializing session input recovery").pipe(Effect.annotateLogs("directory", ctx.directory))
      yield* ensureInboxRecovery()
    }).pipe(Effect.forkIn(scope, { startImmediately: true }))

    const launchPrompt = Effect.fn("SessionPrompt.launchPrompt")(function* (input: PromptInput) {
      yield* prompt(input).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (Cause.hasInterruptsOnly(cause)) return
            yield* elog.error("session launch prompt failed", { sessionID: input.sessionID, cause })
            yield* bus.publish(Session.Event.Error, {
              sessionID: input.sessionID,
              error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
            })
          }),
        ),
        Effect.interruptible,
        Effect.forkIn(scope, { startImmediately: true }),
      )
    })

    const prompt: (input: PromptInput) => Effect.Effect<MessageV2.WithParts, Image.Error> = Effect.fn(
      "SessionPrompt.prompt",
    )(function* (input: PromptInput) {
      SessionLineage.assertReady(input.sessionID)
      SessionLineage.seedText(input.sessionID)
      const existing = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (existing.external) {
        throw new Error("External CLI sessions only accept external-control operations")
      }
      const admitted = SessionLineage.byTarget(input.sessionID)?.seed
      if (input.messageID && admitted?.messageID === input.messageID && admitted.delivery === "admitted") {
        yield* requireSessionOwner(input.sessionID, "fork-seed-replay")
        const replay = yield* sessions
          .findMessage(
            input.sessionID,
            (m) =>
              m.info.id === input.messageID || (m.info.role === "assistant" && m.info.parentID === input.messageID),
          )
          .pipe(Effect.orDie)
        if (Option.isSome(replay)) return replay.value
      }
      if (existing.channel) {
        yield* requireSessionOwner(input.sessionID, "channel-prompt")
        yield* ensureBackgroundProSubscription()
        yield* elog.info("prompt routed to external channel", {
          sessionID: input.sessionID,
          advisor: existing.channel.advisor,
        })
        return yield* channel.prompt(input, {
          onTurnStart: ({ providerID, modelID, replaceable }) =>
            Effect.gen(function* () {
              const current = yield* sessions.get(input.sessionID).pipe(Effect.option)
              if (Option.isNone(current)) return
              if (!Session.isDefaultTitle(current.value.title) && !replaceable?.(current.value.title)) {
                yield* elog.info("channel title generation skipped (non-default title)", {
                  sessionID: input.sessionID,
                  title: current.value.title,
                })
                return
              }
              const msgs = yield* sessions.messages({ sessionID: input.sessionID }).pipe(Effect.orDie)
              yield* elog.info("channel title generation scheduled", {
                sessionID: input.sessionID,
                advisor: existing.channel!.advisor,
                providerID,
                modelID,
                messageCount: msgs.length,
              })
              yield* title({
                session: current.value,
                history: msgs,
                providerID,
                modelID,
                replaceable,
              }).pipe(Effect.ignore, Effect.forkIn(scope))
            }),
        })
      }
      return yield* RunScope.execute(input.sessionID, "native", prepareNative(input))
    })

    const prepareNative = Effect.fn("SessionPrompt.prepareNative")(function* (input: PromptInput) {
      const revision = yield* state.revision(input.sessionID, lastAssistant(input.sessionID))
      yield* elog.info("prompt preparation registered", { sessionID: input.sessionID, revision })
      yield* ensureBackgroundShellSubscription()
      if (!input.noReply) {
        yield* state.setDrainPolicy(input.sessionID, "auto")
        yield* backgroundPro.suppress(input.sessionID, false, false)
      }
      yield* ensureInboxRecovery(input.sessionID)
      const { session } = yield* requireSessionOwner(input.sessionID, "prompt")
      if (session.time.archived) {
        yield* elog.warn("prompt called on archived session — returning last assistant", {
          sessionID: input.sessionID,
        })
        return yield* lastAssistant(input.sessionID)
      }
      const currentStatus = yield* status.get(input.sessionID)
      yield* elog.info("prompt admission", {
        sessionID: input.sessionID,
        status: currentStatus.type,
        noReply: input.noReply === true,
      })
      if (currentStatus.type === "idle") {
        yield* sessions.finalizeOrphanedAssistant(input.sessionID, {
          staleAfterMs: Session.ORPHANED_ASSISTANT_STALE_AFTER_MS,
        })
      }
      const message = yield* history.withLock(
        input.sessionID,
        Effect.gen(function* () {
          if (revision !== (yield* state.revision(input.sessionID, lastAssistant(input.sessionID)))) {
            yield* elog.info("prompt preparation cancelled before message write", {
              sessionID: input.sessionID,
              revision,
            })
            return
          }
          const { session: current } = yield* requireSessionOwner(input.sessionID, "prompt-write")
          yield* revert.cleanup(current)
          // Keep cleanup and the new trigger in the same history mutation.
          yield* promoteInbox(input.sessionID)
          const message = yield* createUserMessage(input)
          SessionLineage.admitSeed(input.sessionID, message.info.id)
          if (!input.noReply) yield* state.enqueue(input.sessionID, message.info.id)
          yield* sessions.touch(input.sessionID)
          yield* elog.info("prompt message written", { sessionID: input.sessionID, messageID: message.info.id })
          return message
        }),
      )
      if (!message) return yield* lastAssistant(input.sessionID)

      const permissions: Permission.Rule[] = []
      for (const [t, enabled] of Object.entries(input.tools ?? {})) {
        permissions.push({ permission: t, action: enabled ? "allow" : "deny", pattern: "*" })
      }
      if (permissions.length > 0) {
        session.permission = permissions
        yield* sessions.setPermission({ sessionID: session.id, permission: permissions })
      }

      if (input.noReply === true) return message
      yield* elog.info("prompt entering runner", { sessionID: input.sessionID, revision })
      const response = yield* loop({ sessionID: input.sessionID }, revision)
      const responseParentID = response.info.role === "assistant" ? response.info.parentID : undefined
      yield* elog.info("prompt loop returned", {
        sessionID: input.sessionID,
        messageID: message.info.id,
        responseID: response.info.id,
        responseParentID,
      })
      if (responseParentID === message.info.id) return response

      // An active runner can finish before selecting this queued prompt.
      // Retry while this remains the newest user message.
      const latest = yield* sessions
        .findMessage(input.sessionID, (item) => item.info.role === "user")
        .pipe(Effect.orDie)
      if (Option.isNone(latest) || latest.value.info.id !== message.info.id) return response
      yield* elog.info("retrying prompt after coalesced run", {
        sessionID: input.sessionID,
        messageID: message.info.id,
        responseID: response.info.id,
      })
      return yield* loop({ sessionID: input.sessionID }, revision)
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    const runLoop: (sessionID: SessionID) => Effect.Effect<MessageV2.WithParts> = Effect.fn("SessionPrompt.run")(
      function* (sessionID: SessionID) {
        yield* RunRequest.listen(scope, (request) => {
          if (request.action === "after-step") return state.armStopAfterStep(sessionID, request.messageID)
          if (request.action === "clear-step") return state.clearStopAfterStep(sessionID)
          return cancel(sessionID, { mode: request.action })
        })
        const { ctx, session: ownedSession } = yield* requireSessionOwner(sessionID, "run-loop")
        if (ownedSession.channel) throw new Error("External sessions require the session channel runner")
        const slog = elog.with({ sessionID })
        let structured: unknown
        let step = 0
        let compactRetries = 0
        let session = ownedSession

        while (true) {
          // Re-fetch session to check latest archived status
          session = yield* sessions.get(sessionID).pipe(Effect.orDie)
          if (session.time.archived) {
            yield* slog.info("exiting loop — session archived", { archived: session.time.archived })
            break
          }

          yield* state.clearRetry(sessionID)
          yield* slog.info("loop", { step })
          if ((yield* inbox.pending(sessionID)).some((row) => row.prompt.metadata?.kind === gptProNotificationKind)) {
            yield* promoteInbox(sessionID)
          }

          const snapshot = yield* history.withLock(sessionID, Effect.gen(function* () {
            const messages = yield* MessageV2.filterCompactedEffect(sessionID)
            const latest = MessageV2.latest(messages)
            if (latest.user) yield* state.selectTurn(sessionID, latest.user.id)
            return { messages, latest }
          }))
          let msgs = snapshot.messages
          const materializedSessionInputIDs = sessionInputIDs(msgs)
          // Materialized IDs remain in message history after claim. Only rows that are
          // still promoted-unacked may keep the loop alive and enter the next model input.
          const unackedSessionInputIDs = new Set((yield* inbox.promotedUnacked(sessionID)).map((input) => input.id))
          const pendingSessionInputIDs = materializedSessionInputIDs.filter((id) => unackedSessionInputIDs.has(id))
          yield* slog.info("loop inbox snapshot", {
            materializedCount: materializedSessionInputIDs.length,
            unackedCount: unackedSessionInputIDs.size,
            pendingCount: pendingSessionInputIDs.length,
          })

          const { user: lastUser, assistant: lastAssistant, finished: lastFinished, tasks } = snapshot.latest
          const truncatedResponses = outputLimitStreak(msgs)

          if (!lastUser) throw new Error("No user message found in stream. This should never happen.")

          const imSource =
            (yield* ScheduledTaskUnattended.IMContextRef) ||
            (msgs
              .find((m) => m.info.id === lastUser.id)
              ?.parts.some((p) => p.type === "text" && !!p.metadata?.imSource) ??
              false)
          const unattended = (yield* ScheduledTaskUnattended.ContextRef) || imSource
          const origin = msgs
            .find((m) => m.info.id === lastUser.id)
            ?.parts.find((p) => p.type === "text" && p.metadata?.imMessageID)
          const imMessageID =
            (yield* ScheduledTaskUnattended.IMMessageRef) ??
            (origin?.type === "text" && typeof origin.metadata?.imMessageID === "string"
              ? origin.metadata.imMessageID
              : undefined)

          yield* slog.info("loop latest", {
            lastUserID: lastUser.id,
            lastUserCreated: lastUser.time.created,
            lastAssistantID: lastAssistant?.id,
            lastAssistantCreated: lastAssistant?.time.created,
            lastAssistantParent: lastAssistant?.parentID,
            lastAssistantFinish: lastAssistant?.finish,
            lastAssistantCompleted: lastAssistant?.time.completed,
          })

          const lastAssistantMsg = msgs.findLast(
            (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
          )
          if (
            lastAssistant &&
            pendingSessionInputIDs.length === 0 &&
            lastAssistant.parentID === lastUser.id &&
            typeof lastAssistant.time.completed !== "number"
          ) {
            yield* slog.warn("exiting loop because an assistant message is already active", {
              messageID: lastAssistant.id,
              parentID: lastUser.id,
            })
            break
          }
          // Some providers return "stop" even when the assistant message contains tool calls.
          // Keep the loop running so tool results can be sent back to the model.
          // Skip provider-executed tool parts — those were fully handled within the
          // provider's stream (e.g. DWS Agent Platform) and don't need a re-loop.
          const hasToolCalls =
            lastAssistantMsg?.parts.some((part) => part.type === "tool" && !part.metadata?.providerExecuted) ?? false

          if (
            latestUserIsTerminallyHandled({
              lastUser,
              lastAssistant,
              hasToolCalls,
              pendingSessionInputCount: pendingSessionInputIDs.length,
              pendingTaskCount: tasks.length,
            })
          ) {
            yield* slog.info("exiting loop — latest user already terminally handled", {
              lastUserID: lastUser.id,
              lastUserCreated: lastUser.time.created,
              lastAssistantID: lastAssistant?.id,
              lastAssistantCreated: lastAssistant?.time.created,
              lastAssistantFinish: lastAssistant?.finish,
            })
            break
          }

          step++
          if (step === 1)
            yield* title({
              session,
              modelID: lastUser.model.modelID,
              providerID: lastUser.model.providerID,
              history: msgs,
            }).pipe(Effect.ignore, Effect.forkIn(scope))

          const model = yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID)
          const task = tasks.pop()

          if (task?.type === "subtask") {
            yield* handleSubtask({ task, model, lastUser, sessionID, session, msgs }).pipe(
              Effect.provideService(ScheduledTaskUnattended.ContextRef, unattended),
              Effect.provideService(ScheduledTaskUnattended.IMContextRef, imSource),
              Effect.provideService(ScheduledTaskUnattended.IMMessageRef, imMessageID),
            )
            continue
          }

          if (task?.type === "compaction") {
            if (compactRetries >= MAX_COMPACTION_RETRIES) {
              yield* slog.warn("exiting loop — max compaction retries exceeded", { compactRetries })
              yield* bus.publish(Session.Event.Error, {
                sessionID,
                error: new NamedError.Unknown({
                  message:
                    "Automatic context recovery exhausted its retry budget. Reduce the context or start a new session.",
                }).toObject(),
              })
              break
            }
            compactRetries++
            const result = yield* compaction.process({
              messages: msgs,
              parentID: lastUser.id,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
            })
            if (result === "stop") break
            continue
          }

          if (
            lastFinished &&
            lastFinished.summary !== true &&
            (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model }))
          ) {
            if (compactRetries >= MAX_COMPACTION_RETRIES) {
              yield* slog.warn("exiting loop — max compaction retries exceeded (overflow)", { compactRetries })
              yield* bus.publish(Session.Event.Error, {
                sessionID,
                error: new NamedError.Unknown({
                  message: "Context overflow could not be recovered within the compaction budget.",
                }).toObject(),
              })
              break
            }
            compactRetries++
            yield* compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true })
            continue
          }

          const agent = yield* agents.get(lastUser.agent)
          if (!agent) {
            const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
            const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
            const error = new NamedError.Unknown({ message: `Agent not found: "${lastUser.agent}".${hint}` })
            yield* bus.publish(Session.Event.Error, { sessionID, error: error.toObject() })
            throw error
          }
          const maxSteps = agent.steps ?? Infinity
          const isLastStep = step >= maxSteps
          msgs = yield* SessionReminders.apply({ messages: msgs, agent, session }).pipe(
            Effect.provideService(RuntimeFlags.Service, flags),
            Effect.provideService(AppFileSystem.Service, fsys),
            Effect.provideService(Session.Service, sessions),
          )

          // Project-task context: durable synthetic part on the current user message so
          // (1) the model receives it via toModelMessages and (2) the UI can render
          // InjectedPrompt. Prefer this over system-only inject (invisible + easy to skip).
          // Subagent sessions inherit mount from the parent via TaskTool; audience differs.
          if (session.injectTaskContext && session.mountedTaskID) {
            const taskID = session.mountedTaskID
            // Use the service (not the low-level repository) so the brief is
            // hydrated from `.project-tasks/<taskID>/prd.md` before injection.
            const detail = yield* projectTasks.detail(taskID).pipe(Effect.option)
            const hydrated = Option.getOrUndefined(detail)
            if (hydrated) {
              const injectState = getTaskContextInjectState(sessionID)
              const hasDurablePart = hasProjectTaskInjectionPart(msgs, hydrated.id)
              const audience = session.parentID ? ("subagent" as const) : ("parent" as const)
              const uiLocale = getContextLocale(sessionID)
              const locale = audience === "subagent" ? projectTaskContextLocale(uiLocale) : "en"
              const workspaceFiles =
                audience === "parent"
                  ? yield* Effect.promise(() => listTaskWorkspaceFiles(taskFilesAnchor(ctx), hydrated.id))
                  : []
              const decision = decideProjectTaskInject({
                detail: hydrated,
                state: injectState,
                hasDurablePart,
                workspaceFiles,
                audience,
                locale,
              })
              yield* slog.info("project-task inject decide", {
                taskID: hydrated.id,
                title: hydrated.title,
                mode: decision.mode,
                audience,
                contextScope: audience === "subagent" ? "project-background" : "project-rollup",
                uiLocale,
                locale,
                workspaceDirectory: hydrated.workspaceDirectory,
                workspaceFiles: workspaceFiles.length,
                hasDurablePart,
                injectEnabled: !!session.injectTaskContext,
                fullIds: injectState.fullInjectedTaskIDs.join(",") || "none",
              })
              if (decision.mode !== "skip") {
                const userMsg = msgs.findLast((m) => m.info.role === "user")
                if (userMsg) {
                  const part = yield* sessions.updatePart({
                    id: PartID.ascending(),
                    messageID: userMsg.info.id,
                    sessionID,
                    type: "text",
                    text: decision.text,
                    synthetic: true,
                    metadata: {
                      kind: PROJECT_TASK_INJECTION_KIND,
                      mode: decision.mode,
                      audience,
                      locale,
                      taskID: hydrated.id,
                      taskName: hydrated.title,
                    },
                  })
                  userMsg.parts.push(part)
                  // Bookkeeping only after the durable part exists (survives abort/retry).
                  setTaskContextInjectState(sessionID, decision.next)
                  yield* slog.info("project-task inject applied", {
                    taskID: hydrated.id,
                    mode: decision.mode,
                    audience,
                    partID: part.id,
                    messageID: userMsg.info.id,
                    chars: decision.text.length,
                  })
                } else {
                  yield* slog.warn("project-task inject skipped — no user message", { taskID: hydrated.id })
                }
              }
            } else {
              yield* slog.warn("project-task inject skipped — task detail missing", { taskID })
            }
          }

          const msg: MessageV2.Assistant = {
            id: MessageID.ascending(),
            parentID: lastUser.id,
            role: "assistant",
            mode: agent.name,
            agent: agent.name,
            variant: lastUser.model.variant,
            path: { cwd: ctx.directory, root: ctx.worktree },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            time: { created: Date.now() },
            sessionID,
          }
          yield* sessions.updateMessage(msg)

          // Interrupted assistant finalizer. When the interrupt carries the
          // graceful-abort latch (queue flush / intervention), finalize as a
          // plain completion so the timeline shows no "interrupted" marker —
          // matching the in-stream graceful path in the processor.
          const finalizeInterruptedAssistant = Effect.gen(function* () {
            const graceful = yield* state.consumeGracefulAbort(sessionID)
            yield* sessions.finalizeOrphanedAssistant(sessionID, {
              abortSource: graceful ? "queue-flush" : "processor-interrupted",
              error: !graceful,
            })
          })

          const handle = yield* processor
            .create({
              assistantMessage: msg,
              sessionID,
              model,
            })
            .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

          const outcome: "break" | "continue" = yield* Effect.gen(function* () {
            yield* state.startStep(msg)
            const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
            const bypassAgentCheck =
              lastUserMsg?.parts.some((part) => part.type === "agent" && !isAnyConsultMention(part.name)) ?? false
            if (unattended) yield* slog.info("turn running unattended", { sessionID, imSource })
            const promptOps = yield* ops()

            const tools = isLastStep
              ? {}
              : yield* SessionTools.resolve({
                  getSession: sessions.get,
                  agent,
                  session,
                  model,
                  processor: handle,
                  bypassAgentCheck,
                  messages: msgs,
                  promptOps,
                  launchPrompt,
                  unattended,
                  imSource,
                  imMessageID,
                }).pipe(
                  Effect.provideService(Plugin.Service, plugin),
                  Effect.provideService(Permission.Service, permission),
                  Effect.provideService(ToolRegistry.Service, registry),
                  Effect.provideService(MCP.Service, mcp),
                  Effect.provideService(Truncate.Service, truncate),
                )

            if (!isLastStep && lastUser.format?.type === "json_schema") {
              tools["StructuredOutput"] = createStructuredOutputTool({
                schema: lastUser.format.schema,
                onSuccess(output) {
                  structured = output
                },
              })
            }

            if (step === 1)
              yield* summary.summarize({ sessionID, messageID: lastUser.id }).pipe(Effect.ignore, Effect.forkIn(scope))

            const codeMode = yield* CodeModeState.prepare({
              sessionID,
              messageID: msg.id,
              user: lastUser,
              messages: msgs,
              catalog: SessionTools.codeModeCatalog(tools),
            })
            const guidance = yield* SessionInstructionState.prepare({
              sessionID,
              messageID: msg.id,
              user: lastUser,
              messages: codeMode.messages,
              sources: [
                instruction.source(msgs),
                sys.skillSource(agent, session.permission ?? [], !!tools.skill && lastUser.tools?.skill !== false),
              ],
            }).pipe(
              Effect.tapError((error) =>
                Effect.gen(function* () {
                  handle.message.error = new NamedError.Unknown({ message: error.message }).toObject()
                  handle.message.finish = "error"
                  handle.message.time.completed = Date.now()
                  yield* sessions.updateMessage(handle.message)
                  yield* bus.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                }),
              ),
              Effect.orDie,
            )
            const requestMessages = guidance.messages
            yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: requestMessages })

            const [env, modelMsgs] = yield* Effect.all([
              sys.environment(model),
              MessageV2.toModelMessagesEffect(requestMessages, model),
            ])
            // Consumption means these durable notification messages have been
            // assigned to this exact model-input snapshot. Provider failure or
            // cancellation after this point must not make them look unconsumed.
            if (pendingSessionInputIDs.length > 0) {
              const claimed = yield* inbox.claim(sessionID, pendingSessionInputIDs)
              if (claimed.rows.length !== pendingSessionInputIDs.length) {
                yield* slog.warn("exiting loop — pending inbox prefix was not fully claimable", {
                  pendingCount: pendingSessionInputIDs.length,
                  claimedCount: claimed.rows.length,
                  consumedSeq: claimed.consumedSeq,
                })
                yield* sessions.finalizeOrphanedAssistant(sessionID, { abortSource: "processor-interrupted" })
                return "break" as const
              }
            }
            const system = [...(codeMode.system ? [codeMode.system] : []), ...guidance.system, ...env]
            // Project-task context is attached as a durable user-message synthetic part
            // earlier in the loop (see project-task inject above), so it is already in
            // modelMsgs via toModelMessages — do not also push into system.
            const format = lastUser.format ?? { type: "text" as const }
            if (!isLastStep && format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
            const result = yield* handle
              .process({
                user: lastUser,
                agent,
                permission: session.permission,
                sessionID,
                parentSessionID: session.parentID,
                system,
                messages: [
                  ...modelMsgs,
                  ...(truncatedResponses > 0 && !hasToolCalls
                    ? [{ role: "user" as const, content: OUTPUT_LIMIT_PROMPT }]
                    : []),
                  ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS }] : []),
                ],
                tools,
                model,
                toolChoice: isLastStep ? "none" : format.type === "json_schema" ? "required" : undefined,
              })
              .pipe(Effect.provideService(ScheduledTaskUnattended.ContextRef, unattended))

            if (structured !== undefined) {
              handle.message.structured = structured
              handle.message.finish = handle.message.finish ?? "stop"
              yield* sessions.updateMessage(handle.message)
              return "break" as const
            }

            if (isLastStep && format.type === "json_schema" && !handle.message.error) {
              handle.message.error = new MessageV2.StructuredOutputError({
                message: "Model did not produce structured output before reaching the step limit",
                retries: 0,
              }).toObject()
              yield* sessions.updateMessage(handle.message)
              yield* bus.publish(Session.Event.Error, { sessionID, error: handle.message.error })
              return "break" as const
            }

            if (handle.message.finish === "length" && result !== "stop" && !isLastStep) {
              if (truncatedResponses >= MAX_OUTPUT_LIMIT_CONTINUATIONS) {
                yield* slog.warn("output limit continuation exhausted", { truncatedResponses })
                handle.message.error = new NamedError.Unknown({
                  message: "Response still truncated after two output token limit continuations",
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* bus.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
              yield* slog.info("continuing after output token limit", {
                continuation: truncatedResponses + 1,
                maximum: MAX_OUTPUT_LIMIT_CONTINUATIONS,
              })
            }

            const finished =
              handle.message.finish && !["tool-calls", "unknown", "length"].includes(handle.message.finish)
            if (finished && !handle.message.error) {
              if (format.type === "json_schema") {
                handle.message.error = new MessageV2.StructuredOutputError({
                  message: "Model did not produce structured output",
                  retries: 0,
                }).toObject()
                yield* sessions.updateMessage(handle.message)
                yield* bus.publish(Session.Event.Error, { sessionID, error: handle.message.error })
                return "break" as const
              }
            }

            if (isLastStep) return "break" as const
            if (handle.stopAfterStepHit || (yield* state.consumeStopAfterStep(sessionID, handle.message.id))) {
              yield* slog.info("loop stopping due to stop-after-step", { messageID: handle.message.id })
              return "break" as const
            }
            if (result === "stop") return "break" as const
            if (result === "compact") {
              if (compactRetries >= MAX_COMPACTION_RETRIES) {
                yield* slog.warn("exiting loop — max compaction retries exceeded (process)", { compactRetries })
                yield* bus.publish(Session.Event.Error, {
                  sessionID,
                  error: new NamedError.Unknown({
                    message: "Automatic context recovery exhausted its retry budget.",
                  }).toObject(),
                })
                return "break" as const
              }
              compactRetries++
              const midTurn =
                handle.message.finish === "tool-calls" ||
                MessageV2.parts(handle.message.id).some(
                  (part) => part.type === "tool" && !part.metadata?.providerExecuted,
                )
              yield* compaction.create({
                sessionID,
                agent: lastUser.agent,
                model: lastUser.model,
                auto: true,
                overflow: !handle.message.finish && !midTurn,
                midTurn,
              })
            } else {
              compactRetries = 0
            }
            return "continue" as const
          }).pipe(
            Effect.provideService(ScheduledTaskUnattended.ContextRef, unattended),
            Effect.provideService(ScheduledTaskUnattended.IMContextRef, imSource),
            Effect.provideService(ScheduledTaskUnattended.IMMessageRef, imMessageID),
            Effect.ensuring(instruction.clear(handle.message.id)),
            Effect.onInterrupt(() => finalizeInterruptedAssistant),
          )
          if (outcome === "break") break
          continue
        }

        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
        return yield* lastAssistant(sessionID)
      },
    )

    const loop: (input: LoopInput, revision?: number) => Effect.Effect<MessageV2.WithParts> = Effect.fn(
      "SessionPrompt.loop",
    )(function* (input: LoopInput, revision?: number) {
      yield* ensureBackgroundShellSubscription()
      yield* ensureInboxRecovery()
      const currentStatus = yield* status.get(input.sessionID)
      if (currentStatus.type === "idle") yield* promoteInbox(input.sessionID)
      const unattended = yield* ScheduledTaskUnattended.ContextRef
      const scheduledMode = yield* ScheduledTaskUnattended.ModeRef
      const imSource = yield* ScheduledTaskUnattended.IMContextRef
      const imMessageID = yield* ScheduledTaskUnattended.IMMessageRef
      return yield* state.ensureRunning(
        input.sessionID,
        lastAssistant(input.sessionID),
        runLoop(input.sessionID).pipe(
          Effect.provideService(ScheduledTaskUnattended.ContextRef, unattended),
          Effect.provideService(ScheduledTaskUnattended.ModeRef, scheduledMode),
          Effect.provideService(ScheduledTaskUnattended.IMContextRef, imSource),
          Effect.provideService(ScheduledTaskUnattended.IMMessageRef, imMessageID),
        ),
        revision,
      )
    })

    const backgroundShellMessage = (info: BackgroundShell.Info) => {
      const state = info.status === "completed" ? "completed" : "error"
      const tag = state === "completed" ? "background_shell_result" : "background_shell_error"
      const title =
        state === "completed"
          ? `Background shell completed: ${info.description ?? info.command}`
          : `Background shell failed: ${info.description ?? info.command}`
      return [
        title,
        `background_shell_id: ${info.id}`,
        `pty_id: ${info.ptyID}`,
        `state: ${state}`,
        `exit_code: ${info.exitCode ?? ""}`,
        `command: ${info.command}`,
        `cwd: ${info.cwd}`,
        "",
        `<${tag}>`,
        info.outputTail?.trim() || "(no output)",
        `</${tag}>`,
      ].join("\n")
    }

    const injectBackgroundShellExit = Effect.fn("SessionPrompt.injectBackgroundShellExit")(function* (
      info: BackgroundShell.Info,
    ) {
      if (!info.background || info.observed) return
      if (info.status === "stopped") return
      const parent = yield* sessions.get(info.sessionID).pipe(Effect.option)
      if (Option.isNone(parent)) return
      const state = info.status === "completed" ? "completed" : "error"
      const messageID = MessageID.ascending(`msg_${info.id}_${state}_${info.endedAt ?? ""}`)
      const model = parent.value.model
        ? {
            providerID: parent.value.model.providerID,
            modelID: parent.value.model.id,
            ...(parent.value.model.variant ? { variant: parent.value.model.variant } : {}),
          }
        : yield* currentModel(info.sessionID)
      yield* inbox.admit({
        id: messageID,
        sessionID: info.sessionID,
        source: "background-shell",
        prompt: {
          text: backgroundShellMessage(info),
          agent: parent.value.agent,
          model,
          metadata: {
            kind: "background-shell-injection",
            description: info.description ?? info.command,
            state,
          },
        },
      })
      yield* elog.info("background shell notification admitted", {
        sessionID: info.sessionID,
        inputID: messageID,
        source: "background-shell",
        state,
      })
      yield* scheduleDrain(info.sessionID, "background-shell")
    })

    const backgroundShellSubscriptions = new Set<string>()
    const backgroundProSubscriptions = new Set<string>()
    const ensureBackgroundProSubscription = Effect.fn("SessionPrompt.ensureBackgroundProSubscription")(function* () {
      const ctx = yield* InstanceState.context
      if (backgroundProSubscriptions.has(ctx.directory)) return
      backgroundProSubscriptions.add(ctx.directory)
      backgroundPro.registerDrain((sessionID) => scheduleDrain(sessionID, "background-gpt-pro"))
      yield* elog.info("background Pro notification subscription started", { directory: ctx.directory })
      const poll = Effect.gen(function* () {
        while (true) {
          yield* backgroundPro.poll().pipe(
            Effect.catch((error) =>
              elog.warn("background Pro notification poll failed", {
                directory: ctx.directory,
                error: String(error),
              }),
            ),
          )
          yield* Effect.sleep("2 seconds")
        }
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            backgroundProSubscriptions.delete(ctx.directory)
            yield* elog.info("background Pro notification subscription stopped", { directory: ctx.directory })
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      yield* poll
    })

    const ensureBackgroundShellSubscription = Effect.fn("SessionPrompt.ensureBackgroundShellSubscription")(
      function* () {
        yield* ensureBackgroundProSubscription()
        const ctx = yield* InstanceState.context
        if (backgroundShellSubscriptions.has(ctx.directory)) return
        backgroundShellSubscriptions.add(ctx.directory)
        const backgroundShellEvents = yield* Scope.provide(scope)(bus.subscribe(BackgroundShell.Event.Exited))
        yield* Stream.runForEach(backgroundShellEvents, (event) =>
          injectBackgroundShellExit(event.properties.info),
        ).pipe(
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => backgroundShellSubscriptions.delete(ctx.directory))),
          Effect.forkIn(scope),
        )
      },
    )

    const shell: (input: ShellInput) => Effect.Effect<MessageV2.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      SessionLineage.assertNoPendingSeed(input.sessionID)
      const target = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (target.external) throw new Error("Shell is unavailable in external CLI sessions")
      if (target.channel) throw new Error("Shell is unavailable in external channel sessions")
      yield* ensureBackgroundShellSubscription()
      const ready = yield* Latch.make()
      return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
    })

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      SessionLineage.assertNoPendingSeed(input.sessionID)
      const target = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (target.external) throw new Error("Commands are unavailable in external CLI sessions")
      if (target.channel) throw new Error("Commands are unavailable in external channel sessions")
      yield* ensureBackgroundShellSubscription()
      yield* elog.info("command", { sessionID: input.sessionID, command: input.command, agent: input.agent })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const agentName = cmd.agent ?? input.agent

      const templateCommand = yield* Effect.promise(async () => cmd.template)
      if (templateCommand.includes("\0")) throw new TypeError("Command template cannot contain a NUL byte")
      if (input.arguments.includes("\0")) throw new TypeError("Command arguments cannot contain a NUL byte")
      const needsArgumentTokens = cmd.source !== "skill" && PromptTemplate.usesNumericArguments(templateCommand)
      const args = needsArgumentTokens ? PromptTemplate.argumentsList(input.arguments) : []
      const segments = PromptTemplate.split(templateCommand)
      const values = PromptTemplate.placeholders(templateCommand, input.arguments, args)
      const trustedShellCount = segments.filter((segment) => segment.kind === "shell").length
      log.info("command template validation started", {
        shellBlockCount: trustedShellCount,
        argumentCount: args.length,
        argumentLength: input.arguments.length,
      })

      const bound = new Map<number, { source: string; env: NodeJS.ProcessEnv }>()
      let template: string
      if (trustedShellCount > 0) {
        const cfg = yield* config.get()
        const sh = Shell.preferred(cfg.shell)
        const shellName = Shell.name(sh)
        const instance = yield* InstanceState.context
        for (const [index, segment] of segments.entries()) {
          if (segment.kind !== "shell") continue
          const binding =
            cmd.source === "skill"
              ? { source: segment.value, env: {} as NodeJS.ProcessEnv }
              : PromptTemplate.bindShell(segment.value, input.arguments, args, shellName, templateCommand)
          bound.set(index, binding)
          log.info("trusted template shell validated", {
            index,
            shell: shellName,
            sourceLength: segment.value.length,
            argumentCount: args.length,
          })
        }

        const shellNodes = segments.flatMap((segment, index) =>
          segment.kind === "shell" ? [{ index, binding: bound.get(index)! }] : [],
        )
        for (const { index, binding } of shellNodes) {
          log.info("trusted template shell spawn requested", {
            index,
            shell: shellName,
            sourceLength: binding.source.length,
          })
        }
        const shellResults = yield* Effect.promise(() =>
          Promise.all(
            shellNodes.map(({ binding }) =>
              Process.text([binding.source], {
                shell: sh,
                cwd: instance.directory,
                env: binding.env,
                nothrow: true,
              }),
            ),
          ),
        )
        const completed: string[] = []
        for (const [index, { index: segmentIndex }] of shellNodes.entries()) {
          const result = shellResults[index]!
          completed[segmentIndex] = result.text
          log.info("trusted template shell completed", {
            index: segmentIndex,
            exitCode: result.code,
            outputLength: result.text.length,
          })
        }

        template = segments
          .map((segment, index) => {
            if (segment.kind === "shell") {
              return completed[index] ?? ""
            }
            return cmd.source === "skill" ? segment.value : values.replace(segment.value)
          })
          .join("")

        if (cmd.source === "skill" && input.arguments.trim()) {
          template += "\n\n" + input.arguments
        } else if (cmd.source !== "skill" && !values.hasArguments && !values.hasNumbers && input.arguments.trim()) {
          template += "\n\n" + input.arguments
        }
      } else {
        template = segments
          .map((segment) => (cmd.source === "skill" ? segment.value : values.replace(segment.value)))
          .join("")
        if (cmd.source === "skill" && input.arguments.trim()) template += "\n\n" + input.arguments
        else if (cmd.source !== "skill" && !values.hasArguments && !values.hasNumbers && input.arguments.trim()) {
          template += "\n\n" + input.arguments
        }
      }
      template = template.trim()

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* currentModel(input.sessionID)
      })

      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        const available = (yield* agents.list()).filter((a) => !a.hidden).map((a) => a.name)
        const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Agent not found: "${agentName}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }

      const templateParts = yield* resolvePromptParts(template)
      const commandTemplateParts = templateParts.map((part) => {
        if (part.type !== "text") return part
        return {
          ...part,
          synthetic: true,
          metadata: {
            ...(part.metadata ?? {}),
            kind: "command-injection",
            command: input.command,
            source: cmd.source,
          },
        }
      })
      const commandInvocation = ["/" + input.command, input.arguments.trim()].filter(Boolean).join(" ")
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [
            {
              type: "text" as const,
              text: commandInvocation,
              ignored: true,
              metadata: { kind: "command-invocation", command: input.command, source: cmd.source },
            },
            ...commandTemplateParts,
            ...(input.parts ?? []),
          ]

      const userAgent = isSubtask ? (input.agent ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* currentModel(input.sessionID)
        : taskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* prompt({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: userModel,
        agent: userAgent,
        parts,
        variant: input.variant,
      })
      yield* bus.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    return Service.of({
      cancel,
      flush,
      drain: requestDrain,
      prompt,
      loop,
      shell,
      command,
      resolvePromptParts,
      generateTitle,
      complete,
      prepareStopAfterStep: (sessionID, messageID) =>
        RunRequest.forward(sessionID, { action: "after-step", messageID }).pipe(
          Effect.flatMap((sent) => (sent ? Effect.void : state.armStopAfterStep(sessionID, messageID))),
        ),
      clearStopAfterStep: (sessionID) =>
        RunRequest.forward(sessionID, { action: "clear-step" }).pipe(
          Effect.flatMap((sent) => (sent ? Effect.void : state.clearStopAfterStep(sessionID))),
        ),
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide([
      Browser.defaultLayer,
      SessionRunState.defaultLayer,
      BackgroundGptPro.defaultLayer,
      SessionHistory.defaultLayer,
      SessionChannel.defaultLayer,
    ]),
    Layer.provide(SessionStatus.defaultLayer),
    Layer.provide(SessionCompaction.defaultLayer),
    Layer.provide(SessionProcessor.defaultLayer),
    Layer.provide(Command.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(MCP.defaultLayer),
    Layer.provide(LSP.defaultLayer),
    Layer.provide(ToolRegistry.defaultLayer),
    Layer.provide(Truncate.defaultLayer),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(SessionRevert.defaultLayer),
    Layer.provide(SessionSummary.defaultLayer),
    Layer.provide(Image.defaultLayer),
    Layer.provide(
      Layer.mergeAll(
        EventV2Bridge.defaultLayer,
        Agent.defaultLayer,
        SystemPrompt.defaultLayer,
        LLM.defaultLayer,
        Reference.defaultLayer,
        Question.defaultLayer,
        ProjectTask.defaultLayer,
        SessionInput.defaultLayer,
        BackgroundShell.defaultLayer,
        Bus.layer,
        CrossSpawnSpawner.defaultLayer,
        RuntimeFlags.defaultLayer,
      ),
    ),
  ),
)
const ModelRef = Schema.Struct({
  providerID: ProviderID,
  modelID: ModelID,
})

export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(MessageV2.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      MessageV2.TextPartInput,
      MessageV2.FilePartInput,
      MessageV2.AgentPartInput,
      MessageV2.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
export type PromptInput = Schema.Schema.Type<typeof PromptInput>

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output — the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(MessageV2.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // AI SDK validates args against inputSchema before calling execute()
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
export * as SessionPrompt from "./prompt"
