import type { EventSessionError } from "@opencode-ai/sdk/v2"
import type { Session } from "@opencode-ai/sdk/v2/client"

type NotificationBase = {
  directory?: string
  session?: string
  metadata?: unknown
  time: number
  viewed: boolean
}

type TurnCompleteNotification = NotificationBase & {
  type: "turn-complete"
}

type ErrorNotification = NotificationBase & {
  type: "error"
  issueID?: string
  error: EventSessionError["properties"]["error"]
}

type ActionNeededNotification = NotificationBase & {
  type: "question" | "permission"
}

export type Notification = TurnCompleteNotification | ErrorNotification | ActionNeededNotification

export function shouldNotifySuccessfulTurn(message: { role: string; finish?: string; error?: unknown } | undefined) {
  return message?.role === "assistant" && !message.error && message.finish === "stop"
}

export function shouldNotifyTurnComplete(
  session: Pick<Session, "parentID" | "time"> | undefined,
): session is Pick<Session, "parentID" | "time"> {
  if (!session) return false
  if (session.parentID) return false
  if (session.time.archived) return false
  return true
}

export type RestorableIssue = {
  id: string
  source: string
  directory: string
  sessionID?: string
  updatedAt: number
  message: string
  readAt?: number
  acknowledgedAt?: number
}

export function collectIssueIDs(list: readonly Notification[]) {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (item.type !== "error" || !item.issueID || seen.has(item.issueID)) continue
    seen.add(item.issueID)
    ids.push(item.issueID)
  }
  return ids
}

export function planIssueRestore<Domain extends string>(
  issues: readonly RestorableIssue[],
  listByDomain: Partial<Record<Domain, readonly Notification[]>>,
  domainOf: (directory: string) => Domain,
) {
  const toAppend: Array<{ domain: Domain; notification: ErrorNotification }> = []
  const toAcknowledge: string[] = []
  const ackSeen = new Set<string>()
  const appendSeen = new Set<string>()

  for (const issue of issues) {
    if (issue.source === "permission" || issue.source === "question") continue
    const domain = domainOf(issue.directory)
    const existing = (listByDomain[domain] ?? []).find((item) => item.type === "error" && item.issueID === issue.id)
    if (existing) {
      if (existing.viewed && !issue.acknowledgedAt && !ackSeen.has(issue.id)) {
        ackSeen.add(issue.id)
        toAcknowledge.push(issue.id)
      }
      continue
    }
    if (issue.acknowledgedAt || issue.readAt || appendSeen.has(issue.id)) continue
    appendSeen.add(issue.id)
    toAppend.push({
      domain,
      notification: {
        type: "error",
        issueID: issue.id,
        session: issue.sessionID,
        directory: issue.directory,
        time: issue.updatedAt,
        viewed: false,
        error: { name: "UnknownError", data: { message: issue.message } },
      },
    })
  }

  return { toAppend, toAcknowledge }
}

export function markCurrentNotifications(list: Notification[], session: string, directory: string) {
  let changed = false
  const next = list.map((item) => {
    if (item.session !== session) return item
    if (item.directory !== directory) return item
    if (item.viewed) return item
    if (item.type === "error" && item.issueID) return item
    changed = true
    return {
      ...item,
      viewed: true,
    }
  })
  return changed ? next : list
}
