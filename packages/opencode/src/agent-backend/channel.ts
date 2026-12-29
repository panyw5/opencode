import { Cause, Context, Deferred, Effect, Exit, Layer, Option, Semaphore } from "effect"
import { ulid } from "ulid"
import { makeChannelExecution } from "./channel-execution"
import { pendingFork, type PendingFork } from "./cli-deferred"
import { ChannelLifecycle, checkCancelled } from "./channel-lifecycle"
import type { AvailableCommand } from "@agentclientprotocol/sdk"
import * as Log from "@opencode-ai/core/util/log"
import { Flock } from "@opencode-ai/core/util/flock"
import { Storage } from "@/storage/storage"
import { checkCliGrant, setCliGrant, validateChannel } from "./cli-identity"
import { cliMode, cliModes, forksOnFirstInput } from "@opencode-ai/util/cli-capabilities"
import { historyCuts, piHistoryBinding, saveCuts, unsupported } from "./native-cuts"
import { BackgroundShell } from "@/background/shell"
import { Config } from "@/config/config"
import { EffectBridge } from "@/effect/bridge"
import { InstanceState } from "@/effect/instance-state"
import { makeRuntime } from "@/effect/run-service"
import { InstanceLayer } from "@/project/instance-layer"
import { Permission } from "@/permission"
import { LocationLifecycle } from "@/project/location-lifecycle"
import { ModelID, ProviderID } from "@/provider/schema"
import { ScheduledTaskUnattended } from "@/scheduled-task/unattended"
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
import { pickModel, resolveAdvisorConfig } from "@/tool/external-cli"
import type { PromptInput } from "@/session/prompt"
import { AcpAgentClient, AcpSessionBusy } from "./acp-client"
import { ForkError } from "@/session/fork-schema"
import { AcpChannelError } from "./channel-error"
import { AcpPermission } from "./acp-permission"
import { AcpTranscript } from "./acp-transcript"
import { KiroNarration } from "./kiro-narration"
import { applyAdapterLease, managedAgents } from "./install"
import { AcpTurn } from "./turn"
import { AcpTitle } from "./acp-title"
import { acpMcpServers, type McpConfig } from "./mcp-servers"
import { BRIDGE_SERVER_NAME, ToolExposure } from "./tool-exposure"
import { channelOptions, commandOptions, modeOptions, modelOptions } from "./options"
import { normalizeAcpPermissionPolicy, type AcpConfig, type AcpPermissionPolicy } from "./schema"

const log = Log.create({ service: "agent-backend.channel" })

const DEFAULT_IDLE_MS = 10 * 60 * 1000
const DEFAULT_MAX_PROCESSES = 4
const PROJECTION_THROTTLE_MS = 120

type Projector = ReturnType<typeof makeTranscriptProjector>

/** What a turn's close needs from its body; filled in as the body progresses. */
export type TurnWork = { live?: AcpTranscript; projector?: Projector; failure?: string; closed?: boolean }

export type Entry = {
  reservation: AbortSignal
  advisor: Advisor
  client: AcpAgentClient
  /** Token of this agent process; the tool bridge echoes it so calls from a retired process are refused. */
  connection: string
  /** Turn currently using this client; it alone may stop a dead client it still owns. */
  turn?: AcpTurn.Turn
  turnClosed?: Deferred.Deferred<void>
  retiring?: Deferred.Deferred<void>
  consultTools: ReadonlySet<string>
  permissionPolicy: AcpPermissionPolicy
  ruleset: Permission.Ruleset
  live?: AcpTranscript
  /** Kiro only: relabels thought chunks its session file records as user-facing narration. */
  narration?: KiroNarration.Reader
  projector?: Projector
  /** Resolves the assistant message that receives opencode-tools bridge calls for the live turn. */
  bridge?: EffectBridge.Shape
  scheduledMode?: AcpPermission.ScheduledMode
  publishing: Promise<void>
  /** Slash commands the agent last advertised via available_commands_update. */
  commands: AvailableCommand[]
  timer?: ReturnType<typeof setTimeout>
  release?: () => Promise<void>
  lastUsed: number
}

/** In-flight channel spawn; concurrent callers join it instead of spawning a second client. */
type Pending = {
  settled: Deferred.Deferred<Entry, unknown>
  abort: AbortController
}

type State = {
  lifecycle: ChannelLifecycle
  /** Fully started channel processes; an entry only exists while its client is usable. */
  entries: Map<string, Entry>
  /** In-flight spawn attempts keyed by session id. */
  pending: Map<string, Pending>
  recovery: Semaphore.Semaphore
  /** First-turn title arbitration rounds keyed by session id (see acp-title.ts). */
  titles: Map<string, AcpTitle.Round>
}

export interface PromptOptions {
  readonly onTurnStart?: (input: {
    session: Session.Info
    providerID: ProviderID
    modelID: ModelID
    /** Non-default titles that OpenCode's title generation may still overwrite (agent echoes). */
    replaceable?: (title: string) => boolean
  }) => Effect.Effect<void>
}

export interface Interface {
  readonly prompt: (input: PromptInput, options?: PromptOptions) => Effect.Effect<MessageV2.WithParts>
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly flush: (sessionID: SessionID) => Effect.Effect<void>
  readonly deleteQueuedMessage: (
    sessionID: SessionID,
    messageID: MessageID,
    remove: Effect.Effect<MessageID>,
  ) => Effect.Effect<boolean>
  readonly recover: (sessionID: SessionID) => Effect.Effect<void>
  readonly options: (sessionID: SessionID) => Effect.Effect<ChannelOptions>
  readonly cachedOptions: (advisor: Advisor) => Effect.Effect<ChannelOptions | undefined>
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
    const config = yield* Config.Service
    const history = yield* SessionHistory.Service
    const storage = yield* Storage.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("SessionChannel.state")(function* () {
        const current: State = {
          entries: new Map(),
          pending: new Map(),
          recovery: Semaphore.makeUnsafe(1),
          lifecycle: new ChannelLifecycle(),
          titles: new Map(),
        }
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            log.info(`state finalizer entries=${current.entries.size} pending=${current.pending.size}`)
            const drained = current.lifecycle.shutdown()
            for (const pending of current.pending.values()) pending.abort.abort()
            yield* drained
            for (const pending of current.pending.values()) yield* Effect.exit(Deferred.await(pending.settled))
            current.pending.clear()
            for (const [id, entry] of current.entries) yield* retire(current, id, entry)
          }),
        )
        return current
      }),
    )

    const stopEntry = (entry: Entry) =>
      Effect.gen(function* () {
        if (entry.timer) clearTimeout(entry.timer)
        yield* Effect.promise(() => entry.client.stop().catch(() => {}))
        if (entry.release) yield* Effect.promise(() => entry.release!().catch(() => {}))
      })

    const retire = (current: State, id: string, entry: Entry) =>
      Effect.gen(function* () {
        if (current.entries.get(id) !== entry) return
        if (entry.retiring) {
          yield* Deferred.await(entry.retiring)
          return
        }
        const retired = Deferred.makeUnsafe<void>()
        entry.retiring = retired
        yield* stopEntry(entry).pipe(
          Effect.ensuring(Effect.gen(function* () {
            current.entries.delete(id)
            current.lifecycle.release(id, entry.reservation)
            yield* Deferred.succeed(retired, undefined)
          })),
        )
      }).pipe(Effect.uninterruptible)

    const reap = (current: State, info: Config.Info) =>
      Effect.gen(function* () {
        const idle = info.agent_channels?.idle_timeout_ms ?? DEFAULT_IDLE_MS
        const now = Date.now()
        for (const [id, entry] of current.entries) {
          if (current.lifecycle.active(id) || current.pending.has(id) || now - entry.lastUsed < idle) continue
          log.info(`reap session=${id} advisor=${entry.advisor} idleMs=${now - entry.lastUsed}`)
          yield* retire(current, id, entry)
        }
      })

    const reserve = (current: State, id: SessionID, owner: AbortSignal | AbortController, info: Config.Info) =>
      current.lifecycle.reserve(id, owner, info.agent_channels?.max_processes ?? DEFAULT_MAX_PROCESSES, () =>
        Effect.gen(function* () {
          const victim = [...current.entries].filter(([key]) => !current.lifecycle.active(key) && !current.pending.has(key))
            .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]
          if (!victim) return false
          log.info("evict idle channel", { sessionID: victim[0], incoming: id })
          yield* retire(current, victim[0], victim[1])
          return true
        }))

    const ensure = Effect.fn("SessionChannel.ensure")(function* (
      current: State,
      session: Session.Info,
      channel: SessionChannelInfo,
      info: Config.Info,
      signal?: AbortSignal,
    ) {
      if (channel.kind !== "acp") throw new Error("Expected an ACP channel")
      for (;;) {
        current.lifecycle.check(session.id)
        if (signal) checkCancelled(signal)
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
          if (entry.retiring) {
            yield* Deferred.await(entry.retiring)
            continue
          }
          if (entry.client.alive) return entry
          // The turn owns prompt settlement and protocol release.
          if (entry.turnClosed) {
            yield* Deferred.await(entry.turnClosed)
            continue
          }
          log.warn(`replacing dead channel session=${session.id} advisor=${entry.advisor}`)
          yield* retire(current, session.id, entry)
          continue
        }
        const record: Pending = { settled: Deferred.makeUnsafe(), abort: new AbortController() }
        const cancel = () => record.abort.abort()
        signal?.addEventListener("abort", cancel, { once: true })
        current.pending.set(session.id, record)
        const outcome = yield* Effect.exit(
          reserve(current, session.id, record.abort.signal, info).pipe(
            Effect.andThen(() => {
              checkCancelled(record.abort.signal)
              return Effect.scoped(spawn(current, session, channel, info, record.abort.signal))
            }),
            Effect.onExit((result) =>
              Effect.gen(function* () {
                signal?.removeEventListener("abort", cancel)
                current.pending.delete(session.id)
                if (!current.entries.has(session.id)) current.lifecycle.release(session.id, record.abort.signal)
                yield* Deferred.done(record.settled, result)
              }),
            ),
          ),
        )
        return yield* outcome
      }
    })

    // Agents may publish titles outside a live turn (after a short turn ends, or
    // while session/load replays), so the write does not need the turn's bridge.
    // It must not carry the turn's writer token either: the turn may be over.
    const applyAgentTitle = Effect.fn("SessionChannel.applyAgentTitle")(function* (
      current: State,
      sessionID: SessionID,
      advisor: string,
      title: string,
    ) {
      const latest = yield* sessions.get(sessionID).pipe(Effect.option)
      if (Option.isNone(latest)) {
        log.debug(`session_info_update skipped missing session=${sessionID}`)
        return
      }
      const round = current.titles.get(sessionID)
      const phase = round?.phase ?? "none"
      const decision = AcpTitle.decide({ round, title, current: latest.value.title, isDefault: Session.isDefaultTitle })
      log.info(
        `session_info_update title ${decision.action} session=${sessionID} advisor=${advisor} kind=${decision.kind ?? "none"} reason=${decision.reason} phase=${phase}->${round?.phase ?? "none"} elapsedMs=${round ? Date.now() - round.startedAt : -1} title=${JSON.stringify(title.slice(0, 80))}`,
      )
      if (round && round.phase !== "waiting") round.sent = []
      if (decision.action !== "apply") return
      yield* sessions.setTitle({ sessionID, title: decision.title })
    }, (effect, current, sessionID, advisor) =>
      effect.pipe(
        Effect.provideService(RunScope.Writer, { tokens: new Map() }),
        Effect.catchCause((cause) =>
          Effect.sync(() => log.warn(`session_info_update failed session=${sessionID} advisor=${advisor} cause=${Cause.pretty(cause)}`)),
        ),
      ),
    )

    const spawn = Effect.fn("SessionChannel.spawn")(function* (
      current: State,
      session: Session.Info,
      channel: SessionChannelInfo,
      info: Config.Info,
      signal: AbortSignal,
    ) {
      const fork = SessionLineage.byTarget(session.id)
      const fresh = fork?.strategy === "acp-native" && fork.resolvedAnchor.count === 0 && fork.resolvedAnchor.store === "legacy" && !fork.remoteSessionID && !channel.acpSessionID
      if (fork && !fresh && (!channel.acpSessionID || channel.acpSessionID !== fork.remoteSessionID))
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
      let leaseTransferred = false
      const lease = managed
        ? yield* Effect.acquireRelease(
            Effect.promise(() => managedAgents().acquire(managed.advisor, managed.version)),
            (lease) => Effect.suspend(() => leaseTransferred ? Effect.void : Effect.promise(() => lease.release().catch(() => {}))),
          )
        : undefined
      const acpConfig: AcpConfig = {
        ...applyAdapterLease(selection, lease),
        ...(channel.mode ? { mode: channel.mode } : {}),
      }

      const holder: { entry?: Entry; ready?: boolean; dropped?: number } = {}
      const titleBridge = yield* EffectBridge.make()
      const connection = ulid()
      const consultTools = new Set<string>()
      // session/load replays history before the first live turn exists; buffer
      // it here and project it once startup finishes. user chunks are captured
      // so replayed turns can be reconstructed as OpenCode messages. Unlimited:
      // trimming would drop the replayed user turns and collapse the history.
      const replay = new AcpTranscript({ captureUser: true, limit: 0 })
      const replayCuts: (string | undefined)[] = []
      const client = new AcpAgentClient({
        config: acpConfig,
        cwd: session.directory,
        advisor: channel.advisor,
        profileID: channel.profileID,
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
            if (next) titleBridge.fork(applyAgentTitle(current, session.id, channel.advisor, next))
            return
          }
          if (!target?.live) {
            // Only session/load history is buffered. After startup, an update
            // with no open turn cannot be attributed to any turn (ACP carries
            // no turn id), so it is dropped instead of growing the replay buffer.
            if (!holder.ready) {
              const length = replay.transcript.length
              replay.apply(event)
              if (event.update.sessionUpdate === "user_message_chunk" && replay.transcript.length > length)
                replayCuts.push(undefined)
              if (event.update.sessionUpdate === "agent_message_chunk" && replayCuts.length)
                replayCuts[replayCuts.length - 1] = replay.nativeMessageID
              if ((event.update.sessionUpdate === "tool_call" || event.update.sessionUpdate === "tool_call_update") && replayCuts.length)
                replayCuts[replayCuts.length - 1] = undefined
            } else {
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
          const ruleset = target.ruleset
          return AcpPermission.handle(request, AbortSignal.any([signal, target.turn.abort.signal]), details, {
            advisor: target.advisor,
            policy: target.permissionPolicy,
            bridge: target.bridge,
            scheduled: { mode: target.scheduledMode, cwd: session.directory },
            ask: (input) => permission.ask({ ...input, sessionID: session.id, ruleset }),
          })
        },
      })

      const entry: Entry = {
        reservation: signal,
        advisor: channel.advisor,
        client,
        connection,
        consultTools,
        permissionPolicy: normalizeAcpPermissionPolicy(selection.permission),
        ruleset: session.permission ? [...session.permission] : [],
        publishing: Promise.resolve(),
        commands: [],
        lastUsed: Date.now(),
      }
      holder.entry = entry
      // Keep ownership until startup, binding and replay have all succeeded.
      yield* Effect.addFinalizer(() => holder.ready ? Effect.void : stopEntry(entry))
      log.info(
        `spawn session=${session.id} advisor=${channel.advisor} cwd=${session.directory} managed=${Boolean(managed)} resume=${channel.acpSessionID ?? "none"}`,
      )

      const started = Date.now()
      const result = yield* Effect.exit(
        Effect.promise((interrupted) =>
          client.start(AbortSignal.any([interrupted, signal]), {
            resumeSessionID: channel.acpSessionID,
            strictResume: !!fork && (!fresh || !!channel.acpSessionID),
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
        if (fresh) {
          const remoteSessionID = client.sessionID
          yield* Effect.gen(function* () {
            const lineage = yield* SessionLineage.Service
            yield* lineage.change(fork, { remoteSessionID, remoteOutcome: "known" })
          }).pipe(Effect.provide(SessionLineage.defaultLayer))
        }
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
      checkCancelled(signal)
      if (!fresh && fork?.status === "preparing" && fork.strategy === "acp-native" && fork.resolvedAnchor.store === "legacy") {
        yield* Effect.gen(function* () {
          const messages = yield* sessions.messages({ sessionID: session.id }).pipe(Effect.orDie)
          if (!hasMessages || client.sessionID !== channel.acpSessionID || messages.length !== fork.resolvedAnchor.count) unsupported()
          if (replayCuts.length * 2 !== messages.length) unsupported()
          if (channel.advisor === "pi") {
            const binding = piHistoryBinding(session, yield* config.getGlobal(), storage, sessions)
            const cuts = yield* Effect.promise(signal => historyCuts(binding, AbortSignal.any([signal, AbortSignal.timeout(15000)])))
            yield* saveCuts(storage, session, messages, cuts)
          } else yield* saveCuts(storage, session, messages, replayCuts)
          log.info("verified ACP fork replay", { sessionID: session.id, turns: replayCuts.length })
        })
      }
      checkCancelled(signal)
      if (lease) {
        entry.release = () => lease.release()
        leaseTransferred = true
      }
      holder.ready = true
      current.entries.set(session.id, entry)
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

    const { executeAcp, executeCli, recordCut } = makeChannelExecution({ sessions, permission, config, storage })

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
      entry: Entry | undefined,
      session: Session.Info,
      info: Config.Info,
      input: PromptInput,
      abort: AbortController,
      options?: PromptOptions,
      pending?: PendingFork,
      persisted?: MessageV2.User,
    ) {
      if (!entry) return yield* turnBody(session, info, input, abort, options, pending, undefined, persisted)
      const bridge = yield* EffectBridge.make()
      checkCancelled(abort.signal)
      const turn = AcpTurn.open({ sessionID: session.id, connection: entry.connection, writer: yield* RunScope.Writer })
      const turnClosed = Deferred.makeUnsafe<void>()
      entry.turn = turn
      entry.turnClosed = turnClosed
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
          entry.bridge = undefined
          entry.live = undefined
          entry.projector = undefined
          entry.lastUsed = Date.now()
          if (!entry.client.alive) {
            log.warn("retiring channel after turn", { sessionID: session.id, turn: turn.id, advisor: entry.advisor })
            yield* retire(current, session.id, entry)
          }
          log.info("turn closed", { sessionID: session.id, turn: turn.id, reason, failed: Boolean(work.failure) })
        }).pipe(Effect.uninterruptible)
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const cancel = () => { bridge.fork(AcpTurn.stop(turn)) }
          abort.signal.addEventListener("abort", cancel, { once: true })
          yield* Effect.addFinalizer(() => Effect.sync(() => abort.signal.removeEventListener("abort", cancel)))
          checkCancelled(abort.signal)
          const scope = yield* Effect.scope
          yield* RunRequest.listen(scope, (control) =>
            control.action === "full" || control.action === "pause" ? AcpTurn.stop(turn) : Effect.void,
          )
          yield* current.recovery.withPermit(finalizeInterruptedTurn(session.id, "orphan-finalizer"))
          return yield* turnBody(session, info, input, abort, options, undefined, { entry, turn, work, close }, persisted)
        }),
      ).pipe(
        Effect.onExit((exit) => close(
          Exit.isSuccess(exit) ? "completed" : Cause.hasInterrupts(exit.cause) ? "interrupted" : "failed",
        ).pipe(Effect.ensuring(Effect.gen(function* () {
          entry.turn = undefined
          entry.scheduledMode = undefined
          entry.turnClosed = undefined
          AcpTurn.release(turn)
          yield* Deferred.succeed(turnClosed, undefined)
        })))),
      )
    })

    /**
     * First turn of a default-titled ACP session: give the agent
     * AcpTitle.TITLE_WAIT_MS to publish a generated title, then let OpenCode's
     * title generation (the onTurnStart hook) take over. The wait outlives the
     * turn, so it runs detached and without the turn's writer token.
     */
    const openTitleWindow = Effect.fnUntraced(function* (input: {
      session: Session.Info
      bridge: EffectBridge.Shape
      visible: string
      text: string
      providerID: ProviderID
      modelID: ModelID
      hook: NonNullable<PromptOptions["onTurnStart"]>
    }) {
      const { session, providerID, modelID, hook } = input
      const advisor = session.channel?.advisor
      const current = yield* InstanceState.get(state)
      const latest = yield* sessions.get(session.id).pipe(Effect.option)
      const title = Option.isSome(latest) ? latest.value.title : session.title
      if (!Session.isDefaultTitle(title)) {
        log.info(`title window skipped session=${session.id} advisor=${advisor} reason=non-default title=${JSON.stringify(title.slice(0, 60))}`)
        return
      }
      if (current.titles.has(session.id)) {
        log.info(`title window skipped session=${session.id} advisor=${advisor} reason=already-open phase=${current.titles.get(session.id)?.phase}`)
        return
      }
      const round = AcpTitle.begin([input.visible, input.text])
      current.titles.set(session.id, round)
      log.info(`title window opened session=${session.id} advisor=${advisor} waitMs=${AcpTitle.TITLE_WAIT_MS} provider=${providerID} model=${modelID}`)
      const writer = yield* RunScope.Writer
      const tokens = new Map(writer.tokens)
      tokens.delete(session.id)
      input.bridge.fork(
        Effect.gen(function* () {
          yield* Effect.sleep(AcpTitle.TITLE_WAIT_MS)
          const takeover = AcpTitle.expire(round)
          log.info(
            `title window closed session=${session.id} advisor=${advisor} phase=${round.phase} takeover=${takeover} echo=${JSON.stringify(round.echo?.slice(0, 60) ?? null)}`,
          )
          round.sent = []
          if (!takeover) return
          const fresh = yield* sessions.get(session.id).pipe(Effect.option)
          yield* hook({
            session: Option.isSome(fresh) ? fresh.value : session,
            providerID,
            modelID,
            replaceable: (value) => AcpTitle.replaceable(round, value, Session.isDefaultTitle),
          })
        }).pipe(
          Effect.provideService(RunScope.Writer, { tokens }),
          Effect.catchCause((cause) =>
            Effect.sync(() =>
              log.warn(`title window failed session=${session.id} advisor=${advisor} cause=${Cause.pretty(cause)}`),
            ),
          ),
        ),
      )
    })

    /**
     * Writes the user's message for a channel turn. Persists what the user typed
     * plus the original file parts, as normal sessions do, so attachments render
     * as thumbnails. The agent-facing prompt text keeps its "Referenced files" list.
     */
    const persistUser = Effect.fnUntraced(function* (session: Session.Info, input: PromptInput, liveModel?: string) {
      const channel = session.channel!
      const text = promptText(input.parts)
      const userID = input.messageID ?? MessageID.ascending()
      const user: MessageV2.User = {
        id: userID,
        sessionID: session.id,
        role: "user",
        agent: channel.advisor,
        model: {
          providerID: ProviderID.make(`external-${channel.advisor}`),
          modelID: ModelID.make(channel.model ?? liveModel ?? "default"),
        },
        time: { created: Date.now() },
      }
      yield* sessions.updateMessage(user)
      const files = input.parts.flatMap((part) => (part.type === "file" ? [part] : []))
      const visible = userText(input.parts)
      if (visible || !files.length)
        yield* sessions.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: userID,
          type: "text",
          text: visible || text,
        })
      for (const file of files)
        yield* sessions.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: userID,
          type: "file",
          mime: file.mime,
          filename: file.filename,
          url: file.url,
          ...(file.source ? { source: file.source } : {}),
        })
      log.info(
        `user message persisted session=${session.id} message=${userID} model=${user.model.modelID} text=${visible.length} files=${files.length}`,
      )
      return user
    })

    const publishBusy = Effect.fnUntraced(function* (
      current: State,
      sessionID: SessionID,
      patch?: {
        activeUserMessageID?: MessageID
        activeAssistantMessageID?: MessageID | null
        phase?: "starting" | null
      },
    ) {
      const queue = current.lifecycle.queue(sessionID)
      if (queue) {
        if (patch?.activeUserMessageID !== undefined) queue.activeUserMessageID = patch.activeUserMessageID
        if (patch?.activeAssistantMessageID !== undefined)
          queue.activeAssistantMessageID = patch.activeAssistantMessageID ?? undefined
        if (patch?.phase !== undefined) queue.phase = patch.phase ?? undefined
      }
      const activeUserMessageID = queue?.activeUserMessageID ?? patch?.activeUserMessageID
      const activeAssistantMessageID = queue?.activeAssistantMessageID ?? (patch?.activeAssistantMessageID ?? undefined)
      const phase = queue?.phase ?? (patch?.phase ?? undefined)
      const queuedUserMessageIDs = current.lifecycle.queuedMessageIDs(sessionID)
      const info = phase === "starting" ? ({ type: "busy" as const, phase: "starting" as const }) : ({ type: "busy" as const })
      const execution =
        activeUserMessageID || activeAssistantMessageID || queuedUserMessageIDs.length > 0
          ? {
              ...(activeUserMessageID ? { activeUserMessageID } : {}),
              ...(activeAssistantMessageID ? { activeAssistantMessageID } : {}),
              queuedUserMessageIDs,
            }
          : undefined
      yield* status.set(sessionID, info, execution)
      log.info(
        `status published session=${sessionID} phase=${phase ?? "busy"} activeUser=${activeUserMessageID ?? "none"} activeAssistant=${activeAssistantMessageID ?? "none"} queued=${queuedUserMessageIDs.length}`,
      )
    })

    const turnBody = Effect.fnUntraced(function* (
      session: Session.Info,
      info: Config.Info,
      input: PromptInput,
      abort: AbortController,
      options?: PromptOptions,
      pending?: PendingFork,
      acp?: { entry: Entry; turn: AcpTurn.Turn; work: TurnWork; close: (reason: AcpTurn.CloseReason) => Effect.Effect<void> },
      persisted?: MessageV2.User,
    ) {
      const channel = session.channel!
      const bridge = yield* EffectBridge.make()
      checkCancelled(abort.signal)
      const titleRounds = channel.kind === "acp" ? (yield* InstanceState.get(state)).titles : undefined
      const entry = acp?.entry
      if (entry) {
        // This entry can outlive many runs. Install the calling prompt's mode, even when undefined.
        entry.scheduledMode = yield* ScheduledTaskUnattended.ModeRef
        entry.lastUsed = Date.now()
        entry.ruleset = session.permission ? [...session.permission] : []
        entry.bridge = bridge
      }
      const started = Date.now()

      const text = promptText(input.parts)
      const visible = userText(input.parts)
      const modelID = ModelID.make(channel.model ?? entry?.client.model ?? "default")
      const providerID = ProviderID.make(`external-${channel.advisor}`)
      const model = { providerID, modelID }
      const user = persisted
        ? { ...persisted, model }
        : yield* persistUser(session, input, entry?.client.model)
      const userID = user.id
      if (persisted && persisted.model.modelID !== modelID) {
        // Written before the agent started; the started agent reports the real model.
        yield* sessions.updateMessage(user)
        log.info(`user message model updated session=${session.id} message=${userID} from=${persisted.model.modelID} to=${modelID}`)
      }
      const current = yield* InstanceState.get(state)
      yield* publishBusy(current, session.id, { activeUserMessageID: userID, activeAssistantMessageID: null, phase: null })
      log.info(`turn busy session=${session.id} message=${userID} early=${Boolean(persisted)}`)

      if (input.noReply) {
        const found = yield* sessions.findMessage(session.id, (msg) => msg.info.id === userID).pipe(Effect.orDie)
        return Option.getOrElse(found, () => ({ info: user, parts: [] }))
      }

      if (channel.kind === "cli" && Session.isDefaultTitle(session.title)) {
        yield* sessions.setTitle({ sessionID: session.id, title: text.split("\n", 1)[0].slice(0, 100) })
      } else if (channel.kind === "acp" && options?.onTurnStart) {
        yield* openTitleWindow({ session, bridge, visible, text, providerID, modelID, hook: options.onTurnStart })
      }

      const projector = makeTranscriptProjector({
        sessions,
        statuses: status,
        backgroundShells,
        session,
        agent: channel.advisor,
        model,
        initialText: "",
        initialMessageID: userID,
        live: !!acp,
        writeInitialUser: false,
        userItems: "ignore",
        finalIdle: false,
        onBusyStatus: ({ activeUserMessageID, activeAssistantMessageID }) =>
          publishBusy(current, session.id, { activeUserMessageID, activeAssistantMessageID, phase: null }),
      })
      const result = acp
        ? yield* executeAcp({
            ...acp,
            session,
            info,
            input,
            userID,
            text,
            projector,
            started,
            modelID,
            onPrompt: (prompt) => AcpTitle.recordPrompt(titleRounds?.get(session.id), prompt),
          })
        : yield* executeCli({ session, info, userID, text, bridge, projector, abort, started, pending })
      if (result.completed) yield* recordCut(session.id, userID, result.native)
      return yield* reply(session.id, userID, user)
    })

    const reply = Effect.fn("SessionChannel.reply")(function* (id: SessionID, userID: MessageID, user: MessageV2.User) {
      const found = yield* sessions
        .findMessage(id, (msg) => msg.info.role === "assistant" && msg.info.parentID === userID)
        .pipe(Effect.orDie)
      return Option.getOrElse(found, () => ({ info: user, parts: [] }))
    })

    // A failed spawn never reaches runTurn, so persist the user's message with
    // an errored reply; otherwise the prompt silently disappears from history.
    const recordStartFailure = Effect.fn("SessionChannel.recordStartFailure")(function* (
      session: Session.Info,
      input: PromptInput,
      failure: { message: string; reason: string; aborted?: boolean },
      persisted?: MessageV2.User,
    ) {
      const channel = session.channel!
      log.info(
        `start failure recording session=${session.id} advisor=${channel.advisor} message=${persisted?.id ?? input.messageID ?? "new"} persisted=${Boolean(persisted)} reason=${failure.reason}`,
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
        initialMessageID: persisted?.id ?? input.messageID,
        // The admission already wrote the user message; only add the errored reply.
        writeInitialUser: !persisted,
        userItems: "ignore",
        finalIdle: false,
      })
      const record = failure.aborted
        ? projector.ensureAssistant().pipe(
            Effect.andThen(sessions.finalizeOrphanedAssistant(session.id, { abortSource: "user-cancel" })),
          )
        : projector.apply([], true, failure.message)
      yield* record.pipe(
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
      const current = yield* InstanceState.get(state)
      return yield* current.lifecycle.admit(input.sessionID, admission => LocationLifecycle.lease(
        { directory: ctx.directory, purpose: "session-run" },
        Effect.gen(function* () {
          log.info(`lease acquired session=${input.sessionID} directory=${ctx.directory}`)
          const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
          if (session.directory !== ctx.directory) throw new Error("Channel input belongs to another session location")
          const channel = session.channel
          if (!channel) throw new Error("Session is not bound to an external channel")
          if (session.external) throw new Error("External CLI sessions cannot use a channel")
          if (session.time.archived) throw new Error("Session is archived")
          const info = yield* config.get()
          checkCancelled(admission.signal)
          if (channel.kind === "cli") {
            validateChannel(channel)
            if (input.parts.some((p) => p.type !== "text") || !promptText(input.parts))
              throw new Error("CLI sessions require a text prompt without attachments")
          }
          const idle = status.set(session.id, { type: "idle" })
          const userID = input.messageID ?? MessageID.ascending()
          const resolvedInput: PromptInput = input.messageID ? input : { ...input, messageID: userID }
          let queuedPersisted: MessageV2.User | undefined
          return yield* current.lifecycle.turn(session.id, channel.kind, (controller, queue) =>
            RunScope.execute(session.id, channel.kind === "acp" ? "acp" : "external", Effect.scoped(Effect.gen(function* () {
              yield* reap(current, info)
              checkCancelled(controller.signal)
              if (channel.kind === "cli") {
                const scope = yield* Effect.scope
                yield* RunRequest.listen(scope, (control) =>
                  control.action === "full" || control.action === "pause"
                    ? Effect.sync(() => controller.abort())
                    : Effect.void,
                )
                yield* reserve(current, session.id, controller, info)
                yield* Flock.effect(`cli-session:${session.id}`, { timeoutMs: 1000 })
              }
              type Prepared =
                | { replay: MessageV2.WithParts; latest?: undefined; entry?: undefined; user?: undefined }
                | { replay?: undefined; latest: Session.Info; entry?: Entry; user?: MessageV2.User }
              const prepared: Prepared = yield* history.withLock(session.id, Effect.gen(function* () {
                const latest = yield* sessions.get(session.id).pipe(Effect.orDie)
                if (latest.channel?.kind !== channel.kind || latest.channel.advisor !== channel.advisor || latest.time.archived || latest.directory !== ctx.directory || latest.revert || latest.external)
                  throw new Error("Channel binding or history changed")
                const admitted = SessionLineage.byTarget(session.id)?.seed
                if (resolvedInput.messageID && admitted?.messageID === resolvedInput.messageID && admitted.delivery === "admitted") {
                  const replay = yield* sessions.findMessage(session.id, (m) =>
                    m.info.id === resolvedInput.messageID || (m.info.role === "assistant" && m.info.parentID === resolvedInput.messageID),
                  ).pipe(Effect.orDie)
                  if (Option.isSome(replay)) return { replay: replay.value }
                }
                if (!queuedPersisted && resolvedInput.messageID && Option.isSome(yield* sessions.findMessage(session.id, m => m.info.id === resolvedInput.messageID).pipe(Effect.orDie)))
                  throw new Error("Channel input was already admitted")
                SessionLineage.assertReady(session.id)
                SessionLineage.seedText(session.id)
                if (channel.kind === "cli") {
                  if (latest.channel.mode !== channel.mode) throw new Error("CLI permission mode changed during admission")
                  yield* checkCliGrant(latest, storage)
                }
                checkCancelled(controller.signal)
                queue.busy = true
                if (latest.channel.kind === "cli") {
                  yield* publishBusy(current, session.id, { phase: null })
                  return { latest }
                }
                const live = current.entries.get(session.id)
                const starting = !live || !live.client.alive || !!live.retiring || current.pending.has(session.id)
                // Write the user message before the agent starts so the first
                // busy status points at it. A spawn that replays or verifies
                // history (resume into an empty session, fork preparation)
                // counts existing messages, so those keep the old order.
                const fork = SessionLineage.byTarget(session.id)
                const early = Boolean(queuedPersisted) || !starting || (!fork && (!latest.channel.acpSessionID
                  || Option.isSome(yield* sessions.findMessage(session.id, () => true).pipe(Effect.orDie))))
                const user = queuedPersisted ?? (early ? yield* persistUser(latest, resolvedInput, live?.client.model) : undefined)
                yield* publishBusy(current, session.id, {
                  ...(user ? { activeUserMessageID: user.id } : {}),
                  activeAssistantMessageID: null,
                  phase: starting ? "starting" : null,
                })
                log.info(
                  `channel admission session=${session.id} advisor=${channel.advisor} starting=${starting} early=${early} prePersisted=${Boolean(queuedPersisted)} fork=${Boolean(fork)} resume=${latest.channel.acpSessionID ?? "none"} message=${user?.id ?? resolvedInput.messageID ?? "new"}`,
                )
                const start = Effect.gen(function* () {
                  for (let attempt = 1; attempt <= 3; attempt++) {
                    const binding = attempt === 1 ? latest : yield* sessions.get(session.id).pipe(Effect.orDie)
                    if (binding.channel?.kind !== "acp" || binding.channel.advisor !== channel.advisor)
                      throw new Error("Channel binding changed during startup")
                    const entry = yield* ensure(current, binding, binding.channel, info, controller.signal)
                    if (entry.client.alive) {
                      if (starting) log.info(`channel started session=${session.id} attempt=${attempt} message=${user?.id ?? "pending"}`)
                      return { latest: binding, entry, user }
                    }
                    log.warn("queued turn found retired channel; reacquiring", { sessionID: session.id, attempt })
                  }
                  throw new Error("ACP channel was retired repeatedly before the turn could start")
                })
                const outcome = yield* Effect.exit(start)
                if (Exit.isSuccess(outcome)) return outcome.value
                const error = Cause.squash(outcome.cause)
                const aborted = Cause.hasInterruptsOnly(outcome.cause) || controller.signal.aborted
                  || (error instanceof Error && error.name === "AbortError")
                log.warn(
                  `channel start failed session=${session.id} persisted=${Boolean(user)} aborted=${aborted} error=${error instanceof Error ? error.message : String(error)}`,
                )
                // A persisted user message always gets a reply explaining why the
                // turn never ran; without one it is recorded only for adapter errors.
                if (error instanceof AcpChannelError && !aborted)
                  yield* recordStartFailure(latest, resolvedInput, { message: error.message, reason: error.reason }, user)
                else if (user)
                  yield* recordStartFailure(
                    latest,
                    resolvedInput,
                    aborted
                      ? { message: "Aborted", reason: "aborted", aborted: true }
                      : { message: error instanceof Error ? error.message : String(error), reason: "other" },
                    user,
                  )
                return yield* Effect.failCause(outcome.cause)
              }))
              if (prepared.replay) return prepared.replay
              const { latest, entry, user } = prepared
              SessionLineage.assertReady(session.id)
              SessionLineage.seedText(session.id)
              checkCancelled(controller.signal)
              const pending = channel.kind === "cli" && forksOnFirstInput(channel.advisor)
                ? yield* pendingFork(latest, storage, sessions, yield* config.getGlobal()) : undefined
              if (pending && resolvedInput.noReply) throw new Error("The first branch input requires a CLI reply")
              return yield* runTurn(current, entry, latest, info, resolvedInput, controller, options, pending, user)
            })).pipe(Effect.ensuring(Effect.suspend(() => {
              if (!queue.busy) return Effect.void
              queue.busy = false
              return idle
            })))), idle, admission, {
              messageID: userID,
              onEnqueued: () =>
                Effect.gen(function* () {
                  if (channel.kind !== "acp") return
                  yield* publishBusy(current, session.id)
                  if (current.pending.has(session.id) || SessionLineage.byTarget(session.id)) {
                    log.info(
                      `queued turn deferred persistence session=${session.id} message=${userID} pending=${current.pending.has(session.id)}`,
                    )
                    return
                  }
                  yield* history.withLock(
                    session.id,
                    Effect.gen(function* () {
                      if (admission.signal.aborted) return
                      const existing = yield* sessions
                        .findMessage(session.id, (m) => m.info.id === userID)
                        .pipe(Effect.orDie)
                      if (Option.isSome(existing)) return
                      queuedPersisted = yield* persistUser(
                        session,
                        resolvedInput,
                        current.entries.get(session.id)?.client.model,
                      )
                      log.info(`queued user message persisted session=${session.id} message=${userID}`)
                    }),
                  )
                }),
            })
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              log.info(`lease releasing session=${input.sessionID} directory=${ctx.directory}`)
            }),
          ),
        ),
      ))
    })

    const cancel = Effect.fn("SessionChannel.cancel")(function* (sessionID: SessionID) {
      const current = yield* InstanceState.get(state)
      current.lifecycle.cancel(sessionID)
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
      return yield* AcpTurn.stop(turn)
    })

    const flush = Effect.fn("SessionChannel.flush")(function* (sessionID: SessionID) {
      const current = yield* InstanceState.get(state)
      const cancelledActive = current.lifecycle.cancelActive(sessionID)
      const pending = current.pending.get(sessionID)
      if (pending) {
        log.info(`flush pending spawn session=${sessionID}`)
        pending.abort.abort()
      }
      const turn = AcpTurn.current(sessionID)
      log.info("flush", {
        sessionID,
        cancelledActive,
        turn: turn?.id,
        queued: current.lifecycle.queuedMessageIDs(sessionID).length,
      })
      if (turn) return yield* AcpTurn.stop(turn)
      if (!current.lifecycle.hasQueued(sessionID)) return yield* recover(sessionID, true)
    })

    const deleteQueuedMessage = Effect.fn("SessionChannel.deleteQueuedMessage")(function* (
      sessionID: SessionID,
      messageID: MessageID,
      remove: Effect.Effect<MessageID>,
    ) {
      const current = yield* InstanceState.get(state)
      return yield* history.withLock(
        sessionID,
        Effect.gen(function* () {
          if (!current.lifecycle.cancelQueued(sessionID, messageID)) return false
          const existing = yield* sessions
            .findMessage(sessionID, (m) => m.info.id === messageID)
            .pipe(Effect.orDie)
          if (Option.isSome(existing)) {
            yield* remove
          }
          yield* publishBusy(current, sessionID)
          log.info(`queued message removed session=${sessionID} message=${messageID} persisted=${Option.isSome(existing)}`)
          return true
        }),
      )
    })

    const options = Effect.fn("SessionChannel.options")(function* (sessionID: SessionID) {
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      const channel = session.channel
      if (!channel) throw new Error("Session is not bound to an external channel")
      if (channel.kind === "cli") {
        validateChannel(channel)
        return { advisor: channel.advisor, model: channel.model, mode: cliMode(channel.advisor, channel.mode), models: [],
          modes: cliModes(channel.advisor).map(id => ({id, name:id})), commands: [], sessionImport: false }
      }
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

    const cachedOptions = Effect.fn("SessionChannel.cachedOptions")(function* (advisor: Advisor) {
      const current = yield* InstanceState.get(state)
      let best: Entry | undefined
      for (const entry of current.entries.values()) {
        if (entry.retiring || entry.advisor !== advisor) continue
        if (!best || entry.lastUsed > best.lastUsed) best = entry
      }
      if (!best) return undefined
      const result = channelOptions(best.client, advisor, best.commands)
      if (!result.models.length && !result.modes.length) return undefined
      log.info(
        `options reused from live channel advisor=${advisor} models=${result.models.length} modes=${result.modes.length}`,
      )
      return result
    })

    const update = Effect.fn("SessionChannel.update")(function* (input: {
      sessionID: SessionID
      model?: string
      mode?: string
    }) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      if (!session.channel) throw new Error("Session is not bound to an external channel")
      if (session.channel.kind === "cli") {
        if (!input.mode || input.model !== undefined) throw new Error("Only CLI permission mode can be updated")
        const mode = cliMode(session.channel.advisor, input.mode)
        const current = yield* InstanceState.get(state)
        const ctx = yield* InstanceState.context
        const id = session.id
        if (current.lifecycle.active(id)) throw new Error("CLI session is busy")
        yield* Effect.scoped(Effect.gen(function* () {
          yield* Flock.effect(`cli-session:${id}`, { timeoutMs: 1000 })
          yield* history.withLock(id, Effect.gen(function* () {
            const latest = yield* sessions.get(id).pipe(Effect.orDie)
            SessionLineage.assertReady(id)
            if (current.lifecycle.active(id) || latest.channel?.kind !== "cli" || latest.channel.advisor !== session.channel?.advisor ||
              latest.directory !== ctx.directory || latest.projectID !== ctx.project.id || latest.workspaceID !== (yield* InstanceState.workspaceID) || latest.time.archived)
              throw new Error("CLI session is busy or changed location")
            const channel = { ...latest.channel, mode }
            validateChannel(channel)
            yield* setCliGrant({ ...latest, channel }, storage)
            yield* sessions.setChannel({ sessionID: id, channel })
            log.info("CLI permission changed", { sessionID: id, advisor: channel.advisor, mode })
          }))
        }))
        return
      }
      const current = yield* InstanceState.get(state)
      const { sessionID, model, mode } = input
      const advisor = session.channel.advisor
      yield* history.withLock(sessionID, Effect.gen(function* () {
        const latest = yield* sessions.get(sessionID).pipe(Effect.orDie)
        SessionLineage.assertReady(sessionID)
        if (current.lifecycle.active(sessionID) || latest.time.archived || latest.channel?.kind !== "acp" ||
            latest.channel.advisor !== advisor || latest.directory !== (yield* InstanceState.context).directory)
          throw new Error("ACP session is busy or changed location")
        log.info("ACP channel update requested", { sessionID, advisor, mode, model })
        const entry = yield* ensure(current, latest, latest.channel, yield* config.get())
        if (mode && !modeOptions(entry.client).some(item => item.id === mode)) throw new Error("Unsupported ACP mode")
        if (model) yield* Effect.promise(() => entry.client.setModel(model))
        if (mode) yield* Effect.promise(() => entry.client.setMode(mode))
        // Starting the adapter can bind a fresh native session. Preserve that identity.
        const bound = (yield* sessions.get(sessionID).pipe(Effect.orDie)).channel
        if (bound?.kind !== "acp" || bound.advisor !== advisor || bound.acpSessionID !== entry.client.sessionID)
          throw new Error("ACP binding changed during update")
        yield* sessions.setChannel({ sessionID, channel: { ...bound, ...(model && { model }), ...(mode && { mode }) } })
        log.info("ACP channel update accepted", { sessionID, advisor, mode, model })
      }))
    })

    const dispose = Effect.fn("SessionChannel.dispose")(function* (sessionID: SessionID) {
      const current = yield* InstanceState.get(state)
      current.titles.delete(sessionID)
      yield* Effect.gen(function* () {
        const drained = current.lifecycle.close(sessionID)
        const pending = current.pending.get(sessionID)
        if (pending) {
          pending.abort.abort()
          yield* Effect.exit(Deferred.await(pending.settled))
        }
        yield* drained
        const entry = current.entries.get(sessionID)
        if (entry) yield* retire(current, sessionID, entry)
      }).pipe(Effect.ensuring(Effect.sync(() => current.lifecycle.reopen(sessionID))), Effect.uninterruptible)
    })

    return Service.of({ prompt, cancel, flush, deleteQueuedMessage, recover, options, cachedOptions, update, dispose })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Storage.defaultLayer),
  Layer.provide(SessionHistory.defaultLayer),
  Layer.provide(Session.defaultLayer),
  Layer.provide(SessionStatus.defaultLayer),
  Layer.provide(BackgroundShell.defaultLayer),
  Layer.provide(Permission.defaultLayer),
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

function userText(parts: PromptInput["parts"]) {
  return parts
    .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored ? [part.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n")
}

function promptText(parts: PromptInput["parts"]) {
  const text = userText(parts)
  const files = parts
    .flatMap((part) => (part.type === "file" ? [part.filename] : []))
    .filter((value): value is string => Boolean(value))
  const references = files.length ? ["Referenced files:", ...files.map((file) => `- ${file}`)].join("\n") : ""
  return [text, references].filter(Boolean).join("\n\n")
}

export * as SessionChannel from "./channel"
