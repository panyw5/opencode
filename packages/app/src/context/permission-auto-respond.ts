import { base64Encode } from "@opencode-ai/core/util/encode"
import type { PermissionReplyState } from "./permission-reconciler"

// Tab and dock selectors can run before the effect starts an automatic reply
// and after it finishes, while the request is still in the directory store.
export function hidePermissionPrompt(state: PermissionReplyState, willAutoReply: () => boolean) {
  return state === "resolved" || state === "auto-pending" || (state === "manual" && willAutoReply())
}

/**
 * Approval modes, set per session or as a directory default.
 * - user: every prompt waits for the user.
 * - auto-internal: OpenCode's own work is approved automatically (the main
 *   session, directly opened ACP sessions and built-in subtasks). Anything an
 *   external delegation (any `*_consult`, ACP or CLI) asks for still waits.
 * - auto-all: external delegations are approved too, including workspace
 *   writes, their tool calls and execute confirmations.
 */
export const APPROVAL_MODES = ["user", "auto-internal", "auto-all"] as const
export type ApprovalMode = (typeof APPROVAL_MODES)[number]
/** Persisted value. Booleans come from the old auto-accept toggle. */
export type ApprovalSetting = boolean | ApprovalMode
export type ApprovalSettings = Record<string, ApprovalSetting | undefined>

/** Auto approval for one external delegation, keyed by its server-minted id. */
export type DelegationGrant = { sessionID: string; advisor: string }
export type DelegationGrants = Record<string, DelegationGrant | undefined>

type Delegation = { id: string; advisor: string }
type Request = {
  sessionID: string
  permission?: string
  metadata?: { [key: string]: unknown }
  delegation?: Delegation
}

export function approvalMode(value: unknown): ApprovalMode | undefined {
  if (value === true) return "auto-internal"
  if (value === false) return "user"
  return APPROVAL_MODES.find((mode) => mode === value)
}

export function acceptKey(sessionID: string, directory?: string) {
  if (!directory) return sessionID
  return `${base64Encode(directory)}/${sessionID}`
}

export function directoryAcceptKey(directory: string) {
  return `${base64Encode(directory)}/*`
}

function accepted(settings: ApprovalSettings, sessionID: string, directory?: string) {
  return approvalMode(settings[acceptKey(sessionID, directory)]) ?? approvalMode(settings[sessionID])
}

export function directoryApprovalMode(settings: ApprovalSettings, directory: string): ApprovalMode {
  return approvalMode(settings[directoryAcceptKey(directory)]) ?? "user"
}

export function isDirectoryAutoAccepting(settings: ApprovalSettings, directory: string) {
  return directoryApprovalMode(settings, directory) !== "user"
}

/**
 * Browser actions that act on the page on the agent's behalf. No approval mode
 * or delegation grant may silently approve these (P2-S-08): the user always
 * sees an explicit prompt for clicks and typing. Passive reads and navigation flow through.
 */
const INTERACTIVE_BROWSER_ACTIONS = new Set(["click", "type"])

export function isInteractiveBrowserPermission(permission: {
  permission: string
  metadata?: { [key: string]: unknown }
}) {
  if (!permission.permission.startsWith("browser_")) return false
  const action = permission.metadata?.action
  return typeof action === "string" && INTERACTIVE_BROWSER_ACTIONS.has(action)
}

const EXTERNAL_PERMISSIONS = new Set(["external_consult_write", "external_consult_operation"])

/**
 * A request belongs to an external delegation when the server tagged it, or when
 * its permission can only come from one. No advisor or backend is special-cased.
 */
export function isExternalPermission(request: Request) {
  if (request.delegation) return true
  const permission = request.permission ?? ""
  // Older CLI consults lack a delegation id. Keep their prompts manual in internal mode.
  if (permission === "external_agent_tool" && request.metadata?.backend === "cli") return true
  return EXTERNAL_PERMISSIONS.has(permission) || permission.endsWith("_consult")
}

function sessionLineage(session: { id: string; parentID?: string }[], sessionID: string) {
  const parent = session.reduce((acc, item) => {
    if (item.parentID) acc.set(item.id, item.parentID)
    return acc
  }, new Map<string, string>())
  const seen = new Set([sessionID])
  const ids = [sessionID]

  for (const id of ids) {
    const parentID = parent.get(id)
    if (!parentID || seen.has(parentID)) continue
    seen.add(parentID)
    ids.push(parentID)
  }

  return ids
}

/** Nearest session override in the lineage, then the directory default, then `user`. */
export function resolveApprovalMode(
  settings: ApprovalSettings,
  session: { id: string; parentID?: string }[],
  sessionID: string,
  directory?: string,
): ApprovalMode {
  const value = sessionLineage(session, sessionID)
    .map((id) => accepted(settings, id, directory))
    .find((item): item is ApprovalMode => item !== undefined)
  return value ?? (directory ? directoryApprovalMode(settings, directory) : "user")
}

export function delegationGranted(grants: DelegationGrants | undefined, request: Request) {
  const delegation = request.delegation
  if (!delegation || !grants) return false
  const grant = grants[delegation.id]
  // A grant never crosses sessions or advisors, so parallel delegations stay isolated.
  return !!grant && grant.sessionID === request.sessionID && grant.advisor === delegation.advisor
}

export function autoRespondsPermission(
  settings: ApprovalSettings,
  session: { id: string; parentID?: string }[],
  permission: Request,
  directory?: string,
  grants?: DelegationGrants,
) {
  if (permission.metadata?.scheduledPermissionMode === "user") return false
  if (
    permission.permission !== undefined &&
    isInteractiveBrowserPermission(permission as { permission: string; metadata?: { [key: string]: unknown } })
  )
    return false
  if (delegationGranted(grants, permission)) return true
  const mode = resolveApprovalMode(settings, session, permission.sessionID, directory)
  if (mode === "auto-all") return true
  if (mode === "auto-internal") return !isExternalPermission(permission)
  return false
}
