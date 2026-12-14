import * as Log from "@opencode-ai/core/util/log"
import { Context, Effect } from "effect"
import * as RunOwner from "./run-owner"
import type { SessionID } from "./schema"

const log = Log.create({ service: "session.run-scope" })

// Capture the writer at admission, never by looking up the latest owner when
// an async callback finally runs. A later turn may own the same session.
export type Writers = { current?: RunOwner.Token; tokens: ReadonlyMap<string, RunOwner.Token> }
export const Writer = Context.Reference<Writers>("~opencode/SessionRunWriter", {
  defaultValue: () => ({ tokens: new Map() }),
})

// A native runner can outlive its submitting request. Both hold a reference
// until the last user of the same local runner has unwound.
type Lease = { token: RunOwner.Token; refs: number }
const native = new Map<SessionID, Lease>()

function claim(sessionID: SessionID, kind: string, expected?: RunOwner.Token) {
  const existing = kind === "native" ? native.get(sessionID) : undefined
  if (existing) {
    RunOwner.assertCurrent(existing.token)
    existing.refs++
    return existing
  }
  if (!expected && kind !== "recovery") {
    const current = RunOwner.active(sessionID)
    if (current?.ownerID === RunOwner.localID() && current.kind !== kind && current.kind !== "recovery") {
      throw new Error(`Incompatible session run ${current.kind} → ${kind}: ${sessionID}`)
    }
  }
  const token = RunOwner.acquire(sessionID, kind, expected)
  if (!token) return
  const lease = { token, refs: 1 }
  if (kind === "native") native.set(sessionID, lease)
  log.info("admitted", { sessionID, kind, runID: token.runID, epoch: token.epoch })
  return lease
}

function release(lease: Lease) {
  if (--lease.refs) return
  const { token } = lease
  if (native.get(token.sessionID) === lease) native.delete(token.sessionID)
  const released = RunOwner.release(token)
  log.info("release", { sessionID: token.sessionID, runID: token.runID, epoch: token.epoch, released })
}

function owned<A, E, R>(
  sessionID: SessionID,
  kind: string,
  work: Effect.Effect<A, E, R>,
  conflict?: Effect.Effect<A, E, R>,
  expected?: RunOwner.Token,
) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const inherited = yield* Writer
      let lease = claim(sessionID, kind, expected)
      if (!lease && conflict) return yield* restore(conflict)
      if (!lease) log.info("waiting for running owner", { sessionID, kind })
      while (!lease) {
        yield* restore(Effect.sleep("150 millis"))
        lease = claim(sessionID, kind, expected)
      }
      const acquired = lease
      return yield* restore(
        Effect.provideService(work, Writer, {
          current: acquired.token,
          tokens: new Map(inherited.tokens).set(sessionID, acquired.token),
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => release(acquired))))
    }),
  )
}

export function execute<A, E, R>(
  sessionID: SessionID,
  kind: "native" | "acp" | "external",
  work: Effect.Effect<A, E, R>,
) {
  return owned(sessionID, kind, work)
}

// Mutations of a pending prompt must never wait for, or acquire, a new owner.
export function withCurrentNative(sessionID: SessionID, action: Effect.Effect<void>, expectedRunID?: string) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const lease = native.get(sessionID)
      if (!lease || (expectedRunID && lease.token.runID !== expectedRunID)) return false
      const { token } = lease
      RunOwner.assertCurrent(token)
      lease.refs++
      const inherited = yield* Writer
      yield* restore(Effect.provideService(action, Writer, {
        current: token,
        tokens: new Map(inherited.tokens).set(token.sessionID, token),
      })).pipe(Effect.ensuring(Effect.sync(() => release(lease))))
      return true
    }),
  )
}

// A cancellation waits for the worker. Retain the expected generation until cleanup finishes.
export function control(token: RunOwner.Token, action: Effect.Effect<void>) {
  return withCurrentNative(token.sessionID, action, token.runID).pipe(Effect.asVoid)
}

export function recoverExited(owner: RunOwner.Token, work: Effect.Effect<void>) {
  return owned(owner.sessionID, "recovery", work, Effect.void, owner)
}

// A parent or startup sweep must not finalize a child that is running elsewhere.
// Only reuse an inherited writer for the very same session.
export const recover = (sessionID: SessionID, work: Effect.Effect<void>): Effect.Effect<void> =>
  Effect.gen(function* () {
    const token = (yield* Writer).current
    if (token?.sessionID === sessionID) {
      RunOwner.assertCurrent(token)
      return yield* work
    }
    return yield* owned(sessionID, "recovery", work, Effect.void)
  })
