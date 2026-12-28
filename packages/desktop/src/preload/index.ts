import { contextBridge, ipcRenderer, webUtils } from "electron"
import type { BrowserViewState, ElectronAPI, InitStep, LocalBackendState, ResourceUsageTargetId, SqliteMigrationProgress } from "./types"
import type { RemoteAccessStatus } from "@opencode-ai/app/remote/types"
import type { GptProStateEvent } from "@opencode-ai/util/gpt-pro-state"

const api: ElectronAPI = {
  remoteAccess: {
    status: () => ipcRenderer.invoke("remote-access-status"),
    enable: () => ipcRenderer.invoke("remote-access-enable"),
    disable: () => ipcRenderer.invoke("remote-access-disable"),
    pair: () => ipcRenderer.invoke("remote-access-pair"),
    devices: () => ipcRenderer.invoke("remote-access-devices"),
    revoke: (id) => ipcRenderer.invoke("remote-access-revoke", id),
    reset: () => ipcRenderer.invoke("remote-access-reset"),
    onStatus: (listener) => {
      const handler = (_: unknown, status: RemoteAccessStatus) => listener(status)
      ipcRenderer.on("remote-access-status-changed", handler)
      return () => ipcRenderer.removeListener("remote-access-status-changed", handler)
    },
  },
  gptPro: {
    state: {
      read: (id) => ipcRenderer.invoke("gpt-pro-state-read", id),
      list: () => ipcRenderer.invoke("gpt-pro-state-list"),
      subscribe: (listener) => {
        const subscriptionID = crypto.randomUUID()
        let active = true
        const handler = (_: unknown, payload: { subscriptionID: string; state: GptProStateEvent }) => {
          if (active && payload.subscriptionID === subscriptionID) listener(payload.state)
        }
        ipcRenderer.on("gpt-pro-state-changed", handler)
        void ipcRenderer.invoke("gpt-pro-state-subscribe", subscriptionID).then(
          (snapshot) => {
            if (active) listener(snapshot)
          },
          () => {
            if (active) listener({ type: "disconnected", message: "Consultation state connection unavailable" })
          },
        )
        return () => {
          active = false
          ipcRenderer.removeListener("gpt-pro-state-changed", handler)
          ipcRenderer.send("gpt-pro-state-unsubscribe", subscriptionID)
        }
      },
    },
    runtimeStatus: () => ipcRenderer.invoke("gpt-pro-runtime-status"),
    verifyLogin: () => ipcRenderer.invoke("gpt-pro-login-verify"),
    recoverStorage: () => ipcRenderer.invoke("gpt-pro-storage-recover"),
    subscribeRuntime: (listener) => {
      const subscriptionID = crypto.randomUUID()
      let active = true
      let received = false
      const handler = (
        _: unknown,
        payload: { subscriptionID: string; status: import("@opencode-ai/util/gpt-pro").GptProRuntimeStatus },
      ) => {
        if (!active || payload.subscriptionID !== subscriptionID) return
        received = true
        listener(payload.status)
      }
      ipcRenderer.on("gpt-pro-runtime-changed", handler)
      void ipcRenderer.invoke("gpt-pro-runtime-subscribe", subscriptionID).then(
        (status) => {
          if (active && !received) listener(status)
        },
        () => {},
      )
      return () => {
        active = false
        ipcRenderer.removeListener("gpt-pro-runtime-changed", handler)
        ipcRenderer.send("gpt-pro-runtime-unsubscribe", subscriptionID)
      }
    },
    getConfig: () => ipcRenderer.invoke("gpt-pro-config"),
    setConfig: (config) => ipcRenderer.invoke("gpt-pro-set-config", config),
    command: (input) => ipcRenderer.invoke("gpt-pro-command", input),
    attachmentPreview: (input) => ipcRenderer.invoke("gpt-pro-attachment-preview", input),
    list: () => ipcRenderer.invoke("gpt-pro-list"),
    open: () => ipcRenderer.invoke("gpt-pro-open"),
    status: () => ipcRenderer.invoke("gpt-pro-status"),
    inspect: () => ipcRenderer.invoke("gpt-pro-inspect"),
    loginInBrowser: () => ipcRenderer.invoke("gpt-pro-login"),
    loginStatus: () => ipcRenderer.invoke("gpt-pro-login-status"),
    cancelLogin: () => ipcRenderer.invoke("gpt-pro-login-cancel"),
  },
  killSidecar: () => ipcRenderer.invoke("kill-sidecar"),
  browser: {
    capturePreview: (pageID) => ipcRenderer.invoke("browser-capture-preview", pageID),
    getDisplayState: () => ipcRenderer.invoke("browser-display-state"),
    acquireDisplay: () => ipcRenderer.invoke("browser-acquire-display"),
    updateDisplay: (frame) => ipcRenderer.invoke("browser-update-display", frame),
    releaseDisplay: (lease) => ipcRenderer.invoke("browser-release-display", lease),
    getPresentation: () => ipcRenderer.invoke("browser-get-presentation"),
    acknowledgePresentation: (id) => ipcRenderer.invoke("browser-ack-presentation", id),
    onPresented: (cb) => {
      const handler = (_: unknown, request: { id: number; state: BrowserViewState }) => cb(request)
      ipcRenderer.on("browser-presented", handler)
      return () => ipcRenderer.removeListener("browser-presented", handler)
    },
    open: (pageID, url) => ipcRenderer.invoke("browser-open", pageID, url),
    close: (pageID) => ipcRenderer.invoke("browser-close", pageID),
    navigate: (pageID, action) => ipcRenderer.invoke("browser-navigate", pageID, action),
    setShared: (pageID, shared) => ipcRenderer.invoke("browser-set-shared", pageID, shared),
    getState: () => ipcRenderer.invoke("browser-get-state"),
    onUpdated: (cb) => {
      const handler = (_: unknown, state: BrowserViewState) => cb(state)
      ipcRenderer.on("browser-updated", handler)
      return () => {
        ipcRenderer.removeListener("browser-updated", handler)
      }
    },
    onClosed: (cb) => {
      const handler = (_: unknown, pageID: string, epoch: number, profileID?: string) => cb(pageID, epoch, profileID)
      ipcRenderer.on("browser-closed", handler)
      return () => {
        ipcRenderer.removeListener("browser-closed", handler)
      }
    },
  },
  installCli: () => ipcRenderer.invoke("install-cli"),
  reloadBackend: () => ipcRenderer.invoke("reload-backend"),
  awaitInitialization: (onStep) => {
    const handler = (_: unknown, step: InitStep) => onStep(step)
    ipcRenderer.on("init-step", handler)
    return ipcRenderer.invoke("await-initialization").finally(() => {
      ipcRenderer.removeListener("init-step", handler)
    })
  },
  getWindowConfig: () => ipcRenderer.invoke("get-window-config"),
  consumeInitialDeepLinks: () => ipcRenderer.invoke("consume-initial-deep-links"),
  getDefaultServerUrl: () => ipcRenderer.invoke("get-default-server-url"),
  setDefaultServerUrl: (url) => ipcRenderer.invoke("set-default-server-url", url),
  getWslConfig: () => ipcRenderer.invoke("get-wsl-config"),
  setWslConfig: (config) => ipcRenderer.invoke("set-wsl-config", config),
  wslServers: {
    getState: () => ipcRenderer.invoke("wsl-servers-get-state"),
    subscribe: (cb) => {
      const handler = (_: unknown, event: unknown) => cb(event as any)
      ipcRenderer.on("wsl-servers-event", handler)
      ipcRenderer.invoke("wsl-servers-subscribe")
      return () => {
        ipcRenderer.removeListener("wsl-servers-event", handler)
        ipcRenderer.invoke("wsl-servers-unsubscribe")
      }
    },
    probeRuntime: () => ipcRenderer.invoke("wsl-servers-probe-runtime"),
    refreshDistros: () => ipcRenderer.invoke("wsl-servers-refresh-distros"),
    installWsl: () => ipcRenderer.invoke("wsl-servers-install-wsl"),
    installDistro: (name) => ipcRenderer.invoke("wsl-servers-install-distro", name),
    probeDistro: (name) => ipcRenderer.invoke("wsl-servers-probe-distro", name),
    probeOpencode: (name) => ipcRenderer.invoke("wsl-servers-probe-opencode", name),
    installOpencode: (name) => ipcRenderer.invoke("wsl-servers-install-opencode", name),
    openTerminal: (name) => ipcRenderer.invoke("wsl-servers-open-terminal", name),
    addServer: (distro) => ipcRenderer.invoke("wsl-servers-add", distro),
    removeServer: (id) => ipcRenderer.invoke("wsl-servers-remove", id),
    startServer: (id) => ipcRenderer.invoke("wsl-servers-start", id),
  },
  sshServers: {
    listKeys: () => ipcRenderer.invoke("ssh-keys-list"),
    generateKey: (label) => ipcRenderer.invoke("ssh-keys-generate", label),
    removeKey: (id) => ipcRenderer.invoke("ssh-keys-remove", id),
    connectOnce: (input) => ipcRenderer.invoke("ssh-connect-once", input),
    installKey: (input, id) => ipcRenderer.invoke("ssh-keys-install", input, id),
    answerAuthPrompt: (id, answer) => ipcRenderer.invoke("ssh-auth-answer", id, answer),
    onAuthPrompt: (cb) => {
      const listener = (_: unknown, prompt: Parameters<typeof cb>[0]) => cb(prompt)
      ipcRenderer.on("ssh-auth-prompt", listener)
      return () => { ipcRenderer.removeListener("ssh-auth-prompt", listener) }
    },
    getState: () => ipcRenderer.invoke("ssh-servers-get-state"),
    subscribe: (cb) => {
      const handler = (_: unknown, event: unknown) => cb(event as any)
      ipcRenderer.on("ssh-servers-event", handler)
      ipcRenderer.invoke("ssh-servers-subscribe")
      return () => {
        ipcRenderer.removeListener("ssh-servers-event", handler)
        ipcRenderer.invoke("ssh-servers-unsubscribe")
      }
    },
    probeHost: (target) => ipcRenderer.invoke("ssh-servers-probe-host", target),
    probeOpencode: (target) => ipcRenderer.invoke("ssh-servers-probe-opencode", target),
    installOpencode: (target) => ipcRenderer.invoke("ssh-servers-install-opencode", target),
    addServer: (input, autoStart) => ipcRenderer.invoke("ssh-servers-add", input, autoStart),
    updateServer: (id, input) => ipcRenderer.invoke("ssh-servers-update", id, input),
    removeServer: (id) => ipcRenderer.invoke("ssh-servers-remove", id),
    startServer: (id) => ipcRenderer.invoke("ssh-servers-start", id),
    stopServer: (id) => ipcRenderer.invoke("ssh-servers-stop", id),
    stopRemote: (id) => ipcRenderer.invoke("ssh-servers-stop-remote", id),
    restartRemote: (id) => ipcRenderer.invoke("ssh-servers-restart-remote", id),
    testConnection: (input) => ipcRenderer.invoke("ssh-servers-test", input),
    homeDirectory: (target) => ipcRenderer.invoke("ssh-servers-home", target),
    listRemoteDirectory: (target, path) => ipcRenderer.invoke("ssh-servers-list-directory", target, path),
    validateRemoteDirectory: (target, path) => ipcRenderer.invoke("ssh-servers-validate-directory", target, path),
  },
  getDisplayBackend: () => ipcRenderer.invoke("get-display-backend"),
  setDisplayBackend: (backend) => ipcRenderer.invoke("set-display-backend", backend),
  parseMarkdownCommand: (markdown) => ipcRenderer.invoke("parse-markdown", markdown),
  checkAppExists: (appName) => ipcRenderer.invoke("check-app-exists", appName),
  wslPath: (path, mode) => ipcRenderer.invoke("wsl-path", path, mode),
  resolveAppPath: (appName) => ipcRenderer.invoke("resolve-app-path", appName),
  storeGet: (name, key) => ipcRenderer.invoke("store-get", name, key),
  storeSet: (name, key, value) => ipcRenderer.invoke("store-set", name, key, value),
  storeDelete: (name, key) => ipcRenderer.invoke("store-delete", name, key),
  storeClear: (name) => ipcRenderer.invoke("store-clear", name),
  storeKeys: (name) => ipcRenderer.invoke("store-keys", name),
  storeLength: (name) => ipcRenderer.invoke("store-length", name),
  getResourceUsage: () => ipcRenderer.invoke("get-resource-usage"),
  cleanResourceTarget: (id: ResourceUsageTargetId) => ipcRenderer.invoke("clean-resource-target", id),
  saveDraftImage: (scope, dataUrl) => ipcRenderer.invoke("save-draft-image", scope, dataUrl),
  readDraftImage: (scope, hash) => ipcRenderer.invoke("read-draft-image", scope, hash),
  promptHistoryAppend: (kind, entry) => ipcRenderer.invoke("prompt-history-append", kind, entry),
  promptHistoryPage: (kind, offset, limit) => ipcRenderer.invoke("prompt-history-page", kind, offset, limit),

  getWindowCount: () => ipcRenderer.invoke("get-window-count"),
  onSqliteMigrationProgress: (cb) => {
    const handler = (_: unknown, progress: SqliteMigrationProgress) => cb(progress)
    ipcRenderer.on("sqlite-migration-progress", handler)
    return () => ipcRenderer.removeListener("sqlite-migration-progress", handler)
  },
  onMenuCommand: (cb) => {
    const handler = (_: unknown, id: string) => cb(id)
    ipcRenderer.on("menu-command", handler)
    return () => ipcRenderer.removeListener("menu-command", handler)
  },
  onWindowsShortcut: (cb) => {
    const handler = (_: unknown, shortcut: string) => cb(shortcut)
    ipcRenderer.on("windows-shortcut", handler)
    return () => ipcRenderer.removeListener("windows-shortcut", handler)
  },
  onDeepLink: (cb) => {
    const handler = (_: unknown, urls: string[]) => cb(urls)
    ipcRenderer.on("deep-link", handler)
    return () => ipcRenderer.removeListener("deep-link", handler)
  },

  openDirectoryPicker: (opts) => ipcRenderer.invoke("open-directory-picker", opts),
  openFilePicker: (opts) => ipcRenderer.invoke("open-file-picker", opts),
  readPickedFile: (token, path) => ipcRenderer.invoke("read-picked-file", token, path),
  releasePickedFiles: (token) => ipcRenderer.invoke("release-picked-files", token),
  saveFilePicker: (opts) => ipcRenderer.invoke("save-file-picker", opts),
  openLink: (url) => ipcRenderer.send("open-link", url),
  openPath: (path, app) => ipcRenderer.invoke("open-path", path, app),
  openInFinder: (path) => ipcRenderer.invoke("open-in-finder", path),
  openInEditor: (editor, path) => ipcRenderer.invoke("open-in-editor", editor, path),
  getCustomEditorPath: () => ipcRenderer.invoke("get-custom-editor-path"),
  setCustomEditorPath: (path) => ipcRenderer.invoke("set-custom-editor-path", path),
  getDefaultEditor: () => ipcRenderer.invoke("get-default-editor"),
  setDefaultEditor: (editor) => ipcRenderer.invoke("set-default-editor", editor),
  filterDirectories: (paths) => ipcRenderer.invoke("filter-directories", paths),
  listConfigFiles: (directory) => ipcRenderer.invoke("list-config-files", directory),
  readLocalFile: (path) => ipcRenderer.invoke("read-local-file", path),
  gitStatus: (directory) => ipcRenderer.invoke("git-status", directory),
  gitCommit: (directory, input) => ipcRenderer.invoke("git-commit", directory, input),
  gitPush: (directory, input) => ipcRenderer.invoke("git-push", directory, input),
  statLocalFile: (path) => ipcRenderer.invoke("stat-local-file", path),
  writeLocalFile: (path, content) => ipcRenderer.invoke("write-local-file", path, content),
  createLocalFile: (path, content) => ipcRenderer.invoke("create-local-file", path, content),
  deleteLocalFile: (path) => ipcRenderer.invoke("delete-local-file", path),
  renameLocalFile: (oldPath, newPath) => ipcRenderer.invoke("rename-local-file", oldPath, newPath),
  createTempMarkdownAttachment: (directory, content, extension) =>
    ipcRenderer.invoke("create-temp-markdown-attachment", directory, content, extension),
  getConfigWorkspace: () => ipcRenderer.invoke("get-config-workspace"),
  listConfigDirectory: (path) => ipcRenderer.invoke("list-config-directory", path),
  listLocalDirectory: (path) => ipcRenderer.invoke("list-local-directory", path),
  getOpenclawConfig: () => ipcRenderer.invoke("get-openclaw-config"),
  setOpenclawConfig: (config) => ipcRenderer.invoke("set-openclaw-config", config),
  testOpenclawConfig: (config) => ipcRenderer.invoke("test-openclaw-config", config),
  detectOpenclawConfig: () => ipcRenderer.invoke("detect-openclaw-config"),
  abortOpenclawTest: () => ipcRenderer.invoke("abort-openclaw-test"),
  getGenericagentConfig: () => ipcRenderer.invoke("get-genericagent-config"),
  setGenericagentConfig: (config) => ipcRenderer.invoke("set-genericagent-config", config),
  testGenericagentConfig: (config) => ipcRenderer.invoke("test-genericagent-config", config),
  abortGenericagentTest: () => ipcRenderer.invoke("abort-genericagent-test"),
  getHermesConfig: () => ipcRenderer.invoke("get-hermes-config"),
  setHermesConfig: (config) => ipcRenderer.invoke("set-hermes-config", config),
  testHermesConfig: (config) => ipcRenderer.invoke("test-hermes-config", config),
  abortHermesTest: () => ipcRenderer.invoke("abort-hermes-test"),
  cliAgents: {
    list: () => ipcRenderer.invoke("cli-agents-list"),
    get: (id) => ipcRenderer.invoke("cli-agents-get", id),
    set: (id, config) => ipcRenderer.invoke("cli-agents-set", id, config),
    test: (id, config) => ipcRenderer.invoke("cli-agents-test", id, config),
    info: (id, config) => ipcRenderer.invoke("cli-agents-info", id, config),
    getDshHome: (config) => ipcRenderer.invoke("cli-agents-dsh-home-get", config),
    setDshHome: (config, update) => ipcRenderer.invoke("cli-agents-dsh-home-set", config, update),
    getDshApiKey: (config) => ipcRenderer.invoke("cli-agents-dsh-api-key-get", config),
    listDshPlugins: (config, profile) => ipcRenderer.invoke("cli-agents-dsh-plugins-list", config, profile),
    setDshPluginEnabled: (config, input) => ipcRenderer.invoke("cli-agents-dsh-plugin-set-enabled", config, input),
  },
  listExtraAgentServers: () => ipcRenderer.invoke("list-extra-agent-servers"),
  restartExtraAgent: (id) => ipcRenderer.invoke("restart-extra-agent", id),
  getExtraAgentInfo: (id, config) => ipcRenderer.invoke("get-extra-agent-info", id, config),
  readClipboardImage: () => ipcRenderer.invoke("read-clipboard-image"),
  showNotification: (title, body, href, attention) =>
    ipcRenderer.invoke("show-notification", title, body, href, attention),
  claimNotification: (key) => ipcRenderer.invoke("claim-notification", key),
  openNotificationSettings: () => ipcRenderer.invoke("open-notification-settings"),
  onNotificationClick: (cb) => {
    const handler = (_: unknown, href?: string) => cb(href)
    ipcRenderer.on("notification-click", handler)
    return () => ipcRenderer.removeListener("notification-click", handler)
  },
  onQuitConfirmRequest: (cb) => {
    const handler = (_: unknown, request: Parameters<typeof cb>[0]) => cb(request)
    ipcRenderer.on("quit-confirm-request", handler)
    return () => ipcRenderer.removeListener("quit-confirm-request", handler)
  },
  onQuitConfirmDismiss: (cb) => {
    const handler = (_: unknown, id: string) => cb(id)
    ipcRenderer.on("quit-confirm-dismiss", handler)
    return () => ipcRenderer.removeListener("quit-confirm-dismiss", handler)
  },
  ackQuitConfirm: (id) => ipcRenderer.invoke("quit-confirm-ack", id),
  answerQuitConfirm: (id, confirmed) => ipcRenderer.invoke("quit-confirm-answer", id, confirmed),
  getWindowFocused: () => ipcRenderer.invoke("get-window-focused"),
  getLocalBackendState: () => ipcRenderer.invoke("get-local-backend-state"),
  onLocalBackendState: (listener) => {
    const handler = (_: unknown, state: LocalBackendState) => listener(state)
    ipcRenderer.on("local-backend-state", handler)
    return () => ipcRenderer.removeListener("local-backend-state", handler)
  },
  onSystemWake: (listener) => {
    const handler = () => listener()
    ipcRenderer.on("system-wake", handler)
    return () => ipcRenderer.removeListener("system-wake", handler)
  },
  setWindowFocus: () => ipcRenderer.invoke("set-window-focus"),
  showWindow: () => ipcRenderer.invoke("show-window"),
  relaunch: () => ipcRenderer.send("relaunch"),
  getZoomFactor: () => ipcRenderer.invoke("get-zoom-factor"),
  setZoomFactor: (factor) => ipcRenderer.invoke("set-zoom-factor", factor),
  getPinchZoomEnabled: () => ipcRenderer.invoke("get-pinch-zoom-enabled"),
  setPinchZoomEnabled: (enabled) => ipcRenderer.invoke("set-pinch-zoom-enabled", enabled),
  onPinchZoomEnabledChanged: (cb) => {
    const handler = (_: unknown, enabled: boolean) => cb(enabled)
    ipcRenderer.on("pinch-zoom-enabled-changed", handler)
    return () => ipcRenderer.removeListener("pinch-zoom-enabled-changed", handler)
  },
  onZoomFactorChanged: (cb) => {
    const handler = (_: unknown, factor: number) => cb(factor)
    ipcRenderer.on("zoom-factor-changed", handler)
    return () => ipcRenderer.removeListener("zoom-factor-changed", handler)
  },
  setTitlebar: (theme) => ipcRenderer.invoke("set-titlebar", theme),
  runDesktopMenuAction: (action) => ipcRenderer.invoke("run-desktop-menu-action", action),
  loadingWindowComplete: () => ipcRenderer.send("loading-window-complete"),
  runUpdater: (alertOnFail) => ipcRenderer.invoke("run-updater", alertOnFail),
  checkUpdate: () => ipcRenderer.invoke("check-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  getUpdaterState: () => ipcRenderer.invoke("get-updater-state"),
  getUpdaterSettings: () => ipcRenderer.invoke("get-updater-settings"),
  setUpdaterSettings: (settings) => ipcRenderer.invoke("set-updater-settings", settings),
  downloadUpdate: () => ipcRenderer.invoke("download-update"),
  pauseUpdate: () => ipcRenderer.invoke("pause-update"),
  resumeUpdate: () => ipcRenderer.invoke("resume-update"),
  cancelUpdate: () => ipcRenderer.invoke("cancel-update"),
  onUpdaterStateChanged: (cb) => {
    const id = crypto.randomUUID()
    const handler = (_: unknown, subscriptionId: string, state: unknown) => {
      if (subscriptionId === id) cb(state as any)
    }
    ipcRenderer.on("updater-state-changed", handler)
    ipcRenderer.send("subscribe-updater-state", id)
    return () => {
      ipcRenderer.removeListener("updater-state-changed", handler)
      ipcRenderer.send("unsubscribe-updater-state", id)
    }
  },
  setBackgroundColor: (color: string) => ipcRenderer.invoke("set-background-color", color),
  exportSessionDocument: (input) => ipcRenderer.invoke("export-session-document", input),
  exportDebugLogs: () => ipcRenderer.invoke("export-debug-logs"),
  recordFatalRendererError: (error) => ipcRenderer.invoke("record-fatal-renderer-error", error),
  fetchExternal: (url, options) => ipcRenderer.invoke("fetch-external", url, options),
  extensionArchiveDigest: (path) => ipcRenderer.invoke("extension-archive-digest", path),
  extensionArchiveOp: (op, payload) => ipcRenderer.invoke("extension-archive-op", op, payload),
  extensionArchiveDownload: (url) => ipcRenderer.invoke("extension-archive-download", url),
  extensionArchiveStage: (bytes) => ipcRenderer.invoke("extension-archive-stage", bytes),
  extensionArchiveCleanup: (path) => ipcRenderer.invoke("extension-archive-cleanup", path),
}

contextBridge.exposeInMainWorld("api", api)

function filePaths(event: DragEvent) {
  const transfer = event.dataTransfer
  const fromList = (files: File[]) =>
    files.map((file) => webUtils.getPathForFile(file)).filter((path) => path.length > 0)

  const fromFiles = fromList(Array.from(transfer?.files ?? []))
  if (fromFiles.length > 0) return fromFiles

  const fromItems = fromList(
    Array.from(transfer?.items ?? [])
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => !!file),
  )
  return fromItems
}

function hasFilePayload(event: DragEvent) {
  const types = Array.from(event.dataTransfer?.types ?? [])
  return types.includes("Files") || types.includes("public.file-url")
}

function markCopyDrop(event: DragEvent) {
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"
}

function emitDragDrop(
  type: "enter" | "leave" | "drop",
  event: DragEvent,
  paths: string[],
  extra?: { hasFiles?: boolean },
) {
  console.debug(
    `[drag-drop] emit type=${type} paths=${paths.length} hasFiles=${extra?.hasFiles ?? paths.length > 0} x=${event.clientX} y=${event.clientY}`,
  )
  window.dispatchEvent(
    new CustomEvent("opencode:drag-drop", {
      detail: {
        type,
        paths,
        hasFiles: extra?.hasFiles ?? paths.length > 0,
        position: { x: event.clientX, y: event.clientY },
      },
    }),
  )
}

let dragDepth = 0

window.addEventListener(
  "dragover",
  (event) => {
    markCopyDrop(event)
    if (hasFilePayload(event)) event.stopPropagation()
  },
  true,
)
window.addEventListener(
  "dragenter",
  (event) => {
    markCopyDrop(event)
    const files = hasFilePayload(event)
    if (files) event.stopPropagation()
    dragDepth += 1
    if (dragDepth !== 1) return
    emitDragDrop("enter", event, [], { hasFiles: files })
  },
  true,
)
window.addEventListener(
  "dragleave",
  (event) => {
    event.preventDefault()
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth !== 0) return
    emitDragDrop("leave", event, [])
  },
  true,
)
window.addEventListener(
  "drop",
  (event) => {
    markCopyDrop(event)
    dragDepth = 0
    const paths = filePaths(event)
    if (paths.length === 0) {
      console.debug("[drag-drop] drop produced empty paths")
      emitDragDrop("drop", event, paths, { hasFiles: hasFilePayload(event) })
      return
    }
    event.stopPropagation()
    emitDragDrop("drop", event, paths, { hasFiles: true })
  },
  true,
)
