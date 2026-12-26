import { readFile } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { ContentBlock } from "@agentclientprotocol/sdk"
import * as Log from "@opencode-ai/core/util/log"
import { Cause, Effect, Exit, Fiber } from "effect"
import { display } from "./cli-tool-events"
import type { Config } from "@/config/config"
import type { EffectBridge } from "@/effect/bridge"
import type { Permission } from "@/permission"
import type { ModelID } from "@/provider/schema"
import { ForkError } from "@/session/fork-schema"
import { SessionLineage } from "@/session/lineage"
import type { PromptInput } from "@/session/prompt"
import type { MessageID, SessionID } from "@/session/schema"
import type { Session } from "@/session/session"
import type { TranscriptItem, makeTranscriptProjector } from "@/session/transcript-projector"
import type { Storage } from "@/storage/storage"
import { buildConsultMentionGuidance, gptProBackgroundChoice, gptProMentionFiles } from "@/tool/consult-mention"
import * as ExternalAttachment from "@/tool/external-attachment"
import { pickModel } from "@/tool/external-cli"
import { AcpTranscript } from "./acp-transcript"
import { AcpChannelError } from "./channel-error"
import type { Entry, TurnWork } from "./channel"
import { cliBinding } from "./cli-identity"
import { runCli } from "./cli-runner"
import { forksOnFirstInput } from "@opencode-ai/util/cli-capabilities"
import { beginFork, recordTail, type PendingFork } from "./cli-deferred"
import { historyCuts, piHistoryBinding, readCuts, saveCuts, unsupported } from "./native-cuts"
import type { AcpTurn } from "./turn"
import { checkCancelled } from "./channel-lifecycle"

const log = Log.create({ service: "agent-backend.channel" })

interface Dependencies {
  sessions: Session.Interface
  permission: Permission.Interface
  config: Config.Interface
  storage: Storage.Interface
}

interface CliInput {
  pending?: PendingFork
  session: Session.Info
  info: Config.Info
  userID: MessageID
  text: string
  bridge: EffectBridge.Shape
  projector: ReturnType<typeof makeTranscriptProjector>
  abort: AbortController
  started: number
}

interface ExecuteResult {
  /** Whether the turn reached a boundary eligible for recording a native cut. */
  completed: boolean
  native?: string
}

export function makeChannelExecution({ sessions, permission, config, storage }: Dependencies) {
  const executeCli = Effect.fn("SessionChannel.executeCli")(function* ({
    pending,
    session,
    info,
    userID,
    text,
    bridge,
    projector,
    abort,
    started,
  }: CliInput): Effect.fn.Return<ExecuteResult> {
    const channel = session.channel
    if (channel?.kind !== "cli") throw new Error("Expected a CLI channel")

      let observed: TranscriptItem[] = []
      const item = (text: string): TranscriptItem[] => [{ id: `cli:${userID}`, kind: "message", text }]
      const outcome = yield* Effect.exit(
        Effect.gen(function* () {
          if (info.external_agents?.[channel.advisor]?.enabled === false) throw new Error("CLI integration is disabled")
          // Workspace config may disable a CLI but must not replace the executable or its identity store.
          const binding = cliBinding(session, yield* config.getGlobal(), storage, sessions)
          const transcript = yield* binding.verify
          const bind = pending ? yield* Effect.gen(function* () {
            return yield* beginFork(pending, binding, yield* SessionLineage.Service)
          }).pipe(Effect.provide(SessionLineage.defaultLayer)) : binding.bind
          log.info(`cli turn started session=${session.id} advisor=${binding.advisor} resume=${!!binding.id}`)
          let settled: Promise<void> | undefined
          return yield* Effect.promise((signal) => {
            const running = runCli({
              advisor: binding.advisor,
              mode: channel.mode,
              tools: events => {
                observed = events.map(event => ({...event, id: `${userID}:${event.id}`}))
                return bridge.promise(projector.apply(observed))
              },
              approve: async (name, args, signal) => {
                if (signal.aborted || channel.mode !== "ask") return false
                const details = JSON.stringify(args)
                if (details.length > 16384 || display(details) !== details) return false
                const fiber = bridge.fork(permission.ask({
                  permission: "external_agent_tool", sessionID: session.id, ruleset: session.permission ?? [],
                  patterns: [name], always: [],
                  metadata: { advisor: binding.advisor, backend: "cli", toolCall: { title: name, rawInput: args }, description: details },
                }))
                const cancel = () => bridge.fork(Fiber.interrupt(fiber))
                signal.addEventListener("abort", cancel, { once: true })
                if (signal.aborted) cancel()
                try {
                  await bridge.promise(Fiber.join(fiber))
                  return !signal.aborted
                } catch { return false }
                finally { signal.removeEventListener("abort", cancel) }
              },
              binary: binding.local.binary,
              env: binding.local.env,
              transcript,
              model: binding.advisor === "dsh" ? undefined : pickModel(channel.model, binding.local.model),
              sessionID: binding.id,
              forkFrom: pending?.snapshot.native,
              prompt: text,
              cwd: session.directory,
              signal: AbortSignal.any([abort.signal, signal]),
              beforeSend: pending ? undefined : bridge.bind(() => SessionLineage.admitSeed(session.id, userID, "unknown")),
              timeout: info.agent_channels?.timeout_ms ?? 600000,
              bind: (id) => bridge.promise(bind(id)),
              publish: (text) => bridge.promise(projector.apply(item(text))),
            })
            settled = running.then(() => {}, () => {})
            return running
          }).pipe(
            // Keep the CLI lock and process slot until the child has actually exited.
            Effect.ensuring(Effect.promise(() => settled ?? Promise.resolve())),
          )
        }),
      )
      if (Exit.isSuccess(outcome) && !abort.signal.aborted) SessionLineage.settleSeed(session.id)
      let error: string | undefined
      if (abort.signal.aborted) error = "CLI cancelled"
      else if (Exit.isFailure(outcome)) {
        const failure = Cause.squash(outcome.cause)
        error = failure instanceof Error ? failure.message : "CLI turn failed"
      }
      log.info(`cli turn finished session=${session.id} success=${error === undefined} ms=${Date.now() - started}`)
      const final = observed.map(event => event.status === "running" ? { ...event, status: "error", text: event.text || "Tool ended without a result" } : event)
      yield* projector.apply([...final, ...(Exit.isSuccess(outcome) ? item(outcome.value) : [])], true, error)
      if (abort.signal.aborted) return { completed: false }
      if (error !== undefined) throw new Error(error)
      return { completed: true }
  })

  const executeAcp = Effect.fn("SessionChannel.executeAcp")(function* (args: {
    entry: Entry
    turn: AcpTurn.Turn
    work: TurnWork
    close: (reason: AcpTurn.CloseReason) => Effect.Effect<void>
    session: Session.Info
    info: Config.Info
    input: PromptInput
    userID: MessageID
    text: string
    projector: ReturnType<typeof makeTranscriptProjector>
    started: number
    modelID: ModelID
    /** Receives the exact text sent to the agent (title echo detection). */
    onPrompt?: (prompt: string) => void
  }): Effect.fn.Return<ExecuteResult> {
    const { entry, turn, work, close, session, info, input, userID, text, projector, started, modelID } = args
    const channel = session.channel
    if (channel?.kind !== "acp") throw new Error("Expected an ACP channel")
    const names = input.parts.flatMap((part) => (part.type === "agent" ? [part.name] : []))
    const gptProMentioned = names.includes("gpt-pro")
    const gptProFiles = gptProMentioned ? gptProMentionFiles(input.parts) : undefined
    const gptProBackground = gptProMentioned ? gptProBackgroundChoice(input.parts) : undefined
    const consultGuidance = buildConsultMentionGuidance(names, {
      currentAdvisor: channel.advisor,
      availableTools: entry.consultTools,
      gptProFiles,
      gptProBackground,
    })
    if (gptProMentioned)
      log.info(`gpt-pro mention guidance session=${session.id} advisor=${channel.advisor} exposed=${entry.consultTools.has("gpt_pro_consult")} files=${gptProFiles?.paths.length ?? 0} pasted=${gptProFiles?.pasted.length ?? 0} background=${gptProBackground ?? "unset"}`)

    const live = new AcpTranscript()
    live.beginTurn(text)
    entry.live = live
    entry.projector = projector
    work.live = live
    work.projector = projector
    turn.sink = () => projector.ensureAssistant()

    const questionGuidance = entry.consultTools.has("question")
      ? "When you need the user to choose between options, use the question tool from the opencode-tools MCP server instead of your native ask_question tool or a numbered list in chat. Continue based on the tool result."
      : undefined
    const prompt = [text || "Continue.", consultGuidance, questionGuidance].filter(Boolean).join("\n\n")
    const supportsImage = Boolean(entry.client.capabilities?.promptCapabilities?.image)
    const blocks = yield* promptBlocks(input.parts, prompt, supportsImage)
    const timeout = info.agent_channels?.timeout_ms
    if (timeout) turn.expiresAt = Date.now() + timeout
    log.info(
      `prompt session=${session.id} advisor=${channel.advisor} chars=${prompt.length} blocks=${blocks.length} consultGuidance=${Boolean(consultGuidance)} model=${modelID} timeoutMs=${timeout ?? "none"}`,
    )
    checkCancelled(turn.abort.signal)
    const seed = SessionLineage.admitSeed(session.id, userID, "unknown")
    if (seed) blocks[0] = { type: "text", text: `${seed}\n\n${prompt}` }
    args.onPrompt?.(blocks[0]?.type === "text" ? blocks[0].text : prompt)
    const settled = entry.client.prompt(blocks, turn.abort.signal, timeout)
    turn.settled = settled.then(() => {}, () => {})
    const outcome = yield* Effect.exit(Effect.promise(() => settled))
    const cancelled = turn.abort.signal.aborted
    if (Exit.isSuccess(outcome) && !cancelled && outcome.value.stopReason === "end_turn")
      SessionLineage.settleSeed(session.id)

    let failure: string | undefined
    let channelError: AcpChannelError | undefined
    if (cancelled) {
      log.info(`turn cancelled session=${session.id} advisor=${channel.advisor} ms=${Date.now() - started}`)
    } else if (Exit.isFailure(outcome)) {
      channelError = AcpChannelError.from(channel.advisor, "prompt", Cause.squash(outcome.cause))
      failure = channelError.message
      log.warn(`ACP failed session=${session.id} advisor=${channelError.advisor} stage=${channelError.stage} reason=${channelError.reason} rpcCode=${channelError.rpcCode ?? "none"}`)
    } else {
      const reason = outcome.value.stopReason
      if (reason !== "end_turn" && reason !== "cancelled") failure = `ACP turn stopped: ${reason}`
      log.info(
        `turn finished session=${session.id} advisor=${channel.advisor} reason=${reason} ms=${Date.now() - started}`,
      )
    }

    work.failure = failure
    yield* close(failure ? "failed" : cancelled ? "cancelled" : "completed")
    if (cancelled) return { completed: false }
    if (channelError) throw channelError
    if (failure !== undefined) throw new Error(failure)
    if (
      Exit.isSuccess(outcome) &&
      outcome.value.stopReason === "end_turn" &&
      (live.nativeMessageID || channel.advisor === "pi") &&
      live.transcript.at(-1)?.kind === "message"
    ) {
      return { completed: true, native: live.nativeMessageID }
    }
    return { completed: false }
  })

  const recordCut = Effect.fn("SessionChannel.recordCut")(
    function* (id: SessionID, userID: MessageID, native?: string) {
      const session = yield* sessions.get(id).pipe(Effect.orDie)
      const messages = yield* sessions.messages({ sessionID: id }).pipe(Effect.orDie)
      if (messages.at(-2)?.info.id !== userID) unsupported()
      if (session.channel?.kind === "cli" && forksOnFirstInput(session.channel.advisor)) {
        const binding = cliBinding(session, yield* config.getGlobal(), storage, sessions)
        yield* binding.verify
        yield* recordTail(storage, binding, messages)
        log.info("native tail recorded", { sessionID: id })
        return
      }
      const previous = yield* readCuts(storage, session, messages.slice(0, -2))
      if (session.channel?.kind === "cli" || session.channel?.advisor === "pi") {
        const global = yield* config.getGlobal()
        const binding =
          session.channel.kind === "cli"
            ? cliBinding(session, global, storage, sessions)
            : piHistoryBinding(session, global, storage, sessions)
        if (session.channel.kind === "cli") yield* binding.verify
        const cuts = yield* Effect.promise((signal) =>
          historyCuts(binding, AbortSignal.any([signal, AbortSignal.timeout(15000)])),
        )
        if (previous.some((cut, i) => cut !== cuts[i])) unsupported()
        yield* saveCuts(storage, session, messages, cuts)
      } else yield* saveCuts(storage, session, messages, [...previous, native])
      log.info("native cut recorded", { sessionID: id, turns: previous.length + 1 })
    },
    (effect, id) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            log.warn("native cut unavailable", {
              sessionID: id,
              reason: Cause.squash(cause) instanceof ForkError ? "unverified" : "history-read",
            }),
          ),
        ),
      ),
  )

  return { executeAcp, executeCli, recordCut }
}

/** Inline supported images or fall back to a resource link. */
function imageBlock(part: { filename?: string; url: string }, mime: string) {
  return Effect.tryPromise({
    try: async (): Promise<ContentBlock | undefined> => {
      const url = part.url
      if (url.startsWith("data:")) {
        const comma = url.indexOf(",")
        if (comma <= 5 || !url.slice(5, comma).endsWith(";base64")) return undefined
        if (url.length - comma - 1 > (ExternalAttachment.MAX_IMAGE_BYTES * 4) / 3) {
          log.warn("dropping oversized image attachment", { url: "<data-url>", filename: part.filename })
          return undefined
        }
        return { type: "image", data: url.slice(comma + 1), mimeType: mime }
      }
      if (url.startsWith("file:")) {
        const data = await readFile(fileURLToPath(url))
        if (data.length > ExternalAttachment.MAX_IMAGE_BYTES) {
          log.warn("dropping oversized image attachment", { url, filename: part.filename })
          return undefined
        }
        return { type: "image", data: data.toString("base64"), mimeType: mime, uri: url }
      }
      return { type: "resource_link", uri: url, name: part.filename ?? url, mimeType: mime }
    },
    catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => log.warn("dropping unreadable image attachment", { url: part.url, error: error.message })),
    ),
    Effect.catch(() => Effect.void),
  )
}

function promptBlocks(parts: PromptInput["parts"], text: string, supportsImage: boolean) {
  const images = parts.flatMap((part) => {
    if (part.type !== "file") return []
    const mime = ExternalAttachment.imageMime(part)
    return mime ? [{ part, mime }] : []
  })
  if (!images.length) return Effect.succeed<ContentBlock[]>([{ type: "text", text }])
  // Materialize data URLs before sending resource links to agents without image support.
  if (!supportsImage)
    return Effect.forEach(images, (item) =>
      ExternalAttachment.resolveImagePath(item.part).pipe(
        Effect.map((file): ContentBlock | undefined =>
          file
            ? {
                type: "resource_link",
                uri: file.includes("://") ? file : pathToFileURL(file).toString(),
                name: item.part.filename ?? file,
                mimeType: item.mime,
              }
            : undefined,
        ),
        Effect.catch(() => Effect.void),
      ),
    ).pipe(
      Effect.map((items) => [{ type: "text" as const, text }, ...items.filter((item) => item !== undefined)]),
      Effect.tap((blocks) =>
        Effect.sync(() => log.info(`attachments images=${images.length} sent=${blocks.length - 1} mode=resource_link`)),
      ),
    )
  return Effect.forEach(images, (item) => imageBlock(item.part, item.mime)).pipe(
    Effect.map((items) => [{ type: "text" as const, text }, ...items.filter((item) => item !== undefined)]),
    Effect.tap((blocks) =>
      Effect.sync(() => log.info(`attachments images=${images.length} sent=${blocks.length - 1}`)),
    ),
  )
}
