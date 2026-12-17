import type { Config } from "@opencode-ai/sdk/v2/client"

/**
 * Shares one in-flight GET /config per (server url, connection version, project key).
 * Only concurrent callers share a request; a settled request is never reused, so
 * every later caller reads fresh config. Invalidation detaches the in-flight
 * request so callers that arrive after a config change or reconnect start anew.
 */
type Scope = { url: string; version: number; directory: string }

const pending = new Map<string, Promise<Config | undefined>>()

const keyOf = (scope: Scope) => `${scope.url}\n${scope.version}\n${scope.directory}`

export function loadProjectConfig(
  scope: Scope,
  load: () => Promise<Config | undefined>,
  reason: string,
): Promise<Config | undefined> {
  const key = keyOf(scope)
  const hit = pending.get(key)
  if (hit) {
    console.debug(
      `[project-config] GET /config shared reason=${reason} directory=${scope.directory} version=${scope.version}`,
    )
    return hit
  }
  const started = performance.now()
  console.debug(
    `[project-config] GET /config start reason=${reason} directory=${scope.directory} version=${scope.version}`,
  )
  // A detached response must not overwrite a newer project configuration.
  const request: Promise<Config | undefined> = load()
    .then((config) => {
      if (pending.get(key) === request) return config
      console.debug(`[project-config] discarded invalidated response reason=${reason} version=${scope.version}`)
      return undefined
    })
    .finally(() => {
      if (pending.get(key) === request) pending.delete(key)
      console.debug(
        `[project-config] GET /config settled reason=${reason} directory=${scope.directory} ms=${(performance.now() - started).toFixed(0)}`,
      )
    })
  pending.set(key, request)
  return request
}

/** Detach in-flight requests for a server, or for one project on that server. */
export function invalidateProjectConfig(url: string, directory?: string, reason = "invalidate") {
  let count = 0
  for (const key of [...pending.keys()]) {
    const [keyUrl, , keyDirectory] = key.split("\n")
    if (keyUrl !== url || (directory !== undefined && keyDirectory !== directory)) continue
    pending.delete(key)
    count++
  }
  if (count > 0) {
    console.debug(
      `[project-config] invalidated reason=${reason} directory=${directory ?? "*"} requests=${String(count)}`,
    )
  }
}
