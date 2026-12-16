import type {
  SshConnectionTest,
  SshDirectoryEntry,
  SshHostProbe,
  SshJob,
  SshOpencodeCheck,
  SshServerConfig,
  SshServerInput,
  SshServerItem,
  SshServerRuntime,
  SshServersEvent,
  SshServersState,
} from "../../preload/types"
import { SSH_SERVERS_KEY } from "../constants"
import { getStore } from "../store"
import {
  type RunSshOptions,
  installRemoteOpencode,
  listRemoteDirectory as execListRemoteDirectory,
  parseSshTarget,
  probeSshHost,
  readRemoteHome,
  readRemoteOpencodeVersion,
  resolveRemoteOpencode,
  summarize,
  validateRemoteDirectory as execValidateRemoteDirectory,
  normalizeSshOptions,
  withServerOptions,
} from "./exec"
import type { SshSidecar } from "./sidecar"
import { stopRemoteServe } from "./remote-daemon"
import { managedKeyId } from "./keys"
import type { openInteractiveSsh } from "./interactive"

type TemporarySsh = Awaited<ReturnType<typeof openInteractiveSsh>>

type SpawnSidecar = (
  target: string,
  config?: SshServerConfig,
  hooks?: { temporary?: TemporarySsh; onProgress?: (detail: NonNullable<Extract<SshServerRuntime, { kind: "starting" }>["detail"]>) => void },
) => Promise<SshSidecar>

type ControllerLogger = {
  log: (message: string, meta?: Record<string, unknown>) => void
  error: (message: string, meta?: Record<string, unknown>) => void
}

type SshServersControllerOptions = {
  logger?: ControllerLogger
  /** Backoff before each automatic reconnect after an unexpected exit */
  reconnectDelaysMs?: number[]
  readServers?: () => SshServerConfig[]
  writeServers?: (servers: SshServerConfig[]) => void
  resolveOpencode?: (target: string, opts?: RunSshOptions) => Promise<string | null>
  readCommandVersion?: (target: string, path: string, opts?: RunSshOptions) => Promise<string | null>
  probeHost?: (target: string, opts?: RunSshOptions) => Promise<{ reachable: boolean; error: string | null }>
  installOpencode?: (
    target: string,
    version: string,
    opts?: RunSshOptions,
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>
  /** Stop the host's persistent OpenCode (default: opencode-remote stop) */
  stopRemote?: (target: string) => Promise<void>
  resolveIdentity?: (id: string) => string
}

export type SshServersController = ReturnType<typeof createSshServersController>

export function sshServerIdForTarget(target: string) {
  return `ssh:${target}`
}

export function sshServerIdsToStartOnInitialize(servers: SshServerConfig[]) {
  return servers.filter((server) => server.autoStart).map((server) => server.id)
}

export function sshServerIdToRestart(servers: SshServerItem[], target: string) {
  return servers.find((item) => item.config.target === target)?.config.id ?? null
}

export function expectRemoteOpencodeVersion(installed: string | null, expected: string, target = "host") {
  if (installed === expected) return
  throw new Error(
    `OpenCode update finished but ${target} still reports ${installed ?? "no version"}; expected ${expected}`,
  )
}

export function createSshServersController(
  appVersion: string,
  spawnSidecar: SpawnSidecar,
  options?: SshServersControllerOptions,
) {
  let state: SshServersState = initialState()
  const listeners = new Set<(event: SshServersEvent) => void>()
  const sidecars = new Map<string, SshSidecar>()
  const temporary = new Map<string, TemporarySsh>()
  const startAttempts = new Map<string, number>()
  let jobAbort: AbortController | undefined
  const logger = options?.logger
  const reconnectDelays = options?.reconnectDelaysMs ?? [2_000, 5_000, 15_000, 30_000]
  const readServers = options?.readServers ?? readPersistedServers
  const writeServers = options?.writeServers ?? writePersistedServers
  // Draft key/options from connection tests that are not saved yet.
  const drafts = new Map<string, SshServerConfig>()
  const connectionConfig = (config?: SshServerConfig) => {
    if (!config?.identityKeyId) return config
    if (!options?.resolveIdentity) throw new Error("Managed SSH keys unavailable")
    return { ...config, identityFile: options.resolveIdentity(config.identityKeyId) }
  }
  // Saved servers win; a draft only applies to targets that are not persisted.
  const resolveTarget = (target: string) => {
    const once = temporary.get(sshServerIdForTarget(target))
    if (once) return once.target
    const saved = state.servers.find((item) => item.config.target === target)?.config
    return withServerOptions(requireTarget(target), connectionConfig(saved ?? drafts.get(target)))
  }
  const resolveOpencode =
    options?.resolveOpencode ??
    ((target: string, opts?: RunSshOptions) => resolveRemoteOpencode(resolveTarget(target), opts, appVersion))
  const stopRemoteFn = options?.stopRemote ?? ((target: string) => stopRemoteServe(resolveTarget(target), logger?.log))
  const readCommandVersion =
    options?.readCommandVersion ??
    ((target: string, path: string, opts?: RunSshOptions) =>
      readRemoteOpencodeVersion(resolveTarget(target), path, opts))
  const probeHostFn =
    options?.probeHost ?? ((target: string, opts?: RunSshOptions) => probeSshHost(resolveTarget(target), opts))
  const installOpencodeFn =
    options?.installOpencode ??
    ((target: string, version: string, opts?: RunSshOptions) =>
      installRemoteOpencode(resolveTarget(target), version, opts))
  const readHomeFn = (target: string, opts?: RunSshOptions) => readRemoteHome(resolveTarget(target), opts)

  const emit = () => {
    for (const listener of listeners) listener({ type: "state", state })
  }

  const setState = (next: Partial<SshServersState>) => {
    state = { ...state, ...next }
    emit()
  }

  const persistServers = (servers: SshServerConfig[]) => {
    writeServers(servers)
  }

  const updateServer = (id: string, update: (item: SshServerItem) => SshServerItem) => {
    const next = state.servers.map((item) => (item.config.id === id ? update(item) : item))
    setState({ servers: next })
  }

  const beginJob = (job: SshJob): AbortController => {
    jobAbort?.abort()
    const abort = new AbortController()
    jobAbort = abort
    setState({ job })
    return abort
  }

  const endJob = (abort: AbortController) => {
    if (jobAbort !== abort) return
    jobAbort = undefined
    setState({ job: null })
  }

  const refreshFromStore = () => {
    const persisted = readServers()
    const items: SshServerItem[] = persisted.map((config) => {
      const existing = state.servers.find((item) => item.config.id === config.id)
      return {
        config,
        runtime: existing?.runtime ?? { kind: "stopped" },
      }
    })
    setState({ servers: [...items, ...state.servers.filter((item) => item.ephemeral)] })
  }

  const setRuntime = (id: string, runtime: SshServerRuntime) => {
    updateServer(id, (item) => ({ ...item, runtime }))
  }

  const setHostProbe = (target: string, probe: SshHostProbe) => {
    setState({ probes: { ...state.probes, [target]: probe } })
  }

  const setOpencodeCheck = (target: string, check: SshOpencodeCheck) => {
    setState({
      opencodeChecks: {
        ...state.opencodeChecks,
        [target]: check,
      },
    })
  }

  const hasServer = (id: string, target: string) => {
    return state.servers.some((item) => item.config.id === id && item.config.target === target)
  }

  const checkOpencode = async (target: string, opts?: RunSshOptions) => {
    const resolved = await resolveOpencode(target, opts)
    const version = resolved ? await readCommandVersion(target, resolved, opts) : null
    return opencodeCheck(target, resolved, version, appVersion)
  }

  const refreshOpencodeCheckFor = async (target: string, opts?: RunSshOptions) => {
    setOpencodeCheck(target, await checkOpencode(target, opts))
  }

  const refreshOpencodeChecks = async (opts?: RunSshOptions) => {
    await Promise.all(
      state.servers.map((item) =>
        checkOpencode(item.config.target, opts)
          .then((check) => {
            if (!hasServer(item.config.id, item.config.target)) return
            setOpencodeCheck(item.config.target, check)
          })
          .catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            logger?.error("ssh opencode check failed", {
              id: item.config.id,
              target: item.config.target,
              message,
            })
          }),
      ),
    )
  }

  const nextStartAttempt = (id: string) => {
    const next = (startAttempts.get(id) ?? 0) + 1
    startAttempts.set(id, next)
    return next
  }

  const invalidateStartAttempt = (id: string) => {
    startAttempts.set(id, (startAttempts.get(id) ?? 0) + 1)
  }

  const isCurrentStartAttempt = (id: string, attempt: number) => {
    return startAttempts.get(id) === attempt && state.servers.some((item) => item.config.id === id)
  }

  // Unexpected exits (network drop, remote restart) reconnect with backoff.
  // Counters reset once a start succeeds; manual stop/remove/start cancel.
  const reconnects = new Map<string, { count: number; timer?: ReturnType<typeof setTimeout> }>()
  const cancelReconnect = (id: string) => {
    const entry = reconnects.get(id)
    if (entry?.timer) clearTimeout(entry.timer)
    reconnects.delete(id)
  }
  const scheduleReconnect = (id: string, attempt: number) => {
    const entry = reconnects.get(id) ?? { count: 0 }
    if (entry.count >= reconnectDelays.length) {
      logger?.error("ssh reconnect gave up", { id, attempts: entry.count })
      reconnects.delete(id)
      return
    }
    const delay = reconnectDelays[entry.count]
    entry.count++
    logger?.log("ssh reconnect scheduled", { id, attempt: entry.count, delayMs: delay })
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      // A manual start/stop/remove since the exit wins.
      if (!isCurrentStartAttempt(id, attempt)) return
      logger?.log("ssh reconnect starting", { id, attempt: entry.count })
      void startServer(id, true)
    }, delay)
    reconnects.set(id, entry)
  }

  const startServer = async (id: string, fromReconnect = false) => {
    if (temporary.has(id)) return
    if (!fromReconnect) cancelReconnect(id)
    const item = state.servers.find((x) => x.config.id === id)
    if (!item) return
    const attempt = nextStartAttempt(id)
    await stopServerInternal(id)
    if (!isCurrentStartAttempt(id, attempt)) return
    setRuntime(id, { kind: "starting" })
    logger?.log("ssh sidecar starting", { id, target: item.config.target })
    try {
      const probe = await probeHostFn(item.config.target)
      if (!probe.reachable) {
        throw new Error(probe.error ?? `Cannot connect to ${item.config.target}`)
      }
      if (!isCurrentStartAttempt(id, attempt)) return
      const sidecar = await spawnSidecar(item.config.target, connectionConfig(item.config), {
        onProgress: (detail) => {
          if (!isCurrentStartAttempt(id, attempt)) return
          logger?.log("ssh sidecar progress", { id, detail })
          setRuntime(id, { kind: "starting", detail })
        },
      })
      if (!isCurrentStartAttempt(id, attempt)) {
        try {
          sidecar.listener.stop()
        } catch {
          // ignore stop errors for stale sidecars
        }
        return
      }
      sidecars.set(id, sidecar)
      setRuntime(id, {
        kind: "ready",
        url: sidecar.url,
        username: sidecar.username,
        password: sidecar.password,
        ...(sidecar.remote ? { remote: sidecar.remote } : {}),
      })
      sidecar.listener.onExit((code, signal) => {
        if (sidecars.get(id) !== sidecar) return
        sidecars.delete(id)
        const message = `SSH server exited (code=${code ?? "null"} signal=${signal ?? "null"})`
        setRuntime(id, { kind: "failed", message })
        logger?.error("ssh sidecar exited", { id, target: item.config.target, code, signal })
        scheduleReconnect(id, attempt)
      })
      reconnects.delete(id)
      logger?.log("ssh sidecar ready", { id, target: item.config.target, url: sidecar.url })
      // The daemon may have just installed the matching build; refresh what the UI shows.
      void refreshOpencodeCheckFor(item.config.target).catch((error) =>
        logger?.error("ssh opencode check failed", { id, message: error instanceof Error ? error.message : String(error) }),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!isCurrentStartAttempt(id, attempt)) return
      setRuntime(id, { kind: "failed", message })
      logger?.error("ssh sidecar failed to start", { id, target: item.config.target, message })
      if (reconnects.has(id)) scheduleReconnect(id, attempt)
    }
  }

  const stopServerInternal = async (id: string) => {
    const existing = sidecars.get(id)
    if (!existing) return
    sidecars.delete(id)
    try {
      existing.listener.stop()
    } catch {
      // ignore stop errors
    }
  }

  const closing = new Set<string>()
  const discardTemporary = async (id: string, master: TemporarySsh, graceful: boolean) => {
    if (temporary.get(id) !== master || closing.has(id)) return
    closing.add(id)
    try {
      await stopServerInternal(id)
      if (graceful) await stopRemoteServe(master.target, undefined, 4000).catch(() => undefined)
    } finally {
      await master.close().catch(() => undefined)
      temporary.delete(id)
      closing.delete(id)
      setState({ servers: state.servers.filter((item) => item.config.id !== id) })
      logger?.log("temporary ssh closed", { id })
    }
  }

  const runJob = async <T>(job: SshJob, runner: (abort: AbortController) => Promise<T>) => {
    const abort = beginJob(job)
    try {
      const value = await runner(abort)
      endJob(abort)
      return value
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        endJob(abort)
        return undefined
      }
      const err = error instanceof Error ? error : new Error(String(error))
      endJob(abort)
      throw err
    }
  }

  return {
    usesKey(id: string) {
      return readServers().some((item) => item.identityKeyId === id)
    },
    async connectOnce(input: SshServerInput, master: TemporarySsh) {
      const config = toConfig({ target: input.target, name: input.name, autoStart: false, injectAuth: false })
      if (state.servers.some((item) => item.config.id === config.id))
        throw new Error("Remove the saved entry or use a different SSH target before connecting temporarily")
      const id = config.id
      temporary.set(id, master)
      setState({ servers: [...state.servers, { config, runtime: { kind: "starting" }, ephemeral: true }] })
      master.onExit(() => { void discardTemporary(id, master, false) })
      try {
        const sidecar = await spawnSidecar(config.target, config, { temporary: master, onProgress: (detail) => {
          if (temporary.get(id) === master) setRuntime(id, { kind: "starting", detail })
        } })
        if (temporary.get(id) !== master || closing.has(id)) {
          sidecar.listener.stop()
          throw new Error("Temporary SSH connection closed")
        }
        sidecars.set(id, sidecar)
        setRuntime(id, { kind: "ready", url: sidecar.url, username: sidecar.username, password: sidecar.password })
        logger?.log("temporary ssh ready", { id })
      } catch (error) {
        await discardTemporary(id, master, true)
        throw error
      }
    },
    getState() {
      return state
    },
    subscribe(listener: (event: SshServersEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    async initialize() {
      refreshFromStore()
      void refreshOpencodeChecks()
      for (const id of sshServerIdsToStartOnInitialize(state.servers.map((item) => item.config))) void startServer(id)
    },

    async probeHost(target: string) {
      await runJob({ kind: "probe", target, startedAt: Date.now() }, async (abort) => {
        const result = await probeHostFn(target, { signal: abort.signal })
        setHostProbe(target, { target, reachable: result.reachable, error: result.error })
      })
    },

    async probeOpencode(target: string) {
      await runJob({ kind: "probe-opencode", target, startedAt: Date.now() }, async (abort) => {
        await refreshOpencodeCheckFor(target, { signal: abort.signal })
      })
    },

    // The daemon installs the matching build on connect; "install" == (re)connect.
    async installOpencode(target: string) {
      await runJob({ kind: "install-opencode", target, startedAt: Date.now() }, async () => {
        const id = sshServerIdToRestart(state.servers, target)
        if (!id) throw new Error(`${target} is not saved yet`)
        await startServer(id)
        await refreshOpencodeCheckFor(target)
        const runtime = state.servers.find((item) => item.config.id === id)?.runtime
        if (runtime?.kind === "failed") throw new Error(runtime.message)
      })
    },

    async testConnection(input: SshServerInput): Promise<SshConnectionTest> {
      const config = toConfig(input)
      const startedAt = Date.now()
      drafts.set(config.target, config)
      logger?.log("ssh test connection start", {
        target: config.target,
        identityFile: config.identityFile ?? null,
        sshOptions: config.sshOptions ?? [],
      })
      try {
        const saved = state.servers.find((item) => item.config.target === config.target)?.config
        // Test exactly what the user typed, even when editing a saved server.
        const target = withServerOptions(requireTarget(config.target), connectionConfig(config))
        const probe = await probeSshHost(target)
        logger?.log("ssh test connection probe", {
          target: config.target,
          ...probe,
          savedIdentity: saved?.identityFile ?? null,
        })
        if (!probe.reachable) {
          return {
            target: config.target,
            reachable: false,
            error: probe.error,
            home: null,
            opencode: null,
            durationMs: Date.now() - startedAt,
          }
        }
        const home = await readRemoteHome(target).catch(() => null)
        const resolved = await resolveRemoteOpencode(target).catch(() => null)
        const version = resolved ? await readRemoteOpencodeVersion(target, resolved).catch(() => null) : null
        const check = opencodeCheck(config.target, resolved, version, appVersion)
        setOpencodeCheck(config.target, check)
        logger?.log("ssh test connection done", { target: config.target, home, resolved, version })
        return {
          target: config.target,
          reachable: true,
          error: null,
          home,
          opencode: check,
          durationMs: Date.now() - startedAt,
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger?.error("ssh test connection failed", { target: config.target, message })
        return {
          target: config.target,
          reachable: false,
          error: message,
          home: null,
          opencode: null,
          durationMs: Date.now() - startedAt,
        }
      }
    },

    async addServer(input: SshServerInput | string, autoStart = true): Promise<SshServerConfig> {
      const base = typeof input === "string" ? { target: input, autoStart } : input
      const config = toConfig(base)
      if (state.servers.some((item) => item.config.id === config.id)) {
        throw new Error(`${config.target} is already added`)
      }
      drafts.delete(config.target)
      persistServers([...readServers(), config])
      setState({
        servers: [...state.servers, { config, runtime: config.autoStart ? { kind: "starting" } : { kind: "stopped" } }],
      })
      logger?.log("ssh server added", { id: config.id, target: config.target, autoStart: config.autoStart })
      if (config.autoStart) void startServer(config.id)
      return config
    },

    async updateServer(id: string, input: SshServerInput): Promise<SshServerConfig> {
      if (temporary.has(id)) throw new Error("Temporary SSH settings cannot be saved")
      const existing = state.servers.find((item) => item.config.id === id)
      if (!existing) throw new Error(`SSH server ${id} not found`)
      const config = toConfig(input)
      if (config.id !== id && state.servers.some((item) => item.config.id === config.id)) {
        throw new Error(`${config.target} is already added`)
      }
      drafts.delete(config.target)
      // Only connection-relevant changes need a sidecar restart.
      const reconnect =
        existing.runtime.kind !== "stopped" &&
        (existing.config.target !== config.target ||
          existing.config.identityFile !== config.identityFile ||
          existing.config.identityKeyId !== config.identityKeyId ||
          (existing.config.sshOptions ?? []).join(" ") !== (config.sshOptions ?? []).join(" ") ||
          existing.config.injectAuth !== config.injectAuth)
      invalidateStartAttempt(id)
      if (reconnect || config.id !== id) await stopServerInternal(id)
      persistServers(readServers().map((item) => (item.id === id ? config : item)))
      setState({
        servers: state.servers.map((item) =>
          item.config.id === id
            ? { config, runtime: reconnect || config.id !== id ? { kind: "stopped" } : item.runtime }
            : item,
        ),
      })
      logger?.log("ssh server updated", { from: id, to: config.id, reconnect })
      if (reconnect) void startServer(config.id)
      return config
    },

    async stopRemote(id: string) {
      if (temporary.has(id)) throw new Error("Disconnect the temporary SSH session instead")
      const item = state.servers.find((entry) => entry.config.id === id)
      if (!item) return
      cancelReconnect(id)
      invalidateStartAttempt(id)
      await stopServerInternal(id)
      setRuntime(id, { kind: "stopped" })
      try {
        await stopRemoteFn(item.config.target)
        logger?.log("ssh remote stopped", { id })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logger?.error("ssh remote stop failed", { id, message })
        setRuntime(id, { kind: "failed", message })
        throw error
      }
    },

    async restartRemote(id: string) {
      logger?.log("ssh remote restart", { id })
      await this.stopRemote(id)
      await startServer(id)
    },

    async stopServer(id: string) {
      const master = temporary.get(id)
      if (master) return discardTemporary(id, master, true)
      cancelReconnect(id)
      invalidateStartAttempt(id)
      await stopServerInternal(id)
      setRuntime(id, { kind: "stopped" })
      logger?.log("ssh server stopped", { id })
    },

    async homeDirectory(target: string): Promise<string> {
      return readHomeFn(target)
    },

    async removeServer(id: string) {
      const master = temporary.get(id)
      if (master) return discardTemporary(id, master, true)
      const target = state.servers.find((item) => item.config.id === id)?.config.target
      cancelReconnect(id)
      invalidateStartAttempt(id)
      await stopServerInternal(id)
      const remaining = readServers().filter((item) => item.id !== id)
      persistServers(remaining)
      const probes = { ...state.probes }
      const opencodeChecks = { ...state.opencodeChecks }
      if (target) {
        delete probes[target]
        delete opencodeChecks[target]
      }
      setState({
        servers: state.servers.filter((item) => item.config.id !== id),
        probes,
        opencodeChecks,
      })
    },

    startServer,

    stopAll() {
      for (const [id, master] of temporary) void discardTemporary(id, master, false)
      for (const item of state.servers) {
        cancelReconnect(item.config.id)
        invalidateStartAttempt(item.config.id)
      }
      for (const existing of sidecars.values()) {
        try {
          existing.listener.stop()
        } catch {
          // ignore
        }
      }
      sidecars.clear()
    },

    async listRemoteDirectory(target: string, path: string): Promise<SshDirectoryEntry[]> {
      const entries = await execListRemoteDirectory(resolveTarget(target), path)
      return entries.map((entry) => ({ path: entry.path, kind: entry.kind }))
    },

    async validateRemoteDirectory(target: string, path: string): Promise<string | null> {
      return execValidateRemoteDirectory(resolveTarget(target), path)
    },
  }
}

function initialState(): SshServersState {
  return {
    probes: {},
    opencodeChecks: {},
    servers: [],
    job: null,
  }
}

function requireTarget(target: string) {
  const parsed = parseSshTarget(target)
  if (!parsed) throw new Error(`Invalid SSH target: ${target}`)
  return parsed
}

export function toConfig(input: SshServerInput): SshServerConfig {
  const target = requireTarget(input.target).raw
  const name = input.name?.trim()
  const identityFile = input.identityFile?.trim()
  const identityKeyId = input.identityKeyId?.trim()
  if (identityKeyId && (!managedKeyId(identityKeyId) || identityFile)) throw new Error("Invalid SSH identity selection")
  const sshOptions = normalizeSshOptions(input.sshOptions)
  return {
    id: sshServerIdForTarget(target),
    target,
    autoStart: input.autoStart ?? true,
    ...(name ? { name } : {}),
    ...(identityFile ? { identityFile } : {}),
    ...(identityKeyId ? { identityKeyId } : {}),
    ...(sshOptions.length ? { sshOptions } : {}),
    injectAuth: input.injectAuth ?? true,
  }
}

function opencodeCheck(
  target: string,
  resolvedPath: string | null,
  version: string | null,
  expectedVersion: string,
): SshOpencodeCheck {
  if (!resolvedPath) {
    return {
      target,
      resolvedPath: null,
      version: null,
      expectedVersion,
      matchesDesktop: null,
      error: "opencode is not installed on this host",
    }
  }
  if (!version) {
    return {
      target,
      resolvedPath,
      version: null,
      expectedVersion,
      matchesDesktop: null,
      error: "opencode is installed but could not run",
    }
  }
  return {
    target,
    resolvedPath,
    version,
    expectedVersion,
    matchesDesktop: version === expectedVersion,
    error: null,
  }
}

function readPersistedServers(): SshServerConfig[] {
  const store = getStore()
  const existing = store.get(SSH_SERVERS_KEY)
  if (existing && typeof existing === "object") {
    const record = existing as { servers?: unknown }
    const list = Array.isArray(record.servers) ? record.servers : []
    return list.flatMap(normalizePersistedServer)
  }
  return []
}

function writePersistedServers(servers: SshServerConfig[]) {
  getStore().set(SSH_SERVERS_KEY, { servers })
}

function normalizePersistedServer(value: unknown): SshServerConfig[] {
  if (!value || typeof value !== "object") return []
  const record = value as Record<string, unknown>
  const target = typeof record.target === "string" && record.target.trim().length > 0 ? record.target.trim() : null
  if (!target) return []
  const id = typeof record.id === "string" && record.id.length > 0 ? record.id : sshServerIdForTarget(target)
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined
  const identityFile =
    typeof record.identityFile === "string" && record.identityFile.trim() ? record.identityFile.trim() : undefined
  const identityKeyId = typeof record.identityKeyId === "string" && managedKeyId(record.identityKeyId) ? record.identityKeyId : undefined
  const sshOptions = (() => {
    try {
      return Array.isArray(record.sshOptions)
        ? normalizeSshOptions(record.sshOptions.filter((item): item is string => typeof item === "string"))
        : []
    } catch {
      return []
    }
  })()
  return [
    {
      id,
      target,
      autoStart: record.autoStart === undefined ? true : record.autoStart === true,
      ...(name ? { name } : {}),
      ...(identityKeyId ? { identityKeyId } : identityFile ? { identityFile } : {}),
      ...(sshOptions.length ? { sshOptions } : {}),
      injectAuth: record.injectAuth !== false,
    },
  ]
}
