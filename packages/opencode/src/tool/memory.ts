import { getHeapStatistics } from "node:v8"
import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "tool.memory" })
const readers = new Set(["read", "grep", "glob", "webfetch"])
const writers = new Set(["write", "edit", "apply_patch"])

function sample() {
  const { heapUsed, external } = process.memoryUsage()
  return { heapUsed, external, limit: getHeapStatistics().heap_size_limit }
}

// Per-operation byte limits are the first line of defense. Also shed work
// when many independent sessions together approach the shared heap limit.
export function guardMemory<A, E, R>(id: string, work: Effect.Effect<A, E, R>, usage = sample) {
  if (!readers.has(id) && !writers.has(id)) return work
  const check = Effect.suspend(() => {
    const { heapUsed, external, limit } = usage()
    if (!limit || (heapUsed < limit * 0.9 && external < limit)) return Effect.void
    log.warn("stopping memory-intensive operation", { id, heapUsed, external, limit })
    return Effect.die(new Error(`Insufficient backend memory for ${id}. Retry with a smaller input.`))
  })
  // Never interrupt a write between verification and commit.
  if (writers.has(id)) return Effect.andThen(check, work)
  const monitor = Effect.forever(Effect.sleep("1 second").pipe(Effect.andThen(check)))
  return Effect.andThen(check, Effect.raceFirst(work, monitor))
}
