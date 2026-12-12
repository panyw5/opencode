import { createEffect, createMemo, on, onCleanup, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import type { AgentBackendPrepareResponse, AgentBackendStatusResponse, OpencodeClient } from "@opencode-ai/sdk/v2/client"
import semver from "semver"

const snapshots = new WeakMap<OpencodeClient, AgentBackendStatusResponse>()

type Adapter = AgentBackendStatusResponse["adapters"][number]

/** The sidebar can show known upgrades offline. Only the button resolves npm latest. */
export function managedAcpUpgrade(adapter: Adapter | undefined, activeVersion?: string) {
  if (!adapter) return false
  const installed = adapter.installed.map((item) => item.version).filter((v) => semver.valid(v))
  const current = activeVersion ?? semver.rsort(installed)[0]
  if (!current || !semver.valid(current)) return false
  return [adapter.recommended, ...installed].some((v) => semver.valid(v) && semver.gt(v, current))
}

export function managedAcpVersions(adapter: Adapter, activeVersion?: string) {
  const versions = new Set([...adapter.releases, ...adapter.installed.map((item) => item.version)])
  if (activeVersion) versions.add(activeVersion)
  return [...versions]
}

export function managedAcpSelection(adapter: Adapter, selected: string, activeVersion?: string) {
  if (managedAcpVersions(adapter, activeVersion).includes(selected)) return selected
  return activeVersion ?? adapter.recommended
}

export function managedAcpLatest(
  adapter: Adapter,
  confirmation: AgentBackendPrepareResponse | undefined,
  activeVersion?: string,
) {
  const version = confirmation?.version
  if (
    !version ||
    !semver.valid(version) ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    confirmation.action !== "install" ||
    confirmation.advisor !== adapter.advisor ||
    confirmation.package !== adapter.package ||
    !confirmation.token ||
    !confirmation.source ||
    !confirmation.integrity
  ) {
    return "invalid"
  }
  if (activeVersion && activeVersion !== version) {
    if (!semver.valid(activeVersion)) return "invalid"
    if (semver.lt(version, activeVersion)) return "older"
  }
  return adapter.installed.some((item) => item.version === version) ? "installed" : "confirm"
}

/** Inspection is local to the connected backend and never clears the form. */
export function createAgentBackendStatus(client: Accessor<OpencodeClient>, enabled: Accessor<boolean> = () => true) {
  let owner = client()
  const [state, set] = createStore({
    latest: snapshots.get(owner),
    loading: false,
    error: "",
  })
  let generation = 0
  let controller: AbortController | undefined
  let pending: Promise<void> | undefined

  const invalidate = () => {
    generation++
    controller?.abort()
    pending = undefined
  }
  const refresh = () => {
    const target = client()
    if (owner === target && pending) return pending
    if (owner !== target) {
      invalidate()
      owner = target
      set({ latest: snapshots.get(target), error: "" })
    }
    const run = ++generation
    const operation = new AbortController()
    controller = operation
    set({ loading: true, error: "" })
    console.info(`[agent-backend.status] refresh start run=${run} cached=${!!state.latest}`)
    pending = target.agentBackend
      .status(undefined, { signal: operation.signal, throwOnError: true })
      .then((result) => {
        if (run !== generation || operation.signal.aborted || client() !== target) return
        snapshots.set(target, result.data)
        set("latest", result.data)
        console.info(`[agent-backend.status] refresh complete run=${run} adapters=${result.data.adapters.length}`)
      })
      .catch((error: unknown) => {
        if (run !== generation || operation.signal.aborted || client() !== target) return
        set("error", String(error))
        console.warn(`[agent-backend.status] refresh failed run=${run} retained=${!!state.latest}`)
      })
      .finally(() => {
        if (run !== generation) return
        pending = undefined
        set("loading", false)
      })
    return pending
  }

  const inspectionTarget = createMemo(() => (enabled() ? client() : undefined))
  createEffect(
    on(inspectionTarget, (target) => {
      if (target) void refresh()
    }),
  )
  onCleanup(invalidate)

  return {
    get latest() {
      return client() === owner ? state.latest : snapshots.get(client())
    },
    get loading() {
      return client() !== owner || state.loading
    },
    get error() {
      return client() === owner ? state.error : ""
    },
    refresh,
    replace(value: AgentBackendStatusResponse) {
      invalidate()
      owner = client()
      snapshots.set(owner, value)
      set({ latest: value, loading: false, error: "" })
    },
  }
}
