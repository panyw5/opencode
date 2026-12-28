import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import { BrowserWindow, Notification, app, clipboard, dialog, ipcMain, shell, webContents } from "electron"
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron"
import type { DesktopMenuAction } from "@opencode-ai/app/desktop-menu"

import type {
  InitStep,
  FatalRendererError,
  ServerReadyData,
  SqliteMigrationProgress,
  TitlebarTheme,
  UpdaterSettings,
  UpdaterState,
  WindowConfig,
  WslConfig,
} from "../preload/types"
import { browserController } from "./browser"
import { GptProProbe } from "./gpt-pro-probe"
import { GptProLoginServer } from "./gpt-pro-login-server"
import { launchGptProLogin } from "./gpt-pro-login-launcher"
import { getGptProCredentials } from "./gpt-pro-credentials"
import { gptProBridgeState, onGptProBridgeState } from "./gpt-pro-bridge-state"
import { getGptProSessionCoordinator, releaseGptProSessionCoordinator } from "./gpt-pro-session-coordinator"
import { gptProRuntimeSnapshot } from "./gpt-pro-runtime-snapshot"
import { GptProLoginTransaction } from "./gpt-pro-login-transaction"
import type { GptProCommand, GptProConfig } from "@opencode-ai/util/gpt-pro"
import { getGptProController } from "./gpt-pro-runtime"
import { runDesktopMenuAction } from "./desktop-menu-actions"
import { getAppLaunchPlan, getPowerShellLauncherArgs } from "./apps"
import { assertAttachmentBudget, createPickedFileAuthorizations } from "./attachment-picker"
import {
  abortExtraAgentTest,
  listExtraAgentServers,
  restartExtraAgent,
  testGenericagentBridge,
  testHermesBridge,
  testOpenclawBridge,
} from "./extra-agents"
import { getStore } from "./store"
import { getPromptHistoryStore, type PromptHistoryKind } from "./prompt-history"
import { cleanResourceTarget, getResourceUsage } from "./resource-usage"
import type { UpdaterController } from "./updater-controller"
import { createUpdaterSubscriptions } from "./updater-subscriptions"
import { getPinchZoomEnabled, setPinchZoomEnabled, setTitlebar, updateTitlebar } from "./windows"
import {
  createLocalFile,
  createTempMarkdownAttachment,
  deleteLocalFile,
  renameLocalFile,
  detectOpenclawConfig,
  filterDirectories,
  getConfigWorkspace,
  getCustomEditorPath,
  getDefaultEditor,
  getExtraAgentInfo,
  getGenericagentConfig,
  getHermesConfig,
  getOpenclawConfig,
  installCli,
  listConfigDirectory,
  listConfigFiles,
  listLocalDirectory,
  openInEditor,
  openInFinder,
  readLocalFile,
  statLocalFile,
  setCustomEditorPath,
  setDefaultEditor,
  setGenericagentConfig,
  setHermesConfig,
  setOpenclawConfig,
  writeLocalFile,
} from "./native"
import {
  cliAgentDescriptors,
  getCliAgent,
  getCliAgentInfo,
  getDshHome,
  getDshStoredApiKey,
  listDshPluginInventory,
  setCliAgent,
  setDshHome,
  setDshPluginEnabledState,
  testCliAgent,
} from "./cli-agents"
import { write as writeLog } from "./logging"
import { relaunchApp } from "./relaunch"
import { createSystemNotifications } from "./system-notifications"
import { exportSessionDocument } from "./session-document"
import { gitCommit, gitPush, gitStatus } from "./git"
import { trustedRendererWindow } from "./ipc-trust"

const pickerFilters = (ext?: string[]) => {
  if (!ext || ext.length === 0) return undefined
  return [{ name: "Files", extensions: ext }]
}

const pickedFiles = createPickedFileAuthorizations()

const gptProProbe = new GptProProbe(
  browserController,
  (message) => writeLog("gpt-pro", message),
  () => getGptProCredentials().profileID(),
)
const gptProSession = () =>
  getGptProSessionCoordinator(browserController, getGptProCredentials().profileID(), (message) =>
    writeLog("gpt-pro", message),
  )
const runtimeListeners = new Set<() => void>()
const runtimeSourceID = randomUUID()
let runtimeSequence = 0
const runtimeChanged = () => {
  runtimeSequence++
  for (const listener of runtimeListeners) listener()
}
let gptProLogin: GptProLoginServer | undefined
let gptProTransaction: GptProLoginTransaction | undefined
function loginTransaction() {
  return (gptProTransaction ??= new GptProLoginTransaction({
    controller: getGptProController(),
    credentials: getGptProCredentials(),
    browser: browserController,
    coordinator: (profile) =>
      getGptProSessionCoordinator(browserController, profile, (message) => writeLog("gpt-pro", message)),
    changed: runtimeChanged,
    log: (message) => writeLog("gpt-pro", message),
  }))
}

function loginConnection() {
  if (gptProLogin) return gptProLogin
  gptProLogin = new GptProLoginServer({
    extensionDirectory: app.isPackaged
      ? join(process.resourcesPath, "gpt-pro-login")
      : join(app.getAppPath(), "resources", "gpt-pro-login"),
    log: (message) => writeLog("gpt-pro", message),
    changed: runtimeChanged,
    importCookies: (cookies) => loginTransaction().import(cookies),
    imported: async () => {
      await gptProProbe.open()
    },
  })
  app.on("will-quit", () => gptProLogin?.cancel())
  return gptProLogin
}

async function openGptProLogin() {
  if (getGptProCredentials().status().phase === "storage_fault") await getGptProCredentials().recover()
  return launchGptProLogin(
    loginConnection(),
    (url) => shell.openExternal(url),
    (message) => writeLog("gpt-pro", message),
  )
}

type Deps = {
  killSidecar: () => Promise<void> | void
  reloadBackend: () => Promise<void> | void
  awaitInitialization: (sendStep: (step: InitStep) => void) => Promise<ServerReadyData>
  getWindowConfig: () => Promise<WindowConfig> | WindowConfig
  consumeInitialDeepLinks: () => Promise<string[]> | string[]
  getDefaultServerUrl: () => Promise<string | null> | string | null
  setDefaultServerUrl: (url: string | null) => Promise<void> | void
  getWslConfig: () => Promise<WslConfig>
  setWslConfig: (config: WslConfig) => Promise<void> | void
  getDisplayBackend: () => Promise<string | null>
  setDisplayBackend: (backend: string | null) => Promise<void> | void
  parseMarkdown: (markdown: string) => Promise<string> | string
  checkAppExists: (appName: string) => Promise<boolean> | boolean
  wslPath: (path: string, mode: "windows" | "linux" | null) => Promise<string>
  resolveAppPath: (appName: string) => Promise<string | null>
  loadingWindowComplete: () => void
  runUpdater: (alertOnFail: boolean) => Promise<void> | void
  checkUpdate: () => Promise<{ updateAvailable: boolean; version?: string; failed?: boolean; error?: string }>
  installUpdate: () => Promise<void> | void
  getUpdaterState: () => Promise<UpdaterState>
  getUpdaterSettings: () => Promise<UpdaterSettings>
  setUpdaterSettings: (settings: Partial<UpdaterSettings>) => Promise<UpdaterSettings>
  downloadUpdate: () => Promise<UpdaterState>
  pauseUpdate: () => Promise<void>
  resumeUpdate: () => Promise<UpdaterState>
  cancelUpdate: () => Promise<void>
  onUpdaterStateChanged: (listener: (state: UpdaterState) => void) => () => void
  setBackgroundColor: (color: string) => void
  exportDebugLogs: () => Promise<string>
  recordFatalRendererError: (error: FatalRendererError) => Promise<void> | void
}

function draftHashes(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.includes('"draftImage"')) return []
  const draft = JSON.parse(raw) as { prompt: { draftImage?: string }[] }
  return draft.prompt.flatMap((part) => part.draftImage ?? [])
}

// Delete bytes only after the replacement draft has been committed.
async function updateStore(name: string, key: string, value?: string) {
  const store = getStore(name)
  const previous = key.endsWith(":prompt") ? store.get(key) : undefined
  if (value === undefined) store.delete(key)
  else store.set(key, value)
  if (!previous) return
  try {
    const removed = draftHashes(previous).filter((hash) => !value?.includes(hash))
    if (removed.length) await getPromptHistoryStore().removeDraftImages(JSON.stringify([name, key]), removed)
  } catch (error) {
    writeLog("prompt-history", `draft cleanup failed error=${error}`, undefined, "warn")
  }
}

export function registerIpcHandlers(deps: Deps) {
  const notifications = createSystemNotifications({
    supported: () => Notification.isSupported(),
    create: (options) => new Notification(options),
    log: (message) =>
      writeLog(
        "notification",
        `${message} app=${app.getName()} packaged=${app.isPackaged} platform=${process.platform}`,
      ),
  })
  app.on("will-quit", () => notifications.dispose())
  ipcMain.handle("export-session-document", (event, input: unknown) => {
    const parent = trustedRendererWindow(event)
    if (!parent) throw new Error("Untrusted export sender")
    return exportSessionDocument(parent, input)
  })
  ipcMain.handle("git-status", (event, directory: unknown) => {
    if (!trustedRendererWindow(event)) throw new Error("Untrusted Git IPC sender")
    return gitStatus(directory)
  })
  ipcMain.handle("git-commit", (event, directory: unknown, input: unknown) => {
    if (!trustedRendererWindow(event)) throw new Error("Untrusted Git IPC sender")
    return gitCommit(directory, input)
  })
  ipcMain.handle("git-push", (event, directory: unknown, input: unknown) => {
    if (!trustedRendererWindow(event)) throw new Error("Untrusted Git IPC sender")
    return gitPush(directory, input)
  })
  getGptProController()
  // Startup is an explicit lifecycle operation, never a side effect of runtimeStatus.
  void getGptProCredentials().ready().then(runtimeChanged, runtimeChanged)
  const runtimeSnapshot = () => ({
    ...gptProRuntimeSnapshot({
      session: {
        ...gptProSession().snapshot(),
        import: { ...gptProSession().snapshot().import, candidateProfileID: gptProTransaction?.pendingProfileID() },
      },
      config: getGptProController().config(),
      login: loginConnection().status(),
      credentials: getGptProCredentials().status(),
      bridge: gptProBridgeState(),
      managed: getGptProController().importStatus(),
    }),
    sourceID: runtimeSourceID,
    sequence: runtimeSequence,
    executionStorage: getGptProController().storageStatus(),
  })
  const runtimeSubscriptions = new Map<string, () => void>()
  let observedSession = gptProSession()
  let sessionUnsubscribe = observedSession.subscribe(runtimeChanged)
  const runtimeCleanup = [
    getGptProController().subscribeState(runtimeChanged),
    onGptProBridgeState(runtimeChanged),
    getGptProCredentials().subscribe(() => {
      const current = gptProSession()
      if (current !== observedSession) {
        sessionUnsubscribe()
        observedSession = current
        sessionUnsubscribe = current.subscribe(runtimeChanged)
      }
      runtimeChanged()
    }),
    getGptProCredentials().onSessionChanged((id) =>
      getGptProSessionCoordinator(browserController, id).credentialsChanged(),
    ),
    getGptProCredentials().onProfileReleased((id) => {
      releaseGptProSessionCoordinator(browserController, id)
      gptProTransaction?.profileReleased(id)
    }),
    browserController.onViewClosed(() => {
      void getGptProCredentials()
        .collect((id) => browserController.getState().some((view) => view.profileID === id))
        .catch(() => writeLog("gpt-pro", "retired profile cleanup deferred"))
    }),
  ]
  app.once("will-quit", () => {
    runtimeCleanup.forEach((cleanup) => cleanup())
    runtimeSubscriptions.forEach((cleanup) => cleanup())
    runtimeListeners.clear()
    sessionUnsubscribe()
    observedSession.dispose()
  })
  ipcMain.handle("gpt-pro-runtime-subscribe", (event, subscriptionID: string) => {
    if (typeof subscriptionID !== "string" || subscriptionID.length > 100)
      throw new Error("Invalid runtime subscription")
    const sender = event.sender
    const key = `${sender.id}:${subscriptionID}`
    runtimeSubscriptions.get(key)?.()
    const listener = () => {
      if (!sender.isDestroyed()) sender.send("gpt-pro-runtime-changed", { subscriptionID, status: runtimeSnapshot() })
    }
    const cleanup = () => {
      runtimeListeners.delete(listener)
      runtimeSubscriptions.delete(key)
      sender.removeListener("destroyed", cleanup)
    }
    runtimeListeners.add(listener)
    runtimeSubscriptions.set(key, cleanup)
    sender.once("destroyed", cleanup)
    return runtimeSnapshot()
  })
  ipcMain.on("gpt-pro-runtime-unsubscribe", (event, subscriptionID: string) => {
    runtimeSubscriptions.get(`${event.sender.id}:${subscriptionID}`)?.()
  })
  const gptStateSubscriptions = new Map<string, () => void>()
  ipcMain.handle("gpt-pro-state-read", (_event, id: string) => getGptProController().stateRead(id))
  ipcMain.handle("gpt-pro-state-list", () => getGptProController().stateList())
  ipcMain.handle("gpt-pro-state-subscribe", (event, subscriptionID: string) => {
    if (typeof subscriptionID !== "string" || subscriptionID.length > 100) throw new Error("Invalid state subscription")
    const sender = event.sender
    const key = `${sender.id}:${subscriptionID}`
    gptStateSubscriptions.get(key)?.()
    const controller = getGptProController()
    const unsubscribe = controller.subscribeState((state) => {
      if (!sender.isDestroyed()) sender.send("gpt-pro-state-changed", { subscriptionID, state })
    })
    const cleanup = () => {
      unsubscribe()
      sender.removeListener("destroyed", cleanup)
      gptStateSubscriptions.delete(key)
    }
    gptStateSubscriptions.set(key, cleanup)
    sender.once("destroyed", cleanup)
    writeLog("gpt-pro", `[gpt-pro-state] renderer subscribed renderer=${sender.id}`)
    // Register before snapshotting: an update cannot fall into a handshake gap.
    return controller.stateList()
  })
  ipcMain.on("gpt-pro-state-unsubscribe", (event, subscriptionID: string) => {
    gptStateSubscriptions.get(`${event.sender.id}:${subscriptionID}`)?.()
  })
  ipcMain.handle("gpt-pro-config", () => getGptProController().config())
  ipcMain.handle("gpt-pro-set-config", (_event, config: GptProConfig) => {
    const result = getGptProController().setConfig(config)
    runtimeChanged()
    return result
  })
  ipcMain.handle("gpt-pro-command", (_event, command: GptProCommand) => getGptProController().command(command))
  ipcMain.handle("gpt-pro-attachment-preview", (_event, input: { id: string; attachmentID: string }) =>
    getGptProController().attachmentPreview(input),
  )
  ipcMain.handle("gpt-pro-list", () => getGptProController().list())
  ipcMain.handle("gpt-pro-open", async () => {
    await getGptProCredentials().ready()
    const pending = gptProTransaction?.pendingProfileID()
    if (pending && browserController.has(pending)) {
      return new GptProProbe(
        browserController,
        (message) => writeLog("gpt-pro", message),
        () => pending,
      ).open()
    }
    const status = await gptProProbe.open()
    return status
  })
  ipcMain.handle("gpt-pro-status", () => gptProProbe.status())
  ipcMain.handle("gpt-pro-inspect", () => gptProProbe.inspect())
  ipcMain.handle("gpt-pro-login", () => openGptProLogin())
  ipcMain.handle("gpt-pro-login-status", () => loginConnection().status())
  ipcMain.handle("gpt-pro-login-cancel", () => loginConnection().cancel())
  ipcMain.handle("gpt-pro-login-verify", async () => {
    await loginTransaction().verify()
    loginConnection().verified()
    return runtimeSnapshot()
  })
  ipcMain.handle("gpt-pro-runtime-status", runtimeSnapshot)
  ipcMain.handle("gpt-pro-storage-recover", async () => {
    await getGptProController().recoverStorage()
    runtimeChanged()
    return runtimeSnapshot()
  })
  ipcMain.handle("kill-sidecar", () => deps.killSidecar())
  ipcMain.handle("browser-open", (_event: IpcMainInvokeEvent, pageID: string, url: string) =>
    browserController.open(pageID, url),
  )
  ipcMain.handle("browser-acquire-display", (event: IpcMainInvokeEvent) =>
    browserController.acquireDisplay(BrowserWindow.fromWebContents(event.sender) ?? undefined),
  )
  ipcMain.handle("browser-display-state", () => browserController.getDisplayState())
  ipcMain.handle("browser-capture-preview", (_event, pageID: string) => browserController.capturePreview(pageID))
  ipcMain.handle("browser-update-display", (_event, frame) => browserController.updateDisplay(frame))
  ipcMain.handle("browser-release-display", (_event, lease: number) => browserController.releaseDisplay(lease))
  ipcMain.handle("browser-close", (_event: IpcMainInvokeEvent, pageID: string) => browserController.close(pageID))
  ipcMain.handle(
    "browser-navigate",
    (_event: IpcMainInvokeEvent, pageID: string, action: "back" | "forward" | "reload") => {
      // No ensure-create: navigating a missing view (tab closed, render crash)
      // must be a no-op, not a silently created blank view nobody drives.
      const cdp = browserController.cdp(pageID)
      if (!cdp) return
      if (action === "back") cdp.back()
      else if (action === "forward") cdp.forward()
      else cdp.reload()
    },
  )
  ipcMain.handle("browser-set-shared", (_event: IpcMainInvokeEvent, pageID: string, shared: boolean) =>
    browserController.setShared(pageID, shared),
  )
  ipcMain.handle("browser-get-state", () => browserController.getState())
  ipcMain.handle("browser-get-presentation", () => browserController.getPresentation())
  ipcMain.handle("browser-ack-presentation", (_event, id: number) => browserController.acknowledgePresentation(id))
  browserController.onPresented((request) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send("browser-presented", request)
    }
  })
  browserController.onViewState((state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send("browser-updated", state)
    }
  })
  browserController.onViewClosed((pageID, epoch, profileID) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send("browser-closed", pageID, epoch, profileID)
    }
  })
  ipcMain.handle("install-cli", () => installCli())
  ipcMain.handle("reload-backend", () => deps.reloadBackend())
  ipcMain.handle("await-initialization", (event: IpcMainInvokeEvent) => {
    const send = (step: InitStep) => event.sender.send("init-step", step)
    return deps.awaitInitialization(send)
  })
  ipcMain.handle("get-window-config", () => deps.getWindowConfig())
  ipcMain.handle("consume-initial-deep-links", () => deps.consumeInitialDeepLinks())
  ipcMain.handle("get-default-server-url", () => deps.getDefaultServerUrl())
  ipcMain.handle("set-default-server-url", (_event: IpcMainInvokeEvent, url: string | null) =>
    deps.setDefaultServerUrl(url),
  )
  ipcMain.handle("get-wsl-config", () => deps.getWslConfig())
  ipcMain.handle("set-wsl-config", (_event: IpcMainInvokeEvent, config: WslConfig) => deps.setWslConfig(config))
  ipcMain.handle("get-display-backend", () => deps.getDisplayBackend())
  ipcMain.handle("set-display-backend", (_event: IpcMainInvokeEvent, backend: string | null) =>
    deps.setDisplayBackend(backend),
  )
  ipcMain.handle("parse-markdown", (_event: IpcMainInvokeEvent, markdown: string) => deps.parseMarkdown(markdown))
  ipcMain.handle("check-app-exists", (_event: IpcMainInvokeEvent, appName: string) => deps.checkAppExists(appName))
  ipcMain.handle("wsl-path", (_event: IpcMainInvokeEvent, path: string, mode: "windows" | "linux" | null) =>
    deps.wslPath(path, mode),
  )
  ipcMain.handle("resolve-app-path", (_event: IpcMainInvokeEvent, appName: string) => deps.resolveAppPath(appName))
  ipcMain.on("loading-window-complete", () => deps.loadingWindowComplete())
  ipcMain.handle("run-updater", (_event: IpcMainInvokeEvent, alertOnFail: boolean) => deps.runUpdater(alertOnFail))
  ipcMain.handle("check-update", () => deps.checkUpdate())
  ipcMain.handle("install-update", () => deps.installUpdate())
  ipcMain.handle("get-updater-state", () => deps.getUpdaterState())
  ipcMain.handle("get-updater-settings", () => deps.getUpdaterSettings())
  ipcMain.handle("set-updater-settings", (_event: IpcMainInvokeEvent, settings: Partial<UpdaterSettings>) =>
    deps.setUpdaterSettings(settings),
  )
  ipcMain.handle("download-update", () => deps.downloadUpdate())
  ipcMain.handle("pause-update", () => deps.pauseUpdate())
  ipcMain.handle("resume-update", () => deps.resumeUpdate())
  ipcMain.handle("cancel-update", () => deps.cancelUpdate())

  const updaterSubs = createUpdaterSubscriptions()
  ipcMain.on("subscribe-updater-state", (event: IpcMainEvent, id: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    updaterSubs.set(
      win.id,
      id,
      deps.onUpdaterStateChanged((state) => {
        if (!win.isDestroyed()) win.webContents.send("updater-state-changed", id, state)
      }),
    )
    win.once("closed", () => updaterSubs.delete(win.id))
  })
  ipcMain.on("unsubscribe-updater-state", (event: IpcMainEvent, id: string) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) updaterSubs.delete(win.id, id)
  })
  ipcMain.handle("set-background-color", (_event: IpcMainInvokeEvent, color: string) => deps.setBackgroundColor(color))
  ipcMain.handle("export-debug-logs", () => deps.exportDebugLogs())
  ipcMain.handle("record-fatal-renderer-error", (_event: IpcMainInvokeEvent, error: FatalRendererError) =>
    deps.recordFatalRendererError(error),
  )
  ipcMain.handle("store-get", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    try {
      const store = getStore(name)
      const value = store.get(key)
      if (value === undefined || value === null) return null
      return typeof value === "string" ? value : JSON.stringify(value)
    } catch {
      return null
    }
  })
  ipcMain.handle("store-set", (_event: IpcMainInvokeEvent, name: string, key: string, value: string) => {
    return updateStore(name, key, value)
  })
  ipcMain.handle("store-delete", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    return updateStore(name, key)
  })
  ipcMain.handle("store-clear", (_event: IpcMainInvokeEvent, name: string) => {
    getStore(name).clear()
  })
  ipcMain.handle("store-keys", (_event: IpcMainInvokeEvent, name: string) => {
    const store = getStore(name)
    return Object.keys(store.store)
  })
  ipcMain.handle("store-length", (_event: IpcMainInvokeEvent, name: string) => {
    const store = getStore(name)
    return Object.keys(store.store).length
  })

  ipcMain.handle("get-resource-usage", () => getResourceUsage())
  ipcMain.handle("clean-resource-target", (_event: IpcMainInvokeEvent, id: string) => cleanResourceTarget(id))

  ipcMain.handle(
    "open-directory-picker",
    async (_event: IpcMainInvokeEvent, opts?: { multiple?: boolean; title?: string; defaultPath?: string }) => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory", ...(opts?.multiple ? ["multiSelections" as const] : []), "createDirectory"],
        title: opts?.title ?? "Choose a folder",
        defaultPath: opts?.defaultPath,
      })
      if (result.canceled) return null
      const paths = await Promise.all(
        result.filePaths.map(async (filePath) => realpath(filePath).catch(() => filePath)),
      )
      return opts?.multiple ? paths : paths[0]
    },
  )

  ipcMain.handle(
    "open-file-picker",
    async (
      event: IpcMainInvokeEvent,
      opts?: { multiple?: boolean; title?: string; defaultPath?: string; accept?: string[]; extensions?: string[] },
    ) => {
      const result = await dialog.showOpenDialog({
        properties: ["openFile", ...(opts?.multiple ? ["multiSelections" as const] : [])],
        title: opts?.title ?? "Choose a file",
        defaultPath: opts?.defaultPath,
        filters: pickerFilters(opts?.extensions),
      })
      if (result.canceled) return null
      const files = await Promise.all(
        result.filePaths.map(async (filePath) => ({
          path: filePath,
          name: basename(filePath),
          size: (await stat(filePath)).size,
        })),
      )
      assertAttachmentBudget(files)
      const token = pickedFiles.add(event.sender.id, result.filePaths)
      return { token, files }
    },
  )

  ipcMain.handle("read-picked-file", async (event: IpcMainInvokeEvent, token: string, filePath: string) => {
    return pickedFiles.read(event.sender.id, token, filePath)
  })

  ipcMain.handle("release-picked-files", (event: IpcMainInvokeEvent, token: string) => {
    pickedFiles.release(event.sender.id, token)
  })

  ipcMain.handle(
    "save-file-picker",
    async (_event: IpcMainInvokeEvent, opts?: { title?: string; defaultPath?: string }) => {
      const result = await dialog.showSaveDialog({
        title: opts?.title ?? "Save file",
        defaultPath: opts?.defaultPath,
      })
      if (result.canceled) return null
      return result.filePath ?? null
    },
  )

  ipcMain.on("open-link", (_event: IpcMainEvent, url: string) => {
    void shell.openExternal(url)
  })

  ipcMain.handle("open-path", async (_event: IpcMainInvokeEvent, path: string, app?: string) => {
    writeLog("open-path", "request received", { path, app: app ?? "default", platform: process.platform })
    try {
      if (!app) {
        writeLog("open-path", "opening with system default", { path })
        const result = await shell.openPath(path)
        if (result) throw new Error(result)
        writeLog("open-path", "system default open completed", { path })
        return
      }

      const plan = getAppLaunchPlan(path, app)
      writeLog("open-path", "application launch planned", {
        path,
        command: plan.command,
        mode: plan.mode,
        argumentCount: plan.mode === "wait" ? plan.args.length : 0,
      })

      if (plan.mode === "powershell") {
        const args = getPowerShellLauncherArgs(plan.command, plan.cwd)
        writeLog("open-path", "starting PowerShell launcher", { path, command: plan.command })
        await new Promise<void>((resolve, reject) => {
          execFile(plan.command, args, { windowsHide: true }, (error) => (error ? reject(error) : resolve()))
        })
        writeLog("open-path", "PowerShell window launched", { path, command: plan.command })
        return
      }

      await new Promise<void>((resolve, reject) => {
        execFile(plan.command, plan.args, (error) => (error ? reject(error) : resolve()))
      })
      writeLog("open-path", "application open completed", { path, command: plan.command })
    } catch (error) {
      writeLog(
        "open-path",
        "application open failed",
        { path, app: app ?? "default", error: error instanceof Error ? error.message : String(error) },
        "error",
      )
      throw error
    }
  })

  ipcMain.handle("save-draft-image", (_event, scope: string, dataUrl: string) =>
    getPromptHistoryStore().saveDraftImage(scope, dataUrl),
  )
  ipcMain.handle("read-draft-image", (_event, scope: string, hash: string) =>
    getPromptHistoryStore().readDraftImage(scope, hash),
  )
  ipcMain.handle("prompt-history-append", (_event: IpcMainInvokeEvent, kind: PromptHistoryKind, entry: string) =>
    getPromptHistoryStore().append(kind, entry),
  )
  ipcMain.handle(
    "prompt-history-page",
    (_event: IpcMainInvokeEvent, kind: PromptHistoryKind, offset: number, limit: number) =>
      getPromptHistoryStore().page(kind, offset, limit),
  )
  ipcMain.handle("open-in-finder", (_event: IpcMainInvokeEvent, path: string) => openInFinder(path))
  ipcMain.handle("open-in-editor", (_event: IpcMainInvokeEvent, editor: string, path: string) =>
    openInEditor(editor, path),
  )
  ipcMain.handle("get-custom-editor-path", () => getCustomEditorPath())
  ipcMain.handle("set-custom-editor-path", (_event: IpcMainInvokeEvent, path: string | null) =>
    setCustomEditorPath(path),
  )
  ipcMain.handle("get-default-editor", () => getDefaultEditor())
  ipcMain.handle("set-default-editor", (_event: IpcMainInvokeEvent, editor: string | null) => setDefaultEditor(editor))
  ipcMain.handle("filter-directories", (_event: IpcMainInvokeEvent, paths: string[]) => filterDirectories(paths))
  ipcMain.handle("list-config-files", (_event: IpcMainInvokeEvent, directory?: string | null) =>
    listConfigFiles(directory),
  )
  ipcMain.handle("read-local-file", (_event: IpcMainInvokeEvent, path: string) => readLocalFile(path))
  ipcMain.handle("stat-local-file", (_event: IpcMainInvokeEvent, path: string) => statLocalFile(path))
  ipcMain.handle("write-local-file", (_event: IpcMainInvokeEvent, path: string, content: string) =>
    writeLocalFile(path, content),
  )
  ipcMain.handle("create-local-file", (_event: IpcMainInvokeEvent, path: string, content: string) =>
    createLocalFile(path, content),
  )
  ipcMain.handle("delete-local-file", (_event: IpcMainInvokeEvent, path: string) => deleteLocalFile(path))
  ipcMain.handle("rename-local-file", (_event: IpcMainInvokeEvent, oldPath: string, newPath: string) =>
    renameLocalFile(oldPath, newPath),
  )
  ipcMain.handle(
    "create-temp-markdown-attachment",
    (_event: IpcMainInvokeEvent, directory: string, content: string, extension?: string) =>
      createTempMarkdownAttachment(directory, content, extension),
  )
  ipcMain.handle("get-config-workspace", () => getConfigWorkspace())
  ipcMain.handle("list-config-directory", (_event: IpcMainInvokeEvent, path: string) => listConfigDirectory(path))
  ipcMain.handle("list-local-directory", (_event: IpcMainInvokeEvent, path: string) => listLocalDirectory(path))
  ipcMain.handle("get-openclaw-config", () => getOpenclawConfig())
  ipcMain.handle("set-openclaw-config", (_event: IpcMainInvokeEvent, config) => setOpenclawConfig(config))
  ipcMain.handle("test-openclaw-config", (_event: IpcMainInvokeEvent, config) => testOpenclawBridge(config))
  ipcMain.handle("detect-openclaw-config", () => detectOpenclawConfig())
  ipcMain.handle("abort-openclaw-test", () => abortExtraAgentTest("openclaw"))
  ipcMain.handle("get-genericagent-config", () => getGenericagentConfig())
  ipcMain.handle("set-genericagent-config", (_event: IpcMainInvokeEvent, config) => setGenericagentConfig(config))
  ipcMain.handle("test-genericagent-config", (_event: IpcMainInvokeEvent, config) => testGenericagentBridge(config))
  ipcMain.handle("abort-genericagent-test", () => abortExtraAgentTest("genericagent"))
  ipcMain.handle("get-hermes-config", () => getHermesConfig())
  ipcMain.handle("set-hermes-config", (_event: IpcMainInvokeEvent, config) => setHermesConfig(config))
  ipcMain.handle("test-hermes-config", (_event: IpcMainInvokeEvent, config) => testHermesBridge(config))
  ipcMain.handle("abort-hermes-test", () => abortExtraAgentTest("hermes"))
  ipcMain.handle("cli-agents-list", () => {
    writeLog("cli-agents", `list pid=${process.pid} ids=${cliAgentDescriptors.map((agent) => agent.id).join(",")}`)
    return cliAgentDescriptors
  })
  ipcMain.handle("cli-agents-get", (_event: IpcMainInvokeEvent, id) => getCliAgent(id))
  ipcMain.handle("cli-agents-set", (_event: IpcMainInvokeEvent, id, config) => setCliAgent(id, config))
  ipcMain.handle("cli-agents-test", (_event: IpcMainInvokeEvent, id, config) => testCliAgent(id, config))
  ipcMain.handle("cli-agents-info", (_event: IpcMainInvokeEvent, id, config) => getCliAgentInfo(id, config))
  ipcMain.handle("cli-agents-dsh-home-get", (_event: IpcMainInvokeEvent, config) => getDshHome(config))
  ipcMain.handle("cli-agents-dsh-home-set", (_event: IpcMainInvokeEvent, config, update) => setDshHome(config, update))
  ipcMain.handle("cli-agents-dsh-api-key-get", (_event: IpcMainInvokeEvent, config) => getDshStoredApiKey(config))
  ipcMain.handle("cli-agents-dsh-plugins-list", (_event: IpcMainInvokeEvent, config, profile) =>
    listDshPluginInventory(config, profile),
  )
  ipcMain.handle("cli-agents-dsh-plugin-set-enabled", (_event: IpcMainInvokeEvent, config, input) =>
    setDshPluginEnabledState(config, input),
  )
  ipcMain.handle("list-extra-agent-servers", () => listExtraAgentServers())
  ipcMain.handle("restart-extra-agent", (_event: IpcMainInvokeEvent, id) => restartExtraAgent(id))
  ipcMain.handle("get-extra-agent-info", (_event: IpcMainInvokeEvent, id, config) => getExtraAgentInfo(id, config))

  ipcMain.handle("read-clipboard-image", () => {
    const image = clipboard.readImage()
    if (image.isEmpty()) return null
    const buffer = image.toPNG().buffer
    const size = image.getSize()
    return { buffer, width: size.width, height: size.height }
  })

  ipcMain.handle("show-notification", (event, title: unknown, body?: unknown, href?: unknown, attention?: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || event.senderFrame !== event.sender.mainFrame) {
      writeLog("notification", "rejected notification from non-window renderer")
      return
    }
    notifications.show(window, title, body, href, attention)
  })
  ipcMain.handle("claim-notification", (_event, key: unknown) => notifications.claim(key))

  ipcMain.handle("open-notification-settings", async () => {
    const url =
      process.platform === "darwin"
        ? "x-apple.systempreferences:com.apple.Notifications-Settings.extension"
        : process.platform === "win32"
          ? "ms-settings:notifications"
          : undefined
    writeLog("notification", `open-system-settings platform=${process.platform} supported=${!!url}`)
    if (url) await shell.openExternal(url)
  })

  ipcMain.handle("get-window-count", () => BrowserWindow.getAllWindows().length)

  ipcMain.handle("get-window-focused", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isFocused() ?? false
  })

  ipcMain.handle("set-window-focus", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.focus()
  })

  ipcMain.handle("show-window", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.show()
  })

  ipcMain.on("relaunch", () => {
    writeLog("lifecycle", "renderer relaunch cleanup started")
    let completed = false
    const finish = (reason: "complete" | "deadline" | "failed") => {
      if (completed) return
      completed = true
      clearTimeout(deadline)
      if (reason === "deadline") writeLog("lifecycle", "renderer relaunch cleanup deadline reached", undefined, "warn")
      if (reason === "failed") writeLog("lifecycle", "renderer relaunch cleanup failed", undefined, "warn")
      relaunchApp(app)
      app.exit(0)
    }
    const deadline = setTimeout(() => finish("deadline"), 15_000)
    void Promise.resolve()
      .then(() => deps.killSidecar())
      .catch(() => {
        finish("failed")
      })
      .then(() => finish("complete"))
  })

  ipcMain.handle("get-zoom-factor", (event: IpcMainInvokeEvent) => event.sender.getZoomFactor())
  ipcMain.handle("set-zoom-factor", (event: IpcMainInvokeEvent, factor: number) => {
    event.sender.setZoomFactor(factor)
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    updateTitlebar(win)
  })
  ipcMain.handle("get-pinch-zoom-enabled", () => getPinchZoomEnabled())
  ipcMain.handle("set-pinch-zoom-enabled", (_event: IpcMainInvokeEvent, enabled: boolean) => {
    setPinchZoomEnabled(enabled)
  })
  ipcMain.handle("set-titlebar", (event: IpcMainInvokeEvent, theme: TitlebarTheme) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    setTitlebar(win, theme)
  })
  ipcMain.handle("run-desktop-menu-action", (event: IpcMainInvokeEvent, action: DesktopMenuAction) => {
    runDesktopMenuAction(BrowserWindow.fromWebContents(event.sender), action)
  })

  ipcMain.handle(
    "fetch-external",
    async (
      _event: IpcMainInvokeEvent,
      url: string,
      options?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      return new Promise<{ ok: boolean; status: number; statusText: string; body: string }>((resolve, reject) => {
        const urlObj = new URL(url)
        const isHttps = urlObj.protocol === "https:"
        const lib = isHttps ? require("https") : require("http")

        const reqOptions = {
          hostname: urlObj.hostname,
          port: urlObj.port || (isHttps ? 443 : 80),
          path: urlObj.pathname + urlObj.search,
          method: options?.method || "GET",
          headers: options?.headers || {},
        }

        const req = lib.request(reqOptions, (res: any) => {
          let body = ""
          res.on("data", (chunk: Buffer) => {
            body += chunk.toString()
          })
          res.on("end", () => {
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              statusText: res.statusMessage || "",
              body,
            })
          })
        })

        req.on("error", (err: Error) => {
          reject(err)
        })

        if (options?.body) {
          req.write(options.body)
        }

        req.end()
      })
    },
  )
}

export function sendSqliteMigrationProgress(win: BrowserWindow, progress: SqliteMigrationProgress) {
  win.webContents.send("sqlite-migration-progress", progress)
}

export function sendMenuCommand(win: BrowserWindow, id: string) {
  if (id === "sessionTabs.close") {
    const focused = webContents.getFocusedWebContents()
    const partition = browserController.focusedPartition(focused?.id, win)
    writeLog(
      "keyboard",
      `close-tab route focused=${focused?.id ?? "none"} partition=${partition ?? "none"} target=${partition ? "browser" : "renderer"}`,
    )
    if (partition) id = "browserTabs.close"
  }
  win.webContents.send("menu-command", id)
  writeLog("keyboard", `menu-command sent id=${id}`)
}

export function sendDeepLinks(win: BrowserWindow, urls: string[]) {
  win.webContents.send("deep-link", urls)
}
