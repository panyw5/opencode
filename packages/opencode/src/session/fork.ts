import { createHash, randomUUID } from "node:crypto"
import { hostname } from "node:os"
import { Cause, Effect, Exit, Schema } from "effect"
import { Slug } from "@opencode-ai/core/util/slug"
import { forksOnFirstInput, supportsAcpHistory, supportsCliHistory } from "@opencode-ai/util/cli-capabilities"
import { freezeTail } from "@/agent-backend/cli-deferred"
import { Flock } from "@opencode-ai/core/util/flock"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import * as Log from "@opencode-ai/core/util/log"
import { Database, asc, eq, type TxOrDb } from "@/storage/db"
import { InstanceState } from "@/effect/instance-state"
import { SyncEvent } from "@/sync"
import { Session } from "./session"
import { SessionID } from "./schema"
import { SessionContentSearch } from "./content-search"
import { ForkID, ForkError, RequestID, type LegacyInput, type Request, type Info, type Anchor } from "./fork-schema"
import { SessionLineage } from "./lineage"
import { SessionForkSnapshotTable, SessionForkTable, type FrozenHistory } from "./lineage.sql"
import { CodeModeInstructionTable } from "./code-mode-state.sql"
import { InstructionSnapshotTable } from "./instruction-state.sql"
import { MessageTable, PartTable, SessionMessageTable, SessionTable } from "./session.sql"
import { SessionHistory } from "./history"
import { SessionStatus } from "./status"
import { CodeModeState } from "./code-mode-state"
import { SessionInstructionState } from "./instruction-state"
import { MessageV2 } from "./message-v2"
import { mirror } from "./fork-mirror"
import { clone } from "./fork-history"
import { isCliAdvisor, validateChannel } from "@/agent-backend/cli-identity"
import { readCuts, saveCuts, unsupported } from "@/agent-backend/native-cuts"
import type { Storage } from "@/storage/storage"

const log = Log.create({ service: "session.fork" })
const activeForks = new Set<ForkID>()
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    )
  return value
}
export const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex")
const ownerHost = digest(hostname())
function fail(code: string, message: string, forkID?: ForkID): never {
  throw new ForkError({ code, message, forkID })
}
type Ports = Pick<Session.Interface, "get" | "messages" | "updateMessage" | "updatePart" | "setTitle" | "setChannel"> & { storage: Storage.Interface }

export function normalize(input: LegacyInput): Request {
  return {
    requestID: input.requestID ?? RequestID.make(randomUUID()),
    sourceSessionID: input.sessionID,
    anchor:
      input.anchor ??
      (input.messageID
        ? { kind: "message", store: "legacy", messageID: input.messageID, side: "before" }
        : { kind: "end", basis: "local-snapshot" }),
    strategy: input.strategy ?? "native-copy",
    target: input.target ?? { backend: "native" },
    ...(input.expectedSnapshot ? { expectedSnapshot: input.expectedSnapshot } : {}),
    ...(input.seedConsent ? { seedConsent: input.seedConsent } : {}),
  }
}

export function resolve(messages: MessageV2.WithParts[], anchor: Anchor, source: Session.Info) {
  if (anchor.kind === "message" && anchor.store !== "legacy")
    fail("ANCHOR_STORE", "Legacy history requires a legacy anchor")
  if (anchor.kind === "end" && anchor.basis !== "local-snapshot")
    fail("ANCHOR_UNSUPPORTED", "Native history has no remote tail")
  const visible = source.revert ? messages.findIndex((m) => m.info.id === source.revert!.messageID) : -1
  const active = visible >= 0 ? messages.slice(0, visible) : messages
  if (source.revert && visible < 0) fail("UNSAFE_ANCHOR", "Reverted history boundary is unavailable")
  let prefix = active
  if (anchor.kind === "message") {
    const index = active.findIndex((m) => m.info.id === anchor.messageID)
    if (index < 0) fail("ANCHOR_NOT_FOUND", "Anchor does not belong to the visible source history")
    if (anchor.side === "after" && active[index].info.role !== "assistant")
      fail("UNSAFE_ANCHOR", "After requires a completed assistant response")
    prefix = active.slice(0, index + (anchor.side === "after" ? 1 : 0))
  }
  for (const message of prefix) {
    if (message.info.role === "assistant" && !message.info.time.completed)
      fail("UNSAFE_ANCHOR", "Source contains an unfinished response")
    if (message.parts.some((p) => p.type === "tool" && (p.state.status === "running" || p.state.status === "pending")))
      fail("UNSAFE_ANCHOR", "Source contains an active tool")
  }
  // A historical before anchor may end at a user message only when that message
  // is not an unconsumed turn. Never silently move a requested local tail.
  if (prefix.at(-1)?.info.role === "user") fail("UNSAFE_ANCHOR", "Source ends in an unanswered user turn")
  return structuredClone(prefix)
}

type SeedEntry = { role: string; text: string }
function seedFrom(messages: MessageV2.WithParts[], sourceID: SessionID) {
  const entries: SeedEntry[] = []
  const omissions: string[] = []
  const inherited = SessionLineage.byTarget(sourceID)
  if (inherited?.seed) {
    const snapshot = Database.use((db) =>
      db.select().from(SessionForkSnapshotTable).where(eq(SessionForkSnapshotTable.session_id, sourceID)).get(),
    )
    if (!snapshot?.seed) fail("SEED_MISSING", "Reference context is unavailable")
    entries.push(...(JSON.parse(snapshot.seed) as SeedEntry[]))
  }
  for (const m of messages) {
    const text: string[] = []
    for (const p of m.parts) {
      if (p.type === "text" && p.metadata?.forkSeed) {
        if (!inherited?.seed) entries.push(...(JSON.parse(p.text.slice(p.text.indexOf("\n") + 1)) as SeedEntry[]))
        continue
      }
      if (p.type === "text" && !p.ignored && !p.synthetic) text.push(p.text)
      else if (p.type === "file") omissions.push(`attachment:${p.id}`)
      else if (p.type === "tool") omissions.push(`tool-result:${p.id}`)
    }
    if (text.length) entries.push({ role: m.info.role, text: text.join("\n") })
  }
  const all = JSON.stringify(entries)
  // No automatic file reads and no silent truncation.
  if (Buffer.byteLength(all) > 256 * 1024)
    fail("SEED_TOO_LARGE", "Reference history exceeds 256 KiB; choose an earlier anchor")
  return { text: all, omissions }
}

const endpoint = (source: Session.Info) => ({
  timeCreated: source.time.created,
  projectID: source.projectID,
  locationID: source.locationID,
  workspaceID: source.workspaceID,
  directory: source.directory,
})
export const scope = Effect.gen(function* () {
  const ctx = yield* InstanceState.context
  const workspace = yield* InstanceState.workspaceID
  return `project:${ctx.project.id}:workspace:${workspace ?? "local"}`
})

function checkOwner(
  source: Session.Info,
  ctx: { project: { id: string }; directory: string },
  workspace: string | undefined,
) {
  if (source.projectID !== ctx.project.id || source.directory !== ctx.directory || source.workspaceID !== workspace)
    fail("SOURCE_SCOPE", "Source is outside the active session scope")
}

function readSnapshot(db: TxOrDb, row: typeof SessionTable.$inferSelect, anchor: Anchor) {
  const parts = new Map<string, MessageV2.Part[]>()
  for (const p of db
    .select()
    .from(PartTable)
    .where(eq(PartTable.session_id, row.id))
    .orderBy(asc(PartTable.id))
    .all()) {
    const group = parts.get(p.message_id) ?? []
    group.push({ ...p.data, id: p.id, messageID: p.message_id, sessionID: row.id } as MessageV2.Part)
    parts.set(p.message_id, group)
  }
  const history: MessageV2.WithParts[] = db
    .select()
    .from(MessageTable)
    .where(eq(MessageTable.session_id, row.id))
    .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
    .all()
    .map((m) => ({ info: { ...m.data, id: m.id, sessionID: row.id }, parts: parts.get(m.id) ?? [] }))
  return {
    source: Session.fromRow(row),
    history,
    v2:
      history.length && !(anchor.kind === "message" && anchor.store === "v2")
        ? []
        : db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.session_id, row.id))
            .orderBy(asc(SessionMessageTable.seq))
            .all(),
    code: db.select().from(CodeModeInstructionTable).where(eq(CodeModeInstructionTable.session_id, row.id)).all(),
    instructions: db
      .select()
      .from(InstructionSnapshotTable)
      .where(eq(InstructionSnapshotTable.session_id, row.id))
      .all(),
  }
}

const freeze = (sessions: Ports, request: Request) =>
  Effect.gen(function* () {
    yield* sessions.get(request.sourceSessionID)
    const snapshot = Database.transaction((db) => {
      const row = db.select().from(SessionTable).where(eq(SessionTable.id, request.sourceSessionID)).get()
      if (!row) fail("SOURCE_DELETED", "Source was deleted before its history was frozen")
      return readSnapshot(db, row, request.anchor)
    })
    const source = snapshot.source
    const ctx = yield* InstanceState.context
    checkOwner(source, ctx, yield* InstanceState.workspaceID)
    SessionLineage.assertReady(source.id)
    const delivery = SessionLineage.byTarget(source.id)?.seed?.delivery
    if (request.strategy !== "context-seed" && delivery && delivery !== "admitted")
      fail("STRATEGY_REQUIRED", "Unconsumed reference context requires explicit context-seed")
    const statuses = yield* SessionStatus.Service
    const status = yield* statuses.get(source.id)
    const allowBusyHistoricalFork =
      request.strategy === "native-copy" &&
      request.target.backend === "native" &&
      !source.channel &&
      !source.external &&
      request.anchor.kind === "message" &&
      request.anchor.store === "legacy"
    if (source.time.compacting || (status.type !== "idle" && !allowBusyHistoricalFork)) {
      log.warn("source busy rejected", {
        sessionID: source.id,
        status: status.type,
        compacting: !!source.time.compacting,
        strategy: request.strategy,
        targetBackend: request.target.backend,
        anchor: request.anchor,
      })
      fail("SOURCE_BUSY", "Source must be stable before forking")
    }
    if (status.type !== "idle") {
      log.info("allowing busy historical fork", {
        sessionID: source.id,
        status: status.type,
        anchor: request.anchor,
      })
    }
    const frozen = prepare(snapshot, request)
    if (request.strategy === "cli-native" && forksOnFirstInput(source.channel?.advisor)) {
      if (source.revert) unsupported()
      if (request.anchor.kind === "end") {
        if (!frozen.messages.length) unsupported()
        yield* freezeTail(sessions, source, frozen.messages)
      } else if (frozen.messages.length) {
        const prefix = yield* Effect.promise(() => import("./fork-prefix"))
        yield* prefix.inspect(sessions, source, snapshot.history)
      }
    } else if (frozen.messages.length && (request.strategy === "cli-native" || request.strategy === "acp-native")) {
      if (request.strategy === "cli-native" && !supportsCliHistory(source.channel?.advisor)) unsupported()
      yield* readCuts(sessions.storage, source, frozen.messages)
    }
    return frozen
  })

function prepare(snapshot: ReturnType<typeof readSnapshot>, request: Request) {
  if (request.target.backend === "cli") {
    const { advisor, mode, model } = request.target
    if (mode !== undefined && mode !== "restricted") fail("TARGET_CONFIG", "CLI branches start with restricted permissions")
    if (!["context-seed", "cli-native"].includes(request.strategy) || !advisor || !isCliAdvisor(advisor))
      fail("TARGET_CONFIG", "CLI targets require a supported advisor and strategy")
    try {
      validateChannel({ kind: "cli", advisor, model, mode }, true)
    } catch {
      fail("TARGET_CONFIG", "Invalid CLI model or mode")
    }
  }
  const source = snapshot.source
  if (request.strategy === "cli-native" || request.strategy === "acp-native") {
    const kind = request.strategy === "cli-native" ? "cli" : "acp"
    if (source.external || source.channel?.kind !== kind || request.target.backend !== kind || request.target.advisor !== source.channel.advisor)
      fail("STRATEGY_UNAVAILABLE", "Native fork must stay on the original channel and adapter")
    const anchor = request.anchor
    if (kind === "acp" && !supportsAcpHistory(source.channel.advisor) && !(anchor.kind === "end" && anchor.basis === "agent-tail")) unsupported()
    if (anchor.kind === "message" && anchor.side === "before" && snapshot.history.find(m => m.info.id === anchor.messageID)?.info.role === "assistant") unsupported()
  }
  const all = snapshot.history
  let messages: MessageV2.WithParts[] = []
  let seed: ReturnType<typeof seedFrom> | undefined
  let store: Info["resolvedAnchor"]["store"] = "legacy"
  let cutoffID: string | null = null
  let count = 0
  if ((request.anchor.kind === "message" && request.anchor.store === "v2") || (!all.length && snapshot.v2.length)) {
    if (request.strategy !== "context-seed") fail("STRATEGY_REQUIRED", "V2 history requires explicit context-seed")
    const rows = snapshot.v2
    let selected = rows
    if (request.anchor.kind === "message") {
      const anchor = request.anchor
      const index = rows.findIndex((m) => m.id === anchor.messageID)
      if (index < 0) fail("ANCHOR_NOT_FOUND", "V2 anchor does not belong to source")
      if (request.anchor.side === "after" && rows[index].type !== "assistant")
        fail("UNSAFE_ANCHOR", "After requires an assistant response")
      selected = rows.slice(0, index + (request.anchor.side === "after" ? 1 : 0))
    }
    if (source.revert) fail("UNSAFE_ANCHOR", "V2 revert boundary cannot be proven")
    if (selected.at(-1)?.type === "user") fail("UNSAFE_ANCHOR", "V2 history ends in an unanswered user turn")
    const entries: SeedEntry[] = []
    const omissions: string[] = []
    for (const row of selected) {
      const data = row.data as Record<string, any>
      if (row.type === "assistant" && !data.time?.completed) fail("UNSAFE_ANCHOR", "V2 response is unfinished")
      if (row.type === "user") {
        entries.push({ role: "user", text: data.text ?? "" })
        if (data.files?.length) omissions.push(`attachments:${row.id}`)
      } else if (row.type === "assistant") {
        if (
          (data.content ?? []).some(
            (p: any) => p.type === "tool" && (p.state?.status === "pending" || p.state?.status === "running"),
          )
        )
          fail("UNSAFE_ANCHOR", "V2 history contains an active tool")
        entries.push({
          role: "assistant",
          text: (data.content ?? [])
            .filter((p: any) => p.type === "text")
            .map((p: any) => p.text)
            .join("\n"),
        })
        if ((data.content ?? []).some((p: any) => p.type === "tool")) omissions.push(`tool-results:${row.id}`)
      } else omissions.push(`v2-state:${row.id}`)
    }
    seed = { text: JSON.stringify(entries), omissions }
    if (Buffer.byteLength(seed.text) > 256 * 1024) fail("SEED_TOO_LARGE", "Reference history exceeds 256 KiB")
    store = "v2"
    cutoffID = selected.at(-1)?.id ?? null
    count = selected.length
  } else if (request.strategy === "acp-native" && request.anchor.kind === "end" && request.anchor.basis === "agent-tail") {
    if (source.channel?.kind !== "acp" || !source.channel.acpSessionID || source.external)
      fail("STRATEGY_UNAVAILABLE", "ACP native fork requires an independent channel with a remote identity")
    store = "remote"
    cutoffID = source.channel.acpSessionID
    count = all.length
  } else {
    messages = resolve(all, request.anchor, source)
    cutoffID = messages.at(-1)?.info.id ?? null
    count = messages.length
    if (request.strategy === "native-copy" && (source.channel || source.external))
      fail("STRATEGY_REQUIRED", "External history requires explicit context-seed or ACP native fork")
    if (request.strategy === "context-seed") seed = seedFrom(messages, source.id)
  }
  const ids = new Set(messages.map((m) => m.info.id))
  const state = {
    code: snapshot.code.filter((row) => ids.has(row.message_id)),
    instructions: snapshot.instructions.filter((row) => ids.has(row.message_id)),
  }
  const hash = digest({
    source: {
      id: source.id,
      agent: source.agent,
      model: source.model,
      permission: source.permission,
      channel: source.channel,
    },
    store,
    cutoffID,
    messages,
    seed,
    state,
  })
  if (request.expectedSnapshot && request.expectedSnapshot !== hash)
    fail("SNAPSHOT_CHANGED", "Source changed after preview")
  return {
    source,
    messages,
    seed,
    state,
    resolved: {
      store,
      cutoffID,
      count,
      digest: hash,
      precision: store === "remote" ? ("agent-tail" as const) : ("exact-local" as const),
      time: Date.now(),
    },
  }
}

type Destination = Pick<Session.Info, "directory" | "projectID" | "locationID" | "workspaceID" | "path">

function newTarget(destination: Destination, title: string, now: number): Session.Info {
  return {
    id: SessionID.descending(),
    slug: Slug.create(),
    title,
    version: InstallationVersion,
    projectID: destination.projectID,
    locationID: destination.locationID,
    workspaceID: destination.workspaceID,
    directory: destination.directory,
    path: destination.path,
    injectTaskContext: false,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: now, updated: now },
  }
}

function prepared(
  frozen: ReturnType<typeof prepare>,
  target: Session.Info,
  request: Request,
  origin: Info["origin"],
  requestScope: string,
  requestHash: string,
  targetBackend: Info["targetBackend"],
): Info {
  const source = frozen.source
  return {
    id: ForkID.make(`fork_${randomUUID()}`),
    requestID: request.requestID,
    requestScope,
    requestHash,
    sourceSessionID: source.id,
    targetSessionID: target.id,
    source: endpoint(source),
    target: endpoint(target),
    sourceKind: source.external
      ? "consultation"
      : source.channel
        ? source.channel.kind
        : frozen.resolved.store === "v2"
          ? "v2"
          : source.parentID
            ? "subagent"
            : "native",
    targetBackend,
    strategy: request.strategy,
    origin,
    requestedAnchor: request.anchor,
    resolvedAnchor: frozen.resolved,
    status: "preparing",
    phase: "prepared",
    attempt: 1,
    revision: 0,
    timeCreated: target.time.created,
    timeUpdated: target.time.created,
    ...(origin === "fork" ? { ownerPID: process.pid, ownerHost } : {}),
    ...(frozen.seed
      ? {
          seed: {
            version: 1,
            hash: digest(frozen.seed),
            omissions: frozen.seed.omissions,
            delivery: "pending" as const,
          },
        }
      : {}),
  }
}

export const preview = (sessions: Ports, request: Request) =>
  Effect.gen(function* () {
    const history = yield* SessionHistory.Service
    return yield* history.withLock(
      request.sourceSessionID,
      Effect.gen(function* () {
        const snapshot = yield* freeze(sessions, request)
        const seed = snapshot.seed
        return {
          snapshot: snapshot.resolved.digest,
          previewHash: seed ? digest(seed) : undefined,
          omissions: seed?.omissions ?? [],
          text: seed?.text,
        }
      }),
    )
  })

// Match the CLI prompt's lock order, including recovery. Contention must fail before reservation.
const lockCli = (id: SessionID) => Flock.effect(`cli-session:${id}`, { timeoutMs: 1000 }).pipe(
  Effect.catchCause(() => Effect.die(new ForkError({ code: "SOURCE_BUSY", message: "CLI source is busy" }))),
)

export const execute = (sessions: Ports, input: LegacyInput) =>
  Effect.gen(function* () {
    const request = normalize(input)
    if (request.strategy === "cli-native") yield* lockCli(request.sourceSessionID)
    const history = yield* SessionHistory.Service
    const lineage = yield* SessionLineage.Service
    const sync = yield* SyncEvent.Service
    const requestScope = yield* scope
    const requestHash = digest(request)
    let owned: ForkID | undefined
    return yield* history
      .withLock(
        request.sourceSessionID,
        Effect.gen(function* () {
          const ctx = yield* InstanceState.context
          // Authorize before even revealing an idempotent result. A deleted source
          // can only be retried in its persisted original scope.
          const existing = SessionLineage.byRequest(requestScope, request.requestID)
          if (existing) {
            if (existing.source.directory !== ctx.directory || existing.sourceSessionID !== request.sourceSessionID)
              fail("SOURCE_SCOPE", "Fork request is outside this scope")
            if (existing.requestHash !== requestHash)
              fail("IDEMPOTENCY_CONFLICT", "Request ID was used with different arguments", existing.id)
            if (existing.targetDeleted) fail("TARGET_DELETED", "Fork target was deleted", existing.id)
            if (existing.status !== "ready")
              fail(
                existing.error?.code ?? "FORK_PREPARING",
                existing.error?.message ?? "Fork is still preparing",
                existing.id,
              )
            return yield* sessions.get(existing.targetSessionID)
          }
          const frozen = yield* freeze(sessions, request)
          if (!input.strategy && (frozen.source.external || frozen.source.channel))
            fail("STRATEGY_REQUIRED", "Select an explicit fork strategy")
          if (request.strategy === "native-copy" && request.target.backend !== "native")
            fail("STRATEGY_UNAVAILABLE", "Native copy requires a native target")
          if (
            request.target.backend === "native" &&
            (request.target.advisor || request.target.model || request.target.mode)
          )
            fail("TARGET_CONFIG", "Native target inherits its validated local configuration")
          if (request.target.backend === "acp" && !request.target.advisor)
            fail("TARGET_CONFIG", "ACP target requires an advisor")
          if (
            request.strategy === "acp-native" &&
            (request.target.backend !== "acp" || request.target.advisor !== frozen.source.channel?.advisor)
          )
            fail("TARGET_CONFIG", "ACP native fork must stay on the source adapter")
          if (
            frozen.seed &&
            (!request.seedConsent ||
              request.seedConsent.previewHash !== digest(frozen.seed) ||
              (frozen.seed.omissions.length && !request.seedConsent.acceptOmissions))
          )
            fail("SEED_CONFIRMATION_REQUIRED", "Preview and confirm reference context and omissions before creating")
          const targetBackend =
            (request.target.backend === "acp" || request.strategy === "cli-native") && frozen.source.channel?.kind === request.target.backend && request.target.advisor === frozen.source.channel.advisor
              ? {
                  ...request.target,
                  model: request.target.model ?? frozen.source.channel?.model,
                  mode: request.target.backend === "cli" ? undefined : request.target.mode ?? frozen.source.channel?.mode,
                }
              : request.target
          const target: Session.Info = {
            ...newTarget(frozen.source, "Fork session", Date.now()),
            agent: frozen.source.channel || frozen.source.external ? undefined : frozen.source.agent,
            model: frozen.source.channel || frozen.source.external ? undefined : frozen.source.model,
            permission: frozen.source.permission ? [...frozen.source.permission] : undefined,
            ...(targetBackend.backend !== "native"
              ? {
                  channel: {
                    kind: targetBackend.backend,
                    advisor: targetBackend.advisor!,
                    model: targetBackend.model,
                    mode: targetBackend.mode,
                  },
                }
              : {}),
          }
          const targetID = target.id
          const info = prepared(frozen, target, request, "fork", requestScope, requestHash, targetBackend)
          log.info("prepared", {
            forkID: info.id,
            source: info.sourceSessionID,
            target: targetID,
            strategy: info.strategy,
          })
          owned = info.id
          activeForks.add(info.id)
          const reservation = yield* Effect.exit(
            sync.run(SessionLineage.Event.Prepared, { forkID: info.id, info, target }),
          )
          if (Exit.isFailure(reservation)) {
            const winner = SessionLineage.byRequest(requestScope, request.requestID)
            if (!winner) return yield* Effect.failCause(reservation.cause)
            if (winner.requestHash !== requestHash)
              fail("IDEMPOTENCY_CONFLICT", "Request ID was used with different arguments", winner.id)
            if (winner.targetDeleted) fail("TARGET_DELETED", "Fork target was deleted", winner.id)
            if (winner.status !== "ready")
              fail(winner.error?.code ?? "FORK_PREPARING", "Fork has already been reserved", winner.id)
            return yield* sessions.get(winner.targetSessionID)
          }
          const forkSummary = SessionLineage.summaryByTarget(target.id)
          yield* sync.run(Session.Event.Created, {
            sessionID: target.id,
            info: forkSummary ? { ...target, fork: forkSummary } : target,
          })
          Database.use((db) =>
            db
              .insert(SessionForkSnapshotTable)
              .values({
                session_id: targetID,
                messages: { history: frozen.messages, ...frozen.state },
                seed: frozen.seed?.text,
              })
              .run(),
          )
          return yield* finish(sessions, lineage, info, frozen.messages, frozen.source, frozen.state)
        }),
      )
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (owned) activeForks.delete(owned)
          }),
        ),
      )
  }).pipe(Effect.scoped)

function retryable(info: Info) {
  return info.targetBackend.backend === "native" || !!info.remoteSessionID ||
    (info.targetBackend.backend === "cli" && info.phase !== "remote-requested" && info.phase !== "remote-rejected")
}

function finish(
  sessions: Ports,
  lineage: SessionLineage.Interface,
  start: Info,
  messages: MessageV2.WithParts[],
  source: Session.Info,
  state: Omit<FrozenHistory, "history">,
) {
  return Effect.gen(function* () {
    let info = start
    const result = yield* Effect.exit(
      Effect.gen(function* () {
        const local = info.resolvedAnchor.store === "legacy" && info.strategy !== "context-seed"
        const change = (patch: Partial<Info>) => lineage.change(info, patch).pipe(Effect.tap(next => Effect.sync(() => { info = next })))
        const localPrefix = info.strategy === "cli-native" && forksOnFirstInput(info.targetBackend.advisor)
        const deferred = localPrefix && info.requestedAnchor.kind === "end"
        if (deferred) {
          yield* freezeTail(sessions, source, messages, info.targetSessionID)
          yield* change({ phase: "copying" })
          yield* copy(sessions, source.id, info.targetSessionID, messages, state)
        } else if (localPrefix && messages.length) {
          const prefix = yield* Effect.promise(() => import("./fork-prefix"))
          yield* change({ phase: "copying" })
          const copied = yield* copy(sessions, source.id, info.targetSessionID, messages, state)
          yield* prefix.materialize(sessions, source, info, copied, change)
        } else if (info.strategy === "cli-native" && messages.length) {
          const cli = yield* Effect.promise(() => import("./fork-cli"))
          const cuts = yield* cli.prepare(sessions, source, info, messages, change)
          yield* change({ phase: "copying" })
          const copied = yield* copy(sessions, source.id, info.targetSessionID, messages, state)
          yield* saveCuts(sessions.storage, yield* sessions.get(info.targetSessionID), copied, cuts)
        } else if (local) {
          info = yield* lineage.change(info, { phase: "copying" })
          yield* copy(sessions, source.id, info.targetSessionID, messages, state)
        }
        if (info.targetBackend.backend === "acp" && (!local || messages.length)) {
          const remote = yield* Effect.promise(() => import("./fork-remote"))
          if (local && info.targetBackend.advisor === "pi") {
            const cli = yield* Effect.promise(() => import("./fork-cli"))
            yield* cli.prepare(sessions, source, info, messages, change)
          } else yield* remote.prepare({
            info,
            source,
            cut: local ? (yield* readCuts(sessions.storage, source, messages)).at(-1) : undefined,
            change,
          })
          yield* sessions.setChannel({
            sessionID: info.targetSessionID,
            channel: {
              kind: "acp",
              advisor: info.targetBackend.advisor!,
              model: info.targetBackend.model,
              mode: info.targetBackend.mode,
              acpSessionID: info.remoteSessionID!,
            },
          })
          yield* remote.activate(info)
          info = yield* lineage.change(info, { phase: "remote-restored" })
        }
        if (
          !Database.use((db) =>
            db
              .select({ id: SessionTable.id })
              .from(SessionTable)
              .where(eq(SessionTable.id, info.targetSessionID))
              .get(),
          )
        )
          fail("TARGET_DELETED", "Fork target was deleted", info.id)
        yield* sessions.setTitle({ sessionID: info.targetSessionID, title: `${source.title} (fork)` })
        info = yield* lineage.change(info, { status: "ready", phase: deferred ? "awaiting-first-input" : "ready", error: undefined })
        if (info.status !== "ready" || info.targetDeleted) fail("FORK_CANCELLED", "Fork was cancelled", info.id)
        log.info("ready", { forkID: info.id, target: info.targetSessionID })
        return yield* sessions.get(info.targetSessionID)
      }),
    )
    if (Exit.isSuccess(result)) return result.value
    if (info.targetBackend.backend === "acp") {
      const remote = yield* Effect.promise(() => import("./fork-remote"))
      yield* remote.dispose(info).pipe(Effect.catchCause(() => Effect.void))
    }
    const cause = Cause.squash(result.cause)
    const unknown = info.phase === "remote-requested" && !info.remoteSessionID
    const code = unknown ? "REMOTE_OUTCOME_UNKNOWN" : cause instanceof ForkError ? cause.code : "FORK_FAILED"
    const message = unknown
      ? "Remote creation outcome is unknown; automatic retry is disabled"
      : cause instanceof ForkError
        ? cause.message
        : "Fork preparation failed; inspect backend logs"
    log.warn("failed", { forkID: info.id, phase: info.phase, code, cause: String(cause) })
    const latest = SessionLineage.get(info.id)
    if (latest?.status === "preparing" && !latest.targetDeleted)
      yield* lineage.change(latest, {
        status: "failed",
        phase: "failed",
        error: {
          code,
          message,
          retryable: !unknown && retryable(info),
        },
        ...(unknown ? { remoteOutcome: "unknown" as const } : {}),
      })
    fail(code, message, info.id)
  }).pipe(Effect.uninterruptible)
}

type Writer = {
  updateMessage: (message: MessageV2.Info) => Effect.Effect<MessageV2.Info>
  updatePart: (part: MessageV2.Part) => Effect.Effect<MessageV2.Part>
}

export function copy(
  sessions: Writer,
  sourceID: SessionID,
  targetID: SessionID,
  messages: MessageV2.WithParts[],
  state?: Omit<FrozenHistory, "history">,
) {
  return Effect.gen(function* () {
    const copied = clone(messages, targetID)
    for (const m of copied.messages) {
      yield* sessions.updateMessage(m.info)
      for (const p of m.parts) yield* sessions.updatePart(p)
    }
    CodeModeState.copy(sourceID, targetID, copied.ids, state?.code)
    SessionInstructionState.copy(sourceID, targetID, copied.ids, state?.instructions)
    mirror(targetID, copied.messages)
    return copied.messages
  })
}

// Transfer owns an immediate transaction in the destination project. Keep its
// writes synchronous while executing the same copy plan as a recoverable fork.
// Child copies keep their parent link, agent, model and permission ruleset. Copied
// consultation transcripts stay read-only history: their CLI process is not copied.
export function transferCopy(
  db: TxOrDb,
  row: typeof SessionTable.$inferSelect,
  destination: Destination,
  child?: { parentID: SessionID; messageIDs: Map<string, string> },
) {
  const target = newTarget(destination, row.title, Date.now())
  const external = child ? Session.fromRow(row).external : undefined
  if (child) {
    target.parentID = child.parentID
    const original = Session.fromRow(row)
    if (original.agent) target.agent = original.agent
    if (original.model) target.model = original.model
    if (original.permission) target.permission = original.permission
  }
  const request = normalize({ sessionID: row.id, requestID: RequestID.make(`transfer:${target.id}`) })
  // The consultation marker only selects a live runtime; its stored history is ordinary local history.
  const snapshotRow = external ? { ...row, metadata: { ...row.metadata, external: undefined } } : row
  const frozen = prepare(readSnapshot(db, snapshotRow, request.anchor), request)
  const { source, messages, state } = frozen
  if (source.time.compacting) fail("SOURCE_BUSY", "Source must be stable before copying")
  if (external)
    target.external = {
      ...external,
      sourceMessageID: (child!.messageIDs.get(external.sourceMessageID) ?? external.sourceMessageID) as typeof external.sourceMessageID,
      historical: true,
      ownerPID: undefined,
    }
  db.insert(SessionTable)
    .values({
      ...Session.toRow(target),
      location_id: target.locationID,
      metadata: { localTransfer: true, ...(target.external ? { external: target.external } : {}) },
    })
    .run()
  const writer: Writer = {
    updateMessage: (message) =>
      Effect.sync(() => {
        const { id, sessionID, ...data } = message
        db.insert(MessageTable).values({ id, session_id: sessionID, time_created: data.time.created, data }).run()
        return message
      }),
    updatePart: (part) =>
      Effect.sync(() => {
        const { id, messageID, sessionID, ...data } = part
        db.insert(PartTable).values({ id, session_id: sessionID, message_id: messageID, data }).run()
        if (part.type === "text") SessionContentSearch.insertNew(db, part)
        return part
      }),
  }
  const copied = Effect.runSync(copy(writer, source.id, target.id, messages, state))
  // clone() maps messages one-to-one in order.
  const messageIDs = new Map(messages.map((m, index) => [m.info.id as string, copied[index].info.id as string]))
  // Fork lineage tracks independent sessions only; a copied child follows its parent's copy.
  if (child) return { target, messageIDs }
  const info = prepared(
    frozen,
    target,
    request,
    "transfer-copy",
    `project:${source.projectID}:workspace:${source.workspaceID ?? "local"}`,
    digest({ source: source.id, target: target.id, origin: "transfer-copy" }),
    request.target,
  )
  SessionLineage.append(db, SessionLineage.Event.Prepared, {
    forkID: info.id,
    info,
    target,
  })
  SessionLineage.append(db, SessionLineage.Event.Changed, {
    forkID: info.id,
    previousRevision: 0,
    info: { ...info, status: "ready", phase: "ready", revision: 1 },
  })
  return { target, messageIDs }
}

export const recover = Effect.gen(function* () {
  const lineage = yield* SessionLineage.Service
  const requestScope = yield* scope
  const ctx = yield* InstanceState.context
  const pending = Database.use((db) =>
    db.select().from(SessionForkTable).where(eq(SessionForkTable.request_scope, requestScope)).all(),
  )
  for (const row of pending) {
    if (row.data.status !== "preparing" || row.data.targetDeleted || row.data.target.directory !== ctx.directory)
      continue
    if (activeForks.has(row.id)) continue
    if (row.data.ownerHost && row.data.ownerHost !== ownerHost) continue
    if (row.data.ownerPID && row.data.ownerPID !== process.pid) {
      try {
        process.kill(row.data.ownerPID, 0)
        continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue
      }
    }
    const remote = row.data.phase === "remote-requested" && !row.data.remoteSessionID
    yield* lineage.change(row.data, {
      status: "failed",
      phase: "interrupted",
      error: {
        code: remote ? "REMOTE_OUTCOME_UNKNOWN" : "INTERRUPTED",
        message: "Fork was interrupted; explicit recovery is required",
        retryable: !remote && retryable(row.data),
      },
    })
  }
})

export const retry = (sessions: Ports, id: ForkID) =>
  Effect.gen(function* () {
    const lineage = yield* SessionLineage.Service
    const history = yield* SessionHistory.Service
    const info = SessionLineage.get(id)
    if (!info || info.requestScope !== (yield* scope)) fail("FORK_NOT_FOUND", "Fork not found in current scope")
    if (info.strategy === "cli-native") yield* lockCli(info.sourceSessionID)
    return yield* history.withLock(
      info.sourceSessionID,
      Effect.gen(function* () {
        const current = SessionLineage.get(id)!
        if (
          current.status !== "failed" ||
          !current.error?.retryable ||
          current.targetDeleted ||
          current.phase === "cancelled"
        )
          fail("RETRY_UNSAFE", "This operation cannot be safely retried", id)
        const stored = Database.use((db) =>
          db
            .select()
            .from(SessionForkSnapshotTable)
            .where(eq(SessionForkSnapshotTable.session_id, current.targetSessionID))
            .get(),
        )
        const anchor: Anchor =
          current.resolvedAnchor.store === "legacy" && current.resolvedAnchor.cutoffID && !forksOnFirstInput(current.targetBackend.advisor)
            ? { kind: "message", store: "legacy", messageID: current.resolvedAnchor.cutoffID, side: "after" }
            : current.requestedAnchor
        const frozen = yield* freeze(sessions, {
          requestID: current.requestID,
          sourceSessionID: current.sourceSessionID,
          anchor,
          strategy: current.strategy,
          target: current.targetBackend,
          expectedSnapshot: current.resolvedAnchor.digest,
        })
        const material = stored?.messages ?? { history: frozen.messages, ...frozen.state }
        if (digest(material.history) !== digest(frozen.messages))
          fail("SNAPSHOT_CHANGED", "Frozen history no longer matches source", id)
        const next = {
          ...current,
          status: "preparing" as const,
          phase: "retry",
          attempt: current.attempt + 1,
          ownerPID: process.pid,
          ownerHost,
          revision: current.revision + 1,
          timeUpdated: Date.now(),
          error: undefined,
        }
        Database.transaction(
          (db) => {
            SessionLineage.append(db, SessionLineage.Event.Changed, {
              forkID: id,
              previousRevision: current.revision,
              info: next,
            })
            if (SessionLineage.get(id)?.status !== "preparing") fail("STALE_FORK", "Fork changed while retrying", id)
            db.delete(MessageTable).where(eq(MessageTable.session_id, current.targetSessionID)).run()
            db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, current.targetSessionID)).run()
            if (!stored)
              db.insert(SessionForkSnapshotTable)
                .values({ session_id: current.targetSessionID, messages: material, seed: frozen.seed?.text })
                .run()
          },
          { behavior: "immediate", operation: "fork retry" },
        )
        const target = yield* sessions.get(current.targetSessionID)
        const forkSummary = SessionLineage.summaryByTarget(target.id)
        yield* (yield* SyncEvent.Service).run(Session.Event.Created, {
          sessionID: target.id,
          info: forkSummary ? { ...target, fork: forkSummary } : target,
        })
        activeForks.add(id)
        return yield* finish(sessions, lineage, next, material.history, frozen.source, material).pipe(
          Effect.ensuring(Effect.sync(() => activeForks.delete(id))),
        )
      }),
    )
  }).pipe(Effect.scoped)

export const cancel = (id: ForkID) =>
  Effect.gen(function* () {
    const info = SessionLineage.get(id)
    const ctx = yield* InstanceState.context
    if (!info || info.requestScope !== (yield* scope) || info.target.directory !== ctx.directory)
      fail("FORK_NOT_FOUND", "Fork not found in current scope")
    if (info.status === "ready") fail("FORK_READY", "Ready forks must be deleted, not cancelled", id)
    const lineage = yield* SessionLineage.Service
    return yield* lineage.change(info, {
      status: "failed",
      phase: "cancelled",
      error: { code: "CANCELLED", message: "Fork was cancelled", retryable: false },
    })
  })

export * as SessionFork from "./fork"
