import { describe, expect, mock, test } from "bun:test"
import type { SessionOverviewResponse } from "@opencode-ai/sdk/v2/client"
import { createSessionOverviewCache } from "./session-overview"
import { createSessionService } from "./session-service"
import { createSessionControllerHarness, deferred, sessionInfo } from "./session-service-test-utils"

const directory = "/project"
const sessionID = "session"

test("authoritative removals invalidate a pending overview through the session service", async () => {
  const pending = deferred<{ data: SessionOverviewResponse }>()
  const { deps } = createSessionControllerHarness({ overview: () => pending.promise })
  const service = createSessionService(deps)
  const old = service.api.overview.load(directory, sessionID)
  service.event(directory, { sessionID, kind: "messages", strategy: "discard", removedMessageID: "deleted" })
  pending.resolve({ data: { session: sessionInfo(sessionID), messages: [], children: [], todo: [], userMessageIndex: [] } })
  await old
  expect(service.api.overview.current(directory, sessionID)).toBeUndefined()
})

function setup() {
  const requests: ReturnType<typeof deferred<{ data: SessionOverviewResponse }>>[] = []
  const overview = mock(() => {
    const request = deferred<{ data: SessionOverviewResponse }>()
    requests.push(request)
    return request.promise
  })
  const { deps } = createSessionControllerHarness({ overview })
  const cache = createSessionOverviewCache(deps)
  const finish = (index: number, updated: number) => {
    const data: SessionOverviewResponse = {
      session: sessionInfo(sessionID, updated),
      messages: [],
      children: [],
      todo: [],
      userMessageIndex: [],
    }
    requests[index].resolve({ data })
    return data
  }
  return { cache, overview, finish }
}

test("reuses the pending request and cached first batch, but fresh loads bypass the resolved cache", async () => {
  const { cache, overview, finish } = setup()
  const first = cache.load(directory, sessionID)
  expect(cache.load(directory, sessionID)).toBe(first)
  expect(cache.load(directory, sessionID, { fresh: true })).toBe(first)
  expect(overview).toHaveBeenCalledWith({ sessionID, limit: "80" })

  const data = finish(0, 1)
  expect(await first).toBe(data)
  expect(cache.pending(directory, sessionID)).toBeUndefined()
  expect(await cache.load(directory, sessionID)).toBe(data)
  expect(overview).toHaveBeenCalledTimes(1)

  const fresh = cache.load(directory, sessionID, { fresh: true })
  expect(cache.load(directory, sessionID)).toBe(fresh)
  expect(overview).toHaveBeenCalledTimes(2)
  const newer = finish(1, 2)
  expect(await fresh).toBe(newer)
  expect(await cache.load(directory, sessionID)).toBe(newer)
})

for (const method of ["clear", "clearDirectory"] as const) {
  describe(method, () => {
    const invalidate = (cache: ReturnType<typeof createSessionOverviewCache>) => {
      if (method === "clear") cache.clear(directory, [sessionID])
      else cache.clearDirectory(directory)
    }

    test("drops late responses without repopulating the cache", async () => {
      const { cache, finish } = setup()
      const old = cache.load(directory, sessionID)
      invalidate(cache)

      const stale = finish(0, 1)
      expect(await old).toBe(stale)
      expect(cache.pending(directory, sessionID)).toBeUndefined()
      expect(cache.current(directory, sessionID)).toBeUndefined()
    })

    test("leaves the replacement pending when the old response arrives first", async () => {
      const { cache, finish } = setup()
      const old = cache.load(directory, sessionID)
      invalidate(cache)
      const replacement = cache.load(directory, sessionID)

      finish(0, 1)
      await old
      expect(cache.pending(directory, sessionID)).toBe(replacement)
      expect(cache.load(directory, sessionID)).toBe(replacement)

      const newer = finish(1, 2)
      expect(await replacement).toBe(newer)
      expect(await cache.load(directory, sessionID)).toBe(newer)
    })

    test("keeps the replacement cached when the old response arrives last", async () => {
      const { cache, finish, overview } = setup()
      const old = cache.load(directory, sessionID)
      invalidate(cache)
      const replacement = cache.load(directory, sessionID)

      const newer = finish(1, 2)
      expect(await replacement).toBe(newer)
      finish(0, 1)
      await old
      expect(await cache.load(directory, sessionID)).toBe(newer)
      expect(overview).toHaveBeenCalledTimes(2)
    })

    test("clears resolved entries only within the requested scope", async () => {
      const { cache, finish } = setup()
      const target = cache.load(directory, sessionID)
      const sibling = cache.load(directory, "sibling")
      const other = cache.load("/project-other", sessionID)
      finish(0, 1)
      const siblingData = finish(1, 2)
      const otherData = finish(2, 3)
      await Promise.all([target, sibling, other])

      invalidate(cache)
      expect(cache.current(directory, sessionID)).toBeUndefined()
      expect(await cache.current(directory, "sibling")).toBe(method === "clear" ? siblingData : undefined)
      expect(await cache.current("/project-other", sessionID)).toBe(otherData)
    })
  })
}
