import { describe, expect, test } from "bun:test"
import type { Config } from "@opencode-ai/sdk/v2/client"
import { invalidateProjectConfig, loadProjectConfig } from "./project-config-request"

function deferred() {
  const calls: { resolve: (value: Config | undefined) => void; reject: (error: Error) => void }[] = []
  const load = () => new Promise<Config | undefined>((resolve, reject) => calls.push({ resolve, reject }))
  return { calls, load }
}

const scope = (directory = "/repo", version = 1, url = "http://localhost:4096") => ({ url, version, directory })

describe("project config request", () => {
  test("shares one concurrent GET /config per connection and project", async () => {
    const request = deferred()
    const bootstrap = loadProjectConfig(scope(), request.load, "bootstrap")
    const composer = loadProjectConfig(scope(), request.load, "composer")
    expect(request.calls).toHaveLength(1)
    request.calls[0].resolve({ model: "a/b" })
    expect(await bootstrap).toEqual({ model: "a/b" })
    expect(await composer).toEqual({ model: "a/b" })
  })

  test("does not reuse a settled response", async () => {
    const request = deferred()
    const first = loadProjectConfig(scope(), request.load, "bootstrap")
    request.calls[0].resolve({ model: "a/b" })
    await first
    const second = loadProjectConfig(scope(), request.load, "composer-focus")
    expect(request.calls).toHaveLength(2)
    request.calls[1].resolve({ model: "c/d" })
    expect(await second).toEqual({ model: "c/d" })
  })

  test("keeps other projects, connections and versions separate", async () => {
    const request = deferred()
    const pending = [
      loadProjectConfig(scope("/repo"), request.load, "a"),
      loadProjectConfig(scope("/other"), request.load, "b"),
      loadProjectConfig(scope("/repo", 2), request.load, "c"),
      loadProjectConfig(scope("/repo", 1, "http://remote"), request.load, "d"),
    ]
    expect(request.calls).toHaveLength(4)
    for (const call of request.calls) call.resolve({})
    await Promise.all(pending)
  })

  test("invalidation detaches the in-flight request for later callers", async () => {
    const request = deferred()
    const stale = loadProjectConfig(scope(), request.load, "bootstrap")
    const other = loadProjectConfig(scope("/other"), request.load, "bootstrap")
    invalidateProjectConfig("http://localhost:4096", "/repo", "instance-disposed")
    const fresh = loadProjectConfig(scope(), request.load, "composer")
    const shared = loadProjectConfig(scope("/other"), request.load, "composer")
    expect(request.calls).toHaveLength(3)
    request.calls[1].resolve({})
    request.calls[2].resolve({ model: "new/model" })
    expect(await fresh).toEqual({ model: "new/model" })
    request.calls[0].resolve({ model: "old/model" })
    expect(await stale).toBeUndefined()
    expect(await shared).toBe(await other)

    const all = deferred()
    const before = loadProjectConfig(scope("/x"), all.load, "a")
    invalidateProjectConfig("http://localhost:4096", undefined, "global-config-updated")
    const after = loadProjectConfig(scope("/x"), all.load, "b")
    expect(all.calls).toHaveLength(2)
    for (const call of all.calls) call.resolve({})
    await Promise.all([before, after])
  })

  test("a failed request is dropped so retries issue a new GET", async () => {
    const request = deferred()
    const failed = loadProjectConfig(scope(), request.load, "bootstrap")
    request.calls[0].reject(new Error("offline"))
    await expect(failed).rejects.toThrow("offline")
    const retry = loadProjectConfig(scope(), request.load, "bootstrap")
    expect(request.calls).toHaveLength(2)
    request.calls[1].resolve({})
    await retry
  })
})
