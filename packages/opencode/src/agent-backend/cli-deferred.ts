import { createHash } from "node:crypto"
import { Effect } from "effect"
import { Flock } from "@opencode-ai/core/util/flock"
import * as Log from "@opencode-ai/core/util/log"
import { forksOnFirstInput } from "@opencode-ai/util/cli-capabilities"
import { Config } from "@/config/config"
import { ForkError, type Info } from "@/session/fork-schema"
import { SessionLineage } from "@/session/lineage"
import type { MessageV2 } from "@/session/message-v2"
import type { Session } from "@/session/session"
import type { Storage } from "@/storage/storage"
import { cliBinding } from "./cli-identity"
import { tailDigest } from "./cli-tail"
import { turns, unsupported } from "./native-cuts"

type Binding = ReturnType<typeof cliBinding>
type Snapshot = { native: string; scope: string; digest: string; history: string }
const log = Log.create({ service: "agent-backend.deferred" })
const key = (id: string) => ["cli-tail", id]
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const scope = (binding: Binding) => hash([binding.advisor, binding.directory, binding.local.home, binding.local.binary])
const history = (messages: MessageV2.WithParts[]) => hash(turns(messages).map(turn => turn.hash))

const verify = (binding: Binding, snapshot: Snapshot) => Effect.gen(function* () {
  const advisor = binding.advisor
  if (!forksOnFirstInput(advisor) || scope(binding) !== snapshot.scope) unsupported()
  const actual = yield* Effect.promise(() => tailDigest(advisor, binding.local.home, binding.directory, snapshot.native))
  if (actual !== snapshot.digest) throw new ForkError({ code: "SNAPSHOT_CHANGED", message: "The original CLI history changed. Create a new branch from the current tail." })
})

export const recordTail = (storage: Storage.Interface, binding: Binding, messages: MessageV2.WithParts[]) =>
  Effect.gen(function* () {
    const { advisor, id } = binding
    if (!id || !forksOnFirstInput(advisor) || !messages.length) unsupported()
    const digest = yield* Effect.promise(() => tailDigest(advisor, binding.local.home, binding.directory, id))
    yield* storage.write(key(messages[0].info.sessionID), { native: id, scope: scope(binding), digest, history: history(messages) }).pipe(Effect.orDie)
  })

// The local snapshot is never inferred from a replicated session's metadata.
export const freezeTail = (sessions: Parameters<typeof cliBinding>[3] & {storage: Storage.Interface}, source: Session.Info, messages: MessageV2.WithParts[], target?: string) =>
  Effect.gen(function* () {
    const binding = cliBinding(source, yield* (yield* Config.Service).getGlobal(), sessions.storage, sessions)
    if (!binding.id) unsupported()
    yield* binding.verify
    const saved = yield* sessions.storage.read<Snapshot>(key(source.id)).pipe(Effect.catch(() => Effect.sync(unsupported)))
    if (saved.native !== binding.id || saved.history !== history(messages)) unsupported()
    yield* verify(binding, saved)
    if (target) yield* sessions.storage.write(["cli-fork", target], saved).pipe(Effect.orDie)
    return saved
  }).pipe(Effect.provide(Config.defaultLayer))

export type PendingFork = { info: Info; snapshot: Snapshot }

export const pendingFork = (session: Session.Info, storage: Storage.Interface, sessions: Session.Interface, global: Config.Info) =>
  Effect.gen(function* () {
    const info = SessionLineage.byTarget(session.id)
    if (info?.strategy !== "cli-native" || !info.resolvedAnchor.count || !forksOnFirstInput(session.channel?.advisor)) return
    if (info.remoteOutcome === "unknown") throw new ForkError({ code: "REMOTE_OUTCOME_UNKNOWN", message: "The first CLI fork request may have run. Automatic resend is disabled." })
    if (info.remoteSessionID && info.remoteSessionID === session.channel?.cliSessionID) return
    if (info.phase !== "awaiting-first-input" || session.channel?.cliSessionID || info.remoteSessionID) unsupported()
    yield* Flock.effect(`cli-session:${info.sourceSessionID}`, { timeoutMs: 1000 })
    const snapshot = yield* storage.read<Snapshot>(["cli-fork", session.id]).pipe(Effect.catch(() => Effect.sync(unsupported)))
    const messages = yield* sessions.messages({sessionID:session.id}).pipe(Effect.orDie)
    if (history(messages) !== snapshot.history || messages.length !== info.resolvedAnchor.count) unsupported()
    yield* verify(cliBinding(session, global, storage, sessions), snapshot)
    log.info("verified pending branch", {forkID:info.id})
    return {info, snapshot}
  })

export const beginFork = (pending: PendingFork, binding: Binding, lineage: SessionLineage.Interface) =>
  Effect.gen(function* () {
    yield* verify(binding, pending.snapshot)
    const info = yield* lineage.change(pending.info, { phase: "remote-requested", remoteOutcome: "unknown" })
    log.info("first input reserved", {forkID:info.id})
    return (native: string) => Effect.gen(function* () {
      if (native === pending.snapshot.native) unsupported()
      yield* verify(binding, pending.snapshot)
      const advisor = binding.advisor
      if (!forksOnFirstInput(advisor)) unsupported()
      yield* Effect.promise(() => tailDigest(advisor, binding.local.home, binding.directory, native))
      yield* binding.bind(native)
      yield* lineage.change(info, { phase: "ready", remoteOutcome: "known", remoteSessionID: native })
      log.info("branch bound", {forkID:info.id})
    }).pipe(Effect.uninterruptible)
  })
