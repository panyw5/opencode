import { Effect, Option } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { SessionChannel } from "@/agent-backend/channel"
import type { AcpConfig } from "@/agent-backend/schema"
import {
  cancelAntigravitySignIn,
  createAntigravityProfileAndStatus,
  deleteAntigravityProfileAndStatus,
  getAntigravityAuthStatus,
  logoutAntigravity,
  respondAntigravitySignIn,
  startAntigravitySignIn,
  updateAntigravityProfileAndStatus,
} from "@/agent-backend/antigravity-auth"
import {
  cancelAgentProfileSignIn,
  createAgentProfileAndStatus,
  deleteAgentProfileAndStatus,
  getAgentProfilesStatus,
  logoutAgentProfile,
  startAgentProfileSignIn,
  updateAgentProfileAndStatus,
} from "@/agent-backend/agent-profile-auth"
import { AgentInstallError, managedAgents } from "@/agent-backend/install"
import { probeAdapter, probeAgentSessionPreview, probeAgentSessions, probeChannelOptions } from "@/agent-backend/probe"
import { probeAgentQuota } from "@/agent-backend/quota"
import { recommendAcpCommand } from "@/agent-backend/recommend"
import { AgentToolHost } from "@/agent-backend/tool-host"
import { SessionID } from "@/session/schema"
import type { AgentQuota, AgentSessionList, AgentSessionPreview, ChannelOptions } from "@/session/channel-schema"
import { InstanceHttpApi } from "../api"
import { InvalidRequestError, ConflictError, UpstreamError, ForbiddenError } from "../errors"

const CHANNEL_OPTIONS_TTL_MS = 5 * 60 * 1000
const channelOptionsCache = new Map<string, { at: number; value: ChannelOptions }>()
const channelOptionsInFlight = new Map<string, Promise<ChannelOptions>>()
const AGENT_SESSIONS_TTL_MS = 60 * 1000
const agentSessionsCache = new Map<string, { at: number; value: AgentSessionList }>()
const AGENT_PREVIEW_TTL_MS = 5 * 60 * 1000
const agentPreviewCache = new Map<string, { at: number; value: AgentSessionPreview }>()
const AGENT_QUOTA_TTL_MS = 2 * 60 * 1000
const AGENT_QUOTA_UNAVAILABLE_TTL_MS = 30 * 1000
const agentQuotaCache = new Map<string, { at: number; value: AgentQuota }>()
const agentQuotaInFlight = new Map<string, Promise<AgentQuota>>()

function acpLaunchFingerprint(config: AcpConfig) {
  return JSON.stringify({
    command: config.command,
    managed: config.managed ? { advisor: config.managed.advisor, version: config.managed.version } : undefined,
    env: config.env
      ? Object.fromEntries(Object.entries(config.env).sort(([a], [b]) => a.localeCompare(b)))
      : undefined,
  })
}

function clearAdvisorCaches(advisor: string) {
  for (const key of agentQuotaCache.keys()) {
    if (key === advisor || key.startsWith(`${advisor}\n`)) agentQuotaCache.delete(key)
  }
  for (const key of channelOptionsCache.keys()) {
    if (key.includes(`\n${advisor}\n`)) channelOptionsCache.delete(key)
  }
}

function clearAntigravityQuotaCache() {
  clearAdvisorCaches("antigravity")
}

const mapped = (error: unknown) =>
  error instanceof AgentInstallError
    ? error.kind === "busy"
      ? new ConflictError({ message: error.message })
      : new InvalidRequestError({ message: error.message })
    : new UpstreamError({ message: String(error).slice(0, 3000), service: "agent-backend" })

export const agentBackendHandlers = HttpApiBuilder.group(InstanceHttpApi, "agentBackend", (handlers) =>
  Effect.gen(function* () {
    const flags = yield* RuntimeFlags.Service
    const config = yield* Config.Service
    const allowed = () =>
      flags.pure
        ? Effect.fail(new ForbiddenError({ message: "Adapter management is disabled in pure mode" }))
        : Effect.void
    const manager = managedAgents()
    const run = <T>(fn: (signal: AbortSignal) => Promise<T>) =>
      allowed().pipe(Effect.andThen(Effect.tryPromise({ try: fn, catch: mapped })))
    return handlers
      .handle("status", () => run(() => manager.status()))
      .handle("prepare", (ctx) => run((signal) => manager.prepareRequest(ctx.payload, signal)))
      .handle("commit", (ctx) =>
        run((signal) => manager.commit(ctx.payload.token, AbortSignal.any([signal, AbortSignal.timeout(300000)]))),
      )
      .handle("probe", (ctx) =>
        Effect.gen(function* () {
          if (ctx.payload.config.type !== "acp")
            return yield* new InvalidRequestError({ message: "Choose an ACP backend before testing" })
          const probeConfig = ctx.payload.config
          const cwd = yield* InstanceState.directory
          return yield* run((signal) => probeAdapter({ ...ctx.payload, config: probeConfig, cwd, signal }))
        }),
      )
      .handle("recommendCommand", (ctx) => run((signal) => recommendAcpCommand(ctx.payload.advisor, signal)))
      .handle("channelOptions", (ctx) =>
        Effect.gen(function* () {
          const { advisor, config: draft } = ctx.payload
          const saved = (yield* config.get()).agent_backends?.[advisor]
          const selection = draft ?? saved
          if (!selection || selection.type !== "acp")
            return yield* new InvalidRequestError({
              message: `${ctx.payload.advisor} is not configured for ACP`,
            })
          const cwd = yield* InstanceState.directory
          const fingerprint = acpLaunchFingerprint(selection)
          const key = `${cwd}\n${advisor}\n${fingerprint}`
          const cached = channelOptionsCache.get(key)
          if (cached && Date.now() - cached.at < CHANNEL_OPTIONS_TTL_MS) return cached.value
          const matchesSaved = saved?.type === "acp" && acpLaunchFingerprint(saved) === fingerprint
          if (matchesSaved) {
            const channelService = yield* Effect.serviceOption(SessionChannel.Service)
            if (Option.isSome(channelService)) {
              const live = yield* channelService.value.cachedOptions(advisor)
              if (live) {
                channelOptionsCache.set(key, { at: Date.now(), value: live })
                return live
              }
            }
          }
          const pending = channelOptionsInFlight.get(key)
          if (pending) return yield* Effect.tryPromise({ try: () => pending, catch: mapped })
          return yield* run(async (signal) => {
            const work = probeChannelOptions(
              {
                advisor,
                config: draft ? { ...selection, model: undefined, mode: undefined } : selection,
                cwd,
                signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
              },
              manager,
            ).then((value) => {
              channelOptionsCache.set(key, { at: Date.now(), value })
              return value
            })
            channelOptionsInFlight.set(key, work)
            try {
              return await work
            } finally {
              if (channelOptionsInFlight.get(key) === work) channelOptionsInFlight.delete(key)
            }
          })
        }),
      )
      .handle("quota", (ctx) =>
        Effect.gen(function* () {
          const info = yield* config.get()
          const profileID = ctx.payload.profileID?.trim() || undefined
          const key = profileID ? `${ctx.payload.advisor}\n${profileID}` : ctx.payload.advisor
          if (!ctx.payload.force) {
            const cached = agentQuotaCache.get(key)
            if (cached) {
              const ttl = cached.value.available ? AGENT_QUOTA_TTL_MS : AGENT_QUOTA_UNAVAILABLE_TTL_MS
              if (Date.now() - cached.at < ttl) return cached.value
            }
          }
          const pending = !ctx.payload.force ? agentQuotaInFlight.get(key) : undefined
          if (pending) return yield* Effect.tryPromise({ try: () => pending, catch: mapped })
          return yield* run(async (signal) => {
            const work = probeAgentQuota({
              advisor: ctx.payload.advisor,
              profileID,
              config: info,
              signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
            }).then((value) => {
              agentQuotaCache.set(key, { at: Date.now(), value })
              return value
            })
            agentQuotaInFlight.set(key, work)
            try {
              return await work
            } finally {
              if (agentQuotaInFlight.get(key) === work) agentQuotaInFlight.delete(key)
            }
          })
        }),
      )
      .handle("agentSessions", (ctx) =>
        Effect.gen(function* () {
          const cwd = yield* InstanceState.directory
          const info = yield* config.get()
          const selection = info.agent_backends?.[ctx.payload.advisor]
          if (!selection || selection.type !== "acp")
            return yield* new InvalidRequestError({
              message: `${ctx.payload.advisor} is not configured for ACP`,
            })
          const key = `${cwd}\n${ctx.payload.advisor}`
          const cached = agentSessionsCache.get(key)
          if (cached && Date.now() - cached.at < AGENT_SESSIONS_TTL_MS) return cached.value
          const value = yield* run((signal) =>
            probeAgentSessions(
              {
                advisor: ctx.payload.advisor,
                config: selection,
                cwd,
                signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
              },
              manager,
            ),
          )
          agentSessionsCache.set(key, { at: Date.now(), value })
          return value
        }),
      )
      .handle("agentSessionPreview", (ctx) =>
        Effect.gen(function* () {
          const cwd = yield* InstanceState.directory
          const info = yield* config.get()
          const selection = info.agent_backends?.[ctx.payload.advisor]
          if (!selection || selection.type !== "acp")
            return yield* new InvalidRequestError({
              message: `${ctx.payload.advisor} is not configured for ACP`,
            })
          const key = `${cwd}\n${ctx.payload.advisor}\n${ctx.payload.sessionID}`
          const cached = agentPreviewCache.get(key)
          if (cached && Date.now() - cached.at < AGENT_PREVIEW_TTL_MS) return cached.value
          const value = yield* run((signal) =>
            probeAgentSessionPreview(
              {
                advisor: ctx.payload.advisor,
                config: selection,
                cwd,
                sessionID: ctx.payload.sessionID,
                signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
              },
              manager,
            ),
          )
          agentPreviewCache.set(key, { at: Date.now(), value })
          return value
        }),
      )
      .handle("tools", () => AgentToolHost.catalog())
      .handle("bridgeTools", (ctx) =>
        AgentToolHost.list({
          advisor: ctx.payload.advisor,
          sessionID: SessionID.make(ctx.payload.sessionID),
          depth: ctx.payload.depth ?? 0,
        }).pipe(Effect.mapError(mapped)),
      )
      .handle("bridgeCall", (ctx) =>
        AgentToolHost.call({
          advisor: ctx.payload.advisor,
          sessionID: SessionID.make(ctx.payload.sessionID),
          depth: ctx.payload.depth ?? 0,
          name: ctx.payload.name,
          arguments: ctx.payload.arguments,
          connection: ctx.payload.connection,
          startedAt: ctx.payload.startedAt,
        }).pipe(Effect.mapError(mapped)),
      )
      .handle("antigravityAuthStatus", () => run(() => getAntigravityAuthStatus()))
      .handle("antigravityProfileCreate", (ctx) =>
        run(async () => {
          const status = await createAntigravityProfileAndStatus(ctx.payload)
          clearAntigravityQuotaCache()
          return status
        }),
      )
      .handle("antigravityProfileUpdate", (ctx) =>
        run(async () => {
          const status = await updateAntigravityProfileAndStatus(ctx.payload)
          clearAntigravityQuotaCache()
          return status
        }),
      )
      .handle("antigravityProfileDelete", (ctx) =>
        run(async () => {
          const status = await deleteAntigravityProfileAndStatus(ctx.payload.profileID)
          clearAntigravityQuotaCache()
          return status
        }),
      )
      .handle("antigravityAuthStart", (ctx) =>
        Effect.gen(function* () {
          const cwd = yield* InstanceState.directory
          const saved = (yield* config.get()).agent_backends?.antigravity
          const command = ctx.payload.command ?? (saved?.type === "acp" ? saved.command : undefined)
          clearAntigravityQuotaCache()
          return yield* run(() =>
            startAntigravitySignIn({
              profileID: ctx.payload.profileID,
              command,
              cwd,
              verifyOnly: ctx.payload.verifyOnly,
            }),
          )
        }),
      )
      .handle("antigravityAuthRespond", (ctx) =>
        run(async () => {
          const status = await respondAntigravitySignIn(ctx.payload)
          clearAntigravityQuotaCache()
          for (const key of channelOptionsCache.keys()) {
            if (key.endsWith("\nantigravity")) channelOptionsCache.delete(key)
          }
          return status
        }),
      )
      .handle("antigravityAuthCancel", (ctx) => run(() => cancelAntigravitySignIn(ctx.payload)))
      .handle("antigravityAuthLogout", (ctx) =>
        Effect.gen(function* () {
          const cwd = yield* InstanceState.directory
          const saved = (yield* config.get()).agent_backends?.antigravity
          const command = ctx.payload.command ?? (saved?.type === "acp" ? saved.command : undefined)
          clearAntigravityQuotaCache()
          return yield* run(() => logoutAntigravity({ profileID: ctx.payload.profileID, command, cwd }))
        }),
      )
      .handle("agentProfilesStatus", (ctx) =>
        Effect.gen(function* () {
          const info = yield* config.get()
          return yield* run(() => getAgentProfilesStatus(ctx.payload.advisor, info))
        }),
      )
      .handle("agentProfileCreate", (ctx) =>
        Effect.gen(function* () {
          const info = yield* config.get()
          clearAdvisorCaches(ctx.payload.advisor)
          return yield* run(() => createAgentProfileAndStatus(ctx.payload, info))
        }),
      )
      .handle("agentProfileUpdate", (ctx) =>
        Effect.gen(function* () {
          const info = yield* config.get()
          clearAdvisorCaches(ctx.payload.advisor)
          return yield* run(() => updateAgentProfileAndStatus(ctx.payload, info))
        }),
      )
      .handle("agentProfileDelete", (ctx) =>
        Effect.gen(function* () {
          const info = yield* config.get()
          clearAdvisorCaches(ctx.payload.advisor)
          return yield* run(() => deleteAgentProfileAndStatus(ctx.payload.advisor, ctx.payload.profileID, info))
        }),
      )
      .handle("agentProfileAuthStart", (ctx) =>
        Effect.gen(function* () {
          const cwd = yield* InstanceState.directory
          const info = yield* config.get()
          clearAdvisorCaches(ctx.payload.advisor)
          return yield* run(() =>
            startAgentProfileSignIn({
              advisor: ctx.payload.advisor,
              profileID: ctx.payload.profileID,
              cwd,
              info,
              verifyOnly: ctx.payload.verifyOnly,
            }),
          )
        }),
      )
      .handle("agentProfileAuthCancel", (ctx) =>
        Effect.gen(function* () {
          const info = yield* config.get()
          return yield* run(() =>
            cancelAgentProfileSignIn({
              advisor: ctx.payload.advisor,
              flowID: ctx.payload.flowID,
              info,
            }),
          )
        }),
      )
      .handle("agentProfileAuthLogout", (ctx) =>
        Effect.gen(function* () {
          const cwd = yield* InstanceState.directory
          const info = yield* config.get()
          clearAdvisorCaches(ctx.payload.advisor)
          return yield* run(() =>
            logoutAgentProfile({
              advisor: ctx.payload.advisor,
              profileID: ctx.payload.profileID,
              cwd,
              info,
            }),
          )
        }),
      )
  }),
)
