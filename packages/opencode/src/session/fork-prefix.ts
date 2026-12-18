import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { forksOnFirstInput } from "@opencode-ai/util/cli-capabilities"
import { freezeTail, recordTail } from "@/agent-backend/cli-deferred"
import { cliBinding } from "@/agent-backend/cli-identity"
import { cliInput } from "@/agent-backend/cli-protocol"
import { grokPrefix, grokTurns } from "@/agent-backend/grok-prefix"
import { droidPrefix, droidTurns } from "@/agent-backend/droid-prefix"
import { turns, unsupported } from "@/agent-backend/native-cuts"
import { Config } from "@/config/config"
import type { Storage } from "@/storage/storage"
import type { Session } from "./session"
import type { Info } from "./fork-schema"
import type { MessageV2 } from "./message-v2"

const log = Log.create({ service: "session.fork.prefix" })
type Ports = Pick<Session.Interface, "get" | "setChannel" | "messages"> & { storage: Storage.Interface }
type Binding = ReturnType<typeof cliBinding>

// Compare every turn, even repeated prompts. A matching final message alone
// cannot establish that the two histories have the same ordering or length.
export function checkPrefix(advisor: "grok" | "droid", messages: MessageV2.WithParts[], native: {user: string; assistant: string; tools?: string[]}[]) {
  if (turns(messages).length !== native.length) unsupported()
  const body = (message: MessageV2.WithParts, tools: string[] = []) => {
    let index = 0
    const parts = message.parts.filter(p => {
      if (p.type !== "tool") return p.type !== "step-start" && p.type !== "step-finish"
      const id = tools[index++]
      if (!id || (p.state.status !== "completed" && p.state.status !== "error")) unsupported()
      // Historical parts receive fresh local IDs. The sealed tail covers the original call and result.
      if (p.metadata?.historical !== true || !p.callID.startsWith("history_")) {
        if (p.callID.split(":cli-tool:")[1] !== id) unsupported()
      }
      return false
    })
    if (index !== tools.length) unsupported()
    const part = parts[0]
    if (parts.length !== 1 || part?.type !== "text" || part.synthetic || part.ignored || !part.text.trim()) unsupported()
    return part.text
  }
  for (const [i, turn] of native.entries()) {
    if (turn.user !== cliInput(advisor, body(messages[2*i])) || turn.assistant !== body(messages[2*i+1], turn.tools)) unsupported()
  }
}

const verifyMessages = (binding: Binding, messages: MessageV2.WithParts[]) => Effect.gen(function* () {
  const { advisor, id, local, directory } = binding
  if (!forksOnFirstInput(advisor) || !id) unsupported()
  const read = advisor === "grok" ? grokTurns : droidTurns
  const native = yield* Effect.tryPromise(() => read(local.home, directory, id)).pipe(Effect.catch(() => Effect.sync(unsupported)))
  checkPrefix(advisor, messages, native)
})

export const inspect = (sessions: Ports, source: Session.Info, all: MessageV2.WithParts[]) =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    if (!source.channel?.cliSessionID) unsupported()
    const binding = cliBinding(source, yield* config.getGlobal(), sessions.storage, sessions)
    if ((yield* config.get()).external_agents?.[binding.advisor]?.enabled === false) unsupported()
    const snapshot = yield* freezeTail(sessions, source, all)
    yield* verifyMessages(binding, all)
    return { binding, snapshot }
  }).pipe(Effect.provide(Config.defaultLayer))

export const materialize = (sessions: Ports, source: Session.Info, info: Info, copied: MessageV2.WithParts[], change: (patch: Partial<Info>) => Effect.Effect<Info>) =>
  Effect.gen(function* () {
    const global = yield* (yield* Config.Service).getGlobal()
    const target = yield* sessions.get(info.targetSessionID).pipe(Effect.orDie)
    const destination = cliBinding(target, global, sessions.storage, sessions)
    if (destination.id || !info.remoteSessionID) yield* destination.verify
    let id = info.remoteSessionID
    if (!id) {
      const all = yield* sessions.messages({sessionID:source.id}).pipe(Effect.orDie)
      const {binding, snapshot} = yield* inspect(sessions, source, all)
      const {advisor, directory, local} = binding
      if (!forksOnFirstInput(advisor) || destination.advisor !== advisor || destination.directory !== directory) unsupported()
      const write = advisor === "grok" ? grokPrefix : droidPrefix
      const count = turns(copied).length
      log.info("source verified", {forkID:info.id, advisor, count})
      yield* change({phase:"remote-requested", remoteOutcome:"unknown"})
      id = yield* Effect.promise(signal => write(local.home, directory, snapshot.native, count, snapshot.digest, signal))
      if (id === snapshot.native) unsupported()
      yield* change({phase:"remote-known", remoteOutcome:"known", remoteSessionID:id})
    }
    if (id === source.channel?.cliSessionID) unsupported()
    yield* verifyMessages({...destination, id}, copied)
    yield* destination.bind(id)
    const bound = cliBinding(yield* sessions.get(target.id).pipe(Effect.orDie), global, sessions.storage, sessions)
    yield* bound.verify
    if (bound.id !== id) unsupported()
    yield* recordTail(sessions.storage, bound, copied)
    log.info("independent prefix verified", {forkID:info.id, advisor:bound.advisor, count:copied.length / 2})
  }).pipe(Effect.provide(Config.defaultLayer))
