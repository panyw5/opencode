// @refresh reload

import {
  ACCEPTED_FILE_EXTENSIONS,
  ACCEPTED_FILE_TYPES,
  AppBaseProviders,
  AppInterface,
  handleNotificationClick,
  loadLocaleDict,
  normalizeLocale,
  type ExtraAgentId,
  type Locale,
  type Platform,
  PlatformProvider,
  ServerConnection,
  useCommand,
} from "@opencode-ai/app"
import type { SshServersState } from "@opencode-ai/app/ssh/types"
import * as Sentry from "@sentry/solid"
import type { AsyncStorage } from "@solid-primitives/storage"
import { createMemoryHistory, MemoryRouter, type BaseRouterProps } from "@solidjs/router"
import { createEffect, createResource, createSignal, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import pkg from "../../package.json"
import { findInPage } from "../find-in-page"
import { desktopApi } from "./api"
import { initI18n, t } from "./i18n"
import { createLocalBackendTransport } from "./local-backend-transport"
import { QuitConfirmHost } from "./quit-confirm"
import { convertWslPath } from "./wsl/path"
import { readySshConnections } from "./ssh/connections"
import { resetZoom, setPinchZoomEnabled, webviewZoom, zoomIn, zoomOut } from "./webview-zoom"
import "./styles.css"
import { useTheme } from "@opencode-ai/ui/theme"
import type { ExtraAgentServer, LocalBackendState } from "../preload/types"

const root = document.getElementById("root")
if (import.meta.env.DEV && !(root instanceof HTMLElement)) {
  throw new Error(t("error.dev.rootNotFound"))
}

if (import.meta.env.DEV) {
  const warn = console.warn.bind(console)
  const solidDndCleanupWarnings = [
    "Cannot remove transformer from nonexistent droppable with id:",
    "Cannot remove nonexistent droppable with id:",
    "Cannot remove nonexistent draggable with id:",
  ]
  console.warn = (...args: unknown[]) => {
    const first = args[0]
    if (typeof first === "string" && solidDndCleanupWarnings.some((prefix) => first.startsWith(prefix))) return
    warn(...args)
  }
}

if (import.meta.env.VITE_SENTRY_DSN) {
  Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT ?? import.meta.env.MODE,
    release: import.meta.env.VITE_SENTRY_RELEASE ?? `desktop@${pkg.version}`,
    initialScope: {
      tags: {
        platform: "desktop",
      },
    },
    integrations: (integrations) => {
      return integrations.filter(
        (i) =>
          i.name !== "Breadcrumbs" &&
          !(
            import.meta.env.OPENCODE_CHANNEL === "prod" &&
            (i.name === "GlobalHandlers" || i.name === "BrowserApiErrors")
          ),
      )
    },
  })
}

void initI18n()

const deepLinkEvent = "opencode:deep-link"
const lastActiveUrlKey = "opencode.desktop.last-active-url"

const emitDeepLinks = (urls: string[]) => {
  if (urls.length === 0) return
  window.__OPENCODE__ ??= {}
  const pending = window.__OPENCODE__.deepLinks ?? []
  window.__OPENCODE__.deepLinks = [...pending, ...urls]
  window.dispatchEvent(new CustomEvent(deepLinkEvent, { detail: { urls } }))
}

const listenForDeepLinks = () => {
  void desktopApi.consumeInitialDeepLinks().then((urls) => emitDeepLinks(urls))
  return desktopApi.onDeepLink((urls) => emitDeepLinks(urls))
}

function getLastActiveUrl() {
  if (typeof localStorage !== "object") return "/"
  try {
    const value = localStorage.getItem(lastActiveUrlKey)
    if (value?.startsWith("/") && !value.startsWith("//")) return value
  } catch {}
  return "/"
}

function setLastActiveUrl(value: string) {
  if (typeof localStorage !== "object") return
  try {
    localStorage.setItem(lastActiveUrlKey, value)
  } catch {}
}

function DesktopMemoryRouter(props: BaseRouterProps) {
  const history = createMemoryHistory()
  const initialUrl = getLastActiveUrl()
  if (initialUrl !== "/") history.set({ value: initialUrl, replace: true, scroll: false })
  onCleanup(history.listen(setLastActiveUrl))
  return <MemoryRouter {...props} history={history} />
}

const createPlatform = (
  refreshExtraAgents: () => Promise<unknown> | unknown,
  backend: { fetch: typeof fetch; state: () => LocalBackendState },
): Platform => {
  const os = (() => {
    const ua = navigator.userAgent
    if (ua.includes("Mac")) return "macos"
    if (ua.includes("Windows")) return "windows"
    if (ua.includes("Linux")) return "linux"
    return undefined
  })()

  const isWslEnabled = async () => {
    if (os !== "windows") return false
    return desktopApi
      .getWslConfig()
      .then((config) => config.enabled)
      .catch(() => false)
  }

  const wslHome = async () => {
    if (!(await isWslEnabled())) return undefined
    return desktopApi.wslPath("~", "windows").catch(() => undefined)
  }

  const handleWslPicker = async <T extends string | string[]>(result: T | null): Promise<T | null> => {
    if (!result || !(await isWslEnabled())) return result
    if (Array.isArray(result)) {
      return Promise.all(
        result.map((path) => convertWslPath({ path, mode: "linux", convert: desktopApi.wslPath })),
      ) as any
    }
    return convertWslPath({ path: result, mode: "linux", convert: desktopApi.wslPath }) as any
  }

  const runDesktopMenuAction: Platform["runDesktopMenuAction"] = (action) => {
    switch (action) {
      case "view.resetZoom":
        resetZoom()
        return
      case "view.zoomIn":
        zoomIn()
        return
      case "view.zoomOut":
        zoomOut()
        return
    }

    return desktopApi.runDesktopMenuAction(action)
  }

  // electron-store rewrites the whole file synchronously on the main thread for
  // every set (~6ms for the layout store). A panel drag changes the layout on
  // every frame, so uncoalesced writes kept the main process busy and delayed
  // every other IPC message (including the native browser view's bounds) by
  // ~100ms. Writes to the same name+key are merged: the newest value is sent
  // after a short quiet period, never later than STORE_MAX_WAIT_MS.
  const STORE_QUIET_MS = 300
  const STORE_MAX_WAIT_MS = 1000
  const pendingWrites = new Map<
    string,
    {
      name: string
      key: string
      value: string
      first: number
      timer: ReturnType<typeof setTimeout>
      waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>
    }
  >()
  const flushWrite = (id: string) => {
    const entry = pendingWrites.get(id)
    if (!entry) return
    pendingWrites.delete(id)
    clearTimeout(entry.timer)
    void desktopApi.storeSet(entry.name, entry.key, entry.value).then(
      () => entry.waiters.forEach((waiter) => waiter.resolve()),
      (error) => entry.waiters.forEach((waiter) => waiter.reject(error)),
    )
  }
  const flushAllWrites = () => {
    for (const id of [...pendingWrites.keys()]) flushWrite(id)
  }
  const dropWrites = (match: (entry: { name: string; key: string }) => boolean) => {
    for (const [id, entry] of [...pendingWrites]) {
      if (!match(entry)) continue
      clearTimeout(entry.timer)
      pendingWrites.delete(id)
      entry.waiters.forEach((waiter) => waiter.resolve())
    }
  }
  const writeItem = (name: string, key: string, value: string) =>
    new Promise<void>((resolve, reject) => {
      const id = `${name}\u0000${key}`
      const previous = pendingWrites.get(id)
      if (previous) clearTimeout(previous.timer)
      const first = previous?.first ?? Date.now()
      const wait = Math.max(0, Math.min(STORE_QUIET_MS, first + STORE_MAX_WAIT_MS - Date.now()))
      pendingWrites.set(id, {
        name,
        key,
        value,
        first,
        timer: setTimeout(() => flushWrite(id), wait),
        waiters: [...(previous?.waiters ?? []), { resolve, reject }],
      })
    })
  window.addEventListener("pagehide", flushAllWrites)
  window.addEventListener("beforeunload", flushAllWrites)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushAllWrites()
  })

  const storage = (() => {
    const cache = new Map<string, AsyncStorage>()

    const createStorage = (name: string) => {
      const api: AsyncStorage & { keys: () => Promise<string[]> } = {
        getItem: (key: string) => {
          const pending = pendingWrites.get(`${name}\u0000${key}`)
          return pending ? Promise.resolve(pending.value) : desktopApi.storeGet(name, key)
        },
        setItem: (key: string, value: string) => writeItem(name, key, value),
        removeItem: async (key: string) => {
          dropWrites((entry) => entry.name === name && entry.key === key)
          await desktopApi.storeDelete(name, key)
        },
        clear: async () => {
          dropWrites((entry) => entry.name === name)
          await desktopApi.storeClear(name)
        },
        key: async (index: number) => {
          flushAllWrites()
          return (await desktopApi.storeKeys(name))[index]
        },
        keys: async () => {
          const stored = await desktopApi.storeKeys(name)
          const pendingForStore: string[] = []
          for (const entry of pendingWrites.values()) {
            if (entry.name === name) pendingForStore.push(entry.key)
          }
          return pendingForStore.length === 0 ? stored : Array.from(new Set([...stored, ...pendingForStore]))
        },
        getLength: () => {
          flushAllWrites()
          return desktopApi.storeLength(name)
        },
        get length() {
          return api.getLength()
        },
      }
      return api
    }

    return (name = "default.dat") => {
      const cached = cache.get(name)
      if (cached) return cached
      const api = createStorage(name)
      cache.set(name, api)
      return api
    }
  })()

  return {
    platform: "desktop",
    remoteAccess: desktopApi.remoteAccess,
    os,
    version: pkg.version,

    async openDirectoryPickerDialog(opts) {
      const defaultPath = await wslHome()
      const result = await desktopApi.openDirectoryPicker({
        multiple: opts?.multiple ?? false,
        title: opts?.title ?? t("desktop.dialog.chooseFolder"),
        defaultPath,
      })
      return await handleWslPicker(result)
    },

    async openFilePickerDialog(opts) {
      const result = await desktopApi.openFilePicker({
        multiple: opts?.multiple ?? false,
        title: opts?.title ?? t("desktop.dialog.chooseFile"),
        accept: opts?.accept ?? ACCEPTED_FILE_TYPES,
        extensions: opts?.extensions ?? ACCEPTED_FILE_EXTENSIONS,
      })
      if (!result) return handleWslPicker(null)
      // Extract paths from token-authorized result and release authorization
      const paths = result.files.map((f) => f.path)
      desktopApi.releasePickedFiles(result.token)
      const pathResult = opts?.multiple ? paths : (paths[0] ?? null)
      return handleWslPicker(pathResult)
    },

    async saveFilePickerDialog(opts) {
      const result = await desktopApi.saveFilePicker({
        title: opts?.title ?? t("desktop.dialog.saveFile"),
        defaultPath: opts?.defaultPath,
      })
      return handleWslPicker(result)
    },

    openLink(url: string) {
      desktopApi.openLink(url)
    },
    async openPath(path: string, app?: string) {
      if (os === "windows") {
        const resolvedApp = app ? await desktopApi.resolveAppPath(app).catch(() => null) : null
        const resolvedPath = await (async () => {
          if (await isWslEnabled()) {
            return convertWslPath({ path, mode: "windows", convert: desktopApi.wslPath })
          }
          return path
        })()
        return desktopApi.openPath(resolvedPath, resolvedApp ?? undefined)
      }
      return desktopApi.openPath(path, app)
    },

    openInFinder: (path: string) => desktopApi.openInFinder(path),

    openInVscode: (path: string) => desktopApi.openInEditor("vscode", path),

    openInEditor: (editor: string, path: string) => desktopApi.openInEditor(editor, path),
    gitStatus: (directory) => desktopApi.gitStatus(directory),
    gitCommit: (directory, input) => desktopApi.gitCommit(directory, input),
    gitPush: (directory, input) => desktopApi.gitPush(directory, input),

    getCustomEditorPath: () => desktopApi.getCustomEditorPath(),

    setCustomEditorPath: (path) => desktopApi.setCustomEditorPath(path),

    getDefaultEditor: () => desktopApi.getDefaultEditor(),

    setDefaultEditor: (editor) => desktopApi.setDefaultEditor(editor),

    reloadBackend: async () => {
      await desktopApi.reloadBackend()
      // The native state notification also covers unexpected exits.
      if (!desktopApi.onLocalBackendState) window.dispatchEvent(new Event("opencode:backend-reloaded"))
    },
    localBackendState: backend.state,
    onSystemWake: (listener) => desktopApi.onSystemWake?.(listener) ?? (() => {}),

    back() {
      window.history.back()
    },

    forward() {
      window.history.forward()
    },

    storage,
    draftImages: {
      save: desktopApi.saveDraftImage,
      read: desktopApi.readDraftImage,
    },
    promptHistory: {
      append: (kind, entry) => desktopApi.promptHistoryAppend(kind, entry),
      page: (kind, offset, limit) => desktopApi.promptHistoryPage(kind, offset, limit),
    },

    checkUpdate: async () => {
      const config = await desktopApi.getWindowConfig().catch(() => ({ updaterEnabled: false }))
      if (!config.updaterEnabled) return { updateAvailable: false }
      return desktopApi.checkUpdate()
    },

    getUpdaterState: () => desktopApi.getUpdaterState(),
    getUpdaterSettings: () => desktopApi.getUpdaterSettings(),
    setUpdaterSettings: (settings) => desktopApi.setUpdaterSettings(settings),
    onUpdaterStateChanged: (listener) => desktopApi.onUpdaterStateChanged(listener),
    downloadUpdate: () => desktopApi.downloadUpdate(),
    pauseUpdate: () => desktopApi.pauseUpdate(),
    resumeUpdate: () => desktopApi.resumeUpdate(),
    cancelUpdate: () => desktopApi.cancelUpdate(),

    updateAndRestart: async () => {
      const config = await desktopApi.getWindowConfig().catch(() => ({ updaterEnabled: false }))
      if (!config.updaterEnabled) return
      await desktopApi.installUpdate()
    },

    exportSessionDocument: (input) => desktopApi.exportSessionDocument(input),
    exportDebugLogs: () => desktopApi.exportDebugLogs(),

    resourceUsage: () => desktopApi.getResourceUsage(),

    cleanResourceTarget: (id) => desktopApi.cleanResourceTarget(id),

    recordFatalRendererError: (error) => desktopApi.recordFatalRendererError(error),

    restart: async () => {
      await desktopApi.killSidecar().catch(() => undefined)
      desktopApi.relaunch()
    },

    openNotificationSettings:
      typeof desktopApi.openNotificationSettings === "function"
        ? () => desktopApi.openNotificationSettings()
        : undefined,

    notify: async (title, description, href, options) => {
      console.debug(`[notification] sending native notification linked=${!!href} attention=${!!options?.attention}`)
      try {
        await desktopApi.showNotification(title, description, href, options?.attention)
      } catch (error) {
        console.error(`[notification] native IPC failed error=${String(error)}`)
      }
    },
    claimNotification:
      typeof desktopApi.claimNotification === "function" ? (key) => desktopApi.claimNotification(key) : undefined,

    fetch: backend.fetch,

    fetchExternal: async (input, init) => {
      const url = input instanceof Request ? input.url : typeof input === "string" ? input : input.toString()
      const method = init?.method || "GET"
      const headers: Record<string, string> = {}
      if (init?.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((value, key) => {
            headers[key] = value
          })
        } else if (Array.isArray(init.headers)) {
          init.headers.forEach(([key, value]) => {
            headers[key] = value
          })
        } else {
          Object.assign(headers, init.headers)
        }
      }

      const result = await desktopApi.fetchExternal(url, {
        method,
        headers,
        body: init?.body ? String(init.body) : undefined,
      })

      return {
        ok: result.ok,
        status: result.status,
        statusText: result.statusText,
        headers: new Headers(),
        json: async () => JSON.parse(result.body),
        text: async () => result.body,
        blob: async () => new Blob([result.body]),
        arrayBuffer: async () => new TextEncoder().encode(result.body).buffer,
        formData: async () => {
          throw new Error("formData not supported")
        },
        clone: () => {
          throw new Error("clone not supported")
        },
        body: null,
        bodyUsed: false,
        redirected: false,
        type: "basic" as ResponseType,
        url,
      } as any as Response
    },

    getWslEnabled: () => isWslEnabled(),

    setWslEnabled: async (enabled) => {
      await desktopApi.setWslConfig({ enabled })
    },

    wslServers: desktopApi.wslServers,

    sshServers: desktopApi.sshServers,

    async listRemoteDirectory(target, path) {
      return desktopApi.sshServers.listRemoteDirectory(target, path)
    },

    async validateRemoteDirectory(target, path) {
      return desktopApi.sshServers.validateRemoteDirectory(target, path)
    },

    getDefaultServer: async () => {
      const url = await desktopApi.getDefaultServerUrl().catch(() => null)
      if (!url) return null
      return ServerConnection.Key.make(url)
    },

    setDefaultServer: async (url: string | null) => {
      await desktopApi.setDefaultServerUrl(url)
    },

    getDisplayBackend: async () => {
      return desktopApi.getDisplayBackend().catch(() => null)
    },

    setDisplayBackend: async (backend) => {
      await desktopApi.setDisplayBackend(backend)
    },

    parseMarkdown: (markdown: string) => desktopApi.parseMarkdownCommand(markdown),

    webviewZoom,

    getPinchZoomEnabled: () => desktopApi.getPinchZoomEnabled(),

    setPinchZoomEnabled,

    runDesktopMenuAction,

    checkAppExists: async (appName: string) => {
      return desktopApi.checkAppExists(appName)
    },

    filterDirectories: (paths: string[]) => desktopApi.filterDirectories(paths),

    // Guarded like statLocalFile: HMR can hot-reload this module against an
    // older preload bundle that predates the extension-archive channel.
    extensionArchiveDigest:
      typeof desktopApi.extensionArchiveDigest === "function"
        ? (path: string) => desktopApi.extensionArchiveDigest(path)
        : undefined,
    extensionArchiveOp:
      typeof desktopApi.extensionArchiveOp === "function"
        ? (op: "prepare" | "commit" | "status" | "cancel" | "cleanup-retained", payload: Record<string, unknown>) =>
            desktopApi.extensionArchiveOp(op, payload)
        : undefined,
    extensionArchiveDownload:
      typeof desktopApi.extensionArchiveDownload === "function"
        ? (url: string) => desktopApi.extensionArchiveDownload(url)
        : undefined,
    extensionArchiveStage:
      typeof desktopApi.extensionArchiveStage === "function"
        ? (bytes: Uint8Array) => desktopApi.extensionArchiveStage(bytes)
        : undefined,
    extensionArchiveCleanup:
      typeof desktopApi.extensionArchiveCleanup === "function"
        ? (path: string) => desktopApi.extensionArchiveCleanup(path)
        : undefined,

    async find(query, dir) {
      return findInPage(query, dir)
    },

    listConfigFiles: (directory?: string | null) => desktopApi.listConfigFiles(directory),

    readLocalFile: (path: string) => desktopApi.readLocalFile(path),

    // Guarded: HMR can hot-reload this module against an older preload bundle
    // that predates statLocalFile (preload only refreshes on app restart).
    statLocalFile:
      typeof desktopApi.statLocalFile === "function" ? (path: string) => desktopApi.statLocalFile(path) : undefined,

    writeLocalFile: (path: string, content: string) => desktopApi.writeLocalFile(path, content),

    createLocalFile: (path: string, content: string) => desktopApi.createLocalFile(path, content),

    deleteLocalFile: (path: string) => desktopApi.deleteLocalFile(path),

    renameLocalFile: (oldPath: string, newPath: string) => desktopApi.renameLocalFile(oldPath, newPath),

    createTempMarkdownAttachment:
      typeof desktopApi.createTempMarkdownAttachment === "function"
        ? (directory: string, content: string, extension?: string) =>
            desktopApi.createTempMarkdownAttachment(directory, content, extension)
        : undefined,

    getConfigWorkspace: () => desktopApi.getConfigWorkspace(),

    listConfigDirectory: (path: string) => desktopApi.listConfigDirectory(path),

    listLocalDirectory: (path: string) => desktopApi.listLocalDirectory(path),

    getOpenclawConfig: () => desktopApi.getOpenclawConfig(),

    setOpenclawConfig: async (config) => {
      await desktopApi.setOpenclawConfig(config)
      await refreshExtraAgents?.()
    },

    testOpenclawConfig: (config) => desktopApi.testOpenclawConfig(config),

    detectOpenclawConfig: () => desktopApi.detectOpenclawConfig(),

    abortOpenclawTest: () => desktopApi.abortOpenclawTest(),

    getGenericagentConfig: () => desktopApi.getGenericagentConfig(),

    setGenericagentConfig: async (config) => {
      await desktopApi.setGenericagentConfig(config)
      await refreshExtraAgents?.()
    },

    testGenericagentConfig: (config) => desktopApi.testGenericagentConfig(config),

    abortGenericagentTest: () => desktopApi.abortGenericagentTest(),

    restartExtraAgent:
      typeof desktopApi.restartExtraAgent === "function"
        ? async (id: ExtraAgentId) => {
            await desktopApi.restartExtraAgent(id)
            await refreshExtraAgents?.()
          }
        : undefined,

    getHermesConfig: () => desktopApi.getHermesConfig(),

    setHermesConfig: async (config) => {
      await desktopApi.setHermesConfig(config)
      await refreshExtraAgents?.()
    },

    testHermesConfig: (config) => desktopApi.testHermesConfig(config),

    abortHermesTest: () => desktopApi.abortHermesTest(),

    cliAgents: desktopApi.cliAgents,
    gptPro: desktopApi.gptPro,

    getExtraAgentInfo:
      typeof desktopApi.getExtraAgentInfo === "function"
        ? (id, config) => desktopApi.getExtraAgentInfo(id, config)
        : undefined,

    async readClipboardImage() {
      const image = await desktopApi.readClipboardImage().catch(() => null)
      if (!image) return null
      const blob = new Blob([image.buffer], { type: "image/png" })
      return new File([blob], `pasted-image-${Date.now()}.png`, {
        type: "image/png",
      })
    },
  }
}

let menuTrigger = null as null | ((id: string) => void)
desktopApi.onMenuCommand((id) => {
  menuTrigger?.(id)
})
desktopApi.onWindowsShortcut((shortcut) => {
  if (shortcut !== "ctrl+comma") return
  document.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: ",",
      code: "Comma",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }),
  )
})
listenForDeepLinks()

const rendererFault = (kind: "error" | "unhandledrejection", value: unknown, location = "") => {
  const detail = value instanceof Error ? (value.stack ?? value.message) : String(value)
  console.error(`[renderer-fault] kind=${kind}${location ? ` location=${location}` : ""} detail=${detail}`)
}

window.addEventListener("error", (event) => {
  const location = `${event.filename || "unknown"}:${event.lineno}:${event.colno}`
  rendererFault("error", event.error ?? event.message, location)
})
window.addEventListener("unhandledrejection", (event) => rendererFault("unhandledrejection", event.reason))

render(() => {
  onMount(() => {
    // HMR can update the renderer before the preload bridge is restarted.
    if (typeof desktopApi.onNotificationClick !== "function") {
      console.warn("[notification] native click bridge unavailable; restart desktop to update preload")
      return
    }
    onCleanup(
      desktopApi.onNotificationClick((href) => {
        console.debug(`[notification] navigating from native notification linked=${!!href}`)
        handleNotificationClick(href)
      }),
    )
  })
  const [extraAgentVersion, setExtraAgentVersion] = createSignal(0)
  let refreshExtraAgents: (() => Promise<ExtraAgentServer[] | undefined>) | undefined
  const [backendState, setBackendState] = createSignal<LocalBackendState>("ready")
  const backendTransport = createLocalBackendTransport((request) => fetch(request), (line) => console.debug(line))
  const updateBackendState = (state: LocalBackendState) => {
    backendTransport.setState(state)
    setBackendState(state)
  }
  let receivedBackendState = false
  const unsubscribeBackend = desktopApi.onLocalBackendState?.((state) => {
    receivedBackendState = true
    updateBackendState(state)
  })
  if (unsubscribeBackend) onCleanup(unsubscribeBackend)
  void desktopApi.getLocalBackendState?.().then((state) => {
    if (!receivedBackendState) updateBackendState(state)
  }).catch((error) => console.warn(`[local-backend] initial state unavailable error=${String(error)}`))
  const platform = createPlatform(async () => {
    if (refreshExtraAgents) {
      await refreshExtraAgents()
      return
    }
    setExtraAgentVersion((value) => value + 1)
  }, { fetch: backendTransport.fetch, state: backendState })
  const [windowConfig] = createResource(() => desktopApi.getWindowConfig().catch(() => ({ updaterEnabled: false })))
  const loadLocale = async () => {
    const current = await platform.storage?.("opencode.global.dat").getItem("language")
    const legacy = current ? undefined : await platform.storage?.().getItem("language.v1")
    const raw = current ?? legacy
    if (!raw) return
    const locale = raw.match(/"locale"\s*:\s*"([^"]+)"/)?.[1]
    if (!locale) return
    const next = normalizeLocale(locale)
    if (next !== "en") await loadLocaleDict(next)
    return next satisfies Locale
  }

  const [windowCount] = createResource(() => desktopApi.getWindowCount())

  // Fetch sidecar credentials (available immediately, before health check)
  const [sidecar] = createResource(async () => {
    const data = await desktopApi.awaitInitialization(() => undefined)
    backendTransport.setOrigin(data.url)
    return data
  })

  // Mirror the main-process SSH servers state so ready hosts become connections.
  const [sshServersState, setSshServersState] = createSignal<SshServersState | undefined>(undefined)
  const [sshStateReady, setSshStateReady] = createSignal(false)
  onMount(() => {
    void desktopApi.sshServers
      .getState()
      .then(setSshServersState)
      .catch(() => undefined)
      .finally(() => setSshStateReady(true))
    const unsub = desktopApi.sshServers.subscribe((event) => setSshServersState(event.state))
    onCleanup(unsub)
  })
  const [extraAgents, extraAgentActions] = createResource(extraAgentVersion, () =>
    desktopApi.listExtraAgentServers().catch(() => []),
  )
  refreshExtraAgents = async () => {
    const next = extraAgentActions.refetch()
    if (!next) return extraAgents.latest
    return Promise.resolve(next)
  }
  // Runtime extra-agent refreshes should update server state without remounting the app shell.
  const extraAgentsInitialLoading = () => extraAgents.loading && extraAgents.latest === undefined

  const [defaultServer] = createResource(() =>
    platform.getDefaultServer?.().then((url) => {
      if (url) return ServerConnection.key({ type: "http", http: { url } })
    }),
  )
  const [locale] = createResource(loadLocale)

  const servers = () => {
    const data = sidecar()
    if (!data) return []
    const server: ServerConnection.Sidecar = {
      displayName: "Local Server",
      type: "sidecar",
      variant: "base",
      http: {
        url: data.url,
        username: data.username ?? undefined,
        password: data.password ?? undefined,
      },
    }
    return [
      server,
      ...readySshConnections(sshServersState()),
      ...extraAgentConnections(extraAgents.latest ?? []),
    ] as ServerConnection.Any[]
  }

  function handleClick(e: MouseEvent) {
    const link = (e.target as HTMLElement).closest("a.external-link") as HTMLAnchorElement | null
    if (link?.href) {
      e.preventDefault()
      platform.openLink(link.href)
    }
  }

  function Inner() {
    const cmd = useCommand()
    menuTrigger = (id) => cmd.trigger(id, "menu")

    const theme = useTheme()

    onMount(() => {
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key.toLowerCase() !== "f") return

        console.debug(
          `[desktop-find-shortcut] capture key=${event.key} code=${event.code} meta=${event.metaKey} ctrl=${event.ctrlKey} shift=${event.shiftKey} alt=${event.altKey}`,
        )
        const handled = cmd.dispatchKeybind(event, ["page.find", "session.content.search"])
        console.debug(`[desktop-find-shortcut] handled=${handled === true}`)
        if (handled) event.stopPropagation()
      }

      window.addEventListener("keydown", onKeyDown, { capture: true })
      onCleanup(() => window.removeEventListener("keydown", onKeyDown, { capture: true }))
    })

    createEffect(() => {
      theme.themeId()
      theme.mode()
      const bg = getComputedStyle(document.documentElement).getPropertyValue("--background-base").trim()
      if (bg) {
        void desktopApi.setBackgroundColor(bg)
      }
    })

    return null
  }

  onMount(() => {
    document.addEventListener("click", handleClick)
    onCleanup(() => {
      document.removeEventListener("click", handleClick)
    })
  })

  return (
    <PlatformProvider value={platform}>
      <AppBaseProviders locale={locale.latest}>
        <Show
          when={
            !defaultServer.loading &&
            !sidecar.loading &&
            !extraAgentsInitialLoading() &&
            !windowConfig.loading &&
            !windowCount.loading &&
            !locale.loading &&
            // SSH connections arrive via IPC; wait once so a default server
            // pointing at an SSH host can resolve before the app mounts.
            sshStateReady()
          }
        >
          {(_) => {
            return (
              <AppInterface
                defaultServer={defaultServer.latest ?? ServerConnection.Key.make("sidecar")}
                servers={servers()}
                router={DesktopMemoryRouter}
              >
                <Inner />
                <QuitConfirmHost />
              </AppInterface>
            )
          }}
        </Show>
      </AppBaseProviders>
    </PlatformProvider>
  )
}, root!)

function extraAgentConnections(items: ExtraAgentServer[]): ServerConnection.Http[] {
  return items.map((item) => ({
    displayName: extraAgentLabel(item.id),
    integration: item.id,
    type: "http",
    http: {
      url: item.url,
      username: item.username ?? undefined,
      password: item.password ?? undefined,
    },
  }))
}

function extraAgentLabel(id: ExtraAgentServer["id"]) {
  if (id === "openclaw") return "OpenClaw"
  if (id === "hermes") return "Hermes"
  return "GenericAgent"
}
