import { lazy } from "solid-js"

function configPerfSinceClick() {
  const clickAt = (window as Window & { __configNavClickAt?: number }).__configNavClickAt
  if (typeof clickAt !== "number") return "n/a"
  return `${(performance.now() - clickAt).toFixed(1)}ms`
}

export const LazyConfigPage = lazy(() => {
  const started = performance.now()
  console.info(`[config-perf] lazy import start sinceClick=${configPerfSinceClick()}`)
  return import("@/pages/config").then((mod) => {
    const done = performance.now()
    console.info(
      `[config-perf] lazy import done loadMs=${(done - started).toFixed(1)} sinceClick=${configPerfSinceClick()}`,
    )
    return mod
  })
})

let pending: Promise<unknown> | undefined

/** Warm the lazy config page module and populate Solid's lazy cache without navigating. */
export function prefetchConfigPage() {
  if (pending) return pending
  const started = performance.now()
  console.info("[config-perf] prefetch start")
  pending = LazyConfigPage.preload()
    .then(() => {
      console.info(`[config-perf] prefetch done ms=${(performance.now() - started).toFixed(1)}`)
    })
    .catch((err: unknown) => {
      pending = undefined
      console.info(`[config-perf] prefetch failed err=${err instanceof Error ? err.message : String(err)}`)
    })
  return pending
}

export function prefetchConfigPageWhenIdle() {
  if (typeof window === "undefined") return
  const run = () => {
    void prefetchConfigPage()
  }
  const ric = (
    window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    }
  ).requestIdleCallback
  if (typeof ric === "function") {
    ric(run, { timeout: 4000 })
    return
  }
  window.setTimeout(run, 1500)
}
