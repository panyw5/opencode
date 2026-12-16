import { createHash } from "node:crypto"
import { Effect } from "effect"
import { ForkError } from "@/session/fork-schema"
import type { MessageV2 } from "@/session/message-v2"
import type { Session } from "@/session/session"
import { NotFoundError, type Storage } from "@/storage/storage"
import { cliBinding } from "./cli-identity"
import type { Config } from "@/config/config"

type Binding = ReturnType<typeof cliBinding>
export function piHistoryBinding(session: Session.Info, global: Config.Info, storage: Storage.Interface, sessions: Parameters<typeof cliBinding>[3]) {
  const channel = session.channel
  if (channel?.kind !== "acp" || channel.advisor !== "pi" || !channel.acpSessionID) unsupported()
  // pi-acp and Pi RPC share a transcript. This view is for reading and forking only.
  return cliBinding({ ...session, channel: { kind: "cli", advisor: "pi", cliSessionID: channel.acpSessionID } }, global, storage, sessions)
}
type Turn = { user: string; assistant: string; hash: string; cut: string }

export function unsupported(): never {
  throw new ForkError({ code: "ANCHOR_UNSUPPORTED", message: "Cannot verify the native history at this boundary" })
}

// Only machine-local records can authorize an exact cut. A cloned session has a different key.
export function nativeCutKey(session: Session.Info) {
  const channel = session.channel
  const id = channel?.cliSessionID ?? channel?.acpSessionID
  if (!channel || !id) unsupported()
  const identity = [session.directory, session.projectID, session.workspaceID, channel.kind, channel.advisor, id]
  return ["native-cuts", session.id, createHash("sha256").update(JSON.stringify(identity)).digest("hex")]
}

export function turns(messages: readonly MessageV2.WithParts[]) {
  const result: Omit<Turn, "cut">[] = []
  for (let i = 0; i < messages.length; i += 2) {
    const user = messages[i].info
    const answer = messages[i + 1]?.info
    if (user.role !== "user" || answer?.role !== "assistant" || answer.parentID !== user.id || answer.error || !answer.time.completed) unsupported()
    if (answer.summary) unsupported()
    const content = messages.slice(i, i + 2).map(m => m.parts.map(p => {
      if (p.type === "compaction") unsupported()
      if (p.type === "file") return [p.type, p.mime, p.filename, p.url]
      if (p.type === "tool") return [p.type, p.tool, p.state]
      if (p.type === "text" || p.type === "reasoning") return [p.type, p.text]
      return p.type
    }))
    const hash = createHash("sha256").update(JSON.stringify(content)).digest("hex")
    result.push({ user: user.id, assistant: answer.id, hash })
  }
  return result
}

export const readCuts = (storage: Storage.Interface, session: Session.Info, messages: readonly MessageV2.WithParts[]) =>
  Effect.gen(function* () {
    const saved = yield* storage.read<Turn[]>(nativeCutKey(session)).pipe(Effect.catch(error =>
      NotFoundError.isInstance(error) ? Effect.succeed([] as Turn[]) : Effect.die(error)))
    return turns(messages).map(({ user, assistant, hash }, i) => {
      const record = saved[i]
      if (!record?.cut || record.user !== user || record.assistant !== assistant || record.hash !== hash) unsupported()
      return record.cut
    })
  })

export function saveCuts(storage: Storage.Interface, session: Session.Info, messages: readonly MessageV2.WithParts[], cuts: readonly (string | undefined)[]) {
  const local = turns(messages)
  if (local.length !== cuts.length || new Set(cuts).size !== cuts.length) unsupported()
  const records = local.map((pair, i) => ({ ...pair, cut: cuts[i] || unsupported() }))
  return storage.write(nativeCutKey(session), records).pipe(Effect.orDie)
}

export async function historyCuts(binding: Binding, signal: AbortSignal): Promise<string[]> {
  if (binding.advisor === "pi" || binding.advisor === "dsh") {
    try {
      return await (await import("./entry-history")).entryHistory(binding, signal)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Cannot verify native entry history:")) unsupported()
      throw error
    }
  }
  return (await import("./cli-history")).cliHistory(binding, signal)
}

export async function splitHistory(binding: Binding, cut: string, signal: AbortSignal): Promise<string> {
  if (binding.advisor === "pi" || binding.advisor === "dsh")
    return (await import("./entry-history")).forkEntryHistory(binding, cut, signal)
  return (await import("./cli-history")).forkCliHistory(binding, cut, signal)
}
