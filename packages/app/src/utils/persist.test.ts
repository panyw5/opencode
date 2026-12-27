import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"

type PersistTestingType = typeof import("./persist").PersistTesting
type PersistedFn = typeof import("./persist").persisted
type PersistApi = typeof import("./persist").Persist

class MemoryStorage implements Storage {
  private values = new Map<string, string>()
  readonly events: string[] = []
  readonly calls = { get: 0, set: 0, remove: 0 }

  clear() {
    this.values.clear()
  }

  get length() {
    return this.values.size
  }

  key(index: number) {
    return Array.from(this.values.keys())[index] ?? null
  }

  getItem(key: string) {
    this.calls.get += 1
    this.events.push(`get:${key}`)
    if (key.startsWith("opencode.throw")) throw new Error("storage get failed")
    return this.values.get(key) ?? null
  }

  setItem(key: string, value: string) {
    this.calls.set += 1
    this.events.push(`set:${key}`)
    if (key.startsWith("opencode.quota")) throw new DOMException("quota", "QuotaExceededError")
    if (key.startsWith("opencode.throw")) throw new Error("storage set failed")
    this.values.set(key, value)
  }

  removeItem(key: string) {
    this.calls.remove += 1
    this.events.push(`remove:${key}`)
    if (key.startsWith("opencode.throw")) throw new Error("storage remove failed")
    this.values.delete(key)
  }
}

const storage = new MemoryStorage()

type MockAsyncStore = {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
  removeItem: (key: string) => Promise<void>
  keys?: () => Promise<string[]>
}

let activePlatform: {
  platform: "web" | "desktop"
  storage?: (name?: string) => MockAsyncStore
} = { platform: "web" }

let persistTesting: PersistTestingType
let persisted: PersistedFn
let Persist: PersistApi

beforeAll(async () => {
  mock.module("@/context/platform", () => ({
    usePlatform: () => activePlatform,
  }))

  const mod = await import("./persist")
  persistTesting = mod.PersistTesting
  persisted = mod.persisted
  Persist = mod.Persist
})

beforeEach(() => {
  activePlatform = { platform: "web" }
  storage.clear()
  storage.events.length = 0
  storage.calls.get = 0
  storage.calls.set = 0
  storage.calls.remove = 0
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  })
})

describe("persist localStorage resilience", () => {
  test("does not cache values as persisted when quota write and eviction fail", () => {
    const storageApi = persistTesting.localStorageWithPrefix("opencode.quota.scope")
    storageApi.setItem("value", '{"value":1}')

    expect(storage.getItem("opencode.quota.scope:value")).toBeNull()
    expect(storageApi.getItem("value")).toBeNull()
  })

  test("disables only the failing scope when storage throws", () => {
    const bad = persistTesting.localStorageWithPrefix("opencode.throw.scope")
    bad.setItem("value", '{"value":1}')

    const before = storage.calls.set
    bad.setItem("value", '{"value":2}')
    expect(storage.calls.set).toBe(before)
    expect(bad.getItem("value")).toBeNull()

    const healthy = persistTesting.localStorageWithPrefix("opencode.safe.scope")
    healthy.setItem("value", '{"value":3}')
    expect(storage.getItem("opencode.safe.scope:value")).toBe('{"value":3}')
  })

  test("failing fallback scope does not poison direct storage scope", () => {
    const broken = persistTesting.localStorageWithPrefix("opencode.throw.scope2")
    broken.setItem("value", '{"value":1}')

    const direct = persistTesting.localStorageDirect()
    direct.setItem("direct-value", '{"value":5}')

    expect(storage.getItem("direct-value")).toBe('{"value":5}')
  })

  test("normalizer rejects malformed JSON payloads", () => {
    const result = persistTesting.normalize({ value: "ok" }, '{"value":"\\x"}')
    expect(result).toBeUndefined()
  })

  test("workspace storage sanitizes Windows filename characters", () => {
    const result = persistTesting.workspaceStorage("C:\\Users\\foo")

    expect(result).toStartWith("opencode.workspace.")
    expect(result.endsWith(".dat")).toBeTrue()
    expect(/[:\\/]/.test(result)).toBeFalse()
  })

  test("folds only explicit Windows local workspace identities", () => {
    const windows = { platform: "win32", kind: "local-filesystem" } as const
    expect(persistTesting.workspaceStorage("D:/chat", windows)).toBe(
      persistTesting.workspaceStorage("d:\\CHAT\\", windows),
    )
    expect(
      persistTesting.workspaceStorage("/Users/A/project", { platform: "darwin", kind: "local-filesystem" }),
    ).not.toBe(persistTesting.workspaceStorage("/Users/a/project", { platform: "darwin", kind: "local-filesystem" }))
    expect(persistTesting.workspaceStorage("D:/chat")).not.toBe(persistTesting.workspaceStorage("d:/chat"))
  })

  test("keeps legacy Windows storage candidates available for migration", () => {
    const windows = { platform: "win32", kind: "local-filesystem" } as const
    const current = persistTesting.workspaceStorage("D:/chat", windows)
    const legacy = persistTesting.legacyWorkspaceStorages("D:/chat", windows, current)

    expect(legacy).toContain(persistTesting.rawWorkspaceStorage("D:/chat"))
    expect(legacy).toContain(persistTesting.rawWorkspaceStorage("D:\\chat"))
    expect(legacy).toContain(persistTesting.rawWorkspaceStorage("RDovY2hhdA"))
    expect(legacy).not.toContain(current)

    const lowercase = persistTesting.legacyWorkspaceStorages("d:/chat", windows, "new.dat")
    expect(lowercase).toContain(persistTesting.rawWorkspaceStorage("D:\\chat"))
  })

  test("merges legacy object state and prefers the newest timestamped payload", () => {
    expect(persistTesting.mergeMigrated([{ prompt: "old", cursor: 1 }, { terminal: "kept" }])).toEqual({
      prompt: "old",
      cursor: 1,
      terminal: "kept",
    })
    expect(
      persistTesting.mergeMigrated([
        { value: "older", updatedAt: 1 },
        { value: "newer", updatedAt: 2 },
      ]),
    ).toEqual({ value: "newer", updatedAt: 2 })
  })
})

describe("persisted() write gate", () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  test("replays pre-hydrate writes on top of disk snapshot without losing disk fields", async () => {
    const read = deferred<string | null>()
    const disk = new Map<string, string>()
    const writes: string[] = []
    const asyncStore: MockAsyncStore = {
      getItem: () => read.promise,
      setItem: async (key, value) => {
        disk.set(key, value)
        writes.push(value)
      },
      removeItem: async (key) => {
        disk.delete(key)
      },
    }
    activePlatform = { platform: "desktop", storage: () => asyncStore }

    await createRoot(async (dispose) => {
      const [state, setState, init, ready] = persisted(
        Persist.global("gate.replay"),
        createStore({ theme: "light", sidebar: "open", count: 0 }),
      )

      expect(ready()).toBe(false)
      // Write before hydrate completes: memory updates immediately, disk untouched.
      setState("sidebar", "closed")
      setState("count", (n) => n + 1)
      expect(state.sidebar).toBe("closed")
      expect(state.count).toBe(1)
      expect(writes.length).toBe(0)

      read.resolve(JSON.stringify({ theme: "dark", sidebar: "open", count: 5 }))
      await init

      expect(ready()).toBe(true)
      expect(state).toEqual({ theme: "dark", sidebar: "closed", count: 6 })
      expect(writes.length).toBe(1)
      expect(JSON.parse(disk.get("gate.replay")!)).toEqual({ theme: "dark", sidebar: "closed", count: 6 })
      dispose()
    })
  })

  test("does not double-apply functional updates when disk returns null", async () => {
    const read = deferred<string | null>()
    const writes: string[] = []
    activePlatform = {
      platform: "desktop",
      storage: () => ({
        getItem: () => read.promise,
        setItem: async (_key, value) => {
          writes.push(value)
        },
        removeItem: async () => {},
      }),
    }

    await createRoot(async (dispose) => {
      const [state, setState, init] = persisted(Persist.global("gate.null"), createStore({ count: 0 }))
      setState("count", (n) => n + 1)
      expect(state.count).toBe(1)

      read.resolve(null)
      await init

      expect(state.count).toBe(1)
      expect(writes.length).toBe(1)
      expect(JSON.parse(writes[0]!)).toEqual({ count: 1 })
      dispose()
    })
  })

  test("locks disk writes after init failure while keeping memory writable", async () => {
    const read = deferred<string | null>()
    let setCalls = 0
    activePlatform = {
      platform: "desktop",
      storage: () => ({
        getItem: () => read.promise,
        setItem: async () => {
          setCalls += 1
        },
        removeItem: async () => {},
      }),
    }

    const warn = console.warn
    console.warn = mock(() => {})
    try {
      await createRoot(async (dispose) => {
        const [state, setState, init, ready] = persisted(
          Persist.global("gate.fail"),
          createStore({ value: "default" }),
        )
        setState("value", "early")
        read.reject(new Error("ipc failed"))
        await init

        expect(ready()).toBe(true)
        setState("value", "after-fail")
        expect(state.value).toBe("after-fail")
        expect(setCalls).toBe(0)
        dispose()
      })
    } finally {
      console.warn = warn
    }
  })

  test("normalize and migration do not overwrite concurrent pre-hydrate writes", async () => {
    const read = deferred<string | null>()
    const writes: string[] = []
    activePlatform = {
      platform: "desktop",
      storage: () => ({
        getItem: () => read.promise,
        setItem: async (_key, value) => {
          writes.push(value)
        },
        removeItem: async () => {},
      }),
    }

    await createRoot(async (dispose) => {
      const [state, setState, init] = persisted(
        {
          ...Persist.global("gate.normalize"),
          migrate: (value) => ({ ...(value as Record<string, unknown>), version: 2 }),
        },
        createStore({ version: 1, name: "init", kept: "a" }),
      )

      // Concurrent write while getItem is in flight
      setState("name", "user-new")
      // Disk holds an older payload that triggers normalize/migrate (raw !== next)
      read.resolve(JSON.stringify({ version: 1, name: "old-disk", kept: "from-disk" }))
      await init

      expect(state).toEqual({ version: 2, name: "user-new", kept: "from-disk" })
      expect(writes.length).toBe(1)
      expect(JSON.parse(writes[0]!)).toEqual({ version: 2, name: "user-new", kept: "from-disk" })
      dispose()
    })
  })

  test("encodes only the latest state before and during a desktop write", async () => {
    const firstStarted = deferred<void>()
    const firstWrite = deferred<void>()
    const secondStarted = deferred<void>()
    const writes: string[] = []
    const encode = mock(async (state: { count: number }) => ({ count: state.count }))
    activePlatform = {
      platform: "desktop",
      storage: () => ({
        getItem: async () => null,
        setItem: async (_key, value) => {
          writes.push(value)
          if (writes.length === 1) {
            firstStarted.resolve()
            await firstWrite.promise
          } else {
            secondStarted.resolve()
          }
        },
        removeItem: async () => {},
      }),
    }

    await createRoot(async (dispose) => {
      const [, setState, init] = persisted(Persist.global("gate.coalesce"), createStore({ count: 0 }), {
        encode,
        decode: async (state) => state,
      })
      await init
      setState("count", 1)
      setState("count", 2)
      expect(encode).toHaveBeenCalledTimes(0)
      await firstStarted.promise

      setState("count", 3)
      setState("count", 4)
      await Bun.sleep(0)
      expect(encode).toHaveBeenCalledTimes(1)
      expect(writes).toEqual(['{"count":2}'])
      firstWrite.resolve()
      await secondStarted.promise
      expect(encode).toHaveBeenCalledTimes(2)
      expect(writes).toEqual(['{"count":2}', '{"count":4}'])
      dispose()
    })
  })

  test("decodes desktop state before replaying updates and encodes the replayed result", async () => {
    const decodeStarted = deferred<void>()
    const decoded = deferred<{ image: string; count: number }>()
    const writes: string[] = []
    const disk = '{"image":"ref","count":2}'
    activePlatform = {
      platform: "desktop",
      storage: () => ({
        getItem: async () => disk,
        setItem: async (_key, value) => {
          writes.push(value)
        },
        removeItem: async () => {},
      }),
    }

    await createRoot(async (dispose) => {
      const [state, setState, init, ready] = persisted(
        Persist.global("gate.codec"),
        createStore({ image: "", count: 0 }),
        {
          encode: async ({ image, count }) => ({ image: image === "decoded" ? "ref" : image, count }),
          decode: async (value) => {
            expect(value).toEqual(JSON.parse(disk))
            decodeStarted.resolve()
            return decoded.promise
          },
        },
      )
      await decodeStarted.promise
      setState("count", (count) => count + 1)
      expect(ready()).toBe(false)
      expect(state).toEqual({ image: "", count: 1 })
      expect(writes).toEqual([])

      decoded.resolve({ image: "decoded", count: 2 })
      expect(await init).toBe(disk)
      expect(ready()).toBe(true)
      expect(state).toEqual({ image: "decoded", count: 3 })
      expect(writes).toEqual(['{"image":"ref","count":3}'])
      dispose()
    })
  })

  test("discards coalesced writes and locks disk after a desktop write fails", async () => {
    const started = deferred<void>()
    const write = deferred<void>()
    const setItem = mock(() => {
      started.resolve()
      return write.promise
    })
    activePlatform = {
      platform: "desktop",
      storage: () => ({ getItem: async () => null, setItem, removeItem: async () => {} }),
    }

    await createRoot(async (dispose) => {
      const [state, setState, init, ready] = persisted(Persist.global("gate.write-fail"), createStore({ count: 0 }))
      await init
      setState("count", 1)
      await started.promise
      setState("count", 2)
      write.reject(new Error("write failed"))
      await expect(ready.checkpoint()).rejects.toThrow("Draft storage unavailable")
      await Bun.sleep(0)
      setState("count", 3)
      await Bun.sleep(0)
      expect(state.count).toBe(3)
      expect(setItem).toHaveBeenCalledTimes(1)
      dispose()
    })
  })

  test("synchronous web storage hydrates and flushes immediately", () => {
    storage.setItem("opencode.global.dat:gate.sync", JSON.stringify({ theme: "dark" }))
    const encode = mock(async () => ({}))
    const decode = mock(async () => ({ theme: "invalid", count: -1 }))
    createRoot((dispose) => {
      const [state, setState, init, ready] = persisted(
        Persist.global("gate.sync"),
        createStore({ theme: "light", count: 0 }),
        { encode, decode },
      )
      expect(ready()).toBe(true)
      expect(typeof init).toBe("string")
      expect(state).toEqual({ theme: "dark", count: 0 })

      setState("count", 3)
      expect(JSON.parse(storage.getItem("opencode.global.dat:gate.sync")!)).toEqual({ theme: "dark", count: 3 })
      expect(encode).toHaveBeenCalledTimes(0)
      expect(decode).toHaveBeenCalledTimes(0)
      dispose()
    })
  })
})
