import { readFile } from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Cause, Context, Deferred, Effect, Exit, Layer, Option, Semaphore } from "effect"
import { ulid } from "ulid"
import type { AvailableCommand, ContentBlock } from "@agentclientprotocol/sdk"
import * as Log from "@opencode-ai/core/util/log"
import { BackgroundShell } from "@/background/shell"
import { Config } from "@/config/config"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { makeRuntime } from "@/effect/run-service"
import { InstanceLayer } from "@/project/instance-layer"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { ModelID, ProviderID } from "@/provider/schema"
import type { ChannelOptions, SessionChannel as SessionChannelInfo } from "@/session/channel-schema"
import type { Advisor } from "@/session/external-schema"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { SessionLineage } from "@/session/lineage"
import { SessionHistory } from "@/session/history"
import * as RunScope from "@/session/run-scope"
import * as RunOwner from "@/session/run-owner"
import * as RunRequest from "@/session/run-request"
import { makeTranscriptProjector } from "@/session/transcript-projector"
import { buildConsultMentionGuidance, gptProBackgroundChoice, gptProMentionFiles } from "@/tool/consult-mention"
import * as ExternalAttachment from "@/tool/external-attachment"
import { pickModel, resolveAdvisorConfig } from "@/tool/external-cli"
import { ToolRegistry } from "@/tool/registry"
import type { PromptInput } from "@/session/prompt"
import { AcpAgentClient, AcpSessionBusy } from "./acp-client"
import { ForkError } from "@/session/fork-schema"
import { AcpChannelError } from "./channel-error"
import { AcpPermission } from "./acp-permission"
import { AcpTranscript } from "./acp-transcript"
import { KiroNarration } from "./kiro-narration"
import { applyAdapterLease, managedAgents } from "./install"
import { AcpTurn } from "./turn"
import { acpMcpServers, type McpConfig } from "./mcp-servers"
import { BRIDGE_SERVER_NAME, ToolExposure } from "./tool-exposure"
import { commandOptions, modeOptions, modelOptions } from "./options"
import type { AcpConfig } from "./schema"

const log = Log.create({ service: "agent-backend.channel" })

const DEFAULT_IDLE_MS = 10 * 60 * 1000
const DEFAULT_MAX_PROCESSES = 4
const PROJECTION_THROTTLE_MS = 120

type Projector = ReturnType<typeof makeTranscriptProjector>

/** What a turn's close needs from its body; filled in as the body progresses. */
type TurnWork = { live?: AcpTranscript; projector?: Projector; failure?: string; closed?: boolean }

type Entry = {
  advisor: Advisor
  client: AcpAgentClient
  /** Token of this agent process; the tool bridge echoes it so calls from a retired process are refused. */
  connection: string
  /** Turn currently using this client; it alone may stop a dead client it still owns. */
  turn?: AcpTurn.Turn
  /** stopEntry ran; the process and adapter lease are released exactly once. */
  stopped?: boolean
  consultTools: ReadonlySet<string>
  permissionPolicy: "deny" | "ask"
  ruleset: Permission.Ruleset
  live?: AcpTranscript
  /** Kiro only: relabels thought chunks its session file records as user-facing narration. */
  narration?: KiroNarration.Reader
  projector?: Projector
  /** Resolves the assistant message that receives opencode-tools bridge calls for the live turn. */
  sink?: () => Effect.Effect<MessageID>
  bridge?: EffectBridge.Shape
  publishing: Promise<void>
  /** Slash commands the agent last advertised via available_commands_update. */
  commands: AvailableCommand[]
  timer?: ReturnType<typeof setTimeout>
  abort?: AbortController
  release?: () => Promise<void>
  busy: boolean
  lastUsed: number
}

/** In-flight channel spawn; concurrent callers join it instead of spawning a second client. */
type Pending = {
  settled: Deferred.Deferred<Entry, unknown>
  abort: AbortController
}

type State = {
  /** Fully started channel processes; an entry only exists while its client is usable. */
  entries: Map<string, Entry>
  /** In-flight spawn attempts keyed by session id. */
  pending: Map<string, Pending>
  recovery: Semaphore.Semaphore
  /**
   * One admission gate per session, independent of the client entry. A turn
   * keeps its permit until it has fully closed, so retiring and replacing the
   * client can never let a queued turn run beside the previous owner.
   */
  gates: Map<string, Semaphore.Semaphore>
}

export interface PromptOptions {
  readonly onTurnStart?: (input: {
    session: Session.Info
    providerID: ProviderID
    modelID: ModelID
  }) => Effect.Effect<void>
}

export interface Interface {
  readonly prompt: (input: PromptInput, options?: PromptOptions) => Effect.Effect<MessageV2.WithParts>
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly recover: (sessionID: SessionID) => Effect.Effect<void>
  readonly options: (sessionID: SessionID) => Effect.Effect<ChannelOptions>
  readonly update: (input: { sessionID: SessionID; model?: string; mode?: string }) => Effect.Effect<void>
  readonly dispose: (sessionID: SessionID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionChannel") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const backgroundShells = yield* BackgroundShell.Service
    const permission = yield* Permission.Service
    const plugin = yield* Plugin.Service
    const registry = yield* ToolRegistry.Service
    const config = yield* Config.Service
    const history = yield* SessionHistory.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("SessionChannel.state")(function* () {
        const current: State = {
          entries: new Map(),
          pending: new Map(),
          recovery: Semaphore.makeUnsafe(1),
          gates: new Map(),
        }
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            log.info(`state finalizer entries=${current.entries.size} pending=${current.pending.size}`)
            for (const pending of current.pending.values()) pending.abort.abort()
            for (const pending of current.pending.values()) yield* Effect.exit(Deferred.await(pending.settled))
            current.pending.clear()
            for (const entry of current.entries.values()) yield* stopEntry(entry)
            current.entries.clear()
          }),
        )
        return current
      }),
    )

    const stopEntry = (entry: Entry) =>
      Effect.gen(function* () {
        if (entry.stopped) return
        entry.stopped = true
        entry.abort?.abort()
        if (entry.timer) clearTimeout(entry.timer)
        yield* Effect.promise(() => entry.client.stop().catch(() => {}))
        if (entry.release) yield* Effect.promise(() => entry.release!().catch(() => {}))
      })

    const reap = (current: State, info: Config.Info) =>
      Effect.gen(function* () {
        const idle = info.agent_channels?.idle_timeout_ms ?? DEFAULT_IDLE_MS
        const now = Date.now()
        for (const [id, entry] of current.entries) {
          if (entry.busy || now - entry.lastUsed < idle) continue
          log.info(`reap session=${id} advisor=${entry.advisor} idleMs=${now - entry.lastUsed}`)
          current.entries.delete(id)
          yield* stopEntry(entry)
        }
      })

    const enforceLimit = (current: State, keep: string, info: Config.Info) =>
      Effect.gen(function* () {
        const max = info.agent_channels?.max_processes ?? DEFAULT_MAX_PROCESSES
        while (current.entries.size > max) {
          const victim = [...current.entries.entries()]
            .filter(([id, entry]) => id !== keep && !entry.busy)
            .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]
          if (!victim) break
          log.warn(`evict session=${victim[0]} advisor=${victim[1].advisor} size=${current.entries.size} max=${max}`)
          current.entries.delete(victim[0])
          yield* stopEntry(victim[1])
        }
      })

    const ensure = Effect.fn("SessionChannel.ensure")(function* (
      current: State,
      session: Session.Info,
      channel: SessionChannelInfo,
      info: Config.Info,
    ) {
      for (;;) {
        // Nothing between these reads and the pending.set below may yield,
        // so the check-and-set is atomic per session.
        const pending = current.pending.get(session.id)
        const entry = current.entries.get(session.id)
        if (pending) {
          const joined = yield* Effect.exit(Deferred.await(pending.settled))
          if (Exit.isSuccess(joined)) return joined.value
          if (Cause.hasInterruptsOnly(joined.cause)) return yield* Effect.interrupt
          const error = Cause.squash(joined.cause)
          throw error instanceof Error ? error : new Error(String(error))
        }
        if (entry) {
          if (entry.client.alive) return entry
          current.entries.delete(session.id)
          // A dead client still owned by a closing turn is stopped by that turn,
          // after its prompt settled; stopping it here would cut its close short.
          log.warn("replacing dead channel", {
            sessionID: session.id,
            advisor: entry.advisor,
            owner: entry.turn?.id ?? "none",
          })
          if (!entry.turn) yield* stopEntry(entry)
          continue
        }
        const record: Pending = { settled: Deferred.makeUnsafe(), abort: new AbortController() }
        current.pending.set(session.id, record)
        const outcome = yield* Effect.exit(
          spawn(current, session, channel, info, record.abort.signal).pipe(
            Effect.onExit((result) =>
              Effect.gen(function* () {
                current.pending.delete(session.id)
                yield* Deferred.done(record.settled, result)
              }),
            ),
          ),
        )
        return yield* outcome
      }
    })

    const spawn = Effect.fn("SessionChannel.spawn")(function* (
      current: State,
      session: Session.Info,
      channel: SessionChannelInfo,
      info: Config.Info,
      signal: AbortSignal,
    ) {
      const fork = SessionLineage.byTarget(session.id)
      if (fork && (!channel.acpSessionID || channel.acpSessionID !== fork.remoteSessionID))
        throw new Error("Fork channel has no verified independent ACP identity")
      const selection = info.agent_backends?.[channel.advisor]
      if (!selection || selection.type !== "acp")
        throw new Error(
          `${channel.advisor} is not configured for ACP; select a different channel or configure agent_backends`,
        )
      const local = resolveAdvisorConfig(channel.advisor, info)
      if (local?.enabled === false) throw new Error(`${channel.advisor} integration is disabled`)
      const managed = selection.managed
      if (managed && managed.advisor !== channel.advisor)
        throw new Error("Managed adapter does not match the selected channel advisor")
      const lease = managed
        ? yield* Effect.promise(() => managedAgents().acquire(managed.advisor, managed.version))
        : undefined
      const acpConfig: AcpConfig = {
        ...applyAdapterLease(selection, lease),
        ...(channel.mode ? { mode: channel.mode } : {}),
      }

      const holder: { entry?: Entry; ready?: boolean; dropped?: number } = {}
      const connection = ulid()
      const consultTools = new Set<string>()
      // session/load replays history before the first live turn exists; buffer
      // it here and project it once startup finishes. user chunks are captured
      // so replayed turns can be reconstructed as OpenCode messages. Unlimited:
      // trimming would drop the replayed user turns and collapse the history.
      const replay = new AcpTranscript({ captureUser: true, limit: 0 })
      const client = new AcpAgentClient({
        config: acpConfig,
        cwd: session.directory,
        model: pickModel(channel.model, selection.model, local?.model),
        keepAlive: true,
        mcpServers: (capabilities) => {
          const servers = acpMcpServers({
            servers: info.mcp as McpConfig | undefined,
            allow: info.agent_channels?.mcp,
            capabilities,
            bridge: {
              advisor: channel.advisor,
              sessionID: session.id,
              directory: session.directory,
              tools: selection.tools,
              connection,
            },
          })
          if (servers.some((server) => server.name === BRIDGE_SERVER_NAME)) {
            for (const tool of ToolExposure.allowedTools({
              selected: selection.tools,
              nested: session.parentID !== undefined,
            })) {
              consultTools.add(tool)
            }
          }
          return servers
        },
        onEvent: (event) => {
          const target = holder.entry
          if (target && event.update.sessionUpdate === "available_commands_update")
            target.commands = event.update.availableCommands
          if (event.update.sessionUpdate === "session_info_update") {
            const next = event.update.title?.trim()
            if (next && target?.bridge) {
              target.bridge.fork(
                Effect.gen(function* () {
                  const latest = yield* sessions.get(session.id).pipe(Effect.option)
                  if (Option.isNone(latest)) {
                    log.debug(`session_info_update skipped missing session=${session.id}`)
                    return
                  }
                  if (!Session.isDefaultTitle(latest.value.title)) {
                    log.debug(
                      `session_info_update skipped non-default title session=${session.id} current=${latest.value.title}`,
                    )
                    return
                  }
                  const clipped = next.length > 100 ? next.substring(0, 97) + "..." : next
                  log.info(
                    `session_info_update title applied session=${session.id} advisor=${channel.advisor} title=${clipped}`,
                  )
                  yield* sessions.setTitle({ sessionID: session.id, title: clipped })
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.sync(() =>
                      log.warn(`session_info_update failed session=${session.id} cause=${Cause.pretty(cause)}`),
                    ),
                  ),
                ),
              )
            }
            return
          }
          if (!target?.live) {
            // Only session/load history is buffered. After startup, an update
            // with no open turn cannot be attributed to any turn (ACP carries
            // no turn id), so it is dropped instead of growing the replay buffer.
            if (!holder.ready) replay.apply(event)
            else {
              holder.dropped = (holder.dropped ?? 0) + 1
              log.debug("update outside turn dropped", {
                sessionID: session.id,
                type: event.update.sessionUpdate,
                dropped: holder.dropped,
              })
            }
            return
          }
          target.live.apply(event)
          const projector = target.projector
          const bridge = target.bridge
          if (!projector || !bridge || target.timer) return
          target.timer = setTimeout(() => {
            target.timer = undefined
            const active = target.projector
            if (!active) return
            target.publishing = target.publishing
              .then(() => (target.narration && target.live ? target.narration.relabel(target.live, false) : 0))
              .then(() => bridge.promise(active.apply(target.live?.transcript ?? [])))
              .catch((error) => log.warn(`projection failed session=${session.id} error=${String(error)}`))
          }, PROJECTION_THROTTLE_MS)
        },
        requestPermission: (request, signal, details) => {
          const target = holder.entry
          if (!target || target.turn?.phase !== "open" || target.turn.abort.signal.aborted) {
            log.info("agent permission cancelled outside open turn", {
              sessionID: session.id,
              turn: target?.turn?.id ?? "none",
              phase: target?.turn?.phase ?? "none",
            })
            return Promise.resolve({ outcome: { outcome: "cancelled" as const } })
          }
          return AcpPermission.handle(request, signal, details, {
            advisor: target.advisor,
            policy: target.permissionPolicy,
            bridge: target.bridge,
            ask: (input) => permission.ask({ ...input, sessionID: session.id, ruleset: target.ruleset }),
          })
        },
      })

      const entry: Entry = {
        advisor: channel.advisor,
        client,
        connection,
        consultTools,
        permissionPolicy: selection.permission ?? "deny",
        ruleset: session.permission ? [...session.permission] : [],
        publishing: Promise.resolve(),
        commands: [],
        busy: false,
        lastUsed: Date.now(),
        release: lease ? () => lease.release() : undefined,
      }
      holder.entry = entry
      log.info(
        `spawn session=${session.id} advisor=${channel.advisor} cwd=${session.directory} managed=${Boolean(managed)} resume=${channel.acpSessionID ?? "none"}`,
      )

      const started = Date.now()
      const result = yield* Effect.exit(
        Effect.promise((interrupted) =>
          client.start(AbortSignal.any([interrupted, signal]), {
            resumeSessionID: channel.acpSessionID,
            strictResume: !!SessionLineage.byTarget(session.id),
          }),
        ),
      )
      if (Exit.isFailure(result)) {
        const cancelled = signal.aborted || Cause.hasInterruptsOnly(result.cause)
        if (cancelled) {
          log.info(
            `spawn cancelled session=${session.id} advisor=${channel.advisor} aborted=${signal.aborted} interrupted=${Cause.hasInterruptsOnly(result.cause)}`,
          )
        }
        yield* Effect.uninterruptible(stopEntry(entry))
        if (cancelled) return yield* Effect.interrupt
        const cause = Cause.squash(result.cause)
        if (cause instanceof AcpSessionBusy) {
          log.warn(
            `activation busy session=${session.id} remote=${channel.acpSessionID} fork=${fork?.id ?? "none"} inputSent=false`,
          )
          throw new ForkError({
            code: "ACP_ACTIVATION_BUSY",
            forkID: fork?.id,
            message:
              "Another ACP writer currently owns this session. No input was sent. Retry this same session explicitly after that writer releases it; OpenCode will not close another client or create a replacement.",
          })
        }
        const error = AcpChannelError.from(channel.advisor, "start", cause)
        log.warn(
          `ACP failed session=${session.id} advisor=${error.advisor} stage=${error.stage} reason=${error.reason} rpcCode=${error.rpcCode ?? "none"}`,
        )
        throw error
      }
      log.info(
        `ready session=${session.id} advisor=${channel.advisor} acpSession=${client.sessionID ?? "none"} ms=${Date.now() - started}`,
      )
      if (channel.advisor === "kiro" && client.sessionID) {
        const root = acpConfig.env?.KIRO_HOME
        entry.narration = root
          ? new KiroNarration.Reader(client.sessionID, root)
          : new KiroNarration.Reader(client.sessionID)
        log.info(`kiro narration reader session=${session.id} acpSession=${client.sessionID} root=${root ?? "default"}`)
      }
      if (client.sessionID && client.sessionID !== channel.acpSessionID) {
        yield* sessions.setChannel({
          sessionID: session.id,
          channel: { ...channel, acpSessionID: client.sessionID },
        })
      }
      // A resumed session replays its history during session/load; write it into
      // the OpenCode session once so the loaded conversation is visible. Every
      // respawn replays again, so only project into a session that has no
      // messages yet — otherwise idle reaps and restarts would duplicate them.
      const hasMessages = yield* sessions.messages({ sessionID: session.id }).pipe(
        Effect.map((list) => list.length > 0),
        Effect.catch(() => Effect.succeed(true)),
      )
      if (
        !hasMessages &&
        channel.acpSessionID &&
        client.sessionID === channel.acpSessionID &&
        replay.transcript.length
      ) {
        let initial = replay.transcript.find((item) => item.kind === "user")
        if (initial) initial.id = "user:initial"
        else {
          initial = { id: "user:initial", kind: "user", text: "(restored session)" }
          replay.transcript.unshift(initial)
        }
        const projector = makeTranscriptProjector({
          sessions,
          statuses: status,
          session,
          agent: channel.advisor,
          model: {
            providerID: ProviderID.make(`external-${channel.advisor}`),
            modelID: ModelID.make(channel.model ?? client.model ?? "default"),
          },
          initialText: initial?.text ?? "",
          userItems: "turns",
          finalIdle: false,
        })
        if (entry.narration) yield* Effect.promise(() => entry.narration!.relabel(replay, true))
        yield* projector.apply(replay.transcript, true)
        log.info(`replayed session=${session.id} advisor=${channel.advisor} items=${replay.transcript.length}`)
      }
      holder.ready = true
      current.entries.set(session.id, entry)
      yield* enforceLimit(current, session.id, info)
      return entry
    })

    const finalizeInterruptedTurn = Effect.fn("SessionChannel.finalizeInterruptedTurn")(function* (
      sessionID: SessionID,
      source: "orphan-finalizer" | "user-cancel",
    ) {
      const latest = yield* sessions.findMessage(sessionID, (item) => item.info.role === "assistant").pipe(Effect.orDie)
      if (Option.isNone(latest) || latest.value.info.role !== "assistant" || latest.value.info.time.completed) return
      log.info(`finalizing interrupted ACP turn session=${sessionID} message=${latest.value.info.id} source=${source}`)
      yield* sessions.finalizeOrphanedAssistant(sessionID, { abortSource: source })
      log.info(`finalized interrupted ACP turn session=${sessionID} message=${latest.value.info.id}`)
    })

    const recover = Effect.fn("SessionChannel.recover")(function* (sessionID: SessionID, cancelled = false) {
      const current = yield* InstanceState.get(state)
      yield* current.recovery.withPermit(
        Effect.gen(function* () {
          // session/load can open an idle client, but it cannot reattach the old
          // prompt. Only a turn owned by this runtime may keep writing its reply.
          const owner = AcpTurn.current(sessionID)
          if (owner || RunOwner.active(sessionID)) {
            log.debug("recover skipped: turn owns session", { sessionID, turn: owner?.id, phase: owner?.phase })
            return
          }
          if (current.pending.has(sessionID)) {
            log.debug("recover skipped: channel is loading or projecting history", { sessionID })
            return
          }
          yield* finalizeInterruptedTurn(sessionID, cancelled ? "user-cancel" : "orphan-finalizer")
          yield* status.set(sessionID, { type: "idle" })
        }),
      )
    })

    /**
     * Owns one prompt from admission to release. Stop (abort), Effect
     * interruption and normal completion all reach the same close: AcpTurn.close
     * stops admission, waits for session/prompt to settle (or the client to be
     * retired) and drains admitted host tool calls; only then is the final
     * reply written, a dead client stopped, the status set idle and the
     * session gate (held by the caller) released.
     */
    const runTurn = Effect.fn("SessionChannel.runTurn")(function* (
      current: State,
      entry: Entry,
      session: Session.Info,
      info: Config.Info,
      input: PromptInput,
      options?: PromptOptions,
    ) {
      const turn = AcpTurn.open({ sessionID: session.id, connection: entry.connection, writer: yield* RunScope.Writer })
      entry.turn = turn
      entry.busy = true
      entry.abort = turn.abort
      const work: TurnWork = {}
      const close = (reason: AcpTurn.CloseReason) =>
        Effect.gen(function* () {
          if (work.closed) return
          work.closed = true
          yield* AcpTurn.close(turn, reason)
          if (entry.timer) {
            clearTimeout(entry.timer)
            entry.timer = undefined
          }
          yield* Effect.promise(() => entry.publishing)
          if (entry.narration && work.live) yield* Effect.promise(() => entry.narration!.settle(work.live!))
          if (work.projector && work.live)
            yield* work.projector.apply(work.live.transcript, true, work.failure).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() =>
                  log.warn("final projection failed", {
                    sessionID: session.id,
                    turn: turn.id,
                    cause: Cause.pretty(cause),
                  }),
                ),
              ),
            )
          entry.abort = undefined
          entry.bridge = undefined
          entry.live = undefined
          entry.projector = undefined
          entry.sink = undefined
          entry.lastUsed = Date.now()
          if (!entry.client.alive) {
            if (current.entries.get(session.id) === entry) current.entries.delete(session.id)
            log.warn("retiring channel after turn", { sessionID: session.id, turn: turn.id, advisor: entry.advisor })
            yield* stopEntry(entry)
          }
          yield* status.set(session.id, { type: "idle" })
          entry.busy = false
          entry.turn = undefined
          AcpTurn.release(turn)
          log.info("turn closed", { sessionID: session.id, turn: turn.id, reason, failed: Boolean(work.failure) })
        }).pipe(Effect.uninterruptible)
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope
          yield* RunRequest.listen(scope, (control) =>
            control.action === "full" || control.action === "pause" ? AcpTurn.stop(turn) : Effect.void,
          )
          return yield* turnBody(current, entry, turn, work, close, session, info, input, options)
        }),
      ).pipe(
        Effect.onExit((exit) =>
          close(Exit.isSuccess(exit) ? "completed" : Cause.hasInterrupts(exit.cause) ? "interrupted" : "failed"),
        ),
      )
    })

    const turnBody = Effect.fnUntraced(function* (
      current: State,
      entry: Entry,
      turn: AcpTurn.Turn,
      work: TurnWork,
      close: (reason: AcpTurn.CloseReason) => Effect.Effect<void>,
      session: Session.Info,
      info: Config.Info,
      input: PromptInput,
      options?: PromptOptions,
    ) {
      const channel = session.channel!
      entry.lastUsed = Date.now()
      entry.ruleset = session.permission ? [...session.permission] : []
      const started = Date.now()
      // Serialize with history reads or Stop that may already be repairing the
      // previous reply. The turn is registered first, so recover() leaves it alone.
      yield* current.recovery.withPermit(finalizeInterruptedTurn(session.id, "orphan-finalizer"))
      const bridge = yield* EffectBridge.make()
      entry.bridge = bridge

      const text = promptText(input.parts)
      const userID = input.messageID ?? MessageID.ascending()
      const modelID = ModelID.make(channel.model ?? entry.client.model ?? "default")
      const providerID = ProviderID.make(`external-${channel.advisor}`)
      const model = { providerID, modelID }
      const user: MessageV2.User = {
        id: userID,
        sessionID: session.id,
        role: "user",
        agent: channel.advisor,
        model,
        time: { created: Date.now() },
      }
      yield* sessions.updateMessage(user)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: session.id,
        messageID: userID,
        type: "text",
        text,
      })
      yield* status.set(session.id, { type: "busy" }, { activeUserMessageID: userID, queuedUserMessageIDs: [] })

      if (input.noReply) {
        const found = yield* sessions.findMessage(session.id, (msg) => msg.info.id === userID).pipe(Effect.orDie)
        return Option.getOrElse(found, () => ({ info: user, parts: [] }))
      }

      if (options?.onTurnStart) {
        log.info(
          `turn start hook session=${session.id} advisor=${channel.advisor} provider=${providerID} model=${modelID}`,
        )
        yield* options
          .onTurnStart({ session, providerID, modelID })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() =>
                log.warn(
                  `turn start hook failed session=${session.id} advisor=${channel.advisor} cause=${Cause.pretty(cause)}`,
                ),
              ),
            ),
          )
      }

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
        log.info(
          `gpt-pro mention guidance session=${session.id} advisor=${channel.advisor} exposed=${entry.consultTools.has("gpt_pro_consult")} files=${gptProFiles?.paths.length ?? 0} pasted=${gptProFiles?.pasted.length ?? 0} background=${gptProBackground ?? "unset"}`,
        )

      const live = new AcpTranscript()
      live.beginTurn(text)
      entry.live = live
      work.live = live
      const projector = makeTranscriptProjector({
        sessions,
        statuses: status,
        backgroundShells,
        session,
        agent: channel.advisor,
        model,
        initialText: "",
        initialMessageID: userID,
        live: true,
        writeInitialUser: false,
        userItems: "ignore",
        finalIdle: false,
      })
      entry.projector = projector
      work.projector = projector
      entry.sink = () => projector.ensureAssistant()
      turn.sink = entry.sink

      const questionGuidance = entry.consultTools.has("question")
        ? "When you need the user to choose between options, use the question tool from the opencode-tools MCP server instead of your native ask_question tool or a numbered list in chat. Continue based on the tool result."
        : undefined
      const seed = SessionLineage.admitSeed(session.id, userID, "unknown")
      const prompt = [seed, text || "Continue.", consultGuidance, questionGuidance].filter(Boolean).join("\n\n")
      const supportsImage = Boolean(entry.client.capabilities?.promptCapabilities?.image)
      const blocks = yield* promptBlocks(input.parts, prompt, supportsImage)
      const timeout = info.agent_channels?.timeout_ms
      if (timeout) turn.expiresAt = Date.now() + timeout
      log.info(
        `prompt session=${session.id} advisor=${channel.advisor} chars=${prompt.length} blocks=${blocks.length} consultGuidance=${Boolean(consultGuidance)} model=${modelID} timeoutMs=${timeout ?? "none"}`,
      )
      const settled = entry.client.prompt(blocks, turn.abort.signal, timeout)
      // close() waits on this before releasing anything, also when the fiber is
      // interrupted while awaiting the prompt below.
      turn.settled = settled.then(
        () => {},
        () => {},
      )
      const outcome = yield* Effect.exit(Effect.promise(() => settled))
      if (Exit.isSuccess(outcome)) SessionLineage.settleSeed(session.id)
      const abort = turn.abort

      let failure: string | undefined
      let channelError: AcpChannelError | undefined
      if (Exit.isFailure(outcome) && !abort.signal.aborted) {
        channelError = AcpChannelError.from(channel.advisor, "prompt", Cause.squash(outcome.cause))
        failure = channelError.message
        log.warn(
          `ACP failed session=${session.id} advisor=${channelError.advisor} stage=${channelError.stage} reason=${channelError.reason} rpcCode=${channelError.rpcCode ?? "none"}`,
        )
      } else if (Exit.isSuccess(outcome)) {
        const reason = outcome.value.stopReason
        if (reason !== "end_turn" && reason !== "cancelled") failure = `ACP turn stopped: ${reason}`
        log.info(
          `turn finished session=${session.id} advisor=${channel.advisor} reason=${reason} ms=${Date.now() - started}`,
        )
      } else {
        log.info(
          `turn cancelled session=${session.id} advisor=${channel.advisor} ms=${Date.now() - started} clientAlive=${entry.client.alive}`,
        )
      }

      work.failure = failure
      yield* close(failure ? "failed" : abort.signal.aborted ? "cancelled" : "completed")
      if (channelError) throw channelError
      if (failure) throw new Error(failure)

      const found = yield* sessions
        .findMessage(session.id, (msg) => msg.info.role === "assistant" && msg.info.parentID === userID)
        .pipe(Effect.orDie)
      return Option.getOrElse(found, () => ({ info: user, parts: [] }))
    })

    // A failed spawn never reaches runTurn, so persist the user's message with
    // an errored reply; otherwise the prompt silently disappears from history.
    const recordStartFailure = Effect.fn("SessionChannel.recordStartFailure")(function* (
      session: Session.Info,
      input: PromptInput,
      error: AcpChannelError,
    ) {
      const channel = session.channel!
      log.info(
        `start failure recording session=${session.id} advisor=${channel.advisor} message=${input.messageID ?? "new"} reason=${error.reason}`,
      )
      const projector = makeTranscriptProjector({
        sessions,
        statuses: status,
        session,
        agent: channel.advisor,
        model: {
          providerID: ProviderID.make(`external-${channel.advisor}`),
          modelID: ModelID.make(channel.model ?? "default"),
        },
        initialText: promptText(input.parts),
        initialMessageID: input.messageID,
        userItems: "ignore",
        finalIdle: true,
      })
      yield* projector.apply([], true, error.message).pipe(
        Effect.tap(() => Effect.sync(() => log.info(`start failure recorded session=${session.id}`))),
        Effect.catchCause((cause) =>
          Effect.sync(() => log.warn(`start failure record failed session=${session.id} cause=${Cause.pretty(cause)}`)),
        ),
      )
    })

    // Hold a location lease for the complete external channel prompt (spawn,
    // semaphore wait, turn execution, and permission prompts): prompt_async
    // forks this work and returns immediately, releasing its http-request
    // lease. Without a session-run lease, LocationLifecycle idle disposal
    // tears down the instance and SIGKILLs the ACP subprocess mid-turn.
    const prompt = Effect.fn("SessionChannel.prompt")(function* (input: PromptInput, options?: PromptOptions) {
      SessionLineage.assertReady(input.sessionID)
      SessionLineage.seedText(input.sessionID)
      const ctx = yield* InstanceState.context
      return yield* LocationLifecycle.lease(
        { directory: ctx.directory, purpose: "session-run" },
        Effect.gen(function* () {
          log.info(`lease acquired session=${input.sessionID} directory=${ctx.directory}`)
          const current = yield* InstanceState.get(state)
          const gate = sessionGate(current, input.sessionID)
          const execute = Effect.gen(function* () {
            for (let attempt = 1; ; attempt++) {
              // Re-read each attempt: a respawn may have stored a new acpSessionID.
              const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
              if (session.directory !== ctx.directory) throw new Error("Channel input belongs to another session location")
              const admitted = SessionLineage.byTarget(session.id)?.seed
              if (input.messageID && admitted?.messageID === input.messageID && admitted.delivery === "admitted") {
                const replay = yield* sessions
                  .findMessage(
                    session.id,
                    (m) =>
                      m.info.id === input.messageID || (m.info.role === "assistant" && m.info.parentID === input.messageID),
                  )
                  .pipe(Effect.orDie)
                if (Option.isSome(replay)) return replay.value
              }
              const channel = session.channel
              if (!channel) throw new Error("Session is not bound to an external channel")
              if (session.external) throw new Error("External CLI sessions cannot use a channel")
              if (session.time.archived) throw new Error("Session is archived")
              const info = yield* config.get()
              yield* reap(current, info)
              const started = yield* Effect.exit(
                history.withLock(
                  session.id,
                  Effect.gen(function* () {
                    SessionLineage.assertReady(session.id)
                    SessionLineage.seedText(session.id)
                    yield* status.set(session.id, { type: "busy" })
                    return yield* Effect.gen(function* () {
                      const entry = yield* ensure(current, session, channel, info)
                      SessionLineage.assertReady(session.id)
                      SessionLineage.seedText(session.id)
                      return entry
                    }).pipe(
                      Effect.onExit((exit) =>
                        Exit.isFailure(exit) ? status.set(session.id, { type: "idle" }) : Effect.void,
                      ),
                    )
                  }),
                ),
              )
              if (Exit.isFailure(started)) {
                const error = Cause.squash(started.cause)
                if (error instanceof AcpChannelError) yield* recordStartFailure(session, input, error)
                return yield* Effect.failCause(started.cause)
              }
              const entry = started.value
              // A turn queued behind a cancelled or timed-out turn must not reuse a
              // client that turn retired; fetch a live one instead.
              if (entry.client.alive) return yield* runTurn(current, entry, session, info, input, options)
              log.info("queued turn found retired channel; reacquiring", {
                sessionID: session.id,
                advisor: entry.advisor,
                attempt,
              })
              yield* status.set(session.id, { type: "idle" })
              if (attempt >= 3) throw new Error("ACP channel was retired repeatedly before the turn could start")
            }
          })
          return yield* gate.withPermit(RunScope.execute(input.sessionID, "acp", execute))
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              log.info(`lease releasing session=${input.sessionID} directory=${ctx.directory}`)
            }),
          ),
        ),
      )
    })

    const sessionGate = (current: State, sessionID: string) => {
      const existing = current.gates.get(sessionID)
      if (existing) return existing
      const created = Semaphore.makeUnsafe(1)
      current.gates.set(sessionID, created)
      return created
    }

    const cancel = Effect.fn("SessionChannel.cancel")(function* (sessionID: SessionID) {
      const current = yield* InstanceState.get(state)
      const pending = current.pending.get(sessionID)
      if (pending) {
        log.info(`cancel pending spawn session=${sessionID}`)
        pending.abort.abort()
      }
      const turn = AcpTurn.current(sessionID)
      if (!turn) return yield* recover(sessionID, true)
      const entry = current.entries.get(sessionID)
      log.info("cancel", { sessionID, turn: turn.id, phase: turn.phase, client: entry?.turn === turn })
      // The prompt owns the final join and release. Start withdrawing host
      // work now: some agents wait for the MCP result before acknowledging.
      yield* AcpTurn.stop(turn)
    })

    const options = Effect.fn("SessionChannel.options")(function* (sessionID: SessionID) {
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      const channel = session.channel
      if (!channel) throw new Error("Session is not bound to an external channel")
      const info = yield* config.get()
      const current = yield* InstanceState.get(state)
      yield* reap(current, info)
      const entry = yield* ensure(current, session, channel, info)
      return {
        advisor: channel.advisor,
        model: entry.client.model ?? channel.model,
        mode: entry.client.mode ?? channel.mode,
        models: modelOptions(entry.client),
        modes: modeOptions(entry.client),
        commands: commandOptions(entry.commands),
      } satisfies ChannelOptions
    })

    const update = Effect.fn("SessionChannel.update")(function* (input: {
      sessionID: SessionID
      model?: string
      mode?: string
    }) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (!session.channel) throw new Error("Session is not bound to an external channel")
      const next: SessionChannelInfo = {
        ...session.channel,
        ...(input.model ? { model: input.model } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
      }
      yield* sessions.setChannel({ sessionID: input.sessionID, channel: next })
      const current = yield* InstanceState.get(state)
      const entry = current.entries.get(input.sessionID)
      if (!entry) return
      if (input.model) yield* Effect.promise(() => entry.client.setModel(input.model!))
      if (input.mode) yield* Effect.promise(() => entry.client.setMode(input.mode!))
    })

    const dispose = Effect.fn("SessionChannel.dispose")(function* (sessionID: SessionID) {
      const current = yield* InstanceState.get(state)
      const pending = current.pending.get(sessionID)
      if (pending) {
        log.info(`dispose pending spawn session=${sessionID}`)
        pending.abort.abort()
        yield* Effect.exit(Deferred.await(pending.settled))
      }
      const entry = current.entries.get(sessionID)
      if (!entry) return
      log.info(`dispose session=${sessionID} advisor=${entry.advisor}`)
      current.entries.delete(sessionID)
      yield* stopEntry(entry)
    })

    return Service.of({ prompt, cancel, recover, options, update, dispose })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(SessionHistory.defaultLayer),
  Layer.provide(Session.defaultLayer),
  Layer.provide(SessionStatus.defaultLayer),
  Layer.provide(BackgroundShell.defaultLayer),
  Layer.provide(Permission.defaultLayer),
  Layer.provide(Plugin.defaultLayer),
  Layer.provide(ToolRegistry.defaultLayer),
  Layer.provide(Config.defaultLayer),
)

const runtime = makeRuntime(Service, defaultLayer.pipe(Layer.provide(InstanceLayer.layer)))

// Fork preparation uses the same persistent channel as the next prompt. The
// optional service keeps injected/test layers and production's shared memoMap.
const forkChannel = (sessionID: SessionID, action: "options" | "dispose") =>
  Effect.gen(function* () {
    const local = yield* Effect.serviceOption(Service)
    if (Option.isSome(local)) return yield* local.value[action](sessionID)
    const result = yield* Effect.promise((signal) =>
      runtime.runPromiseExit((svc) => svc[action](sessionID), { signal }),
    )
    return yield* result
  })

export const activateFork = (sessionID: SessionID) => forkChannel(sessionID, "options").pipe(Effect.asVoid)
export const disposeFork = (sessionID: SessionID) => forkChannel(sessionID, "dispose").pipe(Effect.asVoid)

function promptText(parts: PromptInput["parts"]) {
  const text = parts
    .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored ? [part.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n")
  const files = parts
    .flatMap((part) => (part.type === "file" ? [part.filename] : []))
    .filter((value): value is string => Boolean(value))
  const references = files.length ? ["Referenced files:", ...files.map((file) => `- ${file}`)].join("\n") : ""
  return [text, references].filter(Boolean).join("\n\n")
}

const MAX_IMAGE_BYTES = ExternalAttachment.MAX_IMAGE_BYTES
const imageMime = ExternalAttachment.imageMime

/** Convert an image file attachment into an ACP content block. data: URLs pass
    through directly, file:// URLs are read and re-encoded, remote URLs degrade
    to resource links the agent can fetch itself. Unreadable or oversized files
    are dropped so a cleaned-up temp file never fails the prompt. */
function imageBlock(part: { mime: string; filename?: string; url: string }, mime: string) {
  return Effect.tryPromise({
    try: async (): Promise<ContentBlock | undefined> => {
      const url = part.url
      if (url.startsWith("data:")) {
        const comma = url.indexOf(",")
        if (comma <= 5 || !url.slice(5, comma).endsWith(";base64")) return undefined
        if (url.length - comma - 1 > (MAX_IMAGE_BYTES * 4) / 3) {
          log.warn("dropping oversized image attachment", { url: "<data-url>", filename: part.filename })
          return undefined
        }
        return { type: "image", data: url.slice(comma + 1), mimeType: mime }
      }
      if (url.startsWith("file:")) {
        const data = await readFile(fileURLToPath(url))
        if (data.length > MAX_IMAGE_BYTES) {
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
    Effect.catch(() => Effect.succeed(undefined)),
  )
}

function promptBlocks(parts: PromptInput["parts"], text: string, supportsImage: boolean) {
  const images = parts.flatMap((part) => {
    if (part.type !== "file") return []
    const mime = imageMime(part)
    return mime ? [{ part, mime }] : []
  })
  if (!images.length) return Effect.succeed<ContentBlock[]>([{ type: "text", text }])
  // Agents that do not advertise promptCapabilities.image get a resource link
  // they can read themselves instead of a raw image block. data: URLs
  // materialize to the tmp attachments dir first so they become linkable.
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
        Effect.catch(() => Effect.succeed(undefined)),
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

export * as SessionChannel from "./channel"
