/**
 * Opt-in timeline geometry trace for CDP pairing. Inactive unless the build is
 * a dev build AND `window.__ocGeometry` is an array; enable/disable at runtime
 * with `window.__ocGeometry = []` / `delete window.__ocGeometry`.
 *
 * Records only numbers, row keys/IDs and timestamps that callers already hold.
 * Recording must never read layout; callers pass values they computed anyway.
 */
export const GEOMETRY_TRACE_LIMIT = 5000

type Base = { seq: number; t: number; sid: string; gen: number }
type Fields =
  | {
      /** Every scrollRuntime write attempt. `applied` is the real scrollTop change. */
      type: "write"
      origin: string
      source: string
      before: number
      requested: number
      after: number
      applied: number
    }
  | { type: "write-rejected"; origin: string; source: string; requested: number }
  /** Direct restore write outside scrollRuntime; `after` is not read to avoid forcing layout. */
  | { type: "restore"; before: number; requested: number }
  | {
      /** Native scroll sample split by the ledger into user and system shares. */
      type: "scroll"
      top: number
      displacement: number
      system: number
      user: number
      gesture: boolean
      navigation: boolean
    }
  | { type: "measure"; index: number; key: string; previous: number | undefined; next: number; streaming: boolean }
  | { type: "growth-anchor"; row: string; key: string; offset: number }
  | {
      type: "section"
      key: string | undefined
      delta: number
      applied: number
      result: "applied" | "navigation" | "following" | "disclosure" | "no-row" | "off-line"
    }
  | {
      type: "anchor"
      kind: "disclosure" | "viewport"
      key: string
      readingKey: string | undefined
      correction: number
      readingCorrection: number
      user: number
      applied: number
    }

export type GeometryEvent = Base & Fields
export type GeometryTraceTarget = { __ocGeometry?: unknown }

export function createGeometryTrace(options: {
  enabled: boolean
  target: () => GeometryTraceTarget | undefined
  context: () => { sid: string; gen: number }
  now?: () => number
  limit?: number
}) {
  const now = options.now ?? (() => performance.now())
  const limit = Math.max(1, options.limit ?? GEOMETRY_TRACE_LIMIT)
  let seq = 0
  const sink = () => {
    if (!options.enabled) return
    const list = options.target()?.__ocGeometry
    return Array.isArray(list) ? (list as GeometryEvent[]) : undefined
  }
  return {
    on: () => sink() !== undefined,
    record(fields: Fields) {
      const list = sink()
      if (!list) return
      list.push({ seq: ++seq, t: now(), ...options.context(), ...fields } as GeometryEvent)
      // Drop the oldest tenth at once so steady-state pushes stay O(1) amortized.
      if (list.length > limit) list.splice(0, list.length - limit + Math.floor(limit / 10))
    },
  }
}
