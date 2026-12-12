export type SshServerConfig = {
  id: string
  /** ssh destination: `host`, `user@host`, `host:port`, `user@host:port`, or a ~/.ssh/config alias */
  target: string
  autoStart: boolean
  /** Display name; falls back to the target */
  name?: string
  /** Local private key path passed to `ssh -i` */
  identityFile?: string
  identityKeyId?: string
  /** Extra `ssh -o Key=Value` options, e.g. `IPQoS=none` */
  sshOptions?: string[]
  /** Forward local provider credentials to the remote opencode process (default true) */
  injectAuth?: boolean
}

/** Fields the user edits; `id` is derived from `target`. */
export type SshServerInput = Omit<SshServerConfig, "id">

export type SshConnectionTest = {
  target: string
  reachable: boolean
  error: string | null
  /** Remote $HOME, when reachable */
  home: string | null
  opencode: SshOpencodeCheck | null
  durationMs: number
}

/** The persistent OpenCode the host's opencode-remote daemon runs */
export type SshRemoteInfo = {
  version: string
  pid: number
  /** This connection had to start it (false: reattached to a running one) */
  started: boolean
  /** Local credentials/provider config changed since it started; restart to apply */
  secretsStale: boolean
}

export type SshServerRuntime =
  | { kind: "starting"; detail?: "daemon" | "ensure" | "download" | "upload" | "start" | "forward" }
  | { kind: "ready"; url: string; username: string | null; password: string | null; remote?: SshRemoteInfo }
  | { kind: "failed"; message: string }
  | { kind: "stopped" }

export type SshServerItem = {
  config: SshServerConfig
  runtime: SshServerRuntime
  ephemeral?: true
}

export type SshManagedKey = { id: string; label: string; fingerprint: string; publicKey: string; createdAt: number }
export type SshAuthPrompt = { id: string; target: string; kind: "host" | "password"; fingerprint?: string }

export type SshHostProbe = {
  target: string
  reachable: boolean
  error: string | null
}

export type SshOpencodeCheck = {
  target: string
  resolvedPath: string | null
  version: string | null
  expectedVersion: string | null
  matchesDesktop: boolean | null
  error: string | null
}

export type SshJob =
  | { kind: "probe"; target: string; startedAt: number }
  | { kind: "probe-opencode"; target: string; startedAt: number }
  | { kind: "install-opencode"; target: string; startedAt: number }

export type SshServersState = {
  probes: Record<string, SshHostProbe>
  opencodeChecks: Record<string, SshOpencodeCheck>
  servers: SshServerItem[]
  job: SshJob | null
}

export type SshServersEvent = { type: "state"; state: SshServersState }

export type SshDirectoryEntry = {
  path: string
  kind: "directory" | "file"
}

export type SshServersPlatform = {
  listKeys(): Promise<SshManagedKey[]>
  generateKey(label: string): Promise<SshManagedKey>
  removeKey(id: string): Promise<void>
  connectOnce(input: SshServerInput): Promise<void>
  installKey(input: SshServerInput, id: string): Promise<{ added: boolean; verified: boolean }>
  onAuthPrompt(callback: (prompt: SshAuthPrompt) => void): () => void
  answerAuthPrompt(id: string, answer: string | boolean | null): Promise<void>
  getState(): Promise<SshServersState>
  subscribe(cb: (event: SshServersEvent) => void): () => void
  probeHost(target: string): Promise<void>
  probeOpencode(target: string): Promise<void>
  installOpencode(target: string): Promise<void>
  addServer(input: SshServerInput | string, autoStart?: boolean): Promise<SshServerConfig>
  updateServer(id: string, input: SshServerInput): Promise<SshServerConfig>
  removeServer(id: string): Promise<void>
  startServer(id: string): Promise<void>
  stopServer(id: string): Promise<void>
  /** Stop the remote OpenCode itself (interrupts running sessions on the host) */
  stopRemote(id: string): Promise<void>
  /** Restart the remote OpenCode to pick up new credentials or provider config */
  restartRemote(id: string): Promise<void>
  /** Probe a draft config without saving it */
  testConnection(input: SshServerInput): Promise<SshConnectionTest>
  /** Remote $HOME */
  homeDirectory(target: string): Promise<string>
  listRemoteDirectory(target: string, path: string): Promise<SshDirectoryEntry[]>
  validateRemoteDirectory(target: string, path: string): Promise<string | null>
}
