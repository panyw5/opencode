/**
 * Rate-based reveal for streamed text whose source arrives in bursts.
 *
 * External agents (ACP/CLI channels) often batch output: Kiro, for example,
 * sends ~100 characters every ~400ms. Revealing each burst as fast as possible
 * reads as "block, pause, block". The pacer instead measures the arrival
 * interval and spreads each burst's backlog over it, so the buffer drains about
 * when the next burst lands. The cost is up to one interval of display lag.
 */

/** Interval assumed before two arrivals have been observed. */
const DEFAULT_INTERVAL_MS = 250
const MIN_INTERVAL_MS = 50
const MAX_INTERVAL_MS = 700
/** Arrivals closer than this belong to the same burst and do not update the interval. */
const SAME_BURST_MS = 8
/** Longer gaps are pauses (tool calls, thinking), not the streaming cadence. */
const PAUSE_GAP_MS = 1500
const INTERVAL_WEIGHT = 0.3
/** Floor so a small backlog never crawls: 30 characters per second. */
const MIN_RATE_PER_MS = 0.03

export type LiveTextPacer = {
  /** Characters currently revealed. */
  shown: number
  /** Fractional characters earned but not yet revealed. */
  budget: number
  /** Reveal rate in characters per millisecond. */
  rate: number
  /** Estimated time between arrivals. */
  interval: number
  arrival?: number
  frame?: number
}

export function createLiveTextPacer(shown = 0): LiveTextPacer {
  return { shown, budget: 0, rate: MIN_RATE_PER_MS, interval: DEFAULT_INTERVAL_MS }
}

/** Jumps straight to `shown`, e.g. after a rollback or when pacing resumes. */
export function resetLiveTextPacer(pacer: LiveTextPacer, shown: number) {
  pacer.shown = shown
  pacer.budget = 0
  pacer.frame = undefined
}

/** Records that the target grew to `length` at `now` and re-derives the reveal rate. */
export function arriveLiveTextPacer(pacer: LiveTextPacer, now: number, length: number) {
  const gap = pacer.arrival === undefined ? undefined : now - pacer.arrival
  if (gap !== undefined && gap >= SAME_BURST_MS && gap <= PAUSE_GAP_MS) {
    const next = pacer.interval * (1 - INTERVAL_WEIGHT) + gap * INTERVAL_WEIGHT
    pacer.interval = Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, next))
  }
  pacer.arrival = now
  const backlog = Math.max(0, length - pacer.shown)
  pacer.rate = Math.max(MIN_RATE_PER_MS, backlog / pacer.interval)
}

/** Advances one animation frame and returns the new revealed length. */
export function frameLiveTextPacer(pacer: LiveTextPacer, now: number, length: number) {
  const dt = pacer.frame === undefined ? 16 : Math.max(0, now - pacer.frame)
  pacer.frame = now
  pacer.budget += pacer.rate * dt
  const step = Math.floor(pacer.budget)
  pacer.budget -= step
  pacer.shown = Math.min(length, pacer.shown + step)
  if (pacer.shown >= length) pacer.budget = 0
  return pacer.shown
}

/** Moves `end` past a UTF-16 high surrogate so an emoji is never split. */
export function safeLiveTextEnd(text: string, end: number) {
  if (end <= 0 || end >= text.length) return end
  const code = text.charCodeAt(end - 1)
  return code >= 0xd800 && code <= 0xdbff ? end + 1 : end
}
