import type { SessionGraphNode } from "@opencode-ai/sdk/v2/client"

export type SessionGraphScope = { directory: string; workspace?: string }

export function graphNodeScope(
  scope: SessionGraphScope,
  node: Pick<SessionGraphNode, "directory" | "workspaceID">,
): SessionGraphScope {
  return { directory: node.directory ?? scope.directory, workspace: node.workspaceID ?? scope.workspace }
}

export function graphViewKey(
  input: SessionGraphScope & {
    server: string
    domain: string
    scope: "project" | "directory"
    focus?: string
    relations: string
  },
) {
  return JSON.stringify([
    input.server,
    input.domain,
    input.directory,
    input.workspace ?? null,
    input.scope,
    input.focus ?? null,
    input.relations,
  ])
}

export function forkJournalKey(server: string, domain: string, sessionID: string, workspace?: string) {
  // Keep existing local pending requests recoverable; remote scopes must never
  // borrow a local or another workspace's frozen request.
  return JSON.stringify(workspace ? [server, domain, sessionID, workspace] : [server, domain, sessionID])
}

export function unscopedPendingRequest(
  entries: Record<string, { request: { requestID: string } }>,
  server: string,
  domain: string,
  sessionID: string,
  workspace?: string,
) {
  if (!workspace || entries[forkJournalKey(server, domain, sessionID, workspace)]) return
  return entries[forkJournalKey(server, domain, sessionID)]?.request?.requestID
}
