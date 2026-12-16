import { Deferred, Effect, Fiber } from "effect"
import { ulid } from "ulid"
import * as Log from "@opencode-ai/core/util/log"
import type { MessageID, SessionID } from "@/session/schema"
import { Writer, type Writers } from "@/session/run-scope"

const log = Log.create({ service: "agent-backend.turn" })

/**
 * One ACP channel turn: the single owner of everything a prompt starts in this
 * process. Admission (host tool calls, agent permission requests), Stop, Effect
 * interruption and normal completion all go through this record, so the turn
 * closes exactly once and only after the work it admitted has settled.
 *
 * Identity limits: the ACP agent tags session/update and requestPermission with
 * its ACP session id only, and the opencode-tools MCP bridge reaches us over
 * HTTP with the OpenCode session id plus the per-process connection token. There
 * is no turn id on either path, so a late call from an earlier turn on the same
 * connection is indistinguishable from a call of the current turn.
 */
export type Phase = "open" | "closing" | "closed"

export type CloseReason = "completed" | "failed" | "cancelled" | "interrupted"

export interface Turn {
  readonly id: string
  readonly sessionID: SessionID
  /** Token of the agent process (connection) that serves this turn. */
  readonly connection: string
  readonly writer?: Writers
  readonly abort: AbortController
  phase: Phase
  /** Absolute limit of the active session/prompt, when configured. */
  expiresAt?: number
  /** Message that receives host-executed tool parts while the turn is open. */
  sink?: () => Effect.Effect<MessageID>
  /** Settles once session/prompt has answered or the client was retired. */
  settled?: Promise<void>
  readonly calls: Set<Fiber.Fiber<unknown, unknown>>
}

export type Admission = { turn: Turn } | { reason: "no-turn" | "closing" | "foreign-connection" }

const turns = new Map<string, Turn>()

export function open(input: { sessionID: SessionID; connection: string; writer?: Writers }): Turn {
  const previous = turns.get(input.sessionID)
  if (previous && previous.phase !== "closed") {
    // The session gate makes this unreachable; failing loudly beats two owners.
    log.error("turn open rejected: previous turn still owns session", {
      sessionID: input.sessionID,
      previous: previous.id,
      phase: previous.phase,
    })
    throw new Error("ACP turn is already active for this session")
  }
  const turn: Turn = {
    id: ulid(),
    sessionID: input.sessionID,
    connection: input.connection,
    writer: input.writer,
    abort: new AbortController(),
    phase: "open",
    calls: new Set(),
  }
  turns.set(input.sessionID, turn)
  log.info("turn opened", { sessionID: turn.sessionID, turn: turn.id })
  return turn
}

/** The turn currently owning the session (open or closing), if any. */
export function current(sessionID: SessionID): Turn | undefined {
  const turn = turns.get(sessionID)
  return turn && turn.phase !== "closed" ? turn : undefined
}

/**
 * Decides whether work arriving from the agent may start under the session's
 * turn. `connection` is the bridge's process token; undefined means an older
 * bridge that does not send one and is matched by session only.
 */
export function admit(sessionID: SessionID, connection?: string): Admission {
  const turn = turns.get(sessionID)
  if (!turn || turn.phase === "closed") return { reason: "no-turn" }
  if (turn.phase !== "open" || turn.abort.signal.aborted) return { reason: "closing" }
  if (connection !== undefined && connection !== turn.connection) return { reason: "foreign-connection" }
  return { turn }
}

/**
 * Runs `work` as a child fiber owned by `turn`. Closing the turn interrupts it
 * and waits for its finalizers. Returns the exit of the work.
 */
export const track = <A, E, R>(turn: Turn, work: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const start = yield* Deferred.make<void>()
      // The tool bridge enters via a separate HTTP request, outside the prompt fiber.
      const owned = turn.writer ? Effect.provideService(work, Writer, turn.writer) : work
      const fiber = yield* restore(Deferred.await(start).pipe(Effect.andThen(owned))).pipe(Effect.forkChild)
      // Check and register without yielding. Until registered, the child cannot run work.
      if (turn.phase !== "open" || turn.abort.signal.aborted) {
        yield* Fiber.interrupt(fiber)
        return yield* Fiber.await(fiber)
      }
      turn.calls.add(fiber)
      yield* Deferred.succeed(start, undefined)
      return yield* restore(Fiber.await(fiber)).pipe(
        Effect.ensuring(Fiber.interrupt(fiber).pipe(Effect.andThen(Effect.sync(() => turn.calls.delete(fiber))))),
      )
    }),
  )

/** Withdraw work immediately, even when the agent waits for an MCP result before acknowledging Stop. */
export const stop = Effect.fnUntraced(function* (turn: Turn) {
  if (turn.abort.signal.aborted) return
  turn.abort.abort()
  yield* Fiber.interruptAll([...turn.calls]).pipe(Effect.forkDetach)
})

/**
 * First caller wins: stops admission, aborts the prompt, waits until the agent
 * answered session/prompt (or the client was retired), and drains admitted host
 * calls concurrently so the agent need not wait for an outstanding host call.
 * Only the channel owner calls this; subsequent owner cleanup is a no-op.
 */
export const close = Effect.fnUntraced(function* (turn: Turn, reason: CloseReason) {
  if (turn.phase !== "open") return false
  turn.phase = "closing"
  const started = Date.now()
  log.info("turn closing", { sessionID: turn.sessionID, turn: turn.id, reason, calls: turn.calls.size })
  if (reason !== "completed") turn.abort.abort()
  const settled = turn.settled
  const calls = [...turn.calls]
  if (calls.length) {
    log.info("turn interrupting host calls", { sessionID: turn.sessionID, turn: turn.id, calls: calls.length })
  }
  yield* Effect.all([settled ? Effect.promise(() => settled) : Effect.void, Fiber.interruptAll(calls)], {
    concurrency: "unbounded",
    discard: true,
  })
  log.info("turn drained", { sessionID: turn.sessionID, turn: turn.id, reason, ms: Date.now() - started })
  return true
}, Effect.uninterruptible)

/** Final step after close: the session no longer has an owner. */
export function release(turn: Turn) {
  turn.phase = "closed"
  turn.sink = undefined
  if (turns.get(turn.sessionID) === turn) turns.delete(turn.sessionID)
  log.info("turn released", { sessionID: turn.sessionID, turn: turn.id })
}

export * as AcpTurn from "./turn"
