import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { AcpTurn } from "@/agent-backend/turn"
import { SessionID } from "@/session/schema"

let counter = 0
const sessionID = () => SessionID.make(`ses_turn_${++counter}`)

describe("AcpTurn", () => {
  test("admits only the open turn of the matching connection", () => {
    const id = sessionID()
    expect(AcpTurn.admit(id)).toEqual({ reason: "no-turn" })
    const turn = AcpTurn.open({ sessionID: id, connection: "conn-a" })
    expect(AcpTurn.admit(id)).toEqual({ turn })
    expect(AcpTurn.admit(id, "conn-a")).toEqual({ turn })
    expect(AcpTurn.admit(id, "conn-b")).toEqual({ reason: "foreign-connection" })
    expect(() => AcpTurn.open({ sessionID: id, connection: "conn-a" })).toThrow("already active")
    turn.phase = "closing"
    expect(AcpTurn.admit(id, "conn-a")).toEqual({ reason: "closing" })
    AcpTurn.release(turn)
    expect(AcpTurn.admit(id)).toEqual({ reason: "no-turn" })
    expect(AcpTurn.current(id)).toBeUndefined()
  })

  test("close drains tracked work even while the prompt waits for that work", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const id = sessionID()
        const turn = AcpTurn.open({ sessionID: id, connection: "conn" })
        const finalized = yield* Deferred.make<void>()
        turn.settled = Effect.runPromise(Deferred.await(finalized))
        const running = yield* Deferred.make<void>()
        const call = yield* AcpTurn.track(
          turn,
          Deferred.succeed(running, undefined).pipe(
            Effect.andThen(Effect.never),
             Effect.onInterrupt(() => Deferred.succeed(finalized, undefined)),
          ),
        ).pipe(Effect.forkChild)
        yield* Deferred.await(running)

        const closing = yield* AcpTurn.close(turn, "cancelled").pipe(Effect.forkChild)
        expect(yield* Fiber.join(closing)).toBe(true)
        expect(turn.abort.signal.aborted).toBe(true)
        expect(AcpTurn.admit(id)).toEqual({ reason: "closing" })
        expect(yield* Deferred.isDone(finalized)).toBe(true)
        const exit = yield* Fiber.join(call)
        expect(exit._tag).toBe("Failure")
        // A second close (e.g. Stop after interrupt) is a no-op.
        expect(yield* AcpTurn.close(turn, "interrupted")).toBe(false)
        AcpTurn.release(turn)
      }),
    )
  })

  test("work tracked after close began is interrupted instead of running unowned", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const turn = AcpTurn.open({ sessionID: sessionID(), connection: "conn" })
        turn.phase = "closing"
        let ran = false
        const exit = yield* AcpTurn.track(
          turn,
          Effect.sync(() => {
            ran = true
          }),
        )
        expect(exit._tag).toBe("Failure")
        expect(ran).toBe(false)
        expect(turn.calls.size).toBe(0)
        AcpTurn.release(turn)
      }),
    )
  })
})
