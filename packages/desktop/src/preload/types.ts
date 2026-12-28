import type { DesktopMenuAction } from "@opencode-ai/app/desktop-menu"
import type { RemoteAccessApi } from "@opencode-ai/app/remote/types"

export type InitStep = { phase: "server_waiting" } | { phase: "sqlite_waiting" } | { phase: "done" }
export type LocalBackendState = "restarting" | "ready" | "failed" | "stopping"

export type QuitActivityKind = "session" | "shell" | "task" | "consultation"
export type QuitConfirmViewItem = {
  kind: QuitActivityKind
  kindLabel: string
  title: string
  detail?: string
}
export type QuitConfirmViewGroup = {
  project: string
  directory?: string
  items: QuitConfirmViewItem[]
}
export type QuitConfirmView = {
  title: string
  message: string
  warning: string
  cancelLabel: string
  confirmLabel: string
  summary: Array<{ kind: QuitActivityKind; label: string }>
  groups: QuitConfirmViewGroup[]
  moreLabel?: string
}
export type QuitConfirmRequest = { id: string; view: QuitConfirmView }

export type ServerReadyData = {
  url: string
  username: string | null
  password: string | null
}

export type SqliteMigrationProgress =
  | { type: "InProgress"; value: number; message?: string }
  | { type: "Done"; message?: string }

export type WslConfig = { enabled: boolean }

export type {
  WslDistroProbe,
  WslInstalledDistro,
  WslJob,
  WslOnlineDistro,
  WslOpencodeCheck,
  WslRuntimeCheck,
  WslServerConfig,
  WslServerItem,
  WslServerRuntime,
  WslServersEvent,
  WslServersState,
} from "@opencode-ai/app/wsl/types"
import type { WslServersPlatform } from "@opencode-ai/app/wsl/types"
export type WslServersAPI = WslServersPlatform

export type {
  SshDirectoryEntry,
  SshHostProbe,
  SshJob,
  SshOpencodeCheck,
  SshConnectionTest,
  SshServerConfig,
  SshServerInput,
  SshServerItem,
  SshServerRuntime,
  SshRemoteInfo,
  SshServersEvent,
  SshServersState,
} from "@opencode-ai/app/ssh/types"
import type { SshServersPlatform } from "@opencode-ai/app/ssh/types"
export type SshServersAPI = SshServersPlatform

export type LinuxDisplayBackend = "wayland" | "auto"
export type TitlebarTheme = {
  mode: "light" | "dark"
}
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

export type UpdaterSettings = {
  autoCheck: boolean
  autoUpdate: boolean
}

export type WindowConfig = {
  updaterEnabled: boolean
}

export type ConfigFile = {
  id: string
  label: string
  path: string
  exists: boolean
  scope: string
  kind: string
}

export type ConfigWorkspaceFile = {
  name: string
  path: string
  kind: string
}

export type ConfigWorkspace = {
  configRoot?: string
  agentsRoot?: string
  skillsRoot?: string
  pluginsRoot?: string
  agentsMdPath?: string
  agents: ConfigWorkspaceFile[]
  plugins: ConfigWorkspaceFile[]
}

export type ConfigTreeItem = {
  path: string
  kind: "file" | "directory"
}

export type OpenclawConfig = {
  enabled: boolean
  url?: string
  token?: string
}

export type OpenclawTest = {
  ok: boolean
  logs: string[]
}

export type OpenclawDetection = {
  ok: boolean
  config?: OpenclawConfig
  source?: string
  logs: string[]
}

export type GenericagentConfig = {
  enabled: boolean
  pythonExecutable?: string
  genericAgentDir?: string
}

export type GenericagentTest = {
  ok: boolean
  logs: string[]
}

export type HermesConfig = {
  enabled: boolean
  pythonExecutable?: string
  hermesDir?: string
  hermesHome?: string
}

export type HermesTest = {
  ok: boolean
  logs: string[]
}

export type CliAgentID =
  | "codex"
  | "claude"
  | "grok"
  | "dsh"
  | "pi"
  | "cline"
  | "droid"
  | "qoder"
  | "antigravity"
  | "devin"
  | "kiro"
  | "vibe"
  | "codebuddy"
  | "copilot"

export type CliAgentConfig = {
  enabled: boolean
  /** Optional absolute path or command name for the CLI binary. */
  binaryPath?: string
  /** Optional CLI configuration home override. */
  configHome?: string
  /** Optional default model for consult calls when the agent does not specify one. */
  model?: string
  defaults?: import("@opencode-ai/util/dsh-config").DshConsultDefaults
}

/** DeepSeek Harness home settings managed from the config page. */
export type DshHomeConfig = {
  home: string
  settingsPath: string
  credentialsPath: string
  selection: { provider: string; model: string; baseURL?: string }
  hasFileApiKey: boolean
  apiKeyEnvSet: boolean
  baseUrlEnvSet: boolean
  settingsExists: boolean
  credentialsExists: boolean
}

export type DshHomeUpdate = {
  provider?: string
  model?: string
  /** Optional llm-deepseek baseURL; empty clears the settings override */
  baseURL?: string
  /** When non-empty, write DEEPSEEK_API_KEY into ~/.dsh/.credentials.yaml */
  apiKey?: string
  /** When true, remove DEEPSEEK_API_KEY from the credentials file */
  clearApiKey?: boolean
}

/** One plugin row from `dsh --profile <name> --dump-config`. */
export type DshPluginEntry = {
  id: string
  name?: string
  source?: string
  disabled?: boolean | string
  configPreview?: string
}

/** Result of listing the composed dsh plugin tree. */
export type DshPluginInventory = {
  profile: string
  checkedAt: number
  binaryPath?: string
  plugins: DshPluginEntry[]
  sources: string[]
  error?: string
}

export type CliAgentTest = {
  ok: boolean
  logs: string[]
}

export type CliAgentDetail = {
  label: string
  value: string
}

export type CliAgentInfo = {
  sourceUrl: string
  installed: boolean
  binaryPath?: string
  version?: string
  configHome?: string
  configPath?: string
  configExists?: boolean
  details?: CliAgentDetail[]
  checkedAt?: number
  error?: string
  /** Present for the DeepSeek (dsh) advisor. */
  dsh?: {
    profiles?: string[]
    provider: string
    model: string
    baseURL: string
    hasFileApiKey: boolean
    apiKeyEnvSet: boolean
    baseUrlEnvSet: boolean
    settingsPath: string
    credentialsPath: string
  }
}

export type CliAgentDescriptor = {
  id: CliAgentID
  label: string
  command: string
  sourceUrl: string
  configHomeLabel?: string
  configHomePlaceholder: string
}

export type CliAgentsAPI = {
  list: () => Promise<CliAgentDescriptor[]>
  get: (id: CliAgentID) => Promise<CliAgentConfig>
  set: (id: CliAgentID, config: CliAgentConfig) => Promise<void>
  test: (id: CliAgentID, config: CliAgentConfig) => Promise<CliAgentTest>
  info: (id: CliAgentID, config?: CliAgentConfig) => Promise<CliAgentInfo>
  /** Read ~/.dsh settings + credentials presence for the dsh advisor. */
  getDshHome?: (config?: CliAgentConfig) => Promise<DshHomeConfig>
  /** Write provider/model and optional API key into ~/.dsh. */
  setDshHome?: (config: CliAgentConfig, update: DshHomeUpdate) => Promise<DshHomeConfig>
  /** Read the stored DEEPSEEK_API_KEY (file, else env) for display/copy. */
  getDshApiKey?: (config?: CliAgentConfig) => Promise<string | undefined>
  /** List composed plugins via `dsh --profile <name> --dump-config`. */
  listDshPlugins?: (config?: CliAgentConfig, profile?: string) => Promise<DshPluginInventory>
  /** Enable/disable a plugin via the profile cordis.patch.yml. */
  setDshPluginEnabled?: (
    config: CliAgentConfig | undefined,
    input: { profile?: string; id: string; enabled: boolean },
  ) => Promise<DshPluginInventory>
}

export type ExtraAgentId = "openclaw" | "hermes" | "genericagent"

export type ExtraAgentServer = {
  id: ExtraAgentId
  url: string
  username?: string | null
  password?: string | null
}

export type ExtraAgentInfo = {
  id: ExtraAgentId
  sourceUrl: string
  localPath?: string
  localVersion?: string
  localCommit?: string
  localBranch?: string
  latestVersion?: string
  latestCommit?: string
  latestBranch?: string
  updateAvailable?: boolean
  checkedAt?: number
  error?: string
}

export type FatalRendererError = {
  error: string
  url: string
  version?: string
  platform: string
  os?: string
}

export type BrowserBounds = import("@opencode-ai/app/browser/types").BrowserBounds
export type BrowserViewState = import("@opencode-ai/app/browser/types").BrowserViewState
export type BrowserAPI = import("@opencode-ai/app/browser/types").WindowBrowserApi

export type ResourceUsageTargetId = "opencode-cache" | "opencode-logs" | "desktop-cache" | "desktop-logs"

export type ResourceUsageTarget = {
  id: ResourceUsageTargetId
  path: string
  bytes: number
}

export type ResourceUsage = {
  memoryBytes: number
  cpuPercent: number
  sessionDatabaseBytes: number | null
  targets: ResourceUsageTarget[]
}

export type GitStatus = {
  root: string
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  lastCommit: string | null
  files: { path: string; status: string; untracked: boolean }[]
}

export type ElectronAPI = {
  remoteAccess: RemoteAccessApi
  gptPro: import("@opencode-ai/util/gpt-pro").GptProAPI
  killSidecar: () => Promise<void>
  browser: BrowserAPI
  installCli: () => Promise<string>
  reloadBackend: () => Promise<void>
  getLocalBackendState: () => Promise<LocalBackendState>
  onLocalBackendState: (listener: (state: LocalBackendState) => void) => () => void
  onSystemWake: (listener: () => void) => () => void
  awaitInitialization: (onStep: (step: InitStep) => void) => Promise<ServerReadyData>
  getWindowConfig: () => Promise<WindowConfig>
  consumeInitialDeepLinks: () => Promise<string[]>
  getDefaultServerUrl: () => Promise<string | null>
  setDefaultServerUrl: (url: string | null) => Promise<void>
  getWslConfig: () => Promise<WslConfig>
  setWslConfig: (config: WslConfig) => Promise<void>
  wslServers: WslServersAPI
  sshServers: SshServersAPI
  getDisplayBackend: () => Promise<LinuxDisplayBackend | null>
  setDisplayBackend: (backend: LinuxDisplayBackend | null) => Promise<void>
  parseMarkdownCommand: (markdown: string) => Promise<string>
  checkAppExists: (appName: string) => Promise<boolean>
  wslPath: (path: string, mode: "windows" | "linux" | null) => Promise<string>
  resolveAppPath: (appName: string) => Promise<string | null>
  storeGet: (name: string, key: string) => Promise<string | null>
  storeSet: (name: string, key: string, value: string) => Promise<void>
  storeDelete: (name: string, key: string) => Promise<void>
  storeClear: (name: string) => Promise<void>
  storeKeys: (name: string) => Promise<string[]>
  storeLength: (name: string) => Promise<number>
  getResourceUsage: () => Promise<ResourceUsage>
  cleanResourceTarget: (id: ResourceUsageTargetId) => Promise<ResourceUsage | null>
  saveDraftImage(scope: string, dataUrl: string): Promise<string>
  readDraftImage(scope: string, hash: string): Promise<string>
  promptHistoryAppend: (kind: "normal" | "shell", entry: string) => Promise<{ added: boolean }>
  promptHistoryPage: (
    kind: "normal" | "shell",
    offset: number,
    limit: number,
  ) => Promise<{ entries: string[]; nextOffset: number; hasMore: boolean }>

  getWindowCount: () => Promise<number>
  onSqliteMigrationProgress: (cb: (progress: SqliteMigrationProgress) => void) => () => void
  onMenuCommand: (cb: (id: string) => void) => () => void
  onWindowsShortcut: (cb: (shortcut: string) => void) => () => void
  onDeepLink: (cb: (urls: string[]) => void) => () => void

  openDirectoryPicker: (opts?: {
    multiple?: boolean
    title?: string
    defaultPath?: string
  }) => Promise<string | string[] | null>
  openFilePicker: (opts?: {
    multiple?: boolean
    title?: string
    defaultPath?: string
    accept?: string[]
    extensions?: string[]
  }) => Promise<{ token: string; files: { path: string; name: string; size: number }[] } | null>
  readPickedFile: (token: string, path: string) => Promise<ArrayBuffer>
  releasePickedFiles: (token: string) => Promise<void>
  saveFilePicker: (opts?: { title?: string; defaultPath?: string }) => Promise<string | null>
  openLink: (url: string) => void
  openPath: (path: string, app?: string) => Promise<void>
  openInFinder: (path: string) => Promise<void>
  openInEditor: (editor: string, path: string) => Promise<void>
  getCustomEditorPath: () => Promise<string | null>
  setCustomEditorPath: (path: string | null) => Promise<void>
  getDefaultEditor: () => Promise<string | null>
  setDefaultEditor: (editor: string | null) => Promise<void>
  filterDirectories: (paths: string[]) => Promise<string[]>
  listConfigFiles: (directory?: string | null) => Promise<ConfigFile[]>
  readLocalFile: (path: string) => Promise<string | null>
  gitStatus: (directory: string) => Promise<GitStatus | null>
  gitCommit: (directory: string, input: { paths: string[]; message: string; branch: string }) => Promise<void>
  gitPush: (directory: string, input: { branch: string; upstream: string }) => Promise<void>
  statLocalFile: (path: string) => Promise<{ size: number } | null>
  writeLocalFile: (path: string, content: string) => Promise<void>
  createLocalFile: (path: string, content: string) => Promise<void>
  deleteLocalFile: (path: string) => Promise<void>
  renameLocalFile: (oldPath: string, newPath: string) => Promise<void>
  createTempMarkdownAttachment: (directory: string, content: string, extension?: string) => Promise<string>
  getConfigWorkspace: () => Promise<ConfigWorkspace>
  listConfigDirectory: (path: string) => Promise<ConfigTreeItem[]>
  listLocalDirectory: (path: string) => Promise<ConfigTreeItem[]>
  getOpenclawConfig: () => Promise<OpenclawConfig>
  setOpenclawConfig: (config: OpenclawConfig) => Promise<void>
  testOpenclawConfig: (config: OpenclawConfig) => Promise<OpenclawTest>
  detectOpenclawConfig: () => Promise<OpenclawDetection>
  abortOpenclawTest: () => Promise<boolean>
  getGenericagentConfig: () => Promise<GenericagentConfig>
  setGenericagentConfig: (config: GenericagentConfig) => Promise<void>
  testGenericagentConfig: (config: GenericagentConfig) => Promise<GenericagentTest>
  abortGenericagentTest: () => Promise<boolean>
  getHermesConfig: () => Promise<HermesConfig>
  setHermesConfig: (config: HermesConfig) => Promise<void>
  testHermesConfig: (config: HermesConfig) => Promise<HermesTest>
  abortHermesTest: () => Promise<boolean>
  cliAgents: CliAgentsAPI
  listExtraAgentServers: () => Promise<ExtraAgentServer[]>
  restartExtraAgent: (id: ExtraAgentId) => Promise<void>
  getExtraAgentInfo: (
    id: ExtraAgentId,
    config?: OpenclawConfig | HermesConfig | GenericagentConfig,
  ) => Promise<ExtraAgentInfo>
  readClipboardImage: () => Promise<{ buffer: ArrayBuffer; width: number; height: number } | null>
  showNotification: (title: string, body?: string, href?: string, attention?: boolean) => Promise<void>
  claimNotification: (key: string) => Promise<boolean>
  openNotificationSettings: () => Promise<void>
  onNotificationClick: (cb: (href?: string) => void) => () => void
  onQuitConfirmRequest?: (cb: (request: QuitConfirmRequest) => void) => () => void
  onQuitConfirmDismiss?: (cb: (id: string) => void) => () => void
  ackQuitConfirm?: (id: string) => Promise<void>
  answerQuitConfirm?: (id: string, confirmed: boolean) => Promise<void>
  getWindowFocused: () => Promise<boolean>
  setWindowFocus: () => Promise<void>
  showWindow: () => Promise<void>
  relaunch: () => void
  getZoomFactor: () => Promise<number>
  setZoomFactor: (factor: number) => Promise<void>
  getPinchZoomEnabled: () => Promise<boolean>
  setPinchZoomEnabled: (enabled: boolean) => Promise<void>
  onPinchZoomEnabledChanged: (cb: (enabled: boolean) => void) => () => void
  onZoomFactorChanged: (cb: (factor: number) => void) => () => void
  setTitlebar: (theme: TitlebarTheme) => Promise<void>
  runDesktopMenuAction: (action: DesktopMenuAction) => Promise<void>
  loadingWindowComplete: () => void
  runUpdater: (alertOnFail: boolean) => Promise<void>
  checkUpdate: () => Promise<{ updateAvailable: boolean; version?: string; failed?: boolean; error?: string }>
  installUpdate: () => Promise<void>
  getUpdaterState: () => Promise<UpdaterState>
  getUpdaterSettings: () => Promise<UpdaterSettings>
  setUpdaterSettings: (settings: Partial<UpdaterSettings>) => Promise<UpdaterSettings>
  downloadUpdate: () => Promise<UpdaterState>
  pauseUpdate: () => Promise<void>
  resumeUpdate: () => Promise<UpdaterState>
  cancelUpdate: () => Promise<void>
  onUpdaterStateChanged: (cb: (state: UpdaterState) => void) => () => void
  setBackgroundColor: (color: string) => Promise<void>
  exportSessionDocument: (input: {
    format: "png" | "pdf" | "markdown"
    name: string
    markdown?: string
    html?: string
    width?: number
    theme?: "light" | "dark"
  }) => Promise<{ cancelled: boolean; files: number }>
  exportDebugLogs: () => Promise<string>
  recordFatalRendererError: (error: FatalRendererError) => Promise<void>
  fetchExternal: (
    url: string,
    options?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => Promise<{ ok: boolean; status: number; statusText: string; body: string }>
  extensionArchiveDigest: (
    path: string,
  ) => Promise<
    { ok: true; value: { path: string; size: number; sha256: string } } | { ok: false; error: { message: string } }
  >
  extensionArchiveOp: (
    op: "prepare" | "commit" | "status" | "cancel" | "cleanup-retained",
    payload: Record<string, unknown>,
  ) => Promise<{ ok: true; value: unknown } | { ok: false; error: { code?: string; message: string } }>
  extensionArchiveDownload: (
    url: string,
  ) => Promise<{ ok: true; value: { bytes: Uint8Array } } | { ok: false; error: { message: string } }>
  extensionArchiveStage: (
    bytes: Uint8Array,
  ) => Promise<{ ok: true; value: { path: string } } | { ok: false; error: { message: string } }>
  extensionArchiveCleanup: (path: string) => Promise<{ ok: true } | { ok: false; error: { message: string } }>
}
