type Key = { url: string; directory: string; advisor: string }

const entries = new Map<string, Promise<unknown>>()
const fingerprints = new Map<string, string>()

const scope = (url: string, directory?: string) => (directory === undefined ? `${url}\n` : `${url}\n${directory}\n`)
const keyOf = (key: Key) => `${scope(key.url, key.directory)}${key.advisor}`

export function acpConfigFingerprint(config?: {
  agent_backends?: unknown
  external_agents?: unknown
  pi?: unknown
}) {
  return JSON.stringify([config?.agent_backends, config?.external_agents, config?.pi])
}

/** Cache and deduplicate in-flight channelOptions probes by (url, directory, advisor). */
export function loadChannelOptions<T extends { data?: unknown }>(key: Key, load: () => Promise<T>): Promise<T> {
  const id = keyOf(key)
  const hit = entries.get(id) as Promise<T> | undefined
  if (hit) {
    console.debug(`[channel] options cache hit advisor=${key.advisor}`)
    return hit
  }
  console.debug(`[channel] options probe start advisor=${key.advisor}`)
  const promise = load().then(
    (result) => {
      if (!result.data && entries.get(id) === promise) entries.delete(id)
      return result
    },
    (error) => {
      if (entries.get(id) === promise) entries.delete(id)
      throw error
    },
  )
  entries.set(id, promise)
  return promise
}

/** Invalidate cached probes for (url, directory) or whole url when ACP config changes. */
export function syncChannelOptionsConfig(url: string, directory: string | undefined, fingerprint: string) {
  const id = scope(url, directory)
  const prev = fingerprints.get(id)
  if (prev !== undefined && prev !== fingerprint) {
    console.debug(`[channel] config fingerprint changed, invalidate options cache scope=${id.trim()}`)
    invalidateChannelOptions(url, directory)
    fingerprints.set(id, fingerprint)
    return true
  }
  fingerprints.set(id, fingerprint)
  return false
}

/** Invalidate cached probes on config changes. Clears all when called with no args. */
export function invalidateChannelOptions(url?: string, directory?: string) {
  if (url === undefined) {
    entries.clear()
    fingerprints.clear()
    return
  }
  const prefix = scope(url, directory)
  for (const id of [...entries.keys()]) if (id.startsWith(prefix)) entries.delete(id)
  if (directory === undefined) {
    for (const id of [...fingerprints.keys()]) if (id.startsWith(prefix)) fingerprints.delete(id)
  }
}
