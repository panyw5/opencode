import { createHash } from "node:crypto"
import { Effect, Option, Semaphore } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { InstanceState } from "@/effect/instance-state"
import { ModelID, ProviderID } from "@/provider/schema"
import { readKiroSession } from "@/agent-backend/kiro-sessions"
import type { Session } from "./session"
import type { SessionStatus } from "./status"
import { SessionID } from "./schema"
import { makeTranscriptProjector } from "./transcript-projector"

const lock = Semaphore.makeUnsafe(1)
const log = Log.create({ service: "session.kiro-import" })

export const importKiroSession = Effect.fn("Session.importKiro")(function* (input: {
  sessionID: string
  sessions: Session.Interface
  statuses: SessionStatus.Interface
  home?: string
}) {
  const context = yield* InstanceState.context
  const workspace = yield* InstanceState.workspaceID
  const source = yield* Effect.tryPromise({
    try: (signal) => readKiroSession({ cwd: context.directory, home: input.home, sessionID: input.sessionID, signal }),
    catch: () => new Error("Could not read local Kiro history"),
  })
  const first = source?.items[0]
  if (!source || !first) return undefined

  const key = createHash("sha256")
    .update(JSON.stringify([context.location.id, workspace, source.id]))
    .digest("hex")
  const id = SessionID.make(`ses_kiro_${key.slice(0, 32)}`)
  return yield* lock.withPermit(
    Effect.gen(function* () {
      const existing = yield* input.sessions.get(id).pipe(Effect.option)
      if (Option.isSome(existing)) {
        log.debug("reused Kiro import", { sessionID: id })
        return existing.value
      }
      const user = first.kind === "user"
      const firstPrompt = source.items
        .find((item) => item.kind === "user")
        ?.text?.trim()
        .split("\n", 1)[0]
      const session = yield* input.sessions.create({
        id,
        title: source.title?.trim() || firstPrompt?.slice(0, 100) || "Kiro session",
      })
      const projector = makeTranscriptProjector({
        sessions: input.sessions,
        statuses: input.statuses,
        session,
        agent: "kiro",
        model: { providerID: ProviderID.make("external-kiro"), modelID: ModelID.make(source.model || "default") },
        initialText: user ? (first.text ?? "") : "",
        initialTimestamp: first.timestamp ?? source.created,
        finalIdle: false,
      })
      yield* projector
        .apply(user ? source.items.slice(1) : source.items, true)
        .pipe(Effect.onError(() => input.sessions.remove(id).pipe(Effect.ignore)))
      log.info("imported Kiro history", { sessionID: id, items: source.items.length })
      return session
    }).pipe(Effect.uninterruptible),
  )
})
