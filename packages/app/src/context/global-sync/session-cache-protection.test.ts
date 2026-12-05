import { expect, test } from "bun:test"
import { createRoot, onCleanup } from "solid-js"
import { pickSessionCacheEvictions, SESSION_CACHE_LIMIT } from "./session-cache"
import { createSessionCacheProtection } from "./session-cache-protection"

test("both cache LRUs preserve mounted sessions until their last owner disposes", () => {
  const protection = createSessionCacheProtection((directory) => directory.replaceAll("\\", "/").toLowerCase())
  const mount = (dir: string, id: string) =>
    createRoot((dispose) => {
      onCleanup(protection.retain(dir, id))
      return dispose
    })
  const release = mount("D:\\Project", "hidden")
  const releaseSecondOwner = mount("d:/project", "hidden")
  const releaseOther = mount("d:/other", "oldest")

  try {
    release()
    const evictions = (seen: Set<string>, keep: string, active?: string) => {
      const preserve = new Set(protection.sessions("d:/project"))
      if (active) preserve.add(active)
      return pickSessionCacheEvictions({ seen, keep, limit: SESSION_CACHE_LIMIT, preserve })
    }
    const lru = () => new Set(["hidden", "active", "oldest", "a", "b", "c", "d", "e"])
    const sync = lru()
    const prefetch = lru()
    expect(evictions(sync, "visit")).toEqual(["active"])
    expect(evictions(prefetch, "prefetch", "active")).toEqual(["oldest"])

    releaseSecondOwner()
    expect(protection.sessions("D:\\Project")).toBeUndefined()
    expect(evictions(sync, "next-visit")).toEqual(["hidden"])
    expect(evictions(prefetch, "next-prefetch", "active")).toEqual(["hidden"])
    expect([...protection.sessions("d:/other")!]).toEqual(["oldest"])
  } finally {
    releaseOther()
  }
})
