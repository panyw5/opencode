import { createRoot, createSignal, getOwner, onCleanup, runWithOwner, type Owner } from "solid-js"
import { createStore, reconcile, type SetStoreFunction, type Store } from "solid-js/store"
import { Persist, persisted } from "@/utils/persist"
import type { VcsInfo } from "@opencode-ai/sdk/v2/client"
import type { PathContext } from "@opencode-ai/core/util/path"
import {
  DIR_IDLE_TTL_MS,
  MAX_DIR_STORES,
  type ChildOptions,
  type DirState,
  type IconCache,
  type MetaCache,
  type ProjectMeta,
  type State,
  type VcsCache,
} from "./types"
import { canDisposeDirectory, pickDirectoriesToEvict } from "./eviction"

export function createChildStoreManager(input: {
  owner: Owner
  isBooting: (directory: string) => boolean
  isLoadingSessions: (directory: string) => boolean
  onBootstrap: (directory: string) => void
  onDispose: (directory: string) => void
  translate: (key: string, vars?: Record<string, string | number>) => string
  pathContext?: (directory: string) => PathContext
}) {
  const pathDebug = (event: string, details: { identity: string; directory: string }) => {
    if (!import.meta.env?.DEV) return
    console.debug(`[path-identity] ${event}`, details)
  }
  const seed = (input: {
    directory: string
    meta: ProjectMeta | undefined
    icon: string | undefined
    vcs: VcsInfo | undefined
  }) => ({
    project: "",
    projectMeta: input.meta,
    icon: input.icon,
    provider: { all: [], connected: [], default: {} },
    config: {},
    path: { state: "", config: "", worktree: "", directory: input.directory, home: "" },
    status: "loading" as const,
    sessions: "idle" as const,
    session_error: undefined as string | undefined,
    agent: [],
    command: [],
    session: [],
    sessionTotal: 0,
    session_status: {},
    session_diff: {},
    todo: {},
    permission: {},
    question: {},
    mcp: {},
    lsp: [],
    vcs: input.vcs,
    limit: 5,
    message: {},
    session_history: {},
    part: {},
  })

  const children: Record<string, [Store<State>, SetStoreFunction<State>]> = {}
  const vcsCache = new Map<string, VcsCache>()
  const metaCache = new Map<string, MetaCache>()
  const iconCache = new Map<string, IconCache>()
  const lifecycle = new Map<string, DirState>()
  const pins = new Map<string, number>()
  const ownerPins = new WeakMap<object, Set<string>>()
  const disposers = new Map<string, () => void>()
  const resets = new Map<string, () => void>()

  const mark = (directory: string) => {
    if (!directory) return
    lifecycle.set(directory, { lastAccessAt: Date.now() })
    runEviction(directory)
  }

  const pin = (directory: string) => {
    if (!directory) return
    pins.set(directory, (pins.get(directory) ?? 0) + 1)
    mark(directory)
  }

  const unpin = (directory: string) => {
    if (!directory) return
    const next = (pins.get(directory) ?? 0) - 1
    if (next > 0) {
      pins.set(directory, next)
      return
    }
    pins.delete(directory)
    runEviction()
  }

  const pinned = (directory: string) => (pins.get(directory) ?? 0) > 0

  const pinForOwner = (directory: string) => {
    const current = getOwner()
    if (!current) return
    if (current === input.owner) return
    const key = current as object
    const set = ownerPins.get(key)
    if (set?.has(directory)) return
    if (set) set.add(directory)
    if (!set) ownerPins.set(key, new Set([directory]))
    pin(directory)
    onCleanup(() => {
      const set = ownerPins.get(key)
      if (set) {
        set.delete(directory)
        if (set.size === 0) ownerPins.delete(key)
      }
      unpin(directory)
    })
  }

  function disposeDirectory(directory: string) {
    if (
      !canDisposeDirectory({
        directory,
        hasStore: !!children[directory],
        pinned: pinned(directory),
        booting: input.isBooting(directory),
        loadingSessions: input.isLoadingSessions(directory),
      })
    ) {
      return false
    }

    vcsCache.delete(directory)
    metaCache.delete(directory)
    iconCache.delete(directory)
    lifecycle.delete(directory)
    const dispose = disposers.get(directory)
    if (dispose) {
      dispose()
      disposers.delete(directory)
    }
    resets.delete(directory)
    const logicalDirectory = children[directory]?.[0].path?.directory ?? directory
    delete children[directory]
    pathDebug("provider-disposed", {
      identity: directory,
      directory: logicalDirectory,
    })
    try {
      input.onDispose(directory)
    } catch (error) {
      console.warn(
        `[global-sync] directory dispose callback failed directory=${directory} err=${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return true
  }

  function runEviction(skip?: string) {
    const stores = Object.keys(children)
    if (stores.length === 0) return
    const list = pickDirectoriesToEvict({
      stores,
      state: lifecycle,
      pins: new Set(stores.filter(pinned)),
      max: MAX_DIR_STORES,
      ttl: DIR_IDLE_TTL_MS,
      now: Date.now(),
    }).filter((directory) => directory !== skip)
    if (list.length === 0) return
    for (const directory of list) {
      if (!disposeDirectory(directory)) continue
    }
  }

  function ensureChild(directory: string, logicalDirectory = directory) {
    if (!directory) console.error("No directory provided")
    if (!children[directory]) {
      pathDebug("provider-created", { identity: directory, directory: logicalDirectory })
      const vcs = runWithOwner(input.owner, () =>
        persisted(
          Persist.workspace(
            logicalDirectory,
            "vcs",
            ["vcs.v1"],
            input.pathContext?.(logicalDirectory) ?? { platform: "linux", kind: "local-filesystem" },
          ),
          createStore({ value: undefined as VcsInfo | undefined }),
        ),
      )
      if (!vcs) throw new Error(input.translate("error.childStore.persistedCacheCreateFailed"))
      const vcsStore = vcs[0]
      vcsCache.set(directory, { store: vcsStore, setStore: vcs[1], ready: vcs[3] })

      const meta = runWithOwner(input.owner, () =>
        persisted(
          Persist.workspace(
            logicalDirectory,
            "project",
            ["project.v1"],
            input.pathContext?.(logicalDirectory) ?? { platform: "linux", kind: "local-filesystem" },
          ),
          createStore({ value: undefined as ProjectMeta | undefined }),
        ),
      )
      if (!meta) throw new Error(input.translate("error.childStore.persistedProjectMetadataCreateFailed"))
      metaCache.set(directory, { store: meta[0], setStore: meta[1], ready: meta[3] })

      const icon = runWithOwner(input.owner, () =>
        persisted(
          Persist.workspace(
            logicalDirectory,
            "icon",
            ["icon.v1"],
            input.pathContext?.(logicalDirectory) ?? { platform: "linux", kind: "local-filesystem" },
          ),
          createStore({ value: undefined as string | undefined }),
        ),
      )
      if (!icon) throw new Error(input.translate("error.childStore.persistedProjectIconCreateFailed"))
      iconCache.set(directory, { store: icon[0], setStore: icon[1], ready: icon[3] })

      const init = () =>
        createRoot((dispose) => {
          const initialMeta = meta[0].value
          const initialIcon = icon[0].value
          const [rawStore, rawSetStore] = createStore<State>(
            seed({ directory: logicalDirectory, meta: initialMeta, icon: initialIcon, vcs: vcsStore.value }),
          )
          // Provider (~7MB) and config snapshots are immutable server payloads.
          // Keeping them in plain signals mirrors GlobalSync's fatStore and
          // prevents Solid's setStore/unwrap from deep-traversing ~100k objects
          // synchronously on every cold directory switch.
          const [provider, setProvider] = createSignal<State["provider"]>({ all: [], connected: [], default: {} })
          const [config, setConfig] = createSignal<State["config"]>({})
          resets.set(directory, () => {
            setProvider({ all: [], connected: [], default: {} })
            setConfig({})
          })
          const store = new Proxy(rawStore, {
            get(target, prop) {
              if (prop === "provider") return provider()
              if (prop === "config") return config()
              return Reflect.get(target, prop, target)
            },
          })
          const setStore = ((...args: unknown[]) => {
            if (args.length === 2 && (args[0] === "provider" || args[0] === "config")) {
              const next = args[1]
              if (args[0] === "provider") {
                if (typeof next === "function") {
                  setProvider((prev) => (next as (value: State["provider"]) => State["provider"])(prev))
                } else {
                  setProvider(() => next as State["provider"])
                }
                return
              }
              if (typeof next === "function") {
                setConfig((prev) => (next as (value: State["config"]) => State["config"])(prev))
              } else {
                setConfig(() => next as State["config"])
              }
              return
            }
            return (rawSetStore as (...input: unknown[]) => unknown)(...args)
          }) as SetStoreFunction<State>
          const child: [Store<State>, SetStoreFunction<State>] = [store, setStore]
          children[directory] = child
          disposers.set(directory, dispose)

          const onPersistedInit = (init: Promise<string | null> | string | null, run: () => void) => {
            if (!(init instanceof Promise)) return
            void init.then(() => {
              if (children[directory] !== child) return
              run()
            })
          }

          onPersistedInit(vcs[2], () => {
            const cached = vcsStore.value
            if (!cached?.branch) return
            // Only use cached VCS if bootstrap hasn't run yet (status is still "loading")
            if (child[0].status !== "loading") return
            child[1]("vcs", (value) => value ?? cached)
          })

          onPersistedInit(meta[2], () => {
            if (child[0].projectMeta !== initialMeta) return
            child[1]("projectMeta", meta[0].value)
          })

          onPersistedInit(icon[2], () => {
            if (child[0].icon !== initialIcon) return
            child[1]("icon", icon[0].value)
          })
        })

      runWithOwner(input.owner, init)
    }
    mark(directory)
    const childStore = children[directory]
    if (!childStore) throw new Error(input.translate("error.childStore.storeCreateFailed"))
    return childStore
  }

  function child(directory: string, options: ChildOptions = {}) {
    const childStore = ensureChild(directory, options.logicalDirectory)
    pinForOwner(directory)
    const shouldBootstrap = options.bootstrap ?? true
    if (shouldBootstrap && childStore[0].status === "loading") {
      input.onBootstrap(directory)
    }
    return childStore
  }

  function peek(directory: string, options: ChildOptions = {}) {
    const childStore = ensureChild(directory, options.logicalDirectory)
    const shouldBootstrap = options.bootstrap ?? true
    if (shouldBootstrap && childStore[0].status === "loading") {
      input.onBootstrap(directory)
    }
    return childStore
  }

  function projectMeta(directory: string, patch: ProjectMeta) {
    const [store, setStore] = ensureChild(directory)
    const cached = metaCache.get(directory)
    if (!cached) return
    const previous = store.projectMeta ?? {}
    const icon = patch.icon ? { ...(previous.icon ?? {}), ...patch.icon } : previous.icon
    const commands = patch.commands ? { ...(previous.commands ?? {}), ...patch.commands } : previous.commands
    const next = {
      ...previous,
      ...patch,
      icon,
      commands,
    }
    cached.setStore("value", next)
    setStore("projectMeta", next)
  }

  function projectIcon(directory: string, value: string | undefined) {
    const [store, setStore] = ensureChild(directory)
    const cached = iconCache.get(directory)
    if (!cached) return
    if (store.icon === value) return
    cached.setStore("value", value)
    setStore("icon", value)
  }

  function resetDirectory(directory: string) {
    const child = children[directory]
    if (!child) return
    const logicalDirectory = child[0].path?.directory || directory
    const vcs = vcsCache.get(directory)?.store.value
    const meta = metaCache.get(directory)?.store.value
    const icon = iconCache.get(directory)?.store.value
    // provider/config live in plain signals outside rawStore, so reconcile() cannot reset them.
    resets.get(directory)?.()
    // Preserve local persisted project metadata while wiping server-derived state.
    child[1](reconcile(seed({ directory: logicalDirectory, meta, icon, vcs })))
  }

  return {
    children,
    ensureChild,
    child,
    peek,
    projectMeta,
    projectIcon,
    mark,
    pin,
    unpin,
    pinned,
    disposeDirectory,
    resetDirectory,
    runEviction,
    vcsCache,
    metaCache,
    iconCache,
  }
}
