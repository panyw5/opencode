export type UpdaterState =
  | { status: "disabled" }
  | { status: "idle" }
  | { status: "checking" }
  | { status: "available"; version: string; notes?: string; error?: string }
  | { status: "downloading"; version: string; percent?: number; notes?: string }
  | { status: "paused"; version: string; percent?: number; notes?: string }
  | { status: "ready"; version: string; notes?: string }
  | { status: "up-to-date" }
  | { status: "installing"; version: string; notes?: string }
  | { status: "error"; message: string }

export type UpdaterReadyRecord = { version: string }

export type UpdaterSettings = {
  autoCheck: boolean
  autoUpdate: boolean
}

export const DEFAULT_UPDATER_SETTINGS: UpdaterSettings = {
  autoCheck: true,
  autoUpdate: false,
}

export type UpdaterSettingsPersistence = {
  get(): Partial<UpdaterSettings> | undefined
  set(value: UpdaterSettings): void
}

export type UpdaterBackend = {
  checkForUpdates(): Promise<
    { isUpdateAvailable?: boolean; updateInfo?: { version?: string; notes?: string } } | null | undefined
  >
  downloadUpdate(onProgress?: (percent: number) => void): Promise<unknown>
  cancelDownload?(): void
  quitAndInstall(): void
  setAutoInstallOnAppQuit?(enabled: boolean): void
}

type UpdaterPersistence = {
  get(): UpdaterReadyRecord | undefined | Promise<UpdaterReadyRecord | undefined>
  set(value: UpdaterReadyRecord): void | Promise<void>
  clear(): void | Promise<void>
}

export function createUpdaterController(input: {
  enabled: boolean
  currentVersion: string
  backend: UpdaterBackend
  persistence: UpdaterPersistence
  settings?: UpdaterSettingsPersistence
  stop: () => Promise<void>
  log?: (message: string, data?: object) => void
  startupDelayMs?: number
  checkIntervalMs?: number
}) {
  const initialSettings = input.settings?.get()
  let settings: UpdaterSettings = {
    autoCheck:
      typeof initialSettings?.autoCheck === "boolean"
        ? initialSettings.autoCheck
        : DEFAULT_UPDATER_SETTINGS.autoCheck,
    autoUpdate:
      typeof initialSettings?.autoUpdate === "boolean"
        ? initialSettings.autoUpdate
        : DEFAULT_UPDATER_SETTINGS.autoUpdate,
  }
  input.backend.setAutoInstallOnAppQuit?.(settings.autoUpdate)

  let state: UpdaterState = input.enabled ? { status: "idle" } : { status: "disabled" }
  let pending: Promise<UpdaterState> | undefined
  let generation = 0
  let started = false
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  let intervalTimer: ReturnType<typeof setInterval> | undefined
  const listeners = new Set<(state: UpdaterState) => void>()

  const clearTimers = () => {
    if (startupTimer) {
      clearTimeout(startupTimer)
      startupTimer = undefined
    }
    if (intervalTimer) {
      clearInterval(intervalTimer)
      intervalTimer = undefined
    }
  }

  const schedulePeriodic = () => {
    const intervalMs = input.checkIntervalMs ?? 0
    if (intervalMs <= 0) return
    input.log?.(`updater periodic check scheduled intervalMs=${intervalMs}`)
    intervalTimer = setInterval(() => {
      input.log?.("updater periodic check triggered")
      void check()
    }, intervalMs)
    intervalTimer.unref?.()
  }

  const transition = (next: UpdaterState) => {
    input.log?.(`updater state changed from=${state.status} to=${next.status}`)
    state = next
    listeners.forEach((listener) => listener(state))
    return state
  }

  const run = (work: (id: number) => Promise<UpdaterState>) => {
    const id = ++generation
    const task = Promise.resolve()
      .then(() => work(id))
      .catch((error) => {
        if (id !== generation) {
          input.log?.(`updater interrupted operation settled generation=${id}`)
          return state
        }
        const message = error instanceof Error ? error.message : String(error)
        input.log?.(`updater check failed message=${message}`)
        return transition({ status: "error", message })
      })
      .finally(() => {
        if (pending === task) pending = undefined
      })
    pending = task
    return task
  }

  const download = async (version: string, notes: string | undefined, id: number) => {
    transition({ status: "downloading", version, notes, percent: 0 })
    if (id !== generation) return state
    input.log?.(`updater download started version=${version} generation=${id}`)
    let logged = -1
    try {
      await input.backend.downloadUpdate((value) => {
        if (id !== generation || state.status !== "downloading" || !Number.isFinite(value)) return
        const percent = Math.max(0, Math.min(100, value))
        const step = Math.floor(percent / 10)
        if (step !== logged) {
          input.log?.(`updater download progress version=${version} percent=${percent.toFixed(1)}`)
          logged = step
        }
        transition({ status: "downloading", version, notes, percent })
      })
    } catch (error) {
      if (id !== generation) return state
      const message = error instanceof Error ? error.message : String(error)
      input.log?.(`updater download failed version=${version} message=${message}`)
      return transition({ status: "available", version, notes, error: message })
    }
    if (id !== generation) return state
    await input.persistence.set({ version })
    if (id !== generation) {
      await input.persistence.clear()
      return state
    }
    input.log?.(`updater download completed version=${version}`)
    return transition({ status: "ready", version, notes })
  }

  const check = () => {
    if (!input.enabled) {
      input.log?.("updater check skipped reason=disabled")
      return Promise.resolve(state)
    }
    if (state.status === "ready" || state.status === "installing" || state.status === "paused") {
      input.log?.(`updater check skipped reason=state-${state.status}`)
      return Promise.resolve(state)
    }
    if (pending) {
      input.log?.("updater check joined reason=check-already-running")
      return pending
    }

    return run(async (id) => {
      transition({ status: "checking" })
      if (id !== generation) return state
      input.log?.(`updater backend check started currentVersion=${input.currentVersion}`)
      const result = await input.backend.checkForUpdates()
      if (id !== generation) return state
      if (!result) throw new Error("Updater returned no check result")

      const version = result?.updateInfo?.version
      const notes = result?.updateInfo?.notes
      input.log?.(
        `updater backend check completed updateAvailable=${String(result.isUpdateAvailable)} releaseVersion=${version ?? "none"} notes=${notes ? "yes" : "none"}`,
      )

      if (result.isUpdateAvailable === false) {
        await input.persistence.clear()
        if (id !== generation) return state
        input.log?.("updater check completed result=up-to-date")
        return transition({ status: "up-to-date" })
      }

      if (result.isUpdateAvailable !== true) {
        throw new Error("Updater returned an invalid update availability result")
      }
      if (!version) throw new Error("Updater reported an update without a version")

      if (normalizeVersion(version) === normalizeVersion(input.currentVersion)) {
        await input.persistence.clear()
        if (id !== generation) return state
        input.log?.(`updater check completed result=up-to-date reason=same-version version=${version}`)
        return transition({ status: "up-to-date" })
      }

      input.log?.(`updater check completed result=available version=${version}`)
      transition({ status: "available", version, notes })
      if (settings.autoUpdate) {
        input.log?.(`updater auto-update download triggered version=${version}`)
        return download(version, notes, id)
      }
      return state
    })
  }

  return {
    getState: () => state,
    getSettings: (): UpdaterSettings => ({ ...settings }),
    setSettings(patch: Partial<UpdaterSettings>): UpdaterSettings {
      const prev = settings
      const next: UpdaterSettings = {
        autoCheck: typeof patch.autoCheck === "boolean" ? patch.autoCheck : prev.autoCheck,
        autoUpdate: typeof patch.autoUpdate === "boolean" ? patch.autoUpdate : prev.autoUpdate,
      }
      settings = next
      input.settings?.set(next)
      input.log?.(`updater settings updated autoCheck=${next.autoCheck} autoUpdate=${next.autoUpdate}`)
      input.backend.setAutoInstallOnAppQuit?.(next.autoUpdate)

      if (next.autoCheck !== prev.autoCheck) {
        if (!next.autoCheck) {
          clearTimers()
          input.log?.("updater auto-check timers cleared reason=auto-check-disabled")
        } else if (started && input.enabled) {
          clearTimers()
          schedulePeriodic()
        }
      }

      if (next.autoUpdate && !prev.autoUpdate && input.enabled && state.status === "available" && !pending) {
        const { version, notes } = state
        input.log?.(`updater auto-update download triggered on enable version=${version}`)
        void run((id) => download(version, notes, id))
      }

      return { ...settings }
    },
    subscribe(listener: (state: UpdaterState) => void) {
      listeners.add(listener)
      listener(state)
      return () => listeners.delete(listener)
    },
    async start() {
      started = true
      input.log?.(
        `updater start currentVersion=${input.currentVersion} autoCheck=${settings.autoCheck} autoUpdate=${settings.autoUpdate}`,
      )
      const ready = await input.persistence.get()
      input.log?.(`updater persisted ready version=${ready?.version ?? "none"}`)
      if (ready?.version === input.currentVersion) {
        input.log?.("updater persisted ready state cleared reason=matches-current-version")
        await input.persistence.clear()
      }
      if (!input.enabled) {
        input.log?.("updater startup check skipped reason=disabled")
        return state
      }

      clearTimers()
      if (!settings.autoCheck) {
        input.log?.("updater startup check skipped reason=auto-check-disabled")
        return state
      }

      schedulePeriodic()

      const delayMs = input.startupDelayMs ?? 0
      if (delayMs > 0) {
        input.log?.(`updater startup check scheduled delayMs=${delayMs}`)
        startupTimer = setTimeout(() => {
          startupTimer = undefined
          input.log?.("updater startup check triggered")
          void check()
        }, delayMs)
        startupTimer.unref?.()
        return state
      }

      input.log?.("updater startup check triggered")
      return check()
    },
    dispose() {
      started = false
      clearTimers()
      input.log?.("updater timers disposed")
    },
    check,
    async download() {
      if (!input.enabled) {
        input.log?.("updater download skipped reason=disabled")
        return state
      }
      if (pending) {
        input.log?.("updater download joined reason=operation-already-running")
        return pending
      }
      if (state.status !== "available" && state.status !== "ready") {
        input.log?.(`updater download skipped reason=state-${state.status}`)
        return state
      }
      const { version, notes } = state
      if (state.status === "ready") {
        input.log?.(`updater re-download requested version=${version}`)
        await input.persistence.clear()
      }
      input.log?.(`updater download requested version=${version}`)
      return run((id) => download(version, notes, id))
    },
    pause() {
      if (state.status !== "downloading") return
      input.log?.(`updater pause requested version=${state.version} percent=${state.percent ?? 0}`)
      generation++
      transition({ ...state, status: "paused" })
      input.backend.cancelDownload?.()
    },
    async resume() {
      const id = generation
      await pending
      if (id !== generation) return pending ?? state
      if (state.status !== "paused") return state
      const { version, notes } = state
      input.log?.(`updater resume requested version=${version} mode=restart-download`)
      return run((id) => download(version, notes, id))
    },
    async cancel() {
      if (state.status !== "downloading" && state.status !== "paused" && state.status !== "checking") return
      input.log?.(`updater cancel requested status=${state.status}`)
      const from = state
      const id = ++generation
      if (from.status === "downloading" || from.status === "paused") {
        transition({ status: "available", version: from.version, notes: from.notes })
      } else {
        transition({ status: "idle" })
      }
      input.backend.cancelDownload?.()
      await pending
      if (id !== generation) return
      await input.persistence.clear()
      input.log?.("updater cancel completed")
    },
    async install() {
      if (state.status !== "ready") {
        input.log?.(`updater install skipped reason=state-${state.status}`)
        throw new Error("Update is not ready to install")
      }
      const { version, notes } = state
      transition({ status: "installing", version, notes })
      input.log?.(`updater install started version=${version}`)
      await input
        .stop()
        .then(() => {
          input.backend.quitAndInstall()
          input.log?.(`updater install requested version=${version}`)
        })
        .catch((error) => {
          input.log?.(`updater install failed message=${error instanceof Error ? error.message : String(error)}`)
          transition({ status: "ready", version })
          throw error
        })
    },
  }
}

function normalizeVersion(value: string) {
  return value.trim().replace(/^v/i, "")
}

export type UpdaterController = ReturnType<typeof createUpdaterController>
