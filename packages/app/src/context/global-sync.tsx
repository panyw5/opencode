import type {
  Config,
  OpencodeClient,
  Path,
  Project,
  ProviderAuthResponse,
  ProviderListResponse,
} from "@opencode-ai/sdk/v2/client"
import { showToast } from "@opencode-ai/ui/toast"
import { getFilename } from "@opencode-ai/core/util/path"
import { getOwner, createEffect, createMemo, createSignal, onCleanup, on, type ParentProps, untrack } from "solid-js"
import { createStore, produce, reconcile, type SetStoreFunction } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { Persist, persisted } from "@/utils/persist"
import type { InitError } from "../pages/error"
import { GlobalSyncProvider as GlobalSyncContextProvider, useGlobalSync } from "./global-sync-context"
import { useGlobalSDK } from "./global-sdk"
import { pendingSessionSubmissions } from "@/components/prompt-input/pending-session"
import { bootstrapDirectory, bootstrapGlobal, isMissingDirectoryError } from "./global-sync/bootstrap"
import { invalidateProjectConfig, loadProjectConfig } from "./project-config-request"
import { createChildStoreManager } from "./global-sync/child-store"
import { createDirectoryGuard, deleteIfCurrent } from "./global-sync/directory-guard"
import {
  acpConfigFingerprint,
  invalidateChannelOptions,
  syncChannelOptionsConfig,
} from "./channel-options-cache"
import { applyDirectoryEvent, applyGlobalEvent, cleanupDroppedSessionCaches } from "./global-sync/event-reducer"
import {
  applyInteractionEvent,
  createInteractionSync,
  finishInteraction,
  type InteractionKind,
} from "./global-sync/interactions"
import { createRefreshQueue } from "./global-sync/queue"
import { clearSessionPrefetch, clearSessionPrefetchDirectory, markSessionCold } from "./global-sync/session-prefetch"
import { canCoolSessionCache, coolSessionCaches } from "./global-sync/session-cache"
import { createSessionCacheProtection } from "./global-sync/session-cache-protection"
import { loadRootSessions } from "./global-sync/session-load"
import { createSessionListRequests } from "./global-sync/session-list-snapshot"
import { sessionDataMutation } from "./global-sync/session-data-event"
import { createSessionService } from "./global-sync/session-service"
import type { SessionChildStore } from "./global-sync/session-service-types"
import {
  sessionsToReconcileOnStreamConnect,
  sessionToReconcileOnStatusEvent,
  shouldRefreshSessionStatusOnVisibility,
  type SessionStatusRefreshReason,
} from "./global-sync/session-status-refresh"
import type { ProjectMeta } from "./global-sync/types"
import { normalizeProviderList, sanitizeProject, stripProvider } from "./global-sync/utils"
import { formatServerError, permissionNotice } from "@/utils/server-errors"
import { useServer } from "./server"
import { usePlatform } from "./platform"
import {
  domainFromDirectory,
  extraAgentByIntegration,
  isExtraAgentIntegration,
  mainDomain,
  type DomainId,
} from "@/pages/layout/extra-agents"
import { workspaceKey, workspacePathContext } from "@/pages/layout/helpers"

export type GlobalStore = {
  ready: boolean
  error?: InitError
  path: Path
  rootByDomain: Partial<Record<DomainId, Omit<GlobalStore, "projectByDomain" | "project" | "rootByDomain">>>
  projectByDomain: Partial<Record<DomainId, Project[]>>
  project: Project[]
  provider: ProviderListResponse
  provider_auth: ProviderAuthResponse
  config: Config
  reload: undefined | "pending" | "complete"
}

type FatKey = "provider" | "provider_auth" | "config"
type RootKey = "ready" | "error" | "path" | "reload" | FatKey
type LightRoot = Omit<GlobalStore, "projectByDomain" | "project" | "rootByDomain" | FatKey>
type GlobalLightStore = Omit<GlobalStore, FatKey | "rootByDomain"> & {
  rootByDomain: Partial<Record<DomainId, LightRoot>>
}

function createGlobalSync() {
  const globalSDK = useGlobalSDK()
  const language = useLanguage()
  const server = useServer()
  const platform = usePlatform()
  const pathContext = (directory: string) =>
    workspacePathContext({ os: platform.os, isLocal: !!server.isLocal(), directory })
  const storeKey = (directory: string) => workspaceKey(directory, pathContext(directory))
  const cacheProtection = createSessionCacheProtection(
    (directory) => `${domainFromDirectory(directory)}\n${storeKey(directory)}`,
  )
  const owner = getOwner()
  if (!owner) throw new Error("GlobalSync must be created within owner")
  const [version, setVersion] = createSignal(0)
  const pathDebug = (event: string, details: Record<string, string>) => {
    if (!import.meta.env?.DEV) return
    console.debug(`[path-identity] ${event}`, details)
  }

  const sdkCache = new Map<string, OpencodeClient>()
  const booting = new Map<string, Promise<void>>()
  // Completed directory bootstraps; SyncProvider remounts within WARM_REUSE_MS reuse them.
  const bootstrappedAt = new Map<string, number>()
  const WARM_REUSE_MS = 120_000
  const sessionLoads = new Map<string, Promise<void>>()
  const sessionListRequests = createSessionListRequests()
  const revocationRechecks = new Set<string>()
  const sessionLoaded = new Set<string>()
  const providerRefreshes = new Map<DomainId, Promise<ProviderListResponse>>()
  const revs = new Map<string, number>()
  const queues = new Map<DomainId, ReturnType<typeof createRefreshQueue>>()
  const bootedAt = new Map<DomainId, number>()
  const bootingRoot = new Map<DomainId, boolean>()
  // Directories that no longer exist on disk (deleted worktrees, removed projects).
  // In-memory only: the server answers these with 404 DirectoryNotFound, and a
  // remounted cloud drive should work again on the next app launch.
  const unavailableDirectories = new Set<string>()
  // Availability is per server: an SSH project path is "not found" on this
  // computer, so a verdict from one server must not block another.
  createEffect(
    on(
      () => server.key,
      (next, previous) => {
        if (unavailableDirectories.size === 0) return
        console.debug(
          `[global-sync] server changed from=${previous ?? "none"} to=${next} clearing-unavailable=${[...unavailableDirectories].join("|")}`,
        )
        unavailableDirectories.clear()
      },
      { defer: true },
    ),
  )

  const currentDomain = () => server.domain
  let clearSessionControllers = (_directory: string) => {}
  const rev = (directory: string) => revs.get(directory) ?? 0
  const bump = (directory: string, why: string) => {
    const next = rev(directory) + 1
    revs.set(directory, next)
    return next
  }
  const EMPTY_PATH = { state: "", config: "", worktree: "", directory: "", home: "" }
  const blankRoot = () => ({
    ready: false,
    error: undefined as InitError | undefined,
    path: { ...EMPTY_PATH },
    reload: undefined as undefined | "pending" | "complete",
  })
  // Provider/auth/config snapshots are large immutable server payloads (the
  // provider list alone is ~7MB). Keeping them in createStore made every write
  // deep-traverse the whole tree, so they live in plain per-domain signals and
  // are exposed through the `data` facade below.
  const fatStore = new Map<
    DomainId,
    {
      provider: ReturnType<typeof createSignal<ProviderListResponse>>
      provider_auth: ReturnType<typeof createSignal<ProviderAuthResponse>>
      config: ReturnType<typeof createSignal<Config>>
    }
  >()
  const fatFor = (domain: DomainId) => {
    let entry = fatStore.get(domain)
    if (!entry) {
      entry = {
        provider: createSignal({ all: [], connected: [], default: {} } as ProviderListResponse),
        provider_auth: createSignal({} as ProviderAuthResponse),
        config: createSignal({} as Config),
      }
      fatStore.set(domain, entry)
    }
    return entry
  }
  const rootBucket = (domain = currentDomain()) => globalStore.rootByDomain[domain] ?? blankRoot()
  const projectBucket = (domain = currentDomain()) => globalStore.projectByDomain[domain] ?? []
  const runtime = (domain = currentDomain()) => globalSDK.forDomain(domain)

  const [projectCache, setProjectCache, projectInit] = persisted(
    {
      ...Persist.global("globalSync.project", ["globalSync.project.v1"]),
      migrate(value) {
        if (!value || typeof value !== "object" || Array.isArray(value))
          return { domains: { [mainDomain]: [] as Project[] } }
        if ("domains" in value) return value
        const list = Array.isArray((value as { value?: unknown }).value)
          ? ((value as { value: Project[] }).value ?? [])
          : []
        return { domains: { [mainDomain]: list } }
      },
    },
    createStore({ domains: { [mainDomain]: [] as Project[] } as Partial<Record<DomainId, Project[]>> }),
  )

  const [globalStore, setGlobalStore] = createStore<GlobalLightStore>({
    ...blankRoot(),
    rootByDomain: {},
    projectByDomain: projectCache.domains,
    project: projectCache.domains[mainDomain] ?? [],
  })
  const [loaded, setLoaded] = createStore({ dir: {} as Record<string, string | undefined> })
  const interactionSync = createInteractionSync()

  let active = true
  let projectWritten = false
  let prevServer = server.current?.integration
  let prevSDKVersion = globalSDK.version
  // A directory is only "isolated" (skip bootstrap/load/event application) when its
  // domain has no registered server to talk to. Visible-domain no longer gates hidden
  // domains; each domain runs in parallel so long as it has an active server.
  const isolated = (directory: string) => !server.currentFor(domainFromDirectory(directory))

  onCleanup(() => {
    active = false
  })

  createEffect(
    on(
      currentDomain,
      (domain) => {
        const root = rootBucket(domain)
        setGlobalStore("ready", root.ready)
        setGlobalStore("error", root.error)
        setGlobalStore("path", reconcile(root.path))
        setGlobalStore("reload", root.reload)
        setGlobalStore("project", reconcile(projectBucket(domain)))
      },
      { defer: false },
    ),
  )

  const cacheProjects = (domain = currentDomain()) => {
    setProjectCache(
      "domains",
      domain,
      untrack(() => projectBucket(domain).map(sanitizeProject)),
    )
  }

  const setProjectsFor = (domain: DomainId, next: Project[] | ((draft: Project[]) => void)) => {
    projectWritten = true
    if (typeof next === "function") {
      const mutate = next
      setGlobalStore(
        "projectByDomain",
        domain,
        produce<Project[] | undefined>((draft) => {
          if (!draft) return
          mutate(draft)
        }),
      )
      if (domain === currentDomain()) setGlobalStore("project", produce(mutate))
      cacheProjects(domain)
      return
    }
    setGlobalStore("projectByDomain", domain, next)
    if (domain === currentDomain()) setGlobalStore("project", next)
    cacheProjects(domain)
  }

  const setProjects = (next: Project[] | ((draft: Project[]) => void)) => setProjectsFor(currentDomain(), next)

  const setRoot = (domain: DomainId, key: RootKey, value: unknown) => {
    if (key === "provider" || key === "provider_auth" || key === "config") {
      ;(fatFor(domain)[key][1] as (next: unknown) => unknown)(value)
      // Ensure the light bucket exists so the domain shows up in rootByDomain.
      if (!globalStore.rootByDomain[domain]) setGlobalStore("rootByDomain", domain, {})
      return
    }
    if (!globalStore.rootByDomain[domain]) setGlobalStore("rootByDomain", domain, { ...blankRoot() })
    ;(setGlobalStore as (...args: unknown[]) => unknown)(
      "rootByDomain",
      domain,
      key,
      value !== null && typeof value === "object" ? reconcile(value) : value,
    )
    if (domain !== currentDomain())
      return // Reconcile object values so keys removed upstream (e.g. a config field the server
      // deleted) are dropped too — a plain set shallow-merges and keeps stale keys forever.
    ;(setGlobalStore as (...args: unknown[]) => unknown)(
      key,
      value !== null && typeof value === "object" ? reconcile(value) : value,
    )
  }

  const updateGlobalConfig = (domain: DomainId, config: Config) => {
    setRoot(domain, "config", config)
    syncChannelOptionsConfig(runtime(domain).url, undefined, acpConfigFingerprint(config))
  }

  const configAffectsProviders = (config: Config) =>
    "provider" in config || "disabled_providers" in config || "enabled_providers" in config

  // Mirrors the server-side Provider stateKey (provider/disabled_providers/
  // enabled_providers/auth) plus model/small_model which feed the response's
  // default selection. Auth changes arrive via their own events, not config.
  const providerRefreshKey = (config?: Config) =>
    JSON.stringify({
      provider: config?.provider ?? {},
      disabled_providers: [...(config?.disabled_providers ?? [])].sort(),
      enabled_providers: config?.enabled_providers ? [...config.enabled_providers].sort() : undefined,
      model: config?.model,
      small_model: config?.small_model,
    })

  const bootStoreFor = (domain: DomainId) =>
    ((...input: unknown[]) => {
      if (input[0] === "project" && Array.isArray(input[1])) {
        setProjectsFor(domain, input[1] as Project[])
        return input[1]
      }
      if (
        typeof input[0] === "string" &&
        ["ready", "error", "path", "provider", "provider_auth", "config", "reload"].includes(input[0])
      ) {
        setRoot(domain, input[0] as RootKey, input[1])
        return input[1]
      }
      return (setGlobalStore as (...args: unknown[]) => unknown)(...input)
    }) as SetStoreFunction<GlobalStore>

  const set = ((...input: unknown[]) => {
    if (input[0] === "project" && (Array.isArray(input[1]) || typeof input[1] === "function")) {
      setProjects(input[1] as Project[] | ((draft: Project[]) => void))
      return input[1]
    }
    // Bucket-level writes (e.g. config.tsx's setMainProviders) embed provider /
    // auth / config — route those to the per-domain signals and merge only the
    // light fields into the store.
    if (input[0] === "rootByDomain" && typeof input[1] === "string" && input[2] && typeof input[2] === "object") {
      const domain = input[1] as DomainId
      const { provider, provider_auth, config, ...light } = input[2] as Record<string, unknown>
      if (provider !== undefined) setRoot(domain, "provider", provider)
      if (provider_auth !== undefined) setRoot(domain, "provider_auth", provider_auth)
      if (config !== undefined) setRoot(domain, "config", config)
      if (Object.keys(light).length) setGlobalStore("rootByDomain", domain, light)
      return input[2]
    }
    if (
      typeof input[0] === "string" &&
      ["ready", "error", "path", "provider", "provider_auth", "config", "reload"].includes(input[0])
    ) {
      setRoot(currentDomain(), input[0] as RootKey, input[1])
      return input[1]
    }
    return (setGlobalStore as (...args: unknown[]) => unknown)(...input)
  }) as SetStoreFunction<GlobalStore>

  if (projectInit instanceof Promise) {
    void projectInit.then(() => {
      if (!active) return
      if (projectWritten) return
      const cached = projectCache.domains[currentDomain()] ?? []
      if (cached.length === 0) return
      setGlobalStore("projectByDomain", currentDomain(), cached)
      setGlobalStore("project", cached)
    })
  }

  const paused = () => untrack(() => globalStore.reload) !== undefined
  const queueFor = (domain = currentDomain()) => {
    const existing = queues.get(domain)
    if (existing) return existing
    const queue = createRefreshQueue({
      paused,
      bootstrap: () => bootstrap(domain),
      bootstrapInstance,
      key: storeKey,
    })
    queues.set(domain, queue)
    return queue
  }

  type ChildManager = ReturnType<typeof createChildStoreManager>
  const managers = new Map<DomainId, ChildManager>()
  const managerFor = (domain: DomainId): ChildManager => {
    const cached = managers.get(domain)
    if (cached) return cached
    const manager = createChildStoreManager({
      owner,
      isBooting: (directory) => booting.has(directory),
      isLoadingSessions: (directory) => sessionLoads.has(directory),
      onBootstrap: (directory) => {
        if (unavailableDirectories.has(directory)) {
          console.debug(`[global-sync] bootstrap skipped directory=${directory} reason=directory-unavailable`)
          return
        }
        void bootstrapInstance(directory).catch((err) => {
          if (isMissingDirectoryError(err)) {
            console.warn(`[global-sync] directory unavailable, marking unavailable directory=${directory}`)
            unavailableDirectories.add(directory)
            return
          }
          console.error(
            `[global-sync] bootstrap trigger failed directory=${directory} err=${err instanceof Error ? err.message : String(err)}`,
          )
        })
      },
      onDispose: (directory) => {
        bump(directory, "dispose")
        bootstrappedAt.delete(directory)
        interactionSync.cancel(directory)
        sessionListRequests.clear(directory, "directory-dispose")
        sessionLoads.delete(directory)
        queueFor(domain).clear(directory)
        sessionLoaded.delete(directory)
        clearSessionControllers(directory)
        sdkCache.delete(directory)
        clearSessionPrefetchDirectory(directory)
        setLoaded(
          "dir",
          produce((draft) => {
            delete draft[directory]
          }),
        )
        revs.delete(directory)
        console.debug(`[global-sync] child store evicted directory=${directory} domain=${domain}`)
      },
      translate: language.t,
      pathContext,
    })
    managers.set(domain, manager)
    return manager
  }
  // Child stores are keyed by one canonical directory representation. SDK wire
  // formatting is deliberately separate, so Windows slash variants share state.
  const managerOf = (directory: string): ChildManager => managerFor(domainFromDirectory(directory))
  const forEachDirectory = (visit: (directory: string, manager: ChildManager) => void) => {
    for (const manager of managers.values()) {
      for (const directory of Object.keys(manager.children)) {
        visit(directory, manager)
      }
    }
  }
  const directoriesInDomain = (domain: DomainId) => {
    const manager = managers.get(domain)
    if (!manager) return [] as string[]
    return Object.keys(manager.children)
  }

  // Event streams may use a realpath/normalized directory while child stores are
  // keyed by the route/worktree string. Resolve by exact key first, then workspaceKey
  // and the store's path.directory so external writers (e.g. scheduled tasks) still
  // update the open session UI.
  const resolveChild = (directory: string) => {
    const domain = domainFromDirectory(directory)
    const manager = managers.get(domain)
    if (!manager) return
    const key = storeKey(directory)
    if (!key) return
    const exact = manager.children[key]
    if (exact) return { key, child: exact, manager, domain }

    for (const [childKey, child] of Object.entries(manager.children)) {
      const path = child[0].path.directory
      if (storeKey(childKey) === key || (path && storeKey(path) === key)) {
        return { key: childKey, child, manager, domain }
      }
    }
  }
  const children = {
    child: (directory: string, options?: Parameters<ChildManager["child"]>[1]) =>
      managerOf(directory).child(storeKey(directory), { ...options, logicalDirectory: directory }),
    peek: (directory: string, options?: Parameters<ChildManager["peek"]>[1]) =>
      managerOf(directory).peek(storeKey(directory), { ...options, logicalDirectory: directory }),
    ensureChild: (directory: string) => managerOf(directory).ensureChild(storeKey(directory), directory),
    pin: (directory: string) => managerOf(directory).pin(storeKey(directory)),
    unpin: (directory: string) => managerOf(directory).unpin(storeKey(directory)),
    mark: (directory: string) => managerOf(directory).mark(storeKey(directory)),
    disposeDirectory: (directory: string) => managerOf(directory).disposeDirectory(storeKey(directory)),
    resetDirectory: (directory: string) => managerOf(directory).resetDirectory(storeKey(directory)),
    projectMeta: (directory: string, patch: ProjectMeta) =>
      managerOf(directory).projectMeta(storeKey(directory), patch),
    projectIcon: (directory: string, value: string | undefined) =>
      managerOf(directory).projectIcon(storeKey(directory), value),
    lookup: (directory: string) => managerOf(directory).children[storeKey(directory)],
    vcsCache: {
      get: (directory: string) => managerOf(directory).vcsCache.get(storeKey(directory)),
    },
  }

  /** Resolve a keyed directory back to the case-preserving path owned by its store. */
  const logicalDirectory = (directory: string) => {
    const key = storeKey(directory)
    const stored = managerOf(directory).children[key]?.[0].path.directory
    if (stored && storeKey(stored) === key) return stored
    return directory
  }

  const sdkFor = (directory: string) => {
    const key = storeKey(directory)
    const logical = logicalDirectory(directory)
    const cached = sdkCache.get(key)
    if (cached) {
      pathDebug("sync-cache-hit", { rawPath: directory, logicalPath: logical, identity: key })
      return cached
    }
    pathDebug("sync-cache-miss", { rawPath: directory, logicalPath: logical, identity: key })
    const sdk = runtime(domainFromDirectory(logical)).createClient({
      directory: logical,
      throwOnError: true,
    })
    sdkCache.set(key, sdk)
    return sdk
  }

  const sessionService = createSessionService({
    key: storeKey,
    isolated,
    provisional: (directory, id) => untrack(() => {
      const url = server.currentFor(domainFromDirectory(directory))?.http.url
      return !!url && pendingSessionSubmissions.creating(url, directory, id)
    }),
    sdk: sdkFor,
    child: (directory) => children.peek(directory, { bootstrap: false }) as SessionChildStore,
    current: (directory, child, revision) =>
      rev(directory) === revision && managerOf(directory).children[storeKey(directory)] === child,
    revision: rev,
    pin: children.pin,
    unpin: children.unpin,
  })
  clearSessionControllers = sessionService.clearDirectory

  const reconcileSessionMessages = async (
    directory: string,
    sessionIDs: string[],
    reason: string,
    options?: { authoritative?: boolean },
  ) => {
    if (sessionIDs.length === 0) return
    console.info(
      `[global-sync] session message reconcile start directory=${directory} reason=${reason} authoritative=${String(!!options?.authoritative)} sessions=${sessionIDs.join(",")}`,
    )
    const results = await Promise.allSettled(
      sessionIDs.map(async (sessionID) => {
        const result = await sessionService.api.messages.load({
          directory,
          sessionID,
          limit: 80,
          mode: options?.authoritative ? "replace" : "prepend",
          authoritative: options?.authoritative,
        })
        console.info(
          `[global-sync] session message reconcile session directory=${directory} reason=${reason} authoritative=${String(!!options?.authoritative)} session=${sessionID} committed=${String(result.committed)} count=${String(result.count)}`,
        )
      }),
    )
    const failed = results.filter((result) => result.status === "rejected")
    if (failed.length > 0) {
      console.warn(
        `[global-sync] session message reconcile partial directory=${directory} reason=${reason} failed=${String(failed.length)} total=${String(results.length)}`,
      )
    }
    console.info(
      `[global-sync] session message reconcile done directory=${directory} reason=${reason} total=${String(results.length)}`,
    )
  }

  const reconcileOnStreamConnect = (directory: string) => {
    const child = children.lookup(storeKey(directory))
    if (!child) return
    const sessionIDs = sessionsToReconcileOnStreamConnect(child[0].session_status, child[0].message)
    void sessionService.api.status.refresh(directory, "server-connected")
    void reconcileSessionMessages(directory, sessionIDs, "event-stream-connected").catch((error) => {
      console.warn(
        `[global-sync] busy session reconcile failed directory=${directory} reason=event-stream-connected error=${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }

  async function refreshConfig(domain = currentDomain()): Promise<Config> {
    const refreshed = await runtime(domain).client.global.config.refresh()
    if (!refreshed.data) throw new Error(language.t("common.requestFailed"))
    const next = refreshed.data
    console.info(`[global-sync] config refresh domain=${domain} source=global`)
    updateGlobalConfig(domain, next)
    return next
  }

  // Subscribers notified whenever a global.config.updated event lands, regardless
  // of which domain emitted it (file watcher, CLI write, or app's own update API).
  const configUpdatedListeners = new Set<() => void>()
  const onConfigUpdated = (listener: () => void) => {
    configUpdatedListeners.add(listener)
    return () => {
      configUpdatedListeners.delete(listener)
    }
  }

  /** Re-pull command.list for every loaded directory store so newly written or
   * edited command files appear in the slash palette without a backend restart. */
  async function refreshCommands(reason: string) {
    const targets: Array<{ directory: string; manager: ChildManager }> = []
    forEachDirectory((directory, manager) => {
      if (isolated(directory)) return
      targets.push({ directory, manager })
    })
    const results = await Promise.allSettled(
      targets.map(async ({ directory, manager }) => {
        const next = await sdkFor(directory).command.list()
        const child = manager.children[directory]
        if (!child) return
        child[1]("command", next.data ?? [])
      }),
    )
    const failed = results.filter((result) => result.status === "rejected")
    if (failed.length > 0) {
      console.warn(
        `[global-sync] command refresh partial reason=${reason} failed=${String(failed.length)} total=${String(results.length)}`,
      )
    }
    console.info(`[global-sync] command refresh done reason=${reason} total=${String(results.length)}`)
  }

  /** Boundary-only: refresh status for every currently loaded directory store. */
  function refreshLoadedSessionStatuses(reason: SessionStatusRefreshReason) {
    forEachDirectory((directory) => {
      if (!loaded.dir[directory]) return
      void sessionService.api.status.refresh(directory, reason)
    })
  }

  const directoryGuard = createDirectoryGuard<ReturnType<ChildManager["ensureChild"]>>({
    rev,
    lookup: (key) => managerOf(key).children[key],
  })
  const guard = (
    directoryKey: string,
    child: ReturnType<ChildManager["ensureChild"]>,
    opts: { manager?: ChildManager; label?: string } = {},
  ) =>
    directoryGuard(directoryKey, child, {
      label: opts.label,
      lookup: opts.manager ? (key) => opts.manager!.children[key] : undefined,
    })

  const interactionBackend = (domain: DomainId) => {
    const connection = server.currentFor(domain)
    if (!connection) return
    const sdk = runtime(domain)
    if (sdk.url !== connection.http.url) return
    return `${sdk.url}\n${sdk.version}`
  }

  const refreshInteractions = async (directory: string, recover = false): Promise<void> => {
    const resolved = resolveChild(directory)
    if (!resolved) return Promise.resolve()
    const { key, child, manager, domain } = resolved
    const backend = interactionBackend(domain)
    if (!backend || unavailableDirectories.has(key)) return Promise.resolve()
    const logical = logicalDirectory(loaded.dir[key] ?? directory)
    const current = guard(key, child, { manager, label: "interactions" })
    const request = (fresh: boolean) => interactionSync.refresh(
      {
        directory: key,
        child,
        valid: () => current() && interactionBackend(domain) === backend,
        sdk: () => runtime(domain).createClient({ directory: logical, throwOnError: true }),
      },
      interactionSync.scope(key, backend),
      fresh,
    )
    if (!recover) return request(false)
    // The network can remain offline briefly after the OS has resumed.
    for (const delay of [0, 500, 2000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      if (!current() || interactionBackend(domain) !== backend) return
      try {
        return await request(delay === 0)
      } catch (error) {
        if (delay === 2000 || isMissingDirectoryError(error)) throw error
        console.warn(`[interaction-sync] recovery retry directory=${key} attemptDelay=${delay}`)
      }
    }
  }

  const interactions = {
    refresh: (directory: string, fresh = false) => untrack(() => refreshInteractions(directory, fresh)),
    pending: (directory: string) => resolveChild(directory)?.child[0],
    identity: (directory: string) => {
      const domain = domainFromDirectory(directory)
      const backend = interactionBackend(domain)
      if (backend) return JSON.stringify([domain, backend, resolveChild(directory)?.key ?? storeKey(directory)])
    },
    finish(directory: string, kind: InteractionKind, sessionID: string, requestID: string) {
      const domain = domainFromDirectory(directory)
      const backend = interactionBackend(domain)
      if (!backend) return
      const resolved = resolveChild(directory)
      const key = resolved?.key ?? storeKey(directory)
      if (!key) return
      finishInteraction(resolved?.child, interactionSync.scope(key, backend), kind, sessionID, requestID)
    },
    // Read the Solid store directly so effects observe both loads and evictions.
    loaded: () => Object.values(loaded.dir).filter((directory): directory is string => !!directory),
  }

  const interactionRecoveryKeys = new Set<string>()
  let interactionRecoveryTimer: ReturnType<typeof setTimeout> | undefined
  const recoverInteractions = (reason: string, domain?: DomainId) => {
    for (const key of [...Object.keys(loaded.dir), ...booting.keys()]) {
      if (domain === undefined || domainFromDirectory(key) === domain) interactionRecoveryKeys.add(key)
    }
    if (interactionRecoveryTimer !== undefined || !interactionRecoveryKeys.size) return
    interactionRecoveryTimer = setTimeout(() => {
      interactionRecoveryTimer = undefined
      const keys = [...interactionRecoveryKeys]
      interactionRecoveryKeys.clear()
      console.debug(`[interaction-sync] recovery reason=${reason} directories=${keys.length}`)
      for (const key of keys) {
        const directory = loaded.dir[key] ?? (booting.has(key) ? resolveChild(key)?.child[0].path.directory || key : undefined)
        if (!directory) continue
        void refreshInteractions(directory, true).catch((error) => {
          console.warn(
            `[interaction-sync] recovery failed directory=${key} error=${error instanceof Error ? error.message : String(error)}`,
          )
        })
      }
    }, 100)
  }
  const onNetworkRecovery = (reason: string) => {
    recoverInteractions(reason)
    globalSDK.checkStreams()
  }
  const offWake = platform.onSystemWake?.(() => onNetworkRecovery("wake"))
  const onOnline = () => onNetworkRecovery("online")
  const onFocus = () => recoverInteractions("focus")
  if (typeof window !== "undefined") window.addEventListener("focus", onFocus)
  if (typeof window !== "undefined") window.addEventListener("online", onOnline)
  onCleanup(() => {
    offWake?.()
    if (typeof window !== "undefined") window.removeEventListener("focus", onFocus)
    if (typeof window !== "undefined") window.removeEventListener("online", onOnline)
    if (interactionRecoveryTimer !== undefined) clearTimeout(interactionRecoveryTimer)
    interactionSync.dispose()
  })

  const protectedSessionIDs = (directory: string) => new Set(cacheProtection.sessions(directory))

  const sessionApi = {
    ...sessionService.api,
    retainMessages: cacheProtection.retain,
    protectedCaches: cacheProtection.sessions,
    cool(directory: string, sessionIDs: string[]) {
      const key = storeKey(directory)
      const child = children.lookup(key)
      if (!child) {
        console.debug(
          `[global-sync] session cache cool skip directory=${key} requested=${String(sessionIDs.length)} reason=missing-store`,
        )
        return []
      }
      const protectedIDs = protectedSessionIDs(directory)
      const cooling = sessionIDs.filter(
        (sessionID) => !protectedIDs.has(sessionID) && canCoolSessionCache(child[0], sessionID),
      )
      const kept = sessionIDs.filter((sessionID) => !cooling.includes(sessionID))
      console.debug(
        `[global-sync] session cache cool directory=${key} requested=${String(sessionIDs.length)} cooled=${String(cooling.length)} kept=${String(kept.length)} keptIDs=${kept.join(",") || "none"}`,
      )
      if (cooling.length === 0) return []
      clearSessionPrefetch(key, cooling)
      markSessionCold(key, cooling)
      sessionService.api.clear(key, cooling)
      child[1](
        produce((draft) => {
          coolSessionCaches(draft, cooling)
        }),
      )
      return cooling
    },
    status: {
      ...sessionService.api.status,
      refreshLoaded: refreshLoadedSessionStatuses,
    },
  }

  // Long background → foreground: event stream may have stalled; reconcile once.
  // Not a poll — only when hidden long enough (see SESSION_STATUS_VISIBILITY_REFRESH_MS).
  let sessionStatusHiddenAt: number | undefined
  if (typeof document !== "undefined") {
    if (document.visibilityState === "hidden") sessionStatusHiddenAt = Date.now()
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        sessionStatusHiddenAt = Date.now()
        return
      }
      recoverInteractions("visibility")
      const hiddenAt = sessionStatusHiddenAt
      sessionStatusHiddenAt = undefined
      if (hiddenAt === undefined) return
      if (!shouldRefreshSessionStatusOnVisibility(Date.now() - hiddenAt)) return
      refreshLoadedSessionStatuses("visibility")
    }
    document.addEventListener("visibilitychange", onVisibility)
    onCleanup(() => document.removeEventListener("visibilitychange", onVisibility))
  }

  async function loadSessions(directory: string, opts?: { silent?: boolean; force?: boolean }): Promise<void> {
    const logical = logicalDirectory(directory)
    const directoryKey = storeKey(directory)
    if (isolated(directory)) {
      return
    }
    const pending = sessionLoads.get(directoryKey)
    if (pending) {
      if (opts?.force) {
        return pending.then(() => loadSessions(logical, { ...opts, force: true }))
      }
      return pending
    }

    children.pin(directoryKey)
    const child = children.peek(logical, { bootstrap: false })
    const mark = rev(directoryKey)
    const raw = child[1] as (...args: unknown[]) => unknown
    const store = child[0]
    const setStore = ((...input: unknown[]) => {
      if (rev(directoryKey) !== mark || managerOf(logical).children[directoryKey] !== child) return input[0]
      return raw(...input)
    }) as (typeof child)[1]
    if (!opts?.force && sessionLoaded.has(directoryKey)) {
      setStore("sessions", "ready")
      setStore("session_error", undefined)
      children.unpin(directoryKey)
      return
    }
    if (opts?.force) sessionLoaded.delete(directoryKey)

    const startedAt = Date.now()
    const request = sessionListRequests.begin(directoryKey)
    const current = () =>
      sessionListRequests.current(directoryKey, request) &&
      rev(directoryKey) === mark &&
      managerOf(logical).children[directoryKey] === child
    console.debug(
      `[global-sync] load sessions start directory=${logical} identity=${directoryKey} force=${opts?.force ? 1 : 0} silent=${opts?.silent ? 1 : 0}`,
    )
    setStore("sessions", "loading")
    setStore("session_error", undefined)

    const resolveRemoteDirectory = platform.remoteMode && (logical === "~" || /^~[\\/]/.test(logical))
    const promise = loadRootSessions({
      directory: logical,
      resolveDirectory: resolveRemoteDirectory
        ? async (_directory, signal) => {
            console.debug("[global-sync] remote session directory resolution start")
            const result = await sdkFor(logical).path.get(undefined, { signal })
            if (!result.data?.directory) throw new Error("Host directory response is missing its directory")
            console.debug("[global-sync] remote session directory resolution completed")
            return result.data.directory
          }
        : undefined,
      list: (query, signal) => {
        console.debug(
          `[global-sync] loadSessions list query directory=${logical} queryDirectory=${query.directory} identity=${directoryKey} roots=${query.roots}`,
        )
        const sdk = sdkFor(logical)
        return sdk.session.list(query, { signal, cache: "no-store" })
      },
    })
      .then((x) => {
        if (!current()) {
          console.debug(`[session-list] discard directory=${logical} token=${request.token} reason=invalidated-request`)
          return
        }
        // Sidebar-only projects need not have run directory bootstrap. Use the
        // same host path for their visibility filter and their session query.
        if (resolveRemoteDirectory && store.path.directory !== x.directory) {
          console.debug("[global-sync] session list directory reconciled with host")
          setStore("path", "directory", x.directory)
        }
        const sessions = sessionListRequests.reconcile(directoryKey, request, x.data ?? [], store.session)
        const total = sessions.filter((session) => !session.parentID).length
        console.debug(
          `[session-list] commit directory=${logical} token=${request.token} fetched=${x.data?.length ?? 0} changes=${request.changes.size} roots=${total} rootIDs=${sessions
            .filter((session) => !session.parentID)
            .map((session) => session.id)
            .join(",")}`,
        )
        setStore("sessionTotal", total)
        // Keep the directory cache complete. Sidebar views own visible limits,
        // so clipping here would let whichever view loads first hide newer rows.
        setStore("session", reconcile(sessions, { key: "id" }))
        const stale = cleanupDroppedSessionCaches(store, setStore, sessions, undefined, protectedSessionIDs(logical))
        if (stale.length > 0) {
          clearSessionPrefetch(logical, stale)
          sessionService.api.clear(logical, stale)
        }
        sessionLoaded.add(directoryKey)
        setStore("sessions", "ready")
        setStore("session_error", undefined)
        const initial = !loaded.dir[directoryKey] && !booting.has(directoryKey)
        setLoaded("dir", directoryKey, logicalDirectory(logical))
        if (initial) void interactions.refresh(logical).catch(() => console.warn("[interaction-sync] initial list failed"))
        console.debug(
          `[global-sync] load sessions success directory=${logical} identity=${directoryKey} roots=${total} sessions=${sessions.length} elapsed=${Date.now() - startedAt}ms`,
        )
      })
      .catch((err) => {
        if (!current()) {
          console.debug(`[session-list] discard-error directory=${logical} token=${request.token}`)
          return
        }
        const message = err instanceof Error ? err.message : String(err)
        console.error(
          `[global-sync] failed to load sessions directory=${logical} identity=${directoryKey} elapsed=${Date.now() - startedAt}ms err=${message}`,
        )
        setStore("sessions", "idle")
        const note = permissionNotice(err, language.t, "session")
        setStore("session_error", note ?? formatServerError(err, language.t))
        if (opts?.silent || note) return
        const project = getFilename(logical)
        const agent = extraAgentByIntegration(server.current?.integration)
        const title = agent?.sessionListFailedTitleKey
          ? language.t(agent.sessionListFailedTitleKey)
          : language.t("toast.session.listFailed.title", { project })
        showToast({
          variant: "error",
          title,
          description: formatServerError(err, language.t),
        })
      })

    sessionLoads.set(directoryKey, promise)
    promise.finally(() => {
      console.debug(
        `[global-sync] load sessions done directory=${logical} identity=${directoryKey} elapsed=${Date.now() - startedAt}ms`,
      )
      if (sessionLoads.get(directoryKey) === promise) sessionLoads.delete(directoryKey)
      sessionListRequests.finish(directoryKey, request)
      children.unpin(directoryKey)
    })
    return promise
  }

  // Per-directory provider lists are refreshed in the background after a config write.
  // Each GET /provider can take seconds once config caches are invalidated, so an
  // unbounded fan-out occupies every browser connection to the sidecar and starves
  // unrelated requests (e.g. the new-session composer's GET /config). Keep it to a
  // small worker pool and coalesce overlapping refreshes into one trailing pass.
  const childProviderRefreshes = new Map<DomainId, { again: boolean }>()
  const CHILD_PROVIDER_REFRESH_CONCURRENCY = 2

  function refreshChildProviders(domain: DomainId) {
    const running = childProviderRefreshes.get(domain)
    if (running) {
      running.again = true
      console.info(`[config-perf] child provider refresh coalesced domain=${domain}`)
      return
    }
    const manager = managers.get(domain)
    if (!manager) return
    const state = { again: false }
    childProviderRefreshes.set(domain, state)
    const started = performance.now()
    const pending = Object.keys(manager.children).filter((directory) => !isolated(directory))
    const total = pending.length
    console.info(`[config-perf] child provider refresh start domain=${domain} directories=${String(total)}`)
    const worker = async () => {
      for (let directory = pending.shift(); directory !== undefined; directory = pending.shift()) {
        const child = manager.children[directory]
        if (!child) continue
        const ok = guard(directory, child, { manager, label: "refreshProviders" })
        const next = await sdkFor(directory)
          .provider.list()
          .catch((err: unknown) => {
            console.error(
              `[config-perf] child provider refresh failed directory=${directory} error=${err instanceof Error ? err.message : String(err)}`,
            )
            return undefined
          })
        if (!next || !ok()) continue
        child[1]("provider", normalizeProviderList(next.data!))
      }
    }
    void Promise.all(Array.from({ length: Math.min(CHILD_PROVIDER_REFRESH_CONCURRENCY, total) }, worker)).finally(
      () => {
        childProviderRefreshes.delete(domain)
        console.info(
          `[config-perf] child provider refresh done domain=${domain} directories=${String(total)} totalMs=${(performance.now() - started).toFixed(1)} again=${String(state.again)}`,
        )
        if (state.again) refreshChildProviders(domain)
      },
    )
  }

  async function refreshProviders(domain = currentDomain()) {
    const pending = providerRefreshes.get(domain)
    if (pending) return pending

    const promise = (async () => {
      const started = performance.now()
      const directory = rootBucket(domain).path.directory || globalStore.path.directory
      console.info(
        `[config-perf] provider refresh start domain=${domain} directory=${directory || "(none)"} t=${started.toFixed(1)}`,
      )
      const rt = runtime(domain)
      const client = directory ? rt.createClient({ directory }) : rt.client
      const result = await client.provider.list()
      const listedAt = performance.now()
      const data = normalizeProviderList(result.data!)
      setRoot(domain, "provider", data)
      console.info(
        `[config-perf] provider refresh listed all=${String(data.all.length)} connected=${String(data.connected.length)} listMs=${(listedAt - started).toFixed(1)} totalMs=${(performance.now() - started).toFixed(1)}`,
      )

      refreshChildProviders(domain)

      return data
    })()

    providerRefreshes.set(domain, promise)
    void promise.then(
      () => providerRefreshes.delete(domain),
      () => providerRefreshes.delete(domain),
    )
    return promise
  }

  async function bootstrapInstance(directory: string) {
    const logical = logicalDirectory(directory)
    const directoryKey = storeKey(directory)
    if (!directoryKey) return
    if (unavailableDirectories.has(directoryKey)) {
      throw new Error(`DirectoryNotFound: ${logical} is marked unavailable`)
    }
    if (isolated(directory)) {
      return
    }
    const pending = booting.get(directoryKey)
    if (pending) {
      return pending
    }

    children.pin(directoryKey)
    const promise = (async () => {
      const child = children.ensureChild(logical)
      const ok = guard(directoryKey, child, { manager: managerOf(logical), label: "bootstrap" })
      const raw = child[1] as (...args: unknown[]) => unknown
      const setStore = ((...input: unknown[]) => {
        if (!ok()) return input[0]
        return raw(...input)
      }) as (typeof child)[1]
      const cache = children.vcsCache.get(directoryKey)
      if (!cache) return
      const sdk = sdkFor(logical)
      pathDebug("bootstrap-start", { rawPath: directory, logicalPath: logical, identity: directoryKey })
      // Invalidation during the slow phase removes the marker. A late
      // completion must not start another warm reuse interval in that case.
      bootstrappedAt.set(directoryKey, 0)
      const complete = await bootstrapDirectory({
        directory: logical,
        global: {
          config: fatFor(currentDomain()).config[0](),
          project: projectBucket(domainFromDirectory(logical)),
          provider: fatFor(currentDomain()).provider[0](),
        },
        sdk,
        store: child[0],
        setStore,
        setProject: (projects) => setProjectsFor(domainFromDirectory(logical), projects),
        vcsCache: cache,
        translate: language.t,
        refreshSessionStatuses: () =>
          ok() ? sessionService.api.status.refresh(logical, "bootstrap", { strict: true }) : Promise.resolve(),
        refreshInteractions: () => (ok() ? interactions.refresh(logical) : Promise.resolve()),
        loadConfig: () => {
          const connection = runtime(domainFromDirectory(logical))
          return loadProjectConfig(
            { url: connection.url, version: connection.version, directory: directoryKey },
            () => sdk.config.get().then((x) => x.data),
            "bootstrap",
          )
        },
      })
      if (!ok()) return
      setLoaded("dir", directoryKey, logicalDirectory(logical))
      if (complete && bootstrappedAt.has(directoryKey)) bootstrappedAt.set(directoryKey, Date.now())
    })()

    booting.set(directoryKey, promise)
    promise.finally(() => {
      deleteIfCurrent(booting, directoryKey, promise)
      children.unpin(directoryKey)
    })
    return promise
  }

  const unsub = globalSDK.listenAll((e) => {
    const directory = e.name
    const event = e.details
    const emittingDomain = e.domain
    const dirDomain = directory === "global" ? emittingDomain : domainFromDirectory(directory)
    const recent = !!bootingRoot.get(dirDomain) || Date.now() - (bootedAt.get(dirDomain) ?? 0) < 1500

    if (directory === "global") {
      if (
        event.type === "global.config.updated" ||
        event.type === "server.connected" ||
        event.type === "global.disposed"
      ) {
        invalidateProjectConfig(runtime(emittingDomain).url, undefined, event.type)
        for (const dir of directoriesInDomain(emittingDomain)) bootstrappedAt.delete(dir)
      }
      if (event.type === "server.connected") {
        recoverInteractions("server.connected", emittingDomain)
        for (const loadedDirectory of directoriesInDomain(emittingDomain)) {
          sessionService.api.overview.clearDirectory(loadedDirectory)
          if (!loaded.dir[loadedDirectory]) continue
          reconcileOnStreamConnect(loadedDirectory)
        }
      }
      // Route to the emitting domain's bucket regardless of which domain is visible.
      // Hidden domains must continue to process their own global events.
      // Capture the previous config so we can skip the expensive provider
      // refresh when the update didn't touch provider-relevant fields.
      const prevProviderKey =
        event.type === "global.config.updated" ? providerRefreshKey(fatFor(emittingDomain).config[0]()) : undefined
      applyGlobalEvent({
        event,
        project: projectBucket(emittingDomain),
        refresh: () => {
          if (recent) return
          // Extra-agent server.connected should not trigger a full main-domain bootstrap.
          // Only the main domain's own events should refresh the main domain.
          if (emittingDomain !== mainDomain) {
            return
          }
          queueFor(emittingDomain).refresh()
        },
        setGlobalProject: (next) => setProjectsFor(emittingDomain, next),
        setGlobalConfig: (config) => updateGlobalConfig(emittingDomain, config),
      })
      if (event.type === "global.config.updated") {
        for (const listener of configUpdatedListeners) {
          try {
            listener()
          } catch (error) {
            console.error(
              `[global-sync] config updated listener failed error=${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
        if (providerRefreshKey(event.properties as Config) !== prevProviderKey) {
          void refreshProviders(emittingDomain).catch((err) => {
            console.error(
              `[global-sync] provider refresh failed error=${err instanceof Error ? err.message : String(err)}`,
            )
          })
        }
        return
      }
      if (event.type === "server.connected" || event.type === "global.disposed") {
        if (recent) return
        // For the main domain, refresh() already calls bootstrap() which handles all directories.
        // Only push individual directories for extra-agent domains where refresh() is skipped.
        if (emittingDomain !== mainDomain) {
          for (const directory of directoriesInDomain(emittingDomain)) {
            if (!loaded.dir[directory]) continue
            queueFor(emittingDomain).push(directory)
          }
        }
      }
      return
    }

    // Cross-domain event bleed guard: a directory event coming from a different
    // domain than the directory itself is a bug — drop it instead of applying.
    if (emittingDomain !== dirDomain) return
    if (isolated(directory)) return
    const resolved = resolveChild(directory)
    const interactionScope = () => {
      const backend = interactionBackend(emittingDomain)
      const key = resolved?.key ?? storeKey(directory)
      if (backend && key) return interactionSync.scope(key, backend)
    }
    if (!resolved) {
      applyInteractionEvent(event, undefined, interactionScope)
      return
    }
    const { key, child, domain: resolvedDomain } = resolved
    if (event.type === "server.instance.disposed") {
      interactionSync.cancel(key)
      bootstrappedAt.delete(key)
      invalidateProjectConfig(runtime(resolvedDomain).url, key, "instance-disposed")
    }
    children.mark(key)
    const [store, setStore] = child
    const logical = store.path.directory || directory
    if (!sessionListRequests.record(key, event)) {
      if ((event.type === "session.created" || event.type === "session.updated") && !revocationRechecks.has(key)) {
        revocationRechecks.add(key)
        void Promise.resolve(sessionLoads.get(key))
          .then(() => loadSessions(logical, { force: true, silent: true }))
          .catch((error) =>
            console.debug(`[session-list] revoked grant recheck failed directory=${key} error=${String(error)}`),
          )
          .finally(() => revocationRechecks.delete(key))
      }
      return
    }
    const completedSession = sessionToReconcileOnStatusEvent(event, store.session_status)
    const revertTrace = (() => {
      const props = ((event as { properties?: unknown }).properties ?? {}) as {
        sessionID?: string
        messageID?: string
        info?: { id?: string; revert?: { messageID?: string } | null }
      }
      const sessionID = props.sessionID ?? props.info?.id
      if (!sessionID) return
      if (event.type !== "message.removed" && event.type !== "session.updated") return
      const current = store.session.find((item) => item.id === sessionID)
      if (event.type === "session.updated" && props.info?.revert === undefined && !current?.revert) return
      return {
        eventID: (event as { id?: string }).id,
        sessionID,
        messageID: props.messageID,
        revertMessageID: props.info?.revert?.messageID,
      }
    })()
    if (revertTrace) {
      const current = store.session.find((item) => item.id === revertTrace.sessionID)
      console.debug(
        `[session-revert-sync] stage=event-received directory=${key} type=${event.type} event=${revertTrace.eventID ?? "none"} sid=${revertTrace.sessionID} message=${revertTrace.messageID ?? "none"} revert=${revertTrace.revertMessageID ?? "none"} cachedMessages=${store.message[revertTrace.sessionID]?.length ?? 0} cachedRevert=${current?.revert?.messageID ?? "none"}`,
      )
    }
    // Re-broadcast under the store key so SDKProvider listeners subscribed to the
    // route directory still receive events when the wire path is a realpath alias.
    if (key !== directory) {
      globalSDK.eventFor(resolvedDomain).emit(key, event)
    }
    if ((event.type as string) === "session.revert.progress") {
      const progress = (
        event as {
          properties?: {
            sessionID?: string
            action?: "revert" | "unrevert"
            stage?:
              | "preparing"
              | "checkpoint"
              | "restoring"
              | "reverting_files"
              | "computing_diff"
              | "committing"
              | "completed"
              | "failed"
            messageID?: string
            filesTotal?: number
            filesCompleted?: number
          }
        }
      ).properties
      if (progress?.sessionID && progress.action && progress.stage) {
        sessionService.api.history.progress(logical, {
          sessionID: progress.sessionID,
          action: progress.action,
          stage: progress.stage,
          messageID: progress.messageID,
          filesTotal: progress.filesTotal,
          filesCompleted: progress.filesCompleted,
        })
      }
    }
    const mutation = sessionDataMutation(event, (messageID) => {
      const part = store.part[messageID]?.find((item) => item.sessionID)
      if (part?.sessionID) return part.sessionID
      for (const [sessionID, messages] of Object.entries(store.message)) {
        if (messages?.some((message) => message.id === messageID)) return sessionID
      }
    })
    if (mutation) sessionService.event(logical, mutation)
    const removedSession = (() => {
      if (event.type === "session.revoked") return (event.properties as { sessionID: string }).sessionID
      if (event.type === "session.deleted") return (event.properties as { info?: { id?: string } }).info?.id
      if (event.type !== "session.updated") return
      const info = (event.properties as { info?: { id?: string; time?: { archived?: number } } }).info
      return info?.time?.archived ? info.id : undefined
    })()
    if (removedSession) {
      clearSessionPrefetch(logical, [removedSession])
      sessionService.api.clear(logical, [removedSession])
    }
    try {
      applyDirectoryEvent({
        event,
        directory: logical,
        directoryKey: key,
        interactionScope,
        store,
        setStore,
        push: (dir: string) => {
          // Only re-bootstrap directories that were actually bootstrapped; cold
          // sidebar worktrees opened with `{ bootstrap: false }` for session lists
          // must not trigger full 11-request directory bootstraps on dispose events.
          if (!loaded.dir[storeKey(dir)]) return
          queueFor(resolvedDomain).push(dir)
        },
        vcsCache: children.vcsCache.get(key),
        loadLsp: () => {
          sdkFor(logical)
            .lsp.status()
            .then((x) => setStore("lsp", x.data ?? []))
        },
      })
      if (completedSession && !sessionService.api.history.pending(logical, completedSession)) {
        void reconcileSessionMessages(logical, [completedSession], "session-completed", { authoritative: true }).catch(
          (error) => {
            console.warn(
              `[global-sync] completed session reconcile failed directory=${key} session=${completedSession} error=${error instanceof Error ? error.message : String(error)}`,
            )
          },
        )
      }
      if (revertTrace) {
        const current = store.session.find((item) => item.id === revertTrace.sessionID)
        console.debug(
          `[session-revert-sync] stage=event-applied directory=${key} type=${event.type} event=${revertTrace.eventID ?? "none"} sid=${revertTrace.sessionID} message=${revertTrace.messageID ?? "none"} revert=${revertTrace.revertMessageID ?? "none"} cachedMessages=${store.message[revertTrace.sessionID]?.length ?? 0} cachedRevert=${current?.revert?.messageID ?? "none"}`,
        )
        if (event.type === "session.updated" && !sessionService.api.history.pending(logical, revertTrace.sessionID)) {
          void reconcileSessionMessages(logical, [revertTrace.sessionID], "session-revert", {
            authoritative: true,
          }).catch((error) => {
            console.warn(
              `[global-sync] revert message reconcile failed directory=${key} session=${revertTrace.sessionID} error=${error instanceof Error ? error.message : String(error)}`,
            )
          })
        }
      }
    } catch (err) {
      const props = (event as { properties?: unknown }).properties as
        | {
            messageID?: string
            partID?: string
            part?: { id?: string; messageID?: string; type?: string }
          }
        | undefined
      console.error(
        `[global-sync] directory event failed directory=${directory} resolved=${key} domain=${resolvedDomain} type=${event.type} recent=${recent ? 1 : 0} status=${store.status} sessions=${store.sessions} path=${store.path.directory} messageID=${props?.messageID ?? props?.part?.messageID ?? ""} partID=${props?.partID ?? props?.part?.id ?? ""} partType=${props?.part?.type ?? ""} err=${err instanceof Error ? err.message : String(err)}`,
      )
      throw err
    }
  })

  onCleanup(unsub)
  onCleanup(() => {
    sessionListRequests.clearAll()
    for (const queue of queues.values()) queue.dispose()
    queues.clear()
  })
  onCleanup(() => {
    forEachDirectory((directory, manager) => {
      manager.disposeDirectory(directory)
    })
  })

  async function bootstrap(domain = currentDomain()) {
    bootingRoot.set(domain, true)
    try {
      await bootstrapGlobal({
        globalSDK: runtime(domain).client,
        requestFailedTitle: language.t("common.requestFailed"),
        translate: language.t,
        formatMoreCount: (count) => language.t("common.moreCountSuffix", { count }),
        setGlobalStore: bootStoreFor(domain),
      })
      await Promise.allSettled(
        directoriesInDomain(domain)
          .filter((directory) => loaded.dir[directory])
          .map((directory) => bootstrapInstance(directory)),
      )
      bootedAt.set(domain, Date.now())
    } finally {
      bootingRoot.set(domain, false)
    }
  }

  createEffect(
    on(
      () => globalSDK.version,
      () => {
        const nextSDKVersion = globalSDK.version
        const nextServer = server.current?.integration
        const prevDomain = prevServer
          ? isExtraAgentIntegration(prevServer)
            ? `extra-agent/${prevServer}`
            : mainDomain
          : mainDomain
        const nextDomain = server.domain
        const domainSwitch = prevDomain !== nextDomain
        const serverChanged = prevServer !== nextServer
        const connectionChanged = prevSDKVersion !== nextSDKVersion
        prevServer = nextServer
        prevSDKVersion = nextSDKVersion
        const dirs = directoriesInDomain(nextDomain)
        if (!domainSwitch && (serverChanged || connectionChanged)) {
          invalidateChannelOptions(runtime(nextDomain).url)
          invalidateProjectConfig(runtime(nextDomain).url, undefined, "server-reset")
          sessionService.clearDomain(nextDomain)
          for (const dir of dirs) {
            booting.delete(dir)
            bootstrappedAt.delete(dir)
            sessionLoads.delete(dir)
            sessionListRequests.clear(dir, "backend-reset")
            interactionSync.cancel(dir)
            sessionLoaded.delete(dir)
            sessionService.clearDirectory(dir)
            bump(dir, "server-reset")
          }
        }
        for (const directory of dirs) {
          if (!managerFor(nextDomain).children[directory]) continue
          if (!domainSwitch && (serverChanged || connectionChanged)) {
            queueFor(nextDomain).clear(directory)
            sdkCache.delete(directory)
            clearSessionPrefetchDirectory(directory)
            children.resetDirectory(directory)
          }
        }
        setGlobalStore("reload", undefined)
        setVersion((x) => x + 1)
        if (!domainSwitch && (serverChanged || connectionChanged)) void bootstrap(nextDomain)
      },
    ),
  )

  const projectApi = {
    loadSessions,
    warm(directory: string) {
      const key = storeKey(directory)
      const at = key ? bootstrappedAt.get(key) : undefined
      const child = key ? managerOf(directory).children[key] : undefined
      if (
        key &&
        at !== undefined && at > 0 &&
        Date.now() - at < WARM_REUSE_MS &&
        loaded.dir[key] &&
        !booting.has(key) &&
        child?.[0].status === "complete"
      ) {
        // SSE keeps a completed store current; recheck only the state that
        // events can miss (session status and pending permission/question).
        const logical = logicalDirectory(directory)
        console.debug(
          `[global-sync] warm reuse directory=${key} ageMs=${String(Date.now() - at)}; calibrating status and interactions`,
        )
        void sessionService.api.status.refresh(logical, "manual").catch((err) => {
          console.warn(
            `[global-sync] warm status calibrate failed directory=${key} err=${err instanceof Error ? err.message : String(err)}`,
          )
        })
        void interactions.refresh(logical).catch((err) => {
          console.warn(
            `[global-sync] warm interaction calibrate failed directory=${key} err=${err instanceof Error ? err.message : String(err)}`,
          )
        })
        return
      }
      console.debug(
        `[global-sync] warm bootstrap directory=${key} reason=${at === undefined ? "not-bootstrapped" : "expired-or-incomplete"}`,
      )
      void bootstrapInstance(directory).catch((err) => {
        console.warn(
          `[global-sync] warm failed directory=${directory} err=${err instanceof Error ? err.message : String(err)}`,
        )
      })
    },
    meta(directory: string, patch: ProjectMeta) {
      children.projectMeta(directory, patch)
    },
    icon(directory: string, value: string | undefined) {
      children.projectIcon(directory, value)
    },
  }

  const providerApi = {
    refresh: refreshProviders,
    remove(id: string) {
      if (!id) return
      fatFor(currentDomain()).provider[1]((prev) => stripProvider(prev, id))
      forEachDirectory((directory, manager) => {
        const child = manager.children[directory]
        if (!child) return
        child[1]("provider", (prev) => stripProvider(prev, id))
      })
    },
  }

  const updateConfig = async (config: Config, options?: { refreshProviders?: boolean }) => {
    const domain = currentDomain()
    const refreshProviderState = options?.refreshProviders ?? configAffectsProviders(config)
    setRoot(domain, "reload", "pending")
    // Capture channels we intend to write so we can re-apply after response/SSE.
    const writtenChannels = config.channels
    return runtime(domain)
      .client.global.config.update({ config })
      .then(async (result) => {
        let next = result.data!
        // Server response / OpenAPI encode can drop newly-added nested fields
        // (or race with global.config.updated). Prefer the client's write for channels.
        if (writtenChannels) {
          const merged: NonNullable<Config["channels"]> = { ...(next.channels ?? {}) }
          for (const [name, entry] of Object.entries(writtenChannels)) {
            merged[name] = { ...(next.channels?.[name] as object | undefined), ...entry } as NonNullable<
              Config["channels"]
            >[string]
          }
          // Deletions: if client sent a map missing keys that existed only as a full replace
          // of the channels object, use writtenChannels as the authority when it is a full map.
          next = { ...next, channels: { ...writtenChannels, ...merged, ...writtenChannels } }
        }
        updateGlobalConfig(domain, next)
        if (refreshProviderState) {
          await refreshProviders(domain)
        }
        return next
      })
      .finally(() => {
        setRoot(domain, "reload", undefined)
      })
  }

  // Facade exposing per-domain buckets with the GlobalStore shape. Light
  // fields read from the store; provider/auth/config read from fatStore
  // signals so readers see live values without paying store traversal cost.
  const rootByDomainFacade = createMemo<GlobalStore["rootByDomain"]>(() => {
    const out: GlobalStore["rootByDomain"] = {}
    for (const domain of new Set<DomainId>([
      ...(Object.keys(globalStore.rootByDomain) as DomainId[]),
      ...fatStore.keys(),
    ])) {
      out[domain] = {
        get ready() {
          return globalStore.rootByDomain[domain]?.ready ?? false
        },
        get error() {
          return globalStore.rootByDomain[domain]?.error
        },
        get path() {
          return globalStore.rootByDomain[domain]?.path ?? EMPTY_PATH
        },
        get reload() {
          return globalStore.rootByDomain[domain]?.reload
        },
        get provider() {
          return fatFor(domain).provider[0]()
        },
        get provider_auth() {
          return fatFor(domain).provider_auth[0]()
        },
        get config() {
          return fatFor(domain).config[0]()
        },
      }
    }
    return out
  })

  const data = {
    get ready() {
      return globalStore.ready
    },
    get error() {
      return globalStore.error
    },
    get path() {
      return globalStore.path
    },
    get reload() {
      return globalStore.reload
    },
    get provider() {
      return fatFor(currentDomain()).provider[0]()
    },
    get provider_auth() {
      return fatFor(currentDomain()).provider_auth[0]()
    },
    get config() {
      return fatFor(currentDomain()).config[0]()
    },
    get project() {
      return globalStore.project
    },
    get projectByDomain() {
      return globalStore.projectByDomain
    },
    get rootByDomain() {
      return rootByDomainFacade()
    },
  } as GlobalStore

  return {
    data,
    set,
    get ready() {
      return globalStore.ready
    },
    get version() {
      return version()
    },
    get error() {
      return globalStore.error
    },
    loaded(directory: string) {
      return !!loaded.dir[storeKey(directory)]
    },
    child: children.child,
    peek: children.peek,
    pin: children.pin,
    unpin: children.unpin,
    bootstrap,
    refreshConfig,
    refreshCommands,
    onConfigUpdated,
    updateConfig,
    provider: providerApi,
    project: projectApi,
    session: sessionApi,
    interactions,
  }
}

export { createGlobalSync, useGlobalSync }

export function useQueryOptions() {
  const platform = usePlatform()
  const server = useServer()
  const directory = (value: string | null) => {
    if (value === null) return null
    const context = workspacePathContext({ os: platform.os, isLocal: !!server.isLocal(), directory: value })
    return workspaceKey(value, context)
  }
  return {
    mcp: (value: string) => ({ queryKey: [directory(value), "mcp"] as const }),
    lsp: (value: string) => ({ queryKey: [directory(value), "lsp"] as const }),
    agents: (value: string) => ({ queryKey: [directory(value), "agents"] as const }),
    providers: (value: string | null) => ({ queryKey: [directory(value), "providers"] as const }),
    path: (value: string | null) => ({ queryKey: [directory(value), "path"] as const }),
    sessions: (value: string) => ({ queryKey: [directory(value), "loadSessions"] as const }),
    projects: () => ({ queryKey: ["projects"] as const }),
    globalConfig: () => ({ queryKey: ["globalConfig"] as const }),
  }
}

export function GlobalSyncProvider(props: ParentProps) {
  const value = createGlobalSync()
  return <GlobalSyncContextProvider value={value}>{props.children}</GlobalSyncContextProvider>
}
