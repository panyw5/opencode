import { isSha256Hex } from "@opencode-ai/util/extension-release"
import type { ExtensionInfo, FileViewerContribution } from "../extensions/types"
import type { extensionWarningLabel } from "../extensions/warnings"

type WireNumber = number | "NaN" | "Infinity" | "-Infinity"

export type InstallationSource =
  | { type: "npm"; spec: string }
  | { type: "archive"; url: string; sha256?: string }
  | { type: "release"; url: string }
  /** Desktop-only: a local .tgz path, installed through the desktop IPC channel. */
  | { type: "local"; path: string; sha256: string }
export type InstallationRequest =
  | { kind: "install"; source: InstallationSource }
  | { kind: "update"; id: string; version: string }
  | { kind: "update"; id: string; target: "release-current" }
  | { kind: "update"; id: string; source: InstallationSource }
  | { kind: "uninstall"; id: string; purgeData?: boolean }

// Structural counterparts of extensions/install-api.ts. No generated SDK dependency is needed by the view.
export interface PreparedInstallation {
  operationId: string
  expiresAt: WireNumber
  kind: InstallationRequest["kind"]
  id: string
  name: string
  displayName?: string
  description?: string
  oldVersion?: string
  version: string
  versionChange?: "upgrade" | "same-version" | "downgrade"
  sameVersion?: boolean
  downgrade?: boolean
  permissions: string[]
  permissionsAdded: string[]
  permissionsRemoved: string[]
  contributes: Omit<ExtensionInfo["contributes"], "fileViewers" | "settings"> & {
    fileViewers?: FileViewerContribution[]
    settings?: Record<string, unknown>
  }
  source: NonNullable<ExtensionInfo["source"]>
  signatureStatus?: "verified" | "unsigned"
  releaseSequence?: WireNumber
  expectedRevision?: WireNumber
  expectedRegistryVersion?: WireNumber
  registryUpgrade?: { from: 2; to: 3 }
  /** Settings/data left by an earlier install of this id from another source. */
  retainedData?: { source: NonNullable<ExtensionInfo["source"]>; settings: number; secrets: number; files: boolean }
  hasServer: boolean
  /** Stable warning codes from the approved manifest (same contract as ExtensionInfo.warnings). */
  warnings?: string[]
  enable: boolean
  installId?: string
  token: string
}
export interface InstallationResult {
  operationId: string
  kind: InstallationRequest["kind"]
  id: string
  installId?: string
  state: "committed" | "cancelled" | "expired" | "failed" | "unknown"
  committed?: boolean
  synced: boolean
  cleanupPending: boolean
  warnings: string[]
}
export type InstallationStatus =
  | (Omit<PreparedInstallation, "token"> & { state: "prepared"; committed: false })
  | InstallationResult
export interface InstallationCommitInput {
  enable?: boolean
  acceptRegistryUpgrade?: boolean
  /** The user chose to delete settings/data left by an install from another source. */
  discardRetainedData?: boolean
}
export interface InstallationOperations {
  prepareInstallation(request: InstallationRequest): Promise<PreparedInstallation>
  commitInstallation(prepared: PreparedInstallation, input?: InstallationCommitInput): Promise<InstallationResult>
  cancelInstallation(prepared: PreparedInstallation): Promise<InstallationResult>
  installationStatus(prepared: PreparedInstallation): Promise<InstallationStatus>
  /** User-confirmed removal of lease gates left by interrupted processes. */
  unlockInstallation?(): Promise<InstallationUnlockResult>
}
type LeaseNamespace = "generation" | "operation" | "data"
export interface InstallationUnlockResult {
  removed: LeaseNamespace[]
  recent: LeaseNamespace[]
  untrusted: LeaseNamespace[]
}
export type InstallationIntent =
  | { kind: "install" }
  | { kind: "install"; localArchive: { path: string } }
  /** Catalog prefill: the install dialog opens with this release URL seeded. */
  | { kind: "install"; releaseUrl: string }
  | { kind: "update"; id: string; source?: ExtensionInfo["source"] }
  | { kind: "uninstall"; id: string }
export interface InstallationBlockedState {
  enabled?: boolean
  busy?: boolean
  dirty?: boolean
  saving?: boolean
  blocked?: boolean
}
export function installationBlocked(state: InstallationBlockedState) {
  return state.enabled === false || !!(state.busy || state.dirty || state.saving || state.blocked)
}
export type InstallationInput = {
  sourceType: "release" | "npm" | "archive" | "version" | "local"
  spec: string
  url: string
  sha256: string
  version: string
  purgeData: boolean
  localPath: string
}
/**
 * Rewrites a GitHub web "blob" page URL into the raw content URL for the same
 * file, so `https://github.com/{owner}/{repo}/blob/{ref}/{path}` becomes
 * `https://raw.githubusercontent.com/{owner}/{repo}/{ref}/{path}`. Only exact
 * blob paths are rewritten — never gists, never other hosts — and the result
 * carries no credentials, query, or fragment.
 */
export function installationGitHubBlobUrl(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return
  if (parsed.search || parsed.hash || parsed.username || parsed.password) return
  // Dot segments must be explicit in the input; the parser would silently
  // resolve them away, so scan the raw path before trusting the rewrite.
  if (/\/\.{1,2}(?:\/|$)/.test(url.slice(parsed.origin.length))) return
  // Path form: /{owner}/{repo}/blob/{ref}/{...path}
  const segments = parsed.pathname.split("/").filter(Boolean)
  if (segments.length < 5 || segments[2] !== "blob") return
  const [owner, repo, , ref, ...path] = segments
  // Release sources are always .json manifests; other blob pages stay untouched.
  if (!path[path.length - 1]?.endsWith(".json")) return
  for (const segment of [owner, repo, ref, ...path]) if (!segment || segment === "." || segment === "..") return
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path.join("/")}`
}
export function installationRequest(
  intent: InstallationIntent,
  input: InstallationInput,
): InstallationRequest | undefined {
  if (intent.kind === "uninstall") return { kind: "uninstall", id: intent.id, purgeData: input.purgeData }
  if (intent.kind === "update" && intent.source?.type === "path") return
  if (intent.kind === "update" && intent.source?.type === "release")
    return { kind: "update", id: intent.id, target: "release-current" }
  if (input.sourceType === "version") {
    const version = input.version.trim()
    if (
      intent.kind !== "update" ||
      intent.source?.type !== "npm" ||
      !version ||
      version.length > 256 ||
      /[\s\x00-\x1f\x7f]/.test(version)
    )
      return
    return { kind: "update", id: intent.id, version }
  }
  let source: InstallationSource
  if (input.sourceType === "npm") {
    const spec = input.spec.trim()
    // Only registry packages, never local paths, git references, tarballs or URLs.
    if (
      !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[^\s/:\\\x00-\x1f\x7f]+)?$/i.test(spec) ||
      spec.length > 1024
    )
      return
    source = { type: "npm", spec }
  } else if (input.sourceType === "archive" || input.sourceType === "release") {
    const raw = input.url.trim()
    const sha256 = input.sha256.trim()
    if (/[\s\\\x00-\x1f\x7f]/.test(raw) || raw.length > 16384) return
    try {
      // A GitHub "blob" page URL is accepted for release descriptors and
      // rewritten to its raw.githubusercontent.com counterpart so pasting the
      // address from a browser works. Anything with credentials, query or
      // fragment is still rejected outright.
      const url = input.sourceType === "release" ? (installationGitHubBlobUrl(raw) ?? raw) : raw
      const parsed = new URL(url)
      if (!/^https:\/\//i.test(url) || parsed.protocol !== "https:" || parsed.username || parsed.password) return
      if (input.sourceType === "release" && (parsed.search || parsed.hash || /[?#]/.test(url))) return
      if (input.sourceType === "archive" && sha256 && !isSha256Hex(sha256)) return
      source =
        input.sourceType === "release"
          ? { type: "release", url: parsed.href }
          : { type: "archive", url, ...(sha256 ? { sha256: sha256.toLowerCase() } : {}) }
    } catch {
      return
    }
  } else if (input.sourceType === "local") {
    const path = input.localPath.trim()
    const sha256 = input.sha256.trim()
    if (intent.kind !== "install" || !path || path.length > 4096 || !/\.tgz$/i.test(path) || !isSha256Hex(sha256))
      return
    source = { type: "local", path, sha256: sha256.toLowerCase() }
  } else return
  return intent.kind === "install" ? { kind: "install", source } : { kind: "update", id: intent.id, source }
}
export function installationSourceLabel(source: PreparedInstallation["source"]) {
  if (source.type === "npm") return source.spec
  if (source.type === "path") return source.path
  const location = source.type === "release" ? source.descriptor : source.location
  try {
    const url = new URL(location)
    url.username = ""
    url.password = ""
    url.search = ""
    url.hash = ""
    return url.href
  } catch {
    return ""
  }
}
export function installationDownloadHost(source: PreparedInstallation["source"]) {
  if (source.type !== "release") return ""
  try {
    return new URL(source.artifact).host
  } catch {
    return ""
  }
}
const GITHUB_HOSTS = new Set(["github.com", "raw.githubusercontent.com", "objects.githubusercontent.com"])

function siteOf(host: string) {
  if (GITHUB_HOSTS.has(host)) return "github.com"
  return host.split(".").slice(-2).join(".")
}

/**
 * Short, human-readable publisher location for the trust line, e.g.
 * `github.com/panyw5/open-extensions` for a raw GitHub descriptor URL.
 */
export function installationOrigin(source: PreparedInstallation["source"]) {
  if (source.type === "npm") return `npm · ${source.spec}`
  if (source.type === "path") return source.path
  try {
    const url = new URL(source.type === "release" ? source.descriptor : source.location)
    if (url.host === "raw.githubusercontent.com" || url.host === "github.com") {
      const [owner, repo] = url.pathname.split("/").filter(Boolean)
      if (owner && repo) return `github.com/${owner}/${repo}`
    }
    return url.host
  } catch {
    return ""
  }
}

/**
 * Artifact host when a release downloads its package from a different site
 * than its descriptor (worth an explicit warning), otherwise undefined.
 */
export function installationArtifactMismatch(source: PreparedInstallation["source"]) {
  if (source.type !== "release") return undefined
  try {
    const artifact = new URL(source.artifact).host
    return siteOf(artifact) === siteOf(new URL(source.descriptor).host) ? undefined : artifact
  } catch {
    return undefined
  }
}

export type InstallationContributionKind =
  | "completions"
  | "fileViewers"
  | "commands"
  | "panels"
  | "toolRenderers"
  | "settings"

/** Declared features by kind with their manifest titles; empty kinds are omitted. */
export function installationContributionSummary(contributes: PreparedInstallation["contributes"]) {
  const settings = Object.values(contributes.settings ?? {}).map((value) =>
    value && typeof value === "object" && typeof (value as { title?: unknown }).title === "string"
      ? (value as { title: string }).title
      : "",
  )
  const rows: Array<{ kind: InstallationContributionKind; names: string[] }> = [
    { kind: "completions", names: (contributes.completions ?? []).map((item) => item.title) },
    { kind: "fileViewers", names: (contributes.fileViewers ?? []).map((item) => item.title) },
    { kind: "commands", names: (contributes.commands ?? []).map((item) => item.title) },
    { kind: "panels", names: (contributes.panels ?? []).map((item) => item.title) },
    { kind: "toolRenderers", names: (contributes.toolRenderers ?? []).map((item) => item.tool) },
    { kind: "settings", names: settings },
  ]
  return rows.map((row) => ({ ...row, names: row.names.filter(Boolean) })).filter((row) => row.names.length > 0)
}

/** Retained data that needs the user's decision; an empty record is discarded silently. */
export function installationRetainedConflict(prepared: Pick<PreparedInstallation, "retainedData">) {
  const retained = prepared.retainedData
  return retained && (retained.settings > 0 || retained.files) ? retained : undefined
}

// Do not forward service objects wholesale: capabilities must never reach callbacks, logs or the DOM.
export function installationPublicResult(result: InstallationResult, token: string): InstallationResult {
  return {
    operationId: result.operationId,
    kind: result.kind,
    id: result.id,
    installId: result.installId,
    state: result.state,
    committed: result.committed,
    synced: result.synced,
    cleanupPending: result.cleanupPending,
    warnings: result.warnings.map((warning) => (token ? warning.replaceAll(token, "[redacted]") : warning)),
  }
}
export function installationUnknown(prepared: PreparedInstallation): InstallationResult {
  return {
    operationId: prepared.operationId,
    kind: prepared.kind,
    id: prepared.id,
    state: "unknown",
    committed: undefined,
    synced: false,
    cleanupPending: false,
    warnings: [],
  }
}
export const installationTranslationKeys = [
  "config.extensions.install.title",
  "config.extensions.install.update",
  "config.extensions.install.uninstall",
  "config.extensions.install.release",
  "config.extensions.install.releaseUrl",
  "config.extensions.install.releaseCurrent",
  "config.extensions.install.publisherUnsigned",
  "config.extensions.install.publisherVerified",
  "config.extensions.install.registryUpgradeWarning",
  "config.extensions.install.acceptRegistryUpgrade",
  "config.extensions.install.npm",
  "config.extensions.install.archive",
  "config.extensions.install.version",
  "config.extensions.install.spec",
  "config.extensions.install.url",
  "config.extensions.install.sha256",
  "config.extensions.install.preview",
  "config.extensions.install.previewUpdate",
  "config.extensions.install.previewUninstall",
  "config.extensions.install.confirm",
  "config.extensions.install.back",
  "config.extensions.install.cancel",
  "config.extensions.install.close",
  "config.extensions.install.busy",
  "config.extensions.install.invalid",
  "config.extensions.install.failed",
  "config.extensions.install.expired",
  "config.extensions.install.connectionChanged",
  "config.extensions.install.blocked",
  "config.extensions.install.enable",
  "config.extensions.install.purgeData",
  "config.extensions.install.keepData",
  "config.extensions.install.purgeWarning",
  "config.extensions.install.source",
  "config.extensions.install.unverified",
  "config.extensions.install.serverWarning",
  "config.extensions.install.permissions",
  "config.extensions.install.permissionsAdded",
  "config.extensions.install.permissionsRemoved",
  "config.extensions.install.permissionUnknown",
  "config.extensions.install.permissionsNote",
  "config.extensions.install.none",
  "config.extensions.install.contributes",
  "config.extensions.install.fileViewers",
  "config.extensions.install.toolRenderers",
  "config.extensions.install.commands",
  "config.extensions.install.panels",
  "config.extensions.install.settings",
  "config.extensions.install.upgrade",
  "config.extensions.install.downgrade",
  "config.extensions.install.sameVersion",
  "config.extensions.install.committed",
  "config.extensions.install.cancelled",
  "config.extensions.install.unknown",
  "config.extensions.install.syncPending",
  "config.extensions.install.cleanupPending",
  "config.extensions.install.status",
  "config.extensions.install.statusFailed",
  "config.extensions.install.removePending",
  "config.extensions.install.removeSuccess",
  "config.extensions.install.removeFailed",
  "config.extensions.install.removeIncomplete",
  "config.extensions.install.removeUnknown",
  "config.extensions.install.removeConnectionChanged",
  "config.extensions.install.retry",
  "config.extensions.install.local",
  "config.extensions.install.localArchive",
  "config.extensions.install.archiveTrust",
  "config.extensions.install.localDigestComputed",
  "config.extensions.install.localDigestMatch",
  "config.extensions.install.localDigestMismatch",
  "config.extensions.install.localDigestPending",
  "config.extensions.install.localDropHint",
  "config.extensions.install.diagAlreadyInstalled",
  "config.extensions.install.diagNotInstalled",
  "config.extensions.install.diagDevLink",
  "config.extensions.install.diagRestart",
  "config.extensions.install.diagArchiveDns",
  "config.extensions.install.diagArchiveSha",
  "config.extensions.install.diagArchiveNetwork",
  "config.extensions.install.diagArchiveDigest",
  "config.extensions.install.diagArchiveSize",
  "config.extensions.install.diagServerChanged",
  "config.extensions.install.diagDescriptorJson",
  "config.extensions.install.diagDescriptorSchema",
  "config.extensions.install.diagDescriptorSize",
  "config.extensions.install.diagDescriptorNetwork",
  "config.extensions.install.diagLocked",
  "config.extensions.install.diagChanged",
  "config.extensions.install.diagCandidateChanged",
  "config.extensions.install.diagNotPrepared",
  "config.extensions.install.diagRegistryUpgrade",
  "config.extensions.install.diagCommitFailed",
  "config.extensions.install.diagRejected",
  "config.extensions.install.errorCode",
  "config.extensions.install.retainedTitle",
  "config.extensions.install.retainedSettings",
  "config.extensions.install.retainedFiles",
  "config.extensions.install.retainedJoin",
  "config.extensions.install.retainedHint",
  "config.extensions.install.retainedConfirm",
  "config.extensions.install.diagDataBusy",
  "config.extensions.install.diagDataOwner",
  "config.extensions.install.diagIdOwner",
  "config.extensions.install.checking",
  "config.extensions.install.notCommitted",
  "config.extensions.install.colon",
  "config.extensions.install.verifiedFrom",
  "config.extensions.install.unsignedFrom",
  "config.extensions.install.artifactHostMismatch",
  "config.extensions.install.provides",
  "config.extensions.install.providesNothing",
  "config.extensions.install.completions",
  "config.extensions.install.permissionsNone",
  "config.extensions.install.permFsRead",
  "config.extensions.install.permFsWrite",
  "config.extensions.install.permProcessSpawn",
  "config.extensions.install.permNetwork",
  "config.extensions.install.permTools",
  "config.extensions.install.permSettingsSecret",
  "config.extensions.install.details",
  "config.extensions.install.detailArtifact",
  "config.extensions.install.detailId",
  "config.extensions.install.detailPackage",
  "config.extensions.install.unlock",
  "config.extensions.install.unlockHint",
  "config.extensions.install.unlockRecent",
  "config.extensions.install.unlockFailed",
  "config.extensions.install.releaseHint",
] as const
export type InstallationTranslationKey = (typeof installationTranslationKeys)[number]
/** Warning-label keys the install dialog may resolve through extensionWarningLabel. */
export type InstallationWarningKey = NonNullable<ReturnType<typeof extensionWarningLabel>>["key"]
export type InstallationLanguage = {
  t: (
    key: InstallationTranslationKey | InstallationWarningKey,
    params?: Record<string, string | number | boolean>,
  ) => string
}
