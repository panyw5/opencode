import { beforeEach, expect, test } from "bun:test"
import {
  acpConfigFingerprint,
  invalidateChannelOptions,
  loadChannelOptions,
  syncChannelOptionsConfig,
} from "./channel-options-cache"

const key = { url: "http://s", directory: "/p", advisor: "claude" }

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
