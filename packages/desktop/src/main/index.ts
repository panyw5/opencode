import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import * as http from "node:http"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import type { Event } from "electron"
import { app, BrowserWindow, dialog, ipcMain, net, powerMonitor } from "electron"

import contextMenu from "electron-context-menu"

import type { InitStep, LocalBackendState, ServerReadyData, SqliteMigrationProgress, WslConfig } from "../preload/types"
import { browserController, USER_PARTITION, warmupBrowserSession } from "./browser"
import { activeGptProConsultations, prepareGptProQuit } from "./gpt-pro-runtime"
import { confirmQuitIfActive, resolveQuitLocale } from "./quit-confirm"
import { registerQuitConfirmIpc, showRendererQuitConfirm } from "./quit-confirm-ipc"
import { BridgeClient } from "./browser-bridge-client"
import { checkAppExists, resolveAppPath, wslPath } from "./apps"
import { CHANNEL, UPDATER_ENABLED } from "./constants"
import { configureExtraAgentStartupPaths, reloadExtraAgents } from "./extra-agents"
import { forwardInitializationFailure } from "./initialization"
import { registerIpcHandlers, sendDeepLinks, sendMenuCommand, sendSqliteMigrationProgress } from "./ipc"
import { exportDebugLogs, initCrashReporter, initLogging, startNetLog, write as writeLog } from "./logging"
import { parseMarkdown } from "./markdown"
import { createMenu } from "./menu"
import {
  getDefaultServerUrl,
  getWslConfig,
  preferAppEnv,
  setDefaultServerUrl,
  setWslConfig,
  spawnLocalServer,
  type SidecarListener,
} from "./server"
import { resolveDesktopStartupPaths } from "./server-env"
import { createWslServersController, type WslServersController } from "./wsl/servers"
import { spawnWslSidecar } from "./wsl/sidecar"
import { registerWslIpcHandlers } from "./wsl/ipc"
import { createSshServersController } from "./ssh/servers"
import { spawnSshSidecar } from "./ssh/sidecar"
import { readRemoteAuthContent } from "./ssh/auth"
import { readRemoteConfigContent } from "./ssh/remote-daemon"
import { configRoot } from "./native-path"
import { registerSshIpcHandlers } from "./ssh/ipc"
import { createManagedSshKeys } from "./ssh/keys"
import { registerExtensionArchiveIpcHandlers, type ExtensionArchiveServer } from "./extension-archive"
import type { ExtensionArchiveOp, LocalSidecarServer } from "./server"
import {
  createLoadingWindow,
  createMainWindow,
  isAppActive,
  registerRendererProtocol,
  setRelaunchHandler,
  setBackgroundColor,
  setDockIcon,
} from "./windows"
import { migrate } from "./migrate"
import { getStore } from "./store"
import { checkUpdate, checkForUpdates, installUpdate, setupAutoUpdater, getUpdaterController } from "./updater"
import { DEFAULT_UPDATER_SETTINGS } from "./updater-controller"
import { Deferred, Effect, Fiber } from "effect"
import { bundledCliPath } from "./native"
import { createRemoteAccessController } from "./remote/controller"
import { registerRemoteIpc } from "./remote/ipc"
import { relaunchApp } from "./relaunch"

const APP_NAMES: Record<string, string> = {
  dev: "OpenCode Dev",
  beta: "OpenCode Beta",
  prod: "OpenCode",
}
const APP_IDS: Record<string, string> = {
  dev: "ai.opencode.desktop.dev",
  beta: "ai.opencode.desktop.beta",
  prod: "ai.opencode.desktop",
}
const TEST_ONBOARDING = process.env.OPENCODE_TEST_ONBOARDING === "1"
const jsCallStackFeature = "DocumentPolicyIncludeJSCallStacksInCrashReports"
const DATABASE_UPGRADE_PROMPT_KEY = "databaseUpgradePrompt.20260710"

let logger: ReturnType<typeof initLogging>
let mainWindow: BrowserWindow | null = null
let server: SidecarListener | null = null
let extensionArchiveChannel: LocalSidecarServer["extensionArchive"] | null = null
let isQuitting = false
let sidecarGeneration = 0
let localBackendState: LocalBackendState = "ready"
let remoteUpstream: { url: string; username: string; password: string } | undefined
let remoteAccessController: ReturnType<typeof createRemoteAccessController> | undefined
let quitCleanupComplete = false
let quitConfirming = false
let quitCleanup: Promise<void> | undefined

const initEmitter = new EventEmitter()
let initStep: InitStep = { phase: "server_waiting" }

const pendingDeepLinks: string[] = []

function useEnvProxy() {
  try {
    callSetGlobalProxyFromEnv(http)
  } catch (error) {
    logger.warn("failed to load proxy environment", error)
  }
}

function callSetGlobalProxyFromEnv(nodeHttp: object) {
  // Electron 41.2 runs Node 24.14.1; latest @types/node@24 is 24.12.2.
  const setGlobalProxyFromEnv: unknown = Reflect.get(nodeHttp, "setGlobalProxyFromEnv")
  if (typeof setGlobalProxyFromEnv !== "function") return
  setGlobalProxyFromEnv.call(nodeHttp)
}

function emitDeepLinks(urls: string[]) {
  if (urls.length === 0) return
  pendingDeepLinks.push(...urls)
  if (mainWindow) sendDeepLinks(mainWindow, urls)
}

function setInitStep(step: InitStep) {
  initStep = step
  logger.log("init step", { step })
  initEmitter.emit("step", step)
}

function setLocalBackendState(state: LocalBackendState) {
  if (localBackendState === state) return
  localBackendState = state
  writeLog("utility", `renderer sidecar state=${state} generation=${sidecarGeneration}`)
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return
  mainWindow.webContents.send("local-backend-state", state)
}

async function killSidecar() {
  remoteUpstream = undefined
  await remoteAccessController?.setUpstream(undefined)
  if (!server) return
  if (localBackendState === "ready") setLocalBackendState("stopping")
  const current = server
  server = null
  await current.stop()
}

async function quitBackends() {
  await prepareGptProQuit().catch(() =>
    writeLog("lifecycle", "GPT-Pro durable shutdown failed; previous checkpoints retained", undefined, "warn"),
  )
  await killBackends()
}

async function killBackends() {
  await remoteAccessController?.close()
  await Promise.all([killSidecar(), reloadExtraAgents()])
}

function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  const upsert = (key: string) => {
    const items = (process.env[key] ?? "")
      .split(",")
      .map((value: string) => value.trim())
      .filter((value: string) => Boolean(value))

    for (const host of loopback) {
      if (items.some((value: string) => value.toLowerCase() === host)) continue
      items.push(host)
    }

    process.env[key] = items.join(",")
  }

  upsert("NO_PROXY")
  upsert("no_proxy")
}

const main = Effect.gen(function* () {
  contextMenu({ showSaveImageAs: true, showLookUpSelection: false, showSearchWithGoogle: false })

  // on macOS apps run in `/` which can cause issues with ripgrep
  try {
    process.chdir(homedir())
  } catch {}

  process.env.OPENCODE_DISABLE_EMBEDDED_WEB_UI = "true"

  const appId = app.isPackaged ? APP_IDS[CHANNEL] : "ai.opencode.desktop.dev"
  const onboardingTestRoot = ((): string | undefined => {
    if (!TEST_ONBOARDING) return undefined

    const root = join(tmpdir(), `opencode-onboarding-${randomUUID()}`)
    rmSync(root, { recursive: true, force: true })
    ;["data", "config", "cache", "state", "desktop", "session"].forEach((dir) =>
      mkdirSync(join(root, dir), { recursive: true }),
    )
    // Restart tests need a database that survives the utility process, but
    // must never touch the normal desktop or CLI database.
    process.env.OPENCODE_DB = !app.isPackaged && process.env.OPENCODE_TEST_PERSIST_DB === "1"
      ? join(root, "data", "restart-test.db")
      : ":memory:"
    process.env.XDG_DATA_HOME = join(root, "data")
    process.env.XDG_CONFIG_HOME = join(root, "config")
    process.env.XDG_CACHE_HOME = join(root, "cache")
    process.env.XDG_STATE_HOME = join(root, "state")
    return root
  })()
  app.setName(app.isPackaged ? APP_NAMES[CHANNEL] : "OpenCode Dev")
  app.setAppUserModelId(appId)
  app.setPath(
    "userData",
    onboardingTestRoot ? join(onboardingTestRoot, "desktop") : join(app.getPath("appData"), appId),
  )
  if (onboardingTestRoot) app.setPath("sessionData", join(onboardingTestRoot, "session"))
  const startupPaths = resolveDesktopStartupPaths({ userDataPath: app.getPath("userData") })
  logger = initLogging({ sidecarDataHome: startupPaths.sidecarDataHome })
  remoteAccessController = createRemoteAccessController({
    workerPath: join(import.meta.dirname, "remote-worker.js"),
    webRoot: app.isPackaged
      ? join(process.resourcesPath, "remote-web")
      : join(app.getAppPath(), "resources", "remote-web"),
    getUpstream: () => remoteUpstream,
    getEnabled: () => getStore().get("remote-access.enabled") === true,
    setEnabled: (enabled) => getStore().set("remote-access.enabled", enabled),
    log: (message) => writeLog("remote", message),
  })
  initCrashReporter()

  try {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system")])])
  } catch (error) {
    logger.warn("failed to load system certificates", error)
  }

  logger.log("app starting", {
    version: app.getVersion(),
    packaged: app.isPackaged,
    onboardingTest: Boolean(onboardingTestRoot),
  })

  ensureLoopbackNoProxy()
  useEnvProxy()
  app.commandLine.appendSwitch("proxy-bypass-list", "<-loopback>")
  const features = app.commandLine.getSwitchValue("enable-features")
  app.commandLine.appendSwitch("enable-features", features ? `${jsCallStackFeature},${features}` : jsCallStackFeature)
  if (!app.isPackaged) {
    const cdpPort = process.env.OPENCODE_CDP_PORT?.trim() || "9222"
    app.commandLine.appendSwitch("remote-debugging-port", cdpPort)
    app.commandLine.appendSwitch("remote-allow-origins", "*")
    // Dev helper for environments where the Chromium sandbox/GPU cannot initialize
    // (e.g. launching from restricted agent shells): OPENCODE_DEV_NO_SANDBOX=1
    if (process.env.OPENCODE_DEV_NO_SANDBOX === "1") {
      app.commandLine.appendSwitch("no-sandbox")
      app.commandLine.appendSwitch("disable-gpu")
    }
  }

  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  configureExtraAgentStartupPaths(startupPaths)
  const cliPath = yield* Effect.promise(() => bundledCliPath())
  logger.log("bundled CLI resolved", { path: cliPath })
  preferAppEnv(startupPaths, cliPath)

  app.on("second-instance", (_event: Event, argv: string[]) => {
    const urls = argv.filter((arg: string) => arg.startsWith("opencode://"))
    if (urls.length) {
      logger.log("deep link received via second-instance", { urls })
      emitDeepLinks(urls)
    }
    if (mainWindow) {
      mainWindow.show()
      mainWindow.focus()
    }
  })

  app.on("open-url", (event: Event, url: string) => {
    event.preventDefault()
    logger.log("deep link received via open-url", { url })
    emitDeepLinks([url])
  })

  app.on("before-quit", (event) => {
    if (quitCleanupComplete) return
    event.preventDefault()
    if (quitConfirming || quitCleanup) return
    quitConfirming = true
    const startCleanup = () => {
      isQuitting = true
      quitCleanup = quitBackends()
        .catch(() => {
          writeLog("lifecycle", "quit cleanup failed", undefined, "warn")
        })
        .finally(() => {
          quitCleanupComplete = true
          app.quit()
        })
    }
    void confirmQuitIfActive({
      getUpstream: () => (server ? remoteUpstream : undefined),
      getConsultations: () => activeGptProConsultations(),
      getLocale: () =>
        resolveQuitLocale(
          getStore("opencode.global.dat").get("language") ?? getStore("default.dat").get("language.v1"),
          app.getLocale(),
        ),
      showRendererDialog: (view) => showRendererQuitConfirm(mainWindow, view),
      showDialog: (options) => {
        const parent = BrowserWindow.getFocusedWindow() ?? mainWindow
        if (parent && !parent.isDestroyed()) return dialog.showMessageBox(parent, options)
        return dialog.showMessageBox(options)
      },
      log: (message, meta, level) => writeLog("lifecycle", message, meta, level),
    })
      .catch((error) => {
        writeLog("lifecycle", "quit confirmation failed; proceeding with quit", { error: String(error) }, "warn")
        return true
      })
      .then((confirmed) => {
        quitConfirming = false
        if (!confirmed) {
          writeLog("lifecycle", "quit cancelled by user")
          return
        }
        startCleanup()
      })
  })

  app.on("will-quit", () => {
    isQuitting = true
  })

  app.on("child-process-gone", (_event, details) => {
    writeLog("utility", "child process gone", { details }, "error")
  })

  app.on("render-process-gone", (_event, webContents, details) => {
    writeLog(
      "window",
      "app render process gone",
      { url: webContents.isDestroyed() ? "<destroyed>" : webContents.getURL(), details },
      "error",
    )
  })

  setRelaunchHandler(() => {
    isQuitting = true
    void quitBackends().finally(() => {
      relaunchApp(app)
      app.exit(0)
    })
  })

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      isQuitting = true
      void quitBackends().finally(() => app.exit(0))
    })
  }

  const serverReady = Deferred.makeUnsafe<ServerReadyData, unknown>()
  const bridgeClient = new BridgeClient(browserController)
  const loadingComplete = Deferred.makeUnsafe<void>()
  let reloadBackend: () => Promise<void> = async () => {
    throw new Error("Backend reload is not ready")
  }

  // Registering IPC handlers constructs the GPT-Pro credential profiles, which
  // call session.fromPartition(). Electron throws "Session can only be received
  // when app is ready" if that happens before readiness, so await it first.
  yield* Effect.promise(() => app.whenReady())

  ipcMain.handle("get-local-backend-state", () => localBackendState)
  registerQuitConfirmIpc()
  registerIpcHandlers({
    killSidecar: () => killBackends(),
    reloadBackend: () => reloadBackend(),
    awaitInitialization: Effect.fnUntraced(
      function* (sendStep) {
        sendStep(initStep)
        const listener = (step: InitStep) => sendStep(step)
        initEmitter.on("step", listener)
        try {
          logger.log("awaiting server ready")
          const res = yield* Deferred.await(serverReady)
          logger.log("server ready", { url: res.url })
          return res
        } finally {
          initEmitter.off("step", listener)
        }
      },
      (e) => Effect.runPromise(e),
    ),
    getWindowConfig: () => ({ updaterEnabled: UPDATER_ENABLED }),
    consumeInitialDeepLinks: () => pendingDeepLinks.splice(0),
    getDefaultServerUrl: () => getDefaultServerUrl(),
    setDefaultServerUrl: (url) => setDefaultServerUrl(url),
    getWslConfig: () => Promise.resolve(getWslConfig()),
    setWslConfig: (config: WslConfig) => setWslConfig(config),
    getDisplayBackend: async () => null,
    setDisplayBackend: async () => undefined,
    parseMarkdown: async (markdown) => parseMarkdown(markdown),
    checkAppExists: (appName) => checkAppExists(appName),
    wslPath: async (path, mode) => wslPath(path, mode),
    resolveAppPath: async (appName) => resolveAppPath(appName),
    loadingWindowComplete: () => Deferred.doneUnsafe(loadingComplete, Effect.void),
    runUpdater: async (alertOnFail) => checkForUpdates(alertOnFail, killBackends),
    checkUpdate: async () => checkUpdate(),
    installUpdate: async () => installUpdate(killBackends),
    getUpdaterState: async () => {
      const ctrl = getUpdaterController()
      return ctrl ? ctrl.getState() : { status: "disabled" }
    },
    getUpdaterSettings: async () => {
      const ctrl = getUpdaterController()
      return ctrl ? ctrl.getSettings() : { ...DEFAULT_UPDATER_SETTINGS }
    },
    setUpdaterSettings: async (settings) => {
      const ctrl = getUpdaterController()
      return ctrl ? ctrl.setSettings(settings) : { ...DEFAULT_UPDATER_SETTINGS, ...settings }
    },
    downloadUpdate: async () => (await getUpdaterController()?.download()) ?? { status: "disabled" },
    pauseUpdate: async () => getUpdaterController()?.pause(),
    resumeUpdate: async () => (await getUpdaterController()?.resume()) ?? { status: "disabled" },
    cancelUpdate: async () => getUpdaterController()?.cancel(),
    onUpdaterStateChanged: (listener) => {
      const ctrl = getUpdaterController()
      return ctrl ? ctrl.subscribe(listener) : () => {}
    },
    setBackgroundColor: (color) => setBackgroundColor(color),
    exportDebugLogs: () => exportDebugLogs(),
    recordFatalRendererError: (error) => writeLog("renderer", "fatal renderer error", { ...error }, "error"),
  })
  registerRemoteIpc(remoteAccessController, () => mainWindow)

  const wslController: WslServersController = createWslServersController(app.getVersion(), (distro) =>
    spawnWslSidecar(distro, {
      onLine: (line) => writeLog("wsl", line.stream, { text: line.text }),
    }),
  )
  registerWslIpcHandlers(wslController)
  app.on("will-quit", () => wslController.stopAll())

  const sshKeys = createManagedSshKeys(join(app.getPath("userData"), "ssh-keys"))
  const sshController = createSshServersController(
    app.getVersion(),
    (target, config, hooks) => {
      const log = (message: string, meta?: Record<string, unknown>) => writeLog("ssh", message, meta)
      const share = config?.injectAuth !== false
      return spawnSshSidecar(target, {
        version: app.getVersion(),
        identityFile: config?.identityFile ?? null,
        temporary: hooks?.temporary,
        idleHours: hooks?.temporary ? 1 : undefined,
        sshOptions: config?.sshOptions ?? [],
        authContent: share ? readRemoteAuthContent(log) : null,
        configContent: share ? readRemoteConfigContent(configRoot(), log) : null,
        binary: {
          cacheDir: join(app.getPath("userData"), "remote-binaries"),
          // Dev runs can ship freshly built CLIs from packages/opencode/dist.
          devDist: app.isPackaged ? null : join(app.getAppPath(), "..", "opencode", "dist"),
        },
        onProgress: hooks?.onProgress as ((detail: string) => void) | undefined,
        onLine: (line) => writeLog("ssh", line.text, { stream: line.stream, source: line.source }),
        onLog: log,
      })
    },
    {
      resolveIdentity: sshKeys.identity,
      logger: {
        log: (message, meta) => writeLog("ssh", message, meta),
        error: (message, meta) => writeLog("ssh", message, meta, "error"),
      },
    },
  )
  registerSshIpcHandlers(sshController, sshKeys)
  app.on("will-quit", () => sshController.stopAll())

  registerExtensionArchiveIpcHandlers({
    server: (): ExtensionArchiveServer =>
      server && extensionArchiveChannel ? { extensionArchive: extensionArchiveChannel } : null,
    ipcMain,
    net,
  })
  powerMonitor.on("resume", () => {
    if (isQuitting) return
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      writeLog("app", "system wake notifying renderer")
      mainWindow.webContents.send("system-wake")
    }
    if (getStore().get("remote-access.enabled") !== true || !remoteUpstream) return
    writeLog("remote", "remote-controller resume-reconnect-requested")
    void remoteAccessController?.setUpstream(remoteUpstream).catch(() => {
      writeLog("remote", "remote-controller resume-reconnect-failed", undefined, "warn")
    })
  })

  if (!TEST_ONBOARDING) migrate()
  app.setAsDefaultProtocolClient("opencode")
  registerRendererProtocol()
  setDockIcon()
  const updater = setupAutoUpdater(killBackends)
  app.on("will-quit", () => updater.dispose())
  void updater
    .start()
    .then((state) => {
      logger.log("updater initialized", { status: state.status })
    })
    .catch((error) => {
      logger.error("updater initialization failed", error)
    })
  yield* Effect.promise(() => startNetLog()).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn("failed to start net log", error)
      }),
    ),
  )

  const needsMigration = ((): boolean => {
    if (process.env.OPENCODE_DB === ":memory:") return false

    const base = startupPaths.sidecarDataHome
    if (!existsSync(join(base, "opencode", "opencode.db"))) return true
    return getStore().get(DATABASE_UPGRADE_PROMPT_KEY) !== true
  })()
  let overlay: BrowserWindow | null = null
  let didStartupWindowBlur = false

  const port = yield* Effect.gen(function* () {
    const fromEnv = process.env.OPENCODE_PORT
    if (fromEnv) {
      const parsed = Number.parseInt(fromEnv, 10)
      if (!Number.isNaN(parsed)) return parsed
    }

    const res = yield* Deferred.make<number, unknown>()
    const server = createServer()
    server.on("error", (e) => Deferred.failSync(res, () => e))
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (typeof address !== "object" || !address) {
        server.close()
        Deferred.failSync(res, () => new Error("Failed to get port"))
        return
      }
      const port = address.port
      server.close(() => Effect.runSync(Deferred.succeed(res, port)))
    })

    return yield* Deferred.await(res)
  })
  const hostname = "127.0.0.1"
  const url = `http://${hostname}:${port}`
  const password = randomUUID()

  initEmitter.on("sqlite", (progress: SqliteMigrationProgress) => {
    setInitStep({ phase: "sqlite_waiting" })
    if (overlay) sendSqliteMigrationProgress(overlay, progress)
    if (mainWindow) sendSqliteMigrationProgress(mainWindow, progress)
  })

  let reloading = Promise.resolve()
  const startSidecar = async (mode: "startup" | "reload", migrateDatabase: boolean) => {
    const generation = ++sidecarGeneration
    logger.log("sidecar start requested", { mode, migrateDatabase, generation })
    await killSidecar()
    logger.log("sidecar connection started", { url })

    ensureLoopbackNoProxy()
    useEnvProxy()

    logger.log("spawning sidecar", { url })
    const { listener, health, extensionArchive } = await spawnLocalServer(hostname, port, password, {
      needsMigration: migrateDatabase,
      startupPaths,
      onSqliteProgress: (progress) => initEmitter.emit("sqlite", progress),
      onStdout: (message) => writeLog("server", "stdout", { message }),
      onStderr: (message) => writeLog("server", "stderr", { message }, "warn"),
      onExit: (code) => writeLog("utility", "sidecar exited", { code }, "warn"),
      onUnexpectedExit: (code) => {
        if (isQuitting || generation !== sidecarGeneration) return
        writeLog("utility", "sidecar unexpected exit", { code }, "error")
        setLocalBackendState("restarting")
        void queueBackendReload(`sidecar exited with code ${code}`).catch((error) => {
          logger.error("sidecar restart failed", error)
        })
      },
    })
    server = listener
    extensionArchiveChannel = extensionArchive
    if (mode === "startup") {
      Effect.runSync(
        Deferred.succeed(serverReady, {
          url,
          username: "opencode",
          password,
        }),
      )
    }

    await health.wait

    remoteUpstream = { url, username: "opencode", password }
    void remoteAccessController?.setUpstream(remoteUpstream).catch(() => {
      writeLog("remote", "remote-controller sidecar-reattach-failed", undefined, "warn")
    })

    logger.log("loading task finished", { mode, generation })
  }

  const queueBackendReload = (reason: string) => {
    const restart = reloading
      .catch(() => {})
      .then(async () => {
        if (isQuitting) return
        logger.warn("restarting sidecar", { reason })
        setLocalBackendState("restarting")
        setInitStep({ phase: "server_waiting" })
        try {
          await startSidecar("reload", false)
          if (isQuitting) return
          setInitStep({ phase: "done" })
          setLocalBackendState("ready")
          logger.log("sidecar reload finished", { reason })
        } catch (error) {
          setLocalBackendState("failed")
          throw error
        }
      })
    reloading = restart.catch(() => {})
    return restart
  }

  reloadBackend = () => {
    logger.log("manual backend reload requested")
    return queueBackendReload("manual reload")
  }

  // Track user leaving during sidecar / optional migration wait. On macOS with no
  // windows yet, did-resign-active is the reliable signal (wired inside isAppActive).
  const markStartupBlur = (source: string) => {
    didStartupWindowBlur = true
    logger.log("startup focus: blur", { source, appActive: isAppActive() })
  }
  const markStartupFocus = (source: string) => {
    didStartupWindowBlur = false
    logger.log("startup focus: focus", { source, appActive: isAppActive() })
  }
  // Prime app-active tracking so resign/become events are observed during wait.
  void isAppActive()
  const onResignActive = () => markStartupBlur("did-resign-active")
  const onBecomeActive = () => markStartupFocus("did-become-active")
  if (process.platform === "darwin") {
    app.on("did-resign-active", onResignActive)
    app.on("did-become-active", onBecomeActive)
  }

  if (needsMigration) {
    setInitStep({ phase: "sqlite_waiting" })
    overlay = createLoadingWindow()
    overlay.on("blur", () => {
      markStartupBlur("overlay-blur")
    })
    overlay.on("focus", () => {
      markStartupFocus("overlay-focus")
    })
  }

  const loadingTask = yield* Effect.gen(function* () {
    yield* Effect.promise(() => startSidecar("startup", needsMigration)).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch((e) =>
        Effect.sync(() => {
          logger.error("sidecar startup failed", e.toString())
          throw e
        }),
      ),
    )
  }).pipe(forwardInitializationFailure(serverReady), Effect.forkChild)

  yield* Fiber.await(loadingTask)
  if (needsMigration) getStore().set(DATABASE_UPGRADE_PROMPT_KEY, true)
  setInitStep({ phase: "done" })
  wslController.initialize()
  sshController.initialize()

  if (overlay) yield* Deferred.await(loadingComplete)

  // Migration overlay: if the user left, keep the main window hidden until dock
  // activate (existing behavior). Normal startup always shows the window, but
  // only activates when the app is still focused so we do not yank focus back.
  const appActive = isAppActive()
  if (!appActive) didStartupWindowBlur = true
  const shouldShowMainWindow = overlay ? !didStartupWindowBlur : true
  const shouldActivateMainWindow = shouldShowMainWindow && appActive
  logger.log("startup focus: main window policy", {
    needsMigration: Boolean(overlay),
    didStartupWindowBlur,
    appActive,
    shouldShowMainWindow,
    shouldActivateMainWindow,
  })
  mainWindow = createMainWindow({ activate: shouldActivateMainWindow, show: shouldShowMainWindow })
  if (mainWindow) {
    browserController.attachWindow(mainWindow)
    bridgeClient.start({ url, username: "opencode", password })
    warmupBrowserSession(USER_PARTITION)
  }
  if (process.platform === "darwin") {
    app.off("did-resign-active", onResignActive)
    app.off("did-become-active", onBecomeActive)
  }
  if (!shouldShowMainWindow) {
    app.once("activate", () => {
      logger.log("startup focus: activate → show main window")
      mainWindow?.show()
    })
  }
  if (mainWindow) {
    createMenu({
      trigger: (id) => {
        const win = BrowserWindow.getFocusedWindow() ?? mainWindow
        if (win) sendMenuCommand(win, id)
      },
      checkForUpdates: () => {
        void checkForUpdates(true, killBackends)
      },
      relaunch: () => {
        void quitBackends().finally(() => {
          relaunchApp(app)
          app.exit(0)
        })
      },
    })
  }

  overlay?.close()
})

Effect.runFork(main)
