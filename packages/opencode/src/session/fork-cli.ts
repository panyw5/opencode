import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { cliBinding } from "@/agent-backend/cli-identity"
import { validID } from "@/agent-backend/cli-protocol"
import { historyCuts, piHistoryBinding, readCuts, splitHistory, unsupported } from "@/agent-backend/native-cuts"
import { Config } from "@/config/config"
import type { Storage } from "@/storage/storage"
import { ForkError, type Info } from "./fork-schema"
import type { MessageV2 } from "./message-v2"
import type { Session } from "./session"

const log = Log.create({ service: "session.fork.cli" })
type Ports = Pick<Session.Interface, "get" | "setChannel" | "messages"> & { storage: Storage.Interface }

export const prepare = (
  sessions: Ports,
  source: Session.Info,
  info: Info,
  messages: MessageV2.WithParts[],
  change: (patch: Partial<Info>) => Effect.Effect<Info>,
) => Effect.scoped(Effect.gen(function* () {
  const config = yield* Config.Service
  const global = yield* config.getGlobal()
  const acp = source.channel?.kind === "acp"
  const binding = acp ? piHistoryBinding(source, global, sessions.storage, sessions) : cliBinding(source, global, sessions.storage, sessions)
  if (!binding.id || (yield* config.get()).external_agents?.[binding.advisor]?.enabled === false) unsupported()
  if (!acp) yield* binding.verify
  const cuts = yield* readCuts(sessions.storage, source, messages)
  const cut = cuts.at(-1) ?? unsupported()
  let id = info.remoteSessionID
  const timeout = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(30000)])
  if (!id) {
    const all = yield* sessions.messages({ sessionID: source.id }).pipe(Effect.orDie)
    const saved = yield* readCuts(sessions.storage, source, all)
    const actual = yield* Effect.promise(signal => historyCuts(binding, timeout(signal)))
    if (actual.length !== saved.length || saved.some((value, i) => value !== actual[i]) || actual[cuts.length - 1] !== cut) unsupported()
    log.info("source verified", { forkID: info.id, advisor: binding.advisor, turns: cuts.length })
    yield* change({ phase: "remote-requested", remoteOutcome: "unknown" })
    id = yield* Effect.promise(signal => splitHistory(binding, cut, timeout(signal)))
    if (!validID(binding.advisor, id) || id === binding.id) {
      yield* change({ phase: "remote-rejected", remoteOutcome: "known" })
      throw new ForkError({ code: "REMOTE_ID_COLLISION", message: "CLI returned an invalid or shared identity" })
    }
    yield* change({ phase: "remote-known", remoteSessionID: id, remoteOutcome: "known" })
  }
  if (acp) return cuts
  const target = yield* sessions.get(info.targetSessionID).pipe(Effect.orDie)
  const destination = cliBinding(target, global, sessions.storage, sessions)
  // A retry after the signature was persisted may still need to publish the channel ID.
  if (destination.id || !info.remoteSessionID) yield* destination.verify
  yield* destination.bind(id)
  const bound = cliBinding(yield* sessions.get(target.id).pipe(Effect.orDie), global, sessions.storage, sessions)
  yield* bound.verify
  if (bound.id !== id || bound.advisor !== binding.advisor || bound.directory !== binding.directory) unsupported()
  const mapped = yield* Effect.promise(signal => historyCuts(bound, timeout(signal)))
  if (mapped.length !== cuts.length) unsupported()
  log.info("branch verified", { forkID: info.id, turns: mapped.length })
  return mapped
})).pipe(Effect.provide(Config.defaultLayer))
