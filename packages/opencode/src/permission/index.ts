import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { ConfigPermission } from "@/config/permission"
import { InstanceState } from "@/effect/instance-state"
import { ProjectID } from "@/project/schema"
import { MessageID, SessionID } from "@/session/schema"
import { PermissionTable } from "@/session/session.sql"
import { Database } from "@/storage/db"
import { eq, inArray } from "drizzle-orm"
import * as Log from "@opencode-ai/core/util/log"
import { Wildcard } from "@opencode-ai/core/util/wildcard"
import { Deferred, Effect, Layer, Schema, Context } from "effect"
import os from "os"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { PermissionID } from "./schema"
import { ScheduledTaskUnattended } from "@/scheduled-task/unattended"
import { PermissionScopeTable } from "./scope.sql"
import * as RunRequest from "@/session/run-request"
import type { Token } from "@/session/run-owner"

const log = Log.create({ service: "permission" })

export const Action = PermissionV2.Action.annotate({ identifier: "PermissionAction" })
export type Action = Schema.Schema.Type<typeof Action>

export const Rule = Schema.Struct({
  permission: Schema.String,
  pattern: Schema.String,
  action: Action,
}).annotate({ identifier: "PermissionRule" })
export type Rule = Schema.Schema.Type<typeof Rule>

export const Ruleset = Schema.Array(Rule).annotate({ identifier: "PermissionRuleset" })
export type Ruleset = Schema.Schema.Type<typeof Ruleset>

export const Scope = Schema.Literals(["global", "project", "location"]).annotate({
  identifier: "PermissionScope",
})
export type Scope = Schema.Schema.Type<typeof Scope>

export type ScopeRef =
  | { scope: "global" }
  | { scope: "project"; projectID: ProjectID }
  | { scope: "location"; locationID: import("@/project/schema").LocationID }

export function scopeID(ref: ScopeRef) {
  if (ref.scope === "global") return "global"
  if (ref.scope === "project") return `project:${ref.projectID}`
  return `location:${ref.locationID}`
}

export function setScopedRules(ref: ScopeRef, data: Ruleset) {
  const now = Date.now()
  return Effect.sync(() =>
    Database.use((db) =>
      db
        .insert(PermissionScopeTable)
        .values({
          id: scopeID(ref),
          scope: ref.scope,
          project_id: ref.scope === "project" ? ref.projectID : undefined,
          location_id: ref.scope === "location" ? ref.locationID : undefined,
          data,
          time_created: now,
          time_updated: now,
        })
        .onConflictDoUpdate({
          target: PermissionScopeTable.id,
          set: { data, time_updated: now },
        })
        .run(),
    ),
  )
}

// Pure data; nothing checks class identity. As `Schema.Struct` + type alias,
// `Permission.ask` can trust its already-typed input and skip the inner
// `decodeUnknownSync` that would otherwise throw uncaught on any structural
// mismatch. Same pattern as `Question.Request` in PR #28570.
export const Request = Schema.Struct({
  id: PermissionID,
  sessionID: SessionID,
  permission: Schema.String,
  patterns: Schema.Array(Schema.String),
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  always: Schema.Array(Schema.String),
  tool: Schema.optional(
    Schema.Struct({
      messageID: MessageID,
      callID: Schema.String,
    }),
  ),
  /** Server-minted identity of the external delegation (one consult execution) that raised this request. */
  delegation: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      advisor: Schema.String,
    }),
  ),
}).annotate({ identifier: "PermissionRequest" })
export type Request = Schema.Schema.Type<typeof Request>

export const Reply = Schema.Literals(["once", "always", "reject"])
export type Reply = Schema.Schema.Type<typeof Reply>

const reply = {
  reply: Reply,
  message: Schema.optional(Schema.String),
}

export const ReplyBody = Schema.Struct(reply).annotate({ identifier: "PermissionReplyBody" })
export type ReplyBody = Schema.Schema.Type<typeof ReplyBody>

export const Approval = Schema.Struct({
  projectID: ProjectID,
  patterns: Schema.Array(Schema.String),
}).annotate({ identifier: "PermissionApproval" })
export type Approval = Schema.Schema.Type<typeof Approval>

export const Event = {
  Asked: BusEvent.define("permission.asked", Request),
  Replied: BusEvent.define(
    "permission.replied",
    Schema.Struct({
      sessionID: SessionID,
      requestID: PermissionID,
      reply: Reply,
    }),
  ),
}

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("PermissionRejectedError", {}) {
  override get message() {
    return "The user rejected permission to use this specific tool call."
  }
}

export class CorrectedError extends Schema.TaggedErrorClass<CorrectedError>()("PermissionCorrectedError", {
  feedback: Schema.String,
}) {
  override get message() {
    return `The user rejected permission to use this specific tool call with the following feedback: ${this.feedback}`
  }
}

export class DeniedError extends Schema.TaggedErrorClass<DeniedError>()("PermissionDeniedError", {
  ruleset: Schema.Any,
}) {
  override get message() {
    return `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(this.ruleset)}`
  }
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Permission.NotFoundError", {
  requestID: PermissionID,
}) {}

export type Error = DeniedError | RejectedError | CorrectedError

export const Requirement = Schema.Struct({
  permission: Schema.String,
  patterns: Schema.Array(Schema.String),
})
export type Requirement = Schema.Schema.Type<typeof Requirement>

export const AskInput = Schema.Struct({
  ...Request.fields,
  id: Schema.optional(PermissionID),
  ruleset: Ruleset,
  /**
   * Other permissions the same operation needs. Their rules are honoured (deny
   * still denies), but a required prompt is merged into this single request, so
   * one operation never asks the user twice.
   */
  requires: Schema.optional(Schema.Array(Requirement)),
}).annotate({ identifier: "PermissionAskInput" })
export type AskInput = Schema.Schema.Type<typeof AskInput>

export const ReplyInput = Schema.Struct({
  requestID: PermissionID,
  ...reply,
}).annotate({ identifier: "PermissionReplyInput" })
export type ReplyInput = Schema.Schema.Type<typeof ReplyInput>

export interface Interface {
  readonly ask: (input: AskInput) => Effect.Effect<void, Error>
  readonly reply: (input: ReplyInput) => Effect.Effect<void, NotFoundError>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
}

interface PendingEntry {
  info: Request
  requires: readonly Requirement[]
  owner: Token | undefined
  deferred: Deferred.Deferred<void, RejectedError | CorrectedError>
}

interface State {
  pending: Map<PermissionID, PendingEntry>
  approved: Rule[]
}

function requiresExplicitConsultGrant(permission: string) {
  return permission === "external_consult_write" || permission === "external_consult_operation"
}

export function evaluate(permission: string, pattern: string, ...rulesets: Ruleset[]): Rule {
  // Legacy wildcard grants predate these consult permissions. Keep broad denials and ask rules.
  if (requiresExplicitConsultGrant(permission)) {
    return PermissionV2.evaluate(
      permission,
      pattern,
      ...rulesets.map((rules) => rules.filter((rule) => rule.action !== "allow" || rule.permission === permission)),
    )
  }
  return PermissionV2.evaluate(permission, pattern, ...rulesets)
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const state = yield* InstanceState.make<State>(
      Effect.fn("Permission.state")(function* (ctx) {
        const ids = [
          scopeID({ scope: "global" }),
          scopeID({ scope: "project", projectID: ctx.project.id }),
          scopeID({ scope: "location", locationID: ctx.location.id }),
        ]
        const rows = Database.use((db) =>
          db.select().from(PermissionScopeTable).where(inArray(PermissionScopeTable.id, ids)).all(),
        )
        const scoped = new Map(rows.map((row) => [row.id, row.data]))
        const legacy = Database.use((db) =>
          db
            .select({ projectID: PermissionTable.project_id })
            .from(PermissionTable)
            .where(eq(PermissionTable.project_id, ctx.project.id))
            .get(),
        )
        log.info("permission scopes loaded", {
          projectID: ctx.project.id,
          locationID: ctx.location.id,
          scopes: ids.filter((id) => scoped.has(id)),
          legacyIgnored: Boolean(legacy),
        })
        const state = {
          pending: new Map<PermissionID, PendingEntry>(),
          approved: ids.flatMap((id) => scoped.get(id) ?? []),
        }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const id of state.pending.keys()) {
              yield* settle(state, id, undefined, true).pipe(Effect.ignore)
            }
            state.pending.clear()
          }),
        )

        return state
      }),
    )

    const ask = Effect.fn("Permission.ask")(function* (input: AskInput) {
      const current = yield* InstanceState.get(state)
      const { approved, pending } = current
      const mode = yield* ScheduledTaskUnattended.ModeRef
      const unattended = mode ? mode !== "user" : yield* ScheduledTaskUnattended.ContextRef
      const imSource = yield* ScheduledTaskUnattended.IMContextRef
      log.info("permission execution context", { mode, unattended, imSource, permission: input.permission })
      const { ruleset, requires = [], ...request } = input
      const cliPrompt = request.permission === "external_agent_tool" && request.metadata.backend === "cli"
      let needsAsk = false
      const checks = [...requires, { permission: request.permission, patterns: request.patterns }]
      if (requires.length)
        log.info("combined permission check", {
          permission: request.permission,
          requires: requires.map((item) => item.permission),
          delegation: request.delegation?.id,
        })

      for (const [check, pattern] of checks.flatMap((item) => item.patterns.map((value) => [item, value] as const))) {
        const explicitConsultGrant = requiresExplicitConsultGrant(check.permission)
        // Remembered consult grants must respect an effective session denial (e.g. Plan).
        const sessionRule = explicitConsultGrant || mode ? evaluate(check.permission, pattern, ruleset) : undefined
        const rule =
          sessionRule?.action === "deny" ? sessionRule : evaluate(check.permission, pattern, ruleset, approved)
        log.info("evaluated", { permission: check.permission, pattern, action: rule })
        const deniedByContext =
          (unattended && mode !== "auto-all" && !imSource && check.permission === "external_directory") ||
          ((unattended || imSource) && mode !== "auto-all" && explicitConsultGrant && rule.action === "ask")
        if (deniedByContext || rule.action === "deny") {
          log.info("permission denied", { permission: check.permission, pattern, deniedByContext, imSource })
          const messageID = yield* ScheduledTaskUnattended.IMMessageRef
          if (imSource && messageID) {
            log.info("sending IM permission denial receipt", { permission: check.permission, messageID })
            const { permissionReceipt } = yield* Effect.promise(() => import("@/im/permission-receipt"))
            yield* permissionReceipt(
              messageID,
              check.permission,
              `${request.tool?.messageID ?? ""}:${request.tool?.callID ?? check.permission}`,
            ).pipe(Effect.timeout("5 seconds"), Effect.orDie)
          }
          return yield* new DeniedError({
            ruleset: deniedByContext
              ? [{ permission: check.permission, pattern, action: "deny" }]
              : ruleset.filter((rule) => Wildcard.match(check.permission, rule.permission)),
          })
        }
        if (cliPrompt) {
          if (unattended || imSource) return yield* new RejectedError()
          needsAsk = true
          continue
        }
        if (rule.action === "allow") continue
        if (unattended || imSource) {
          log.info("turn-local unattended permission allowed", { permission: check.permission, pattern, imSource })
          continue
        }
        needsAsk = true
      }

      if (!needsAsk) return

      const id = request.id ?? PermissionID.ascending()
      const info: Request = {
        id,
        sessionID: request.sessionID,
        permission: request.permission,
        patterns: request.patterns,
        metadata: mode === "user" ? { ...request.metadata, scheduledPermissionMode: mode } : request.metadata,
        always: request.always,
        tool: request.tool,
        ...(request.delegation && { delegation: request.delegation }),
      }
      log.info("asking", {
        id,
        permission: info.permission,
        patterns: info.patterns,
        delegation: info.delegation?.id,
        requires: requires.length,
      })

      const deferred = yield* Deferred.make<void, RejectedError | CorrectedError>()
      const owner = yield* RunRequest.register("permission", { ...info, id: String(id) })
      pending.set(id, { info, requires, deferred, owner })
      return yield* Effect.ensuring(
        bus
          .publish(Event.Asked, info)
          .pipe(
            Effect.andThen(
              RunRequest.observe(String(id), owner, Deferred.await(deferred), () =>
                settle(current, id).pipe(Effect.ignore),
              ),
            ),
          ),
        Effect.gen(function* () {
          if (pending.get(id)?.deferred === deferred) yield* settle(current, id).pipe(Effect.ignore)
          RunRequest.withdraw(String(id), owner)
        }),
      )
    })

    const settle = Effect.fn("Permission.settle")(function* (
      { approved, pending }: State,
      requestID: PermissionID,
      fallback?: ReplyBody,
      disposing = false,
    ) {
      const existing = pending.get(requestID)
      if (!existing) return yield* new NotFoundError({ requestID })
      const decision = RunRequest.finish(String(requestID), existing.owner)
      const input = decision === undefined ? fallback : Schema.decodeUnknownSync(ReplyBody)(decision)
      pending.delete(requestID)
      if (!input) {
        log.info("withdrawn", { requestID, sessionID: existing.info.sessionID })
        if (!disposing)
          yield* bus.publish(Event.Replied, { sessionID: existing.info.sessionID, requestID, reply: "reject" })
        yield* Deferred.fail(existing.deferred, new RejectedError())
        return
      }
      if (!disposing)
        yield* bus.publish(Event.Replied, {
          sessionID: existing.info.sessionID,
          requestID: existing.info.id,
          reply: input.reply,
        })

      if (input.reply === "reject") {
        yield* Deferred.fail(
          existing.deferred,
          input.message ? new CorrectedError({ feedback: input.message }) : new RejectedError(),
        )

        if (disposing) return
        for (const [id, item] of pending.entries()) {
          if (item.info.sessionID !== existing.info.sessionID) continue
          if (!RunRequest.cascade(String(id), item.owner)) continue
          pending.delete(id)
          yield* bus.publish(Event.Replied, {
            sessionID: item.info.sessionID,
            requestID: item.info.id,
            reply: "reject",
          })
          yield* Deferred.fail(item.deferred, new RejectedError())
        }
        return
      }

      yield* Deferred.succeed(existing.deferred, undefined)
      if (disposing || input.reply === "once") return

      for (const pattern of existing.info.always) {
        approved.push({
          permission: existing.info.permission,
          pattern,
          action: "allow",
        })
      }

      for (const [id, item] of pending.entries()) {
        if (item.info.sessionID !== existing.info.sessionID) continue
        if (item.info.permission === "external_agent_tool" && item.info.metadata.backend === "cli") continue
        const ok = [...item.requires, item.info].every((check) =>
          check.patterns.every((pattern) => evaluate(check.permission, pattern, approved).action === "allow"),
        )
        if (!ok) continue
        if (!RunRequest.cascade(String(id), item.owner)) continue
        pending.delete(id)
        yield* bus.publish(Event.Replied, {
          sessionID: item.info.sessionID,
          requestID: item.info.id,
          reply: "always",
        })
        yield* Deferred.succeed(item.deferred, undefined)
      }
    }, Effect.uninterruptible)

    const reply = Effect.fn("Permission.reply")(function* (input: ReplyInput) {
      const current = yield* InstanceState.get(state)
      const result = yield* RunRequest.decide("permission", String(input.requestID), input)
      if (result === "remote") return
      if (result === "stale") return yield* new NotFoundError({ requestID: input.requestID })
      if (result === "local") return yield* settle(current, input.requestID).pipe(Effect.ignore)
      if (current.pending.get(input.requestID)?.owner) return yield* new NotFoundError({ requestID: input.requestID })
      yield* settle(current, input.requestID, input)
    })

    const list = Effect.fn("Permission.list")(function* () {
      const pending = (yield* InstanceState.get(state)).pending
      const remote = yield* RunRequest.foreign("permission")
      return [
        ...Array.from(pending.values(), (item) => item.info),
        ...remote.map((item) => Schema.decodeUnknownSync(Request)(item)),
      ]
    })

    return Service.of({ ask, reply, list })
  }),
)

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export function fromConfig(permission: ConfigPermission.Info) {
  const ruleset: Rule[] = []
  for (const [key, value] of Object.entries(permission)) {
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" })
      continue
    }
    ruleset.push(
      ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
    )
  }
  return ruleset
}

export function merge(...rulesets: Ruleset[]): Rule[] {
  return [...PermissionV2.merge(...rulesets)]
}

export function disabled(tools: string[], ruleset: Ruleset): Set<string> {
  return PermissionV2.disabled(tools, ruleset)
}

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as Permission from "."
