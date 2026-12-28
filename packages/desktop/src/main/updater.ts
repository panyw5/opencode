import { app, dialog } from "electron"
import pkg from "electron-updater"
import { UPDATER_ENABLED } from "./constants"
import { getLogger } from "./logging"
import {
  createUpdaterController,
  DEFAULT_UPDATER_SETTINGS,
  type UpdaterController,
  type UpdaterReadyRecord,
  type UpdaterSettings,
} from "./updater-controller"
import { getStore } from "./store"
import { createUpdaterBackend } from "./updater-backend"

const { autoUpdater } = pkg
const PERSISTENCE_KEY = "ready"
const SETTINGS_KEY = "settings"
const STARTUP_CHECK_DELAY_MS = 5_000
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000

let controller: UpdaterController | undefined

function readUpdaterSettings(store: ReturnType<typeof getStore>): UpdaterSettings {
  const raw = store.get(SETTINGS_KEY)
  if (!raw || typeof raw !== "object") return { ...DEFAULT_UPDATER_SETTINGS }
  const record = raw as Record<string, unknown>
  return {
    autoCheck: typeof record.autoCheck === "boolean" ? record.autoCheck : DEFAULT_UPDATER_SETTINGS.autoCheck,
    autoUpdate: typeof record.autoUpdate === "boolean" ? record.autoUpdate : DEFAULT_UPDATER_SETTINGS.autoUpdate,
  }
}

export function setupAutoUpdater(stop: () => Promise<void>): UpdaterController {
  const logger = getLogger()
  autoUpdater.logger = logger
  autoUpdater.channel = "latest"
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  const store = getStore("opencode.updater")
  const initialSettings = readUpdaterSettings(store)
  autoUpdater.autoInstallOnAppQuit = initialSettings.autoUpdate
  logger.log("auto updater configured", {
    channel: autoUpdater.channel,
    allowPrerelease: autoUpdater.allowPrerelease,
    allowDowngrade: autoUpdater.allowDowngrade,
    autoDownload: autoUpdater.autoDownload,
    autoInstallOnAppQuit: autoUpdater.autoInstallOnAppQuit,
    autoCheck: initialSettings.autoCheck,
    autoUpdate: initialSettings.autoUpdate,
    startupDelayMs: STARTUP_CHECK_DELAY_MS,
    checkIntervalMs: PERIODIC_CHECK_INTERVAL_MS,
    currentVersion: app.getVersion(),
  })

  controller = createUpdaterController({
    enabled: UPDATER_ENABLED,
    currentVersion: app.getVersion(),
    backend: createUpdaterBackend(autoUpdater, (message) => logger.log(message)),
    persistence: {
      get() {
        const value = store.get(PERSISTENCE_KEY)
        if (!value || typeof value !== "object" || !("version" in value) || typeof value.version !== "string") return
        return { version: value.version } satisfies UpdaterReadyRecord
      },
      set: (value) => store.set(PERSISTENCE_KEY, value),
      clear: () => store.delete(PERSISTENCE_KEY),
    },
    settings: {
      get: () => readUpdaterSettings(store),
      set: (value) => store.set(SETTINGS_KEY, value),
    },
    stop,
    log: (message, data) => logger.log(message, data),
    startupDelayMs: STARTUP_CHECK_DELAY_MS,
    checkIntervalMs: PERIODIC_CHECK_INTERVAL_MS,
  })
  return controller
}

export function getUpdaterController(): UpdaterController | undefined {
  return controller
}

type UpdateCheckResult = { updateAvailable: boolean; version?: string; failed?: boolean; error?: string }

/**
 * Legacy checkUpdate — delegates to controller.check() and maps the stateful
 * result back to the original { updateAvailable, version, failed } shape.
 */
export async function checkUpdate(): Promise<UpdateCheckResult> {
  if (!controller) {
    getLogger().log("updater check skipped reason=controller-not-initialized")
    return { updateAvailable: false, failed: true, error: "Updater controller is not initialized" }
  }
  const state = await controller.check()
  getLogger().log(`updater legacy check result status=${state.status}`)
  if ("version" in state) return { updateAvailable: true, version: state.version }
  if (state.status === "error") return { updateAvailable: false, failed: true, error: state.message }
  return { updateAvailable: false }
}

/**
 * Legacy installUpdate — delegates to controller.install().
 * The killSidecar parameter is ignored because the controller already has
 * the stop function wired in at creation time.
 */
export async function installUpdate(_killSidecar: () => Promise<void>) {
  if (!controller) return
  const logger = getLogger()
  try {
    await controller.install()
  } catch (error) {
    logger.error(`install update failed message=${error instanceof Error ? error.message : String(error)}`)
    throw error
  }
}

/**
 * Legacy checkForUpdates — delegates to showUpdaterDialog.
 */
export async function checkForUpdates(alertOnFail: boolean, _killSidecar: () => Promise<void>) {
  if (!controller) {
    getLogger().log("updater dialog skipped reason=controller-not-initialized")
    return
  }
  getLogger().log(`updater dialog check started alertOnFail=${String(alertOnFail)}`)
  await showUpdaterDialog(controller, alertOnFail)
}

export async function showUpdaterDialog(ctrl: UpdaterController, alertOnFail: boolean) {
  let state = await ctrl.check()
  getLogger().log(`updater dialog check result status=${state.status}`)
  if (state.status === "error") {
    if (!alertOnFail) return
    await dialog.showMessageBox({ type: "error", message: "Update check failed.", title: "Update Error" })
    return
  }
  if (state.status === "up-to-date") {
    if (!alertOnFail) return
    await dialog.showMessageBox({ type: "info", message: "You're up to date.", title: "No Updates" })
    return
  }

  if (state.status === "available") {
    const download = await dialog.showMessageBox({
      type: "info",
      message: `Update ${state.version} is available. Download now?`,
      title: "Update Available",
      buttons: ["Download", "Later"],
      defaultId: 0,
      cancelId: 1,
    })
    if (download.response !== 0) return
    state = await ctrl.download()
    getLogger().log(`updater dialog download result status=${state.status}`)
    if (state.status === "available" && state.error) {
      await dialog.showMessageBox({
        type: "error",
        message: `Update download failed: ${state.error}`,
        title: "Update Error",
      })
      return
    }
  }

  if (state.status !== "ready") return

  const response = await dialog.showMessageBox({
    type: "info",
    message: `Update ${state.version} downloaded. Restart now?`,
    title: "Update Ready",
    buttons: ["Restart", "Later"],
    defaultId: 0,
    cancelId: 1,
  })
  if (response.response === 0) await ctrl.install()
}
