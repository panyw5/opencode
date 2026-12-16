import { Cause, Effect, Exit } from "effect"
import { RequestError } from "@agentclientprotocol/sdk"
import { Config } from "@/config/config"
import { Database } from "@/storage/db"
import { AcpAgentClient } from "@/agent-backend/acp-client"
import { applyAdapterLease, managedAgents } from "@/agent-backend/install"
import { acpMcpServers, type McpConfig } from "@/agent-backend/mcp-servers"
import { resolveAdvisorConfig } from "@/tool/external-cli"
import type { Session } from "./session"
import { SessionTable } from "./session.sql"
import { ForkError, type Info } from "./fork-schema"
import { SessionForkTable } from "./lineage.sql"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "session.fork.remote" })

export const prepare = (input: {
  info: Info
  source: Session.Info
  cut?: string
  change: (patch: Partial<Info>) => Effect.Effect<Info>
}) =>
  Effect.gen(function* () {
    const config = yield* (yield* Config.Service).get()
    const advisor = input.info.targetBackend.advisor!
    const selection = config.agent_backends?.[advisor]
    if (!selection || selection.type !== "acp" || resolveAdvisorConfig(advisor, config)?.enabled === false)
      throw new ForkError({ code: "ADAPTER_UNAVAILABLE", message: "Selected ACP adapter is not enabled" })
    const lease = selection.managed
      ? yield* Effect.promise(() => managedAgents().acquire(selection.managed!.advisor, selection.managed!.version))
      : undefined
    yield* Effect.acquireUseRelease(
      Effect.succeed(lease),
      () =>
        Effect.gen(function* () {
          const cfg = {
            ...applyAdapterLease(selection, lease),
            ...(input.info.targetBackend.mode ? { mode: input.info.targetBackend.mode } : {}),
          }
          const make = () =>
            new AcpAgentClient({
              config: cfg,
              cwd: input.source.directory,
              model: input.info.targetBackend.model,
              mcpServers: (capabilities) =>
                acpMcpServers({
                  servers: config.mcp as McpConfig | undefined,
                  allow: config.agent_channels?.mcp,
                  capabilities,
                }),
              onEvent: () => {},
              requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
            })
          const client = make()
          const release = (client: AcpAgentClient) =>
            Effect.promise(() => client.releaseSessions()).pipe(
              Effect.catchCause(() =>
                Effect.die(
                  new ForkError({
                    code: "ACP_RELEASE_UNCONFIRMED",
                    forkID: input.info.id,
                    message:
                      "The ACP adapter did not acknowledge releasing this session. No prompt was sent. Retry only this same remote identity; no replacement session was created.",
                  }),
                ),
              ),
            )
          let remoteID = input.info.remoteSessionID
          yield* Effect.acquireUseRelease(
            Effect.succeed(client),
            () =>
              Effect.gen(function* () {
                yield* Effect.promise((signal) => client.start(signal, { initializeOnly: true }))
                if (!remoteID && input.cut && !client.supportsCut(advisor))
                  throw new ForkError({ code: "ANCHOR_UNSUPPORTED", message: "This ACP version has no verified history extension" })
                if (!client.capabilities?.loadSession)
                  throw new ForkError({
                    code: "RESTORE_UNSUPPORTED",
                    message: "ACP target cannot be restored after restart",
                  })
                if (!remoteID && input.info.strategy === "acp-native" && !client.canForkSession)
                  throw new ForkError({
                    code: "FORK_UNSUPPORTED",
                    message: "Adapter does not support native fork; explicitly choose context-seed",
                  })
                yield* input.change({
                  sdk: "0.21.0",
                  adapter: selection.managed ? `${selection.managed.advisor}@${selection.managed.version}` : advisor,
                  capabilities: { loadSession: !!client.capabilities.loadSession, fork: client.canForkSession },
                })
                if (remoteID) return
                yield* input.change({ phase: "remote-requested", remoteOutcome: "unknown" })
                const outcome = yield* Effect.exit(
                  Effect.promise((signal) =>
                    input.info.strategy === "acp-native"
                      ? client.forkSession(input.source.channel!.acpSessionID!, signal, input.cut)
                      : client.createSession(signal),
                  ),
                )
                if (Exit.isFailure(outcome)) {
                  const error = Cause.squash(outcome.cause)
                  if (error instanceof RequestError && [-32601, -32602, -32000].includes(error.code)) {
                    yield* input.change({ phase: "remote-rejected", remoteOutcome: "known" })
                    throw new ForkError({
                      code: error.code === -32601 ? "FORK_METHOD_UNAVAILABLE" : "REMOTE_REQUEST_REJECTED",
                      message: "ACP agent rejected the requested operation",
                    })
                  }
                  return yield* outcome
                }
                const result = outcome.value
                const id = result.sessionId?.trim()
                const collision =
                  id &&
                  Database.use((db) =>
                    db
                      .select({ id: SessionTable.id, metadata: SessionTable.metadata })
                      .from(SessionTable)
                      .all()
                      .some((row) => {
                        const channel = row.metadata?.channel as { advisor?: string; acpSessionID?: string; cliSessionID?: string } | undefined
                        return channel?.advisor === advisor && (channel.acpSessionID ?? channel.cliSessionID)?.trim() === id
                      }),
                  )
                if (!id || id === input.source.channel?.acpSessionID?.trim() || collision) {
                  if (id) client.forgetSession(id)
                  yield* input.change({ phase: "remote-rejected", remoteOutcome: "known" })
                  throw new ForkError({
                    code: "REMOTE_ID_COLLISION",
                    message: "Adapter returned an empty or reused session identity",
                  })
                }
                remoteID = id
                const claimed = yield* Effect.exit(
                  input.change({ remoteSessionID: id, remoteOutcome: "known", phase: "remote-known" }),
                )
                if (Exit.isFailure(claimed)) {
                  const other = Database.use((db) =>
                    db
                      .select()
                      .from(SessionForkTable)
                      .all()
                      .find(
                        (row) =>
                          row.id !== input.info.id &&
                          row.data.targetBackend.advisor === advisor &&
                          row.data.remoteSessionID === id,
                      ),
                  )
                  if (!other) return yield* claimed
                  client.forgetSession(id)
                  yield* input.change({ phase: "remote-rejected", remoteOutcome: "known" })
                  throw new ForkError({
                    code: "REMOTE_ID_COLLISION",
                    message: "ACP identity is already reserved by another fork",
                  })
                }
                yield* release(client)
              }),
            (c) => Effect.promise(() => c.stop()),
          )
        }),
      (lease) => (lease ? Effect.promise(() => lease.release()) : Effect.void),
    )
  }).pipe(Effect.provide(Config.defaultLayer))

export const activate = (info: Info) =>
  Effect.gen(function* () {
    const channel = yield* Effect.promise(() => import("@/agent-backend/channel"))
    // Strict restore happens in the real channel. Do not close/reopen a probe:
    // Codex may ACK unsubscribe before its writer lease has fully retired.
    yield* channel.activateFork(info.targetSessionID)
    log.info("persistent channel activated", { forkID: info.id, remoteIdentityPreserved: true, inputSent: false })
  }).pipe(
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause)
      if (error instanceof ForkError) return Effect.die(error)
      const empty = info.strategy === "context-seed"
      const code = empty ? "ACP_EMPTY_SESSION_UNRESTORABLE" : "ACP_RESTORE_FAILED"
      log.warn("fresh channel restore rejected", { forkID: info.id, code, remoteIdentityPreserved: true })
      return Effect.die(
        new ForkError({
          code,
          forkID: info.id,
          message: empty
            ? "The ACP adapter cannot restore the new empty session in a fresh process. No prompt was sent. Explicitly choose context-seed to native OpenCode instead; retry only loads this same remote ID."
            : "The ACP adapter cannot restore the forked session in a fresh process. No prompt was sent. Retry only loads this same remote ID; an explicit native context-seed is available as a separate request.",
        }),
      )
    }),
  )

export const dispose = (info: Info) =>
  Effect.gen(function* () {
    const channel = yield* Effect.promise(() => import("@/agent-backend/channel"))
    yield* channel.disposeFork(info.targetSessionID)
  })
