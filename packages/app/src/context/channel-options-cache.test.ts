import { beforeEach, expect, test } from "bun:test"
import type { ChannelOptions } from "@opencode-ai/sdk/v2/client"
import {
  acpConfigFingerprint,
  invalidateAgentProfilesSummary,
  invalidateChannelOptions,
  invalidateSessionChannel,
  loadAgentProfilesSummary,
  loadChannelOptions,
  loadSessionChannel,
  peekAgentProfilesSummary,
  peekChannelOptions,
  peekSessionChannel,
  seedSessionChannel,
  syncChannelOptionsConfig,
} from "./channel-options-cache"

const key = { url: "http://s", directory: "/p", advisor: "claude" }

const sampleOptions = (overrides?: Partial<ChannelOptions>): ChannelOptions => ({
  advisor: "antigravity",
  model: "gemini-2.5-pro",
  mode: "default",
  models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
  modes: [{ id: "default", name: "Default" }],
  commands: [],
  ...overrides,
})

beforeEach(() => invalidateChannelOptions())

test("concurrent calls share a single probe", async () => {
  let calls = 0
  const load = async () => {
    calls++
    return { data: { models: [] } }
  }
  const [a, b] = await Promise.all([loadChannelOptions(key, load), loadChannelOptions(key, load)])
  expect(calls).toBe(1)
  expect(a).toBe(b)
  await loadChannelOptions(key, load)
  expect(calls).toBe(1)
})

test("different advisors or directories probe separately", async () => {
  let calls = 0
  const load = async () => ({ data: { n: ++calls } })
  await loadChannelOptions(key, load)
  await loadChannelOptions({ ...key, advisor: "codex" }, load)
  await loadChannelOptions({ ...key, directory: "/q" }, load)
  expect(calls).toBe(3)
})

test("failures and empty data are not cached", async () => {
  let calls = 0
  await loadChannelOptions(key, async () => {
    calls++
    throw new Error("boom")
  }).catch(() => undefined)
  await loadChannelOptions(key, async () => {
    calls++
    return { data: undefined }
  })
  await loadChannelOptions(key, async () => {
    calls++
    return { data: { ok: true } }
  })
  expect(calls).toBe(3)
})

test("invalidate clears only the targeted scope", async () => {
  let calls = 0
  const load = async () => ({ data: { n: ++calls } })
  await loadChannelOptions(key, load)
  await loadChannelOptions({ ...key, directory: "/q" }, load)
  invalidateChannelOptions(key.url, key.directory)
  await loadChannelOptions(key, load)
  await loadChannelOptions({ ...key, directory: "/q" }, load)
  expect(calls).toBe(3)
})

test("syncChannelOptionsConfig invalidates directory and server scopes on fingerprint changes", async () => {
  let calls = 0
  const load = async () => ({ data: { n: ++calls } })
  syncChannelOptionsConfig(key.url, key.directory, acpConfigFingerprint({ agent_backends: { claude: { type: "acp" } } }))
  await loadChannelOptions(key, load)
  expect(calls).toBe(1)

  expect(
    syncChannelOptionsConfig(
      key.url,
      key.directory,
      acpConfigFingerprint({ agent_backends: { claude: { type: "acp" } } }),
    ),
  ).toBe(false)
  await loadChannelOptions(key, load)
  expect(calls).toBe(1)

  // Directory-level config change invalidates only that directory.
  expect(
    syncChannelOptionsConfig(key.url, key.directory, acpConfigFingerprint({ agent_backends: { codex: { type: "acp" } } })),
  ).toBe(true)
  await loadChannelOptions(key, load)
  expect(calls).toBe(2)

  // Server-level global config change (directory=undefined) invalidates all directories for that url across consecutive updates (A -> B -> C).
  syncChannelOptionsConfig(key.url, undefined, acpConfigFingerprint({ external_agents: { a: 1 } }))
  expect(syncChannelOptionsConfig(key.url, undefined, acpConfigFingerprint({ external_agents: { a: 2 } }))).toBe(true)
  await loadChannelOptions(key, load)
  expect(calls).toBe(3)
  expect(syncChannelOptionsConfig(key.url, undefined, acpConfigFingerprint({ external_agents: { a: 3 } }))).toBe(true)
  await loadChannelOptions(key, load)
  expect(calls).toBe(4)
})

test("peekChannelOptions reflects settled draft probes and respects scoped invalidation", async () => {
  expect(peekChannelOptions(key)).toBeUndefined()
  const opts = sampleOptions({ advisor: "claude" })
  await loadChannelOptions(key, async () => ({ data: opts }))
  expect(peekChannelOptions(key)).toEqual(opts)

  invalidateChannelOptions(key.url, "/other")
  expect(peekChannelOptions(key)).toEqual(opts)

  invalidateChannelOptions(key.url, key.directory)
  expect(peekChannelOptions(key)).toBeUndefined()
})

test("loadSessionChannel deduplicates in-flight calls and isolates snapshots per session", async () => {
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const optsA = sampleOptions({ model: "model-a", mode: "default" })
  const optsB = sampleOptions({ model: "model-b", mode: "plan" })

  const p1 = loadSessionChannel({ url: "http://s", sessionID: "ses_a" }, async () => {
    calls++
    await gate
    return { data: optsA }
  })
  const p2 = loadSessionChannel({ url: "http://s", sessionID: "ses_a" }, async () => {
    calls++
    return { data: optsB }
  })
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  expect(calls).toBe(1)
  expect(r1).toBe(r2)
  expect(peekSessionChannel({ url: "http://s", sessionID: "ses_a" })).toEqual(optsA)
  expect(peekSessionChannel({ url: "http://s", sessionID: "ses_b" })).toBeUndefined()

  // Subsequent settled call still fetches fresh server data while snapshot updates.
  const updatedA = sampleOptions({ model: "model-a2", mode: "default" })
  await loadSessionChannel({ url: "http://s", sessionID: "ses_a" }, async () => {
    calls++
    return { data: updatedA }
  })
  expect(calls).toBe(2)
  expect(peekSessionChannel({ url: "http://s", sessionID: "ses_a" })).toEqual(updatedA)

  seedSessionChannel({ url: "http://s", sessionID: "ses_b" }, optsB)
  expect(peekSessionChannel({ url: "http://s", sessionID: "ses_b" })).toEqual(optsB)

  // Failed session fetch does not overwrite or cache broken data.
  await loadSessionChannel({ url: "http://s", sessionID: "ses_c" }, async () => {
    throw new Error("network down")
  }).catch(() => undefined)
  expect(peekSessionChannel({ url: "http://s", sessionID: "ses_c" })).toBeUndefined()

  invalidateSessionChannel("http://s", "ses_a")
  expect(peekSessionChannel({ url: "http://s", sessionID: "ses_a" })).toBeUndefined()
  expect(peekSessionChannel({ url: "http://s", sessionID: "ses_b" })).toEqual(optsB)

  // Server-wide invalidation clears session snapshots too.
  invalidateChannelOptions("http://s")
  expect(peekSessionChannel({ url: "http://s", sessionID: "ses_b" })).toBeUndefined()
})

test("loadAgentProfilesSummary deduplicates, caches settled lists, ignores failures, and supports force refresh", async () => {
  const profileKey = { url: "http://s", advisor: "antigravity" }
  expect(peekAgentProfilesSummary(profileKey)).toBeUndefined()

  // Failures and undefined responses are never cached.
  let calls = 0
  await loadAgentProfilesSummary(profileKey, async () => {
    calls++
    throw new Error("auth unavailable")
  }).catch(() => undefined)
  await loadAgentProfilesSummary(profileKey, async () => {
    calls++
    return undefined
  })
  expect(peekAgentProfilesSummary(profileKey)).toBeUndefined()

  const firstList = {
    defaultProfileID: "p1",
    profiles: [
      { id: "p1", displayName: "Personal", isolated: false, ready: true },
      { id: "p2", displayName: "Work", isolated: true, ready: true },
    ],
  }
  const [a, b] = await Promise.all([
    loadAgentProfilesSummary(profileKey, async () => {
      calls++
      return firstList
    }),
    loadAgentProfilesSummary(profileKey, async () => {
      calls++
      return firstList
    }),
  ])
  expect(calls).toBe(3)
  expect(a).toEqual(firstList)
  expect(b).toEqual(firstList)
  expect(peekAgentProfilesSummary(profileKey)).toEqual(firstList)

  // Subsequent non-forced call uses cache without hitting network.
  await loadAgentProfilesSummary(profileKey, async () => {
    calls++
    return firstList
  })
  expect(calls).toBe(3)

  // Force refresh keeps old snapshot visible while revalidating and updates when settled.
  let releaseForce!: () => void
  const forceGate = new Promise<void>((resolve) => {
    releaseForce = resolve
  })
  const refreshedList = {
    defaultProfileID: "p1",
    profiles: [{ id: "p1", displayName: "Personal", isolated: false, ready: true }],
  }
  const refreshPromise = loadAgentProfilesSummary(
    profileKey,
    async () => {
      calls++
      await forceGate
      return refreshedList
    },
    { force: true },
  )
  expect(peekAgentProfilesSummary(profileKey)).toEqual(firstList)
  releaseForce()
  await refreshPromise
  expect(calls).toBe(4)
  expect(peekAgentProfilesSummary(profileKey)).toEqual(refreshedList)

  // Advisor-scoped invalidation clears matching advisor across servers.
  invalidateAgentProfilesSummary(undefined, "antigravity")
  expect(peekAgentProfilesSummary(profileKey)).toBeUndefined()
})
