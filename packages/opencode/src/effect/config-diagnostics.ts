import * as Log from "@opencode-ai/core/util/log"
import { Context, Effect, Exit } from "effect"

export const enabled = process.env.OPENCODE_DEBUG_CONFIG_TIMING === "1"
const log = Log.create({ service: "httpapi.config-timing" })

type Cache = "hit" | "wait" | "miss"
type Stage =
  | "workspaceRouting"
  | "instanceContext"
  | "instanceLoad"
  | "instanceBootstrap"
  | "configHandler"
  | "configCache"
  | "configLoad"
  | "globalConfigAccess"
  | "globalConfigLoad"

interface Timing {
  stage: Stage
  ms?: number
  cache?: Cache
}

const trace = Context.Reference<{ stages?: Timing[] } | undefined>("@opencode/ConfigDiagnostics", {
  defaultValue: () => undefined,
})
const elapsed = (start: number) => Math.round((performance.now() - start) * 1000) / 1000

export function request<A extends { readonly status: number }, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.suspend(() => {
    const stages: Timing[] = []
    const scope: { stages?: Timing[] } = { stages }
    const start = performance.now()
    return effect.pipe(
      Effect.provideService(trace, scope),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          // Detached work may outlive a cancelled request. Stop recording new stages.
          scope.stages = undefined
          log.info("GET /config timing", {
            status: Exit.isSuccess(exit) ? exit.value.status : undefined,
            outcome: Exit.isSuccess(exit) ? "response" : "failed",
            totalMs: elapsed(start),
            stages,
          })
        }),
      ),
    )
  })
}

export function time<A, E, R>(stage: Stage, effect: Effect.Effect<A, E, R>) {
  return observe(stage, () => effect)
}

export function observe<A, E, R>(
  stage: Stage,
  effect: (classify?: (cache: Cache) => void) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  if (!enabled) return effect()
  return Effect.gen(function* () {
    const stages = (yield* trace)?.stages
    if (!stages) return yield* effect()
    const start = performance.now()
    const entry: Timing = { stage }
    stages.push(entry)
    return yield* effect((cache) => (entry.cache = cache)).pipe(
      Effect.ensuring(Effect.sync(() => (entry.ms = elapsed(start)))),
    )
  })
}

// End the instance-context segment at handler entry, not after handler/lease cleanup.
export function before<A, E, R, B, E2, R2>(
  stage: Stage,
  next: Effect.Effect<A, E, R>,
  run: (next: Effect.Effect<A, E, R>) => Effect.Effect<B, E2, R2>,
) {
  if (!enabled) return run(next)
  return Effect.gen(function* () {
    const stages = (yield* trace)?.stages
    if (!stages) return yield* run(next)
    const start = performance.now()
    let entry: Timing | undefined = { stage }
    stages.push(entry)
    const stop = Effect.sync(() => {
      if (!entry) return
      entry.ms = elapsed(start)
      entry = undefined
    })
    return yield* run(stop.pipe(Effect.andThen(next))).pipe(Effect.ensuring(stop))
  })
}
