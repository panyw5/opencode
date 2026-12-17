import type {
  Config,
  OpencodeClient,
  Path,
  Project,
  ProviderAuthResponse,
  ProviderListResponse,
  Todo,
} from "@opencode-ai/sdk/v2/client"
import { showToast } from "@opencode-ai/ui/toast"
import { getFilename } from "@opencode-ai/core/util/path"
import { retry } from "@opencode-ai/core/util/retry"
import type { SetStoreFunction, Store } from "solid-js/store"
import type { State, VcsCache } from "./types"
import { cmp, normalizeProviderList } from "./utils"
import { formatServerError } from "@/utils/server-errors"
import { projectOwner } from "@/pages/layout/helpers"

// Minimal type for bootstrap - actual GlobalStore has more fields (rootByDomain, projectByDomain, etc.)
// but bootstrap only needs to set these core fields
type GlobalStoreMinimal = {
  ready: boolean
  path: Path
  project: Project[]
  config: Config
  provider: ProviderListResponse
}

function waitForPaint() {
  return new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    const timer = setTimeout(finish, 50)
    if (typeof requestAnimationFrame !== "function") return
    requestAnimationFrame(() => {
      clearTimeout(timer)
      finish()
    })
  })
}

// Yield past the active session's first-page `/overview` fetch so secondary
// directory metadata (agents, commands, providers, mcp, lsp) does not saturate
// Chromium's 6-connection HTTP/1.1 per-origin pool during a session switch.
function waitForSlowBootstrap() {
  return new Promise<void>((resolve) => {
    if (typeof window === "undefined") {
      resolve()
      return
    }
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      resolve()
    }
    const requestIdle = Reflect.get(window, "requestIdleCallback") as typeof window.requestIdleCallback | undefined
    if (requestIdle) {
      const id = requestIdle.call(window, finish, { timeout: 450 })
      timer = setTimeout(() => {
        const cancelIdle = Reflect.get(window, "cancelIdleCallback") as typeof window.cancelIdleCallback | undefined
        cancelIdle?.call(window, id)
        finish()
      }, 500)
      return
    }
    timer = setTimeout(finish, 250)
  })
}

// Shared with global-sync's directory-unavailable handling: bootstrapping a
// directory that no longer exists on the current server (removed remote,
// deleted local folder, stale history) is expected noise, not an error to
// surface.
export function isMissingDirectoryError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err)
  return (
    message.includes("DirectoryNotFound") || message.includes("ENOENT") || message.includes("no such file or directory")
  )
}

function errors(list: PromiseSettledResult<unknown>[]) {
  return list.filter((item): item is PromiseRejectedResult => item.status === "rejected").map((item) => item.reason)
}

function logBootstrapErrors(phase: string, directory: string, list: unknown[]) {
  for (const error of list) {
    const cause =
      error instanceof Error && typeof error.cause === "object" && error.cause !== null ? error.cause : undefined
    const details = cause as
      | { method?: string; status?: number; statusText?: string; url?: string; body?: unknown }
      | undefined
    console.error(
      `[global-sync] bootstrap request failed phase=${phase} directory=${directory} method=${details?.method ?? "?"} status=${details?.status ?? "?"} statusText=${details?.statusText ?? "?"} url=${details?.url ?? "?"} error=${error instanceof Error ? error.message : String(error)} stack=${error instanceof Error ? (error.stack ?? "") : ""} body=${stringifyLogValue(details?.body)}`,
    )
  }
}

function stringifyLogValue(value: unknown) {
  if (value === undefined) return "undefined"
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function runAll(list: Array<() => Promise<unknown>>) {
  return Promise.allSettled(list.map((item) => item()))
}

function showErrors(input: {
  errors: unknown[]
  title: string
  translate: (key: string, vars?: Record<string, string | number>) => string
  formatMoreCount: (count: number) => string
}) {
  if (input.errors.length === 0) return
  const message = formatServerError(input.errors[0], input.translate)
  const more = input.errors.length > 1 ? input.formatMoreCount(input.errors.length - 1) : ""
  showToast({
    variant: "error",
    title: input.title,
    description: message + more,
  })
}

export async function bootstrapGlobal(input: {
  globalSDK: OpencodeClient
  requestFailedTitle: string
  translate: (key: string, vars?: Record<string, string | number>) => string
  formatMoreCount: (count: number) => string
  // Accept any SetStoreFunction-like function that can set the minimal fields
  // In practice this is SetStoreFunction<GlobalStore> which includes more fields
  setGlobalStore: ((...args: unknown[]) => unknown) & {
    <K extends keyof GlobalStoreMinimal>(key: K, value: GlobalStoreMinimal[K]): void
  }
}) {
  const fast = [
    () =>
      retry(() =>
        input.globalSDK.path.get().then((x) => {
          input.setGlobalStore("path", x.data!)
        }),
      ),
    () =>
      retry(() =>
        input.globalSDK.project.list().then((x) => {
          const projects = (x.data ?? [])
            .filter((p) => !!p?.id)
            .filter((p) => !!p.worktree && !p.worktree.includes("opencode-test"))
            .slice()
            .sort((a, b) => cmp(a.id, b.id))
          input.setGlobalStore("project", projects)
        }),
      ),
    () =>
      retry(() =>
        input.globalSDK.global.config.get().then((x) => {
          input.setGlobalStore("config", x.data!)
        }),
      ),
    () =>
      retry(() =>
        input.globalSDK.provider.list().then((x) => {
          const data = normalizeProviderList(x.data!)
          input.setGlobalStore("provider", data)
        }),
      ),
  ]

  const slow: Array<() => Promise<unknown>> = []

  const _fastErrs = errors(await runAll(fast))
  showErrors({
    errors: _fastErrs,
    title: input.requestFailedTitle,
    translate: input.translate,
    formatMoreCount: input.formatMoreCount,
  })
  await waitForPaint()
  const _slowErrs = errors(await runAll(slow))
  showErrors({
    errors: _slowErrs,
    title: input.requestFailedTitle,
    translate: input.translate,
    formatMoreCount: input.formatMoreCount,
  })
  input.setGlobalStore("ready", true)
}

function projectID(directory: string, projects: Project[]) {
  return projectOwner(directory, projects)?.project.id
}

export function upsertProject(projects: Project[], project: Project) {
  const next = projects.filter((item) => item.id !== project.id)
  return [...next, project].sort((a, b) => cmp(a.id, b.id))
}

export async function bootstrapDirectory(input: {
  directory: string
  sdk: OpencodeClient
  store: Store<State>
  setStore: SetStoreFunction<State>
  vcsCache: VcsCache
  setProject?: (projects: Project[]) => void
  translate: (key: string, vars?: Record<string, string | number>) => string
  refreshSessionStatuses: () => Promise<void>
  refreshInteractions: () => Promise<void>
  /** Shared GET /config for this connection and project; defaults to a direct request. */
  loadConfig?: () => Promise<Config | undefined>
  global: {
    config: Config
    project: Project[]
    provider: ProviderListResponse
  }
}) {
  const loading = input.store.status !== "complete"
  let configLoaded = false
  let projects = input.global.project
  const seededProject = projectID(input.directory, projects)
  if (seededProject) input.setStore("project", seededProject)
  if (input.store.provider.all.length === 0 && input.global.provider.all.length > 0) {
    input.setStore("provider", input.global.provider)
  }
  if (Object.keys(input.store.config).length === 0 && Object.keys(input.global.config).length > 0) {
    input.setStore("config", input.global.config)
  }
  if (loading) input.setStore("status", "partial")

  const fast = [
    () =>
      retry(() =>
        (input.loadConfig?.() ?? input.sdk.config.get().then((x) => x.data)).then((config) => {
          if (!config) return
          input.setStore("config", config)
          configLoaded = true
        }),
      ),
    () =>
      retry(() =>
        input.sdk.path.get().then((x) => {
          input.setStore("path", x.data!)
          const next = projectID(x.data?.directory ?? input.directory, projects)
          if (next) input.setStore("project", next)
        }),
      ),
    () => retry(input.refreshSessionStatuses),
    () =>
      retry(() =>
        input.sdk.vcs.get().then((x) => {
          const next = x.data
          input.setStore("vcs", next)
          input.vcsCache.setStore("value", next)
        }),
      ),
  ]

  const slow = [
    () => retry(() => input.sdk.app.agents().then((x) => input.setStore("agent", x.data ?? []))),
    () => retry(() => input.sdk.command.list().then((x) => input.setStore("command", x.data ?? []))),
    () => retry(input.refreshInteractions),
    () =>
      retry(() =>
        input.sdk.provider.list().then((x) => {
          const data = normalizeProviderList(x.data!)
          input.setStore("provider", data)
        }),
      ),
    () => retry(() => input.sdk.mcp.status().then((x) => input.setStore("mcp", x.data!))),
    () => retry(() => input.sdk.lsp.status().then((x) => input.setStore("lsp", x.data!))),
  ]

  const errs = errors(await runAll(fast))
  if (errs.length > 0) {
    logBootstrapErrors("fast", input.directory, errs)
    if (isMissingDirectoryError(errs[0])) {
      // The directory no longer exists on this server (removed remote, deleted
      // local folder, stale history). Rethrow so the caller can mark it
      // unavailable instead of retrying and toasting on every boot.
      console.debug(`[global-sync] bootstrap skipped directory=${input.directory} reason=directory-missing`)
      throw errs[0]
    }
    console.error("Failed to bootstrap instance", errs[0])
    const project = getFilename(input.directory)
    showToast({
      variant: "error",
      title: input.translate("toast.project.reloadFailed.title", { project }),
      description: formatServerError(errs[0], input.translate),
    })
  }

  await waitForSlowBootstrap()
  const slowErrs = errors(await runAll(slow))
  if (slowErrs.length > 0) {
    logBootstrapErrors("slow", input.directory, slowErrs)
    if (isMissingDirectoryError(slowErrs[0])) {
      console.debug(`[global-sync] bootstrap skipped directory=${input.directory} reason=directory-missing`)
      throw slowErrs[0]
    }
    console.error("Failed to finish bootstrap instance", slowErrs[0])
    const project = getFilename(input.directory)
    showToast({
      variant: "error",
      title: input.translate("toast.project.reloadFailed.title", { project }),
      description: formatServerError(slowErrs[0], input.translate),
    })
  }

  const complete = errs.length === 0 && slowErrs.length === 0
  if (loading && complete) input.setStore("status", "complete")
  return complete && configLoaded
}
