import type { ChannelOptions } from "@opencode-ai/sdk/v2/client"

type Key = { url: string; directory: string; advisor: string }
type SessionKey = { url: string; sessionID: string }
type ProfileKey = { url: string; advisor: string }

export type CachedProfileSummaryItem = {
  id: string
  displayName: string
  isolated: boolean
  ready: boolean
  accountEmail?: string
}

export type CachedProfileSummaryList = {
  defaultProfileID: string
  profiles: CachedProfileSummaryItem[]
}

const SESSION_SNAPSHOT_LIMIT = 64

const entries = new Map<string, Promise<unknown>>()
const optionSnapshots = new Map<string, ChannelOptions>()
const fingerprints = new Map<string, string>()

const scope = (url: string, directory?: string) => (directory === undefined ? `${url}\n` : `${url}\n${directory}\n`)
const keyOf = (key: Key) => `${scope(key.url, key.directory)}${key.advisor}`
const sessionKeyOf = (key: SessionKey) => `${key.url}\n${key.sessionID}`
const profileKeyOf = (key: ProfileKey) => `${key.url}\n${key.advisor}`

export function acpConfigFingerprint(config?: {
  agent_backends?: unknown
  external_agents?: unknown
  pi?: unknown
}) {
  return JSON.stringify([config?.agent_backends, config?.external_agents, config?.pi])
}

/** Synchronously peek the last settled draft/advisor channelOptions snapshot, if any. */
export function peekChannelOptions(key: Key): ChannelOptions | undefined {
  return optionSnapshots.get(keyOf(key))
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
      if (!result.data) {
        if (entries.get(id) === promise) entries.delete(id)
      } else if (entries.get(id) === promise) {
        optionSnapshots.set(id, result.data as ChannelOptions)
      }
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

const sessionLoads = new Map<string, Promise<unknown>>()
const sessionSnapshots = new Map<string, ChannelOptions>()

function storeSessionSnapshot(id: string, data: ChannelOptions) {
  sessionSnapshots.delete(id)
  sessionSnapshots.set(id, data)
  while (sessionSnapshots.size > SESSION_SNAPSHOT_LIMIT) {
    const oldest = sessionSnapshots.keys().next().value
    if (oldest === undefined) break
    sessionSnapshots.delete(oldest)
  }
}

/** Synchronously peek the last-known ChannelOptions snapshot for a specific session (never shared across sessions). */
export function peekSessionChannel(key: SessionKey): ChannelOptions | undefined {
  const id = sessionKeyOf(key)
  const hit = sessionSnapshots.get(id)
  if (!hit) return undefined
  // Refresh LRU recency.
  sessionSnapshots.delete(id)
  sessionSnapshots.set(id, hit)
  return hit
}

/** Seed or update a session's last-known ChannelOptions snapshot (e.g. after draft promotion or model/mode update). */
export function seedSessionChannel(key: SessionKey, data: ChannelOptions) {
  const id = sessionKeyOf(key)
  storeSessionSnapshot(id, data)
  console.debug(
    `[channel] session snapshot seeded session=${key.sessionID} models=${data.models?.length ?? 0} modes=${data.modes?.length ?? 0}`,
  )
}

/** Clear cached session channel snapshots (all, by url, or for a single session). */
export function invalidateSessionChannel(url?: string, sessionID?: string) {
  if (url === undefined) {
    sessionSnapshots.clear()
    return
  }
  if (sessionID !== undefined) {
    sessionSnapshots.delete(sessionKeyOf({ url, sessionID }))
    return
  }
  const prefix = `${url}\n`
  for (const id of [...sessionSnapshots.keys()]) if (id.startsWith(prefix)) sessionSnapshots.delete(id)
}

/**
 * Deduplicate concurrent `GET /session/:id/channel` calls (model selector and
 * slash-command loader ask at the same time). Only in-flight requests are
 * shared; a settled result is never reused for subsequent fetches, so callers
 * still reconcile with fresh server data while `peekSessionChannel` serves the
 * last-known snapshot synchronously for this exact session.
 */
export function loadSessionChannel<T extends { data?: unknown }>(key: SessionKey, load: () => Promise<T>): Promise<T> {
  const id = sessionKeyOf(key)
  const hit = sessionLoads.get(id) as Promise<T> | undefined
  if (hit) {
    console.debug(`[channel] session options joined in-flight session=${key.sessionID}`)
    return hit
  }
  console.debug(`[channel] session options request session=${key.sessionID}`)
  const promise = load()
    .then((result) => {
      if (result && typeof result === "object" && "data" in result && result.data) {
        storeSessionSnapshot(id, result.data as ChannelOptions)
      }
      return result
    })
    .finally(() => {
      if (sessionLoads.get(id) === promise) sessionLoads.delete(id)
    })
  sessionLoads.set(id, promise)
  return promise
}

const profileLoads = new Map<string, Promise<CachedProfileSummaryList | undefined>>()
const profileSnapshots = new Map<string, CachedProfileSummaryList>()

/** Synchronously peek cached multi-account profile summaries for (url, advisor). */
export function peekAgentProfilesSummary(key: ProfileKey): CachedProfileSummaryList | undefined {
  return profileSnapshots.get(profileKeyOf(key))
}

/**
 * Deduplicate and cache multi-account profile summaries per (url, advisor).
 * Failures and `undefined` results are never cached; `{ force: true }` revalidates
 * in the background without discarding the previous snapshot until fresh data lands.
 */
export function loadAgentProfilesSummary<T extends CachedProfileSummaryList>(
  key: ProfileKey,
  load: () => Promise<T | undefined>,
  options?: { force?: boolean },
): Promise<T | undefined> {
  const id = profileKeyOf(key)
  if (!options?.force) {
    const cached = profileSnapshots.get(id) as T | undefined
    if (cached) {
      console.debug(`[channel] profiles cache hit advisor=${key.advisor} count=${cached.profiles.length}`)
      return Promise.resolve(cached)
    }
  }
  const inFlight = profileLoads.get(id) as Promise<T | undefined> | undefined
  if (inFlight) {
    console.debug(`[channel] profiles joined in-flight advisor=${key.advisor}`)
    return inFlight
  }
  console.debug(`[channel] profiles request start advisor=${key.advisor} force=${Boolean(options?.force)}`)
  const promise = load()
    .then((result) => {
      if (result) {
        profileSnapshots.set(id, result)
        console.debug(`[channel] profiles loaded advisor=${key.advisor} count=${result.profiles.length}`)
      }
      return result
    })
    .finally(() => {
      if (profileLoads.get(id) === promise) profileLoads.delete(id)
    })
  profileLoads.set(id, promise)
  return promise
}

/** Invalidate cached multi-account profile summaries (all, by url, or by advisor). */
export function invalidateAgentProfilesSummary(url?: string, advisor?: string) {
  if (url === undefined && advisor === undefined) {
    profileSnapshots.clear()
    profileLoads.clear()
    return
  }
  if (url !== undefined && advisor !== undefined) {
    const id = profileKeyOf({ url, advisor })
    profileSnapshots.delete(id)
    profileLoads.delete(id)
    return
  }
  if (url !== undefined) {
    const prefix = `${url}\n`
    for (const id of [...profileSnapshots.keys()]) if (id.startsWith(prefix)) profileSnapshots.delete(id)
    for (const id of [...profileLoads.keys()]) if (id.startsWith(prefix)) profileLoads.delete(id)
    return
  }
  const suffix = `\n${advisor}`
  for (const id of [...profileSnapshots.keys()]) if (id.endsWith(suffix)) profileSnapshots.delete(id)
  for (const id of [...profileLoads.keys()]) if (id.endsWith(suffix)) profileLoads.delete(id)
}

/** Invalidate cached probes on config changes. Clears all when called with no args. */
export function invalidateChannelOptions(url?: string, directory?: string) {
  if (url === undefined) {
    entries.clear()
    optionSnapshots.clear()
    fingerprints.clear()
    sessionSnapshots.clear()
    profileSnapshots.clear()
    profileLoads.clear()
    return
  }
  const prefix = scope(url, directory)
  for (const id of [...entries.keys()]) if (id.startsWith(prefix)) entries.delete(id)
  for (const id of [...optionSnapshots.keys()]) if (id.startsWith(prefix)) optionSnapshots.delete(id)
  if (directory === undefined) {
    for (const id of [...fingerprints.keys()]) if (id.startsWith(prefix)) fingerprints.delete(id)
    invalidateSessionChannel(url)
    invalidateAgentProfilesSummary(url)
  }
}
