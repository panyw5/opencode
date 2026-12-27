import type { SessionGraphNode } from "@opencode-ai/sdk/v2/client"

export type SessionGraphScope = { directory: string; workspace?: string }

export function graphNodeScope(
  scope: SessionGraphScope,
  node: Pick<SessionGraphNode, "directory" | "workspaceID">,
): SessionGraphScope {
  return { directory: node.directory ?? scope.directory, workspace: node.workspaceID ?? scope.workspace }
}
