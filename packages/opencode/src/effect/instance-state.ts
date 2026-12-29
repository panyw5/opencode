import { Cause, Deferred, Duration, Effect, Exit, Fiber, MutableHashMap, Option, ScopedCache, Scope } from "effect"
import * as EffectLogger from "@opencode-ai/core/effect/logger"
import type { PathIdentity } from "@opencode-ai/core/util/path"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceRef, WorkspaceRef } from "./instance-ref"
import { registerDisposer } from "./instance-registry"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import * as ConfigDiagnostics from "./config-diagnostics"

const TypeId = "~opencode/InstanceState"
const elog = EffectLogger.create({ service: "instance-state" })

interface InFlight<A, E> {
  readonly fiber: Fiber.Fiber<A, E>
  waiters: number
  cancelling: boolean
}

export interface InstanceState<A, E = never, R = never> {
  readonly [TypeId]: typeof TypeId
  readonly cache: ScopedCache.ScopedCache<PathIdentity, A, E, R>
  readonly scope: Scope.Scope
  readonly inflight: Map<PathIdentity, InFlight<A, E>>
}

export const context = Effect.gen(function* () {
  const ctx = yield* InstanceRef
  if (!ctx) return yield* Effect.die(new Error("InstanceRef not provided"))
  return ctx
})

export const workspaceID = Effect.gen(function* () {
  return (yield* WorkspaceRef) ?? WorkspaceContext.workspaceID
})

export const directory = Effect.map(context, (ctx) => ctx.directory)
export const directoryKey = Effect.map(context, (ctx) => ctx.directoryKey)

export const make = <A, E = never, R = never>(
  init: (ctx: InstanceContext) => Effect.Effect<A, E, R | Scope.Scope>,
): Effect.Effect<InstanceState<A, E, Exclude<R, Scope.Scope>>, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const inflight = new Map<PathIdentity, InFlight<A, E>>()
    const cache = yield* ScopedCache.makeWith<PathIdentity, A, E, R>({
      capacity: Number.POSITIVE_INFINITY,
      // A cancelled initializer is not an initialized instance.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      lookup: () =>
        Effect.gen(function* () {
          const ctx = yield* context
          yield* elog.info("initialization start", { directory: ctx.directory })
          const value = yield* init(ctx).pipe(
            Effect.tapCause((cause) =>
              elog.warn("initialization failed; entry expires immediately", { directory: ctx.directory, cause }),
            ),
          )
          yield* elog.info("initialization complete", { directory: ctx.directory })
          return value
        }),
    })

    const off = registerDisposer((directoryKey) => {
      inflight.delete(directoryKey)
      return Effect.runPromise(ScopedCache.invalidate(cache, directoryKey).pipe(Effect.provide(EffectLogger.layer)))
    })
    yield* Effect.addFinalizer(() => Effect.sync(off))

    return {
      [TypeId]: TypeId,
      cache,
      scope,
      inflight,
    }
  })

const getByKey = <A, E, R>(self: InstanceState<A, E, R>, key: PathIdentity): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const state = self.cache.state
    if (state._tag === "Open") {
      const entry = Option.getOrUndefined(MutableHashMap.get(state.map, key))
      if (entry && entry.expiresAt === undefined && Deferred.isDoneUnsafe(entry.deferred)) {
        return ScopedCache.get(self.cache, key)
      }
    }

    // Run shared initialization in the cache's owning scope rather than on the first
    // caller's fiber so a client abort on one request cannot poison concurrent waiters
    // with ClientAbort (HTTP 499). Only cancel the shared initializer if every waiter
    // has been interrupted.
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        while (true) {
          const existing = self.inflight.get(key)
          if (existing?.cancelling) {
            yield* restore(Fiber.await(existing.fiber))
            continue
          }

          let active = existing
          if (!active) {
            let finished = false
            const fiber = yield* Effect.forkIn(
              ScopedCache.get(self.cache, key).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    finished = true
                    if (self.inflight.get(key) === active) {
                      self.inflight.delete(key)
                    }
                  }),
                ),
              ),
              self.scope,
            )
            active = { fiber, waiters: 0, cancelling: false }
            if (!finished) {
              self.inflight.set(key, active)
            }
          }

          active.waiters++
          const current = active
          return yield* restore(Fiber.join(current.fiber)).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                current.waiters--
                if (!Exit.isFailure(exit) || !Cause.hasInterruptsOnly(exit.cause)) return
                if (current.waiters > 0) {
                  yield* elog.debug("caller interrupted while other waiters remain", {
                    directory: key,
                    remainingWaiters: current.waiters,
                  })
                  return
                }
                current.cancelling = true
                yield* elog.debug("last caller interrupted; cancelling initialization", { directory: key })
                yield* Fiber.interrupt(current.fiber).pipe(Effect.ignore)
                if (self.inflight.get(key) === current) {
                  self.inflight.delete(key)
                }
              }),
            ),
          )
        }
      }),
    )
  })

export const get = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* getByKey(self, yield* directoryKey)
  })

export const use = <A, E, R, B>(self: InstanceState<A, E, R>, select: (value: A) => B) => Effect.map(get(self), select)

export const getWithConfigTiming = <A, E, R>(self: InstanceState<A, E, R>) =>
  ConfigDiagnostics.observe("configCache", (classify) => {
    if (!classify) return get(self)
    return Effect.gen(function* () {
      const key = yield* directoryKey
      const state = self.cache.state
      const entry = state._tag === "Open" ? Option.getOrUndefined(MutableHashMap.get(state.map, key)) : undefined
      // InstanceState keeps successes forever and expires failures immediately.
      // Inspect the shared deferred without mutating cache order or closing expired scopes.
      if (state._tag === "Open") {
        classify(
          !entry || entry.expiresAt !== undefined ? "miss" : Deferred.isDoneUnsafe(entry.deferred) ? "hit" : "wait",
        )
      }
      return yield* getByKey(self, key)
    })
  })

export const useEffect = <A, E, R, B, E2, R2>(
  self: InstanceState<A, E, R>,
  select: (value: A) => Effect.Effect<B, E2, R2>,
) => Effect.flatMap(get(self), select)

export const has = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.has(self.cache, yield* directoryKey)
  })

export const invalidate = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    const key = yield* directoryKey
    self.inflight.delete(key)
    return yield* ScopedCache.invalidate(self.cache, key)
  })

export const refresh = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.refresh(self.cache, yield* directoryKey)
  })

export const invalidateAll = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.suspend(() => {
    self.inflight.clear()
    return ScopedCache.invalidateAll(self.cache)
  })

export * as InstanceState from "./instance-state"
