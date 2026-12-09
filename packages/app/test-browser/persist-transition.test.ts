import { beforeAll, describe, expect, mock, test } from "bun:test"
import { Suspense, createComponent, createMemo, createRoot, createSignal, startTransition } from "solid-js"
import { insert, render } from "solid-js/web"
import { createStore } from "solid-js/store"

type PersistedFn = typeof import("../src/utils/persist").persisted
type PersistNamespace = typeof import("../src/utils/persist").Persist
type PersistTestingApi = typeof import("../src/utils/persist").PersistTesting

let currentPlatform: Record<string, unknown> = { platform: "web" }
let persisted: PersistedFn
let Persist: PersistNamespace
let PersistTesting: PersistTestingApi

beforeAll(async () => {
  mock.module("@/context/platform", () => ({
    usePlatform: () => currentPlatform,
  }))
  const mod = await import("../src/utils/persist")
  persisted = mod.persisted
  Persist = mod.Persist
  PersistTesting = mod.PersistTesting
})

describe("persisted ready reactivity under router transitions", () => {
  test("async persisted ready signal does not suspend startTransition inside Suspense", async () => {
    let resolveGet!: (value: string | null) => void
    const pendingGet = new Promise<string | null>((resolve) => {
      resolveGet = resolve
    })
    currentPlatform = {
      platform: "desktop",
      storage: () => ({
        getItem: () => pendingGet,
        setItem: async () => undefined,
        removeItem: async () => undefined,
      }),
    }

    let transitionSettled = false
    let readyAccessor!: () => boolean
    const disposers: Array<() => void> = []
    const cache = new Map<string, () => boolean>()
    const [route, setRoute] = createSignal("a")

    function Child() {
      const scoped = createMemo(() => {
        const key = route()
        if (key === "a") return () => true
        const existing = cache.get(key)
        if (existing) return existing
        const ready = createRoot((cleanup) => {
          disposers.push(cleanup)
          const [, , , isReady] = persisted({ key: `prompt-${key}` }, createStore({ text: "" }))
          return isReady
        })
        cache.set(key, ready)
        readyAccessor = ready
        return ready
      })
      const el = document.createElement("div")
      insert(el, () => (scoped()() ? "ready" : "pending"))
      return el
    }

    const host = document.createElement("div")
    document.body.appendChild(host)
    const dispose = render(
      () =>
        createComponent(Suspense, {
          fallback: "loading",
          get children() {
            return createComponent(Child, {})
          },
        }),
      host,
    )

    try {
      expect(host.textContent).toBe("ready")

      void startTransition(() => {
        setRoute("b")
      }).then(() => {
        transitionSettled = true
      })

      // Flush macrotask without resolving the pending IPC storage read:
      // transition must commit immediately instead of suspending on persisted().
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(transitionSettled).toBe(true)
      expect(route()).toBe("b")
      expect(readyAccessor()).toBe(false)
      expect(host.textContent).toBe("pending")

      resolveGet(JSON.stringify({ text: "restored" }))
      await pendingGet
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(readyAccessor()).toBe(true)
      expect(host.textContent).toBe("ready")
    } finally {
      dispose()
      for (const cleanup of disposers) cleanup()
      host.remove()
    }
  })

  test("desktop legacy migration caches default.dat key set and skips missing probes", async () => {
    PersistTesting.clearMigrationStoreKeys()
    const calls = { legacyKeys: 0, legacyGet: 0, workspaceGet: 0 }
    currentPlatform = {
      platform: "desktop",
      storage: (name = "default.dat") => {
        if (name === "default.dat") {
          return {
            getItem: async () => {
              calls.legacyGet += 1
              return null
            },
            setItem: async () => undefined,
            removeItem: async () => undefined,
            keys: async () => {
              calls.legacyKeys += 1
              return ["settings.v3"]
            },
          }
        }
        return {
          getItem: async () => {
            calls.workspaceGet += 1
            return null
          },
          setItem: async () => undefined,
          removeItem: async () => undefined,
          keys: async () => [],
        }
      },
    }

    const disposers: Array<() => void> = []
    try {
      const p1 = createRoot((cleanup) => {
        disposers.push(cleanup)
        return persisted(Persist.session("/repo", "ses_1", "prompt", ["/repo/prompt/ses_1.v2"]), createStore({ a: 1 }))
      })
      const p2 = createRoot((cleanup) => {
        disposers.push(cleanup)
        return persisted(Persist.session("/repo", "ses_2", "prompt", ["/repo/prompt/ses_2.v2"]), createStore({ a: 1 }))
      })
      await Promise.all([p1[3].promise, p2[3].promise])
      expect(calls.workspaceGet).toBe(2)
      expect(calls.legacyKeys).toBe(1)
      expect(calls.legacyGet).toBe(0)
    } finally {
      for (const cleanup of disposers) cleanup()
      PersistTesting.clearMigrationStoreKeys()
    }
  })

  test("child store updates provider and config via signals without deep-traversing payloads", async () => {
    const { createChildStoreManager } = await import("../src/context/global-sync/child-store")
    const { getOwner } = await import("solid-js")
    currentPlatform = { platform: "web" }

    let dispose!: () => void
    createRoot((cleanup) => {
      dispose = cleanup
      const owner = getOwner()!
      const manager = createChildStoreManager({
        owner,
        isBooting: () => false,
        isLoadingSessions: () => false,
        onBootstrap: () => undefined,
        onDispose: () => undefined,
        translate: (key) => key,
      })
      const [store, setStore] = manager.child("/repo", { bootstrap: false })
      const count = createMemo(() => store.provider.all.length)
      const theme = createMemo(() => (store.config as { theme?: string }).theme)
      expect(count()).toBe(0)
      expect(theme()).toBeUndefined()

      let deepReads = 0
      const payload = {
        all: [
          new Proxy(
            { id: "p1", name: "Provider 1", models: {} },
            {
              get(target, prop, receiver) {
                deepReads += 1
                return Reflect.get(target, prop, receiver)
              },
            },
          ),
        ],
        connected: ["p1"],
        default: {},
      }
      setStore("provider", payload as never)
      setStore("config", { theme: "dark" } as never)

      // Solid's createStore unwrap would traverse every nested key in payload.all;
      // the signal facade must not touch nested properties during setStore.
      expect(deepReads).toBe(0)
      expect(count()).toBe(1)
      expect(theme()).toBe("dark")
    })
    dispose()
  })

  test("pre-hydrate array writes survive hydrate reconciling that array in place", async () => {
    let resolveGet!: (value: string | null) => void
    const pendingGet = new Promise<string | null>((resolve) => (resolveGet = resolve))
    currentPlatform = {
      platform: "desktop",
      storage: () => ({ getItem: () => pendingGet, setItem: async () => undefined, removeItem: async () => undefined }),
    }
    await createRoot(async (dispose) => {
      const [state, setState, init] = persisted(
        Persist.global("transition.replay-array"),
        createStore({ prompt: [{ content: "" }] }),
      )
      setState("prompt", [{ content: "typed early" }])
      resolveGet(JSON.stringify({ prompt: [{ content: "saved draft" }] }))
      await init
      expect(state.prompt).toEqual([{ content: "typed early" }])
      dispose()
    })
  })

  test("pre-hydrate writes keep undefined keys so replay clears the disk value", async () => {
    let resolveGet!: (value: string | null) => void
    const pendingGet = new Promise<string | null>((resolve) => (resolveGet = resolve))
    currentPlatform = {
      platform: "desktop",
      storage: () => ({ getItem: () => pendingGet, setItem: async () => undefined, removeItem: async () => undefined }),
    }
    await createRoot(async (dispose) => {
      const [state, setState, init] = persisted(
        Persist.global("transition.replay-undefined"),
        createStore({ tabs: { all: [] as string[], active: undefined as string | undefined } }),
      )
      setState("tabs", { all: ["a"], active: undefined })
      resolveGet(JSON.stringify({ tabs: { all: ["old"], active: "old" } }))
      await init
      expect(state.tabs.all).toEqual(["a"])
      expect(state.tabs.active).toBeUndefined()
      dispose()
    })
  })
})
