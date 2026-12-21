import type { OpencodeClient, Part, SessionGraphEdge } from "@opencode-ai/sdk/v2/client"

export type ForkDraftScope = {
  directory: string
  workspace?: string
  projectID?: string
}

export type ForkMessageAnchor = {
  kind: "message"
  store: "legacy" | "v2"
  messageID: string
  side: "before" | "after"
}

export function isBeforeFirstMessageFork(edge: SessionGraphEdge): boolean {
  return (
    edge.anchor?.kind === "message" &&
    edge.anchor.side === "before" &&
    (edge.resolvedAnchor?.count ?? 0) === 0
  )
}

/** Stable persistence key for fork drafts (excludes ephemeral sidecar port/URL). */
export function forkDraftKey(domain: string, directory: string, sessionID: string): string {
  return JSON.stringify([domain, directory, sessionID])
}

/** Legacy persistence key format kept only for backward-compatible lookup/cleanup. */
export function legacyForkDraftKey(url: string, domain: string, directory: string, sessionID: string): string {
  return JSON.stringify([url, domain, directory, sessionID])
}

/** Load the user message parts for a `before`-message fork anchor from the source session. */
export async function loadForkDraftParts(input: {
  client: OpencodeClient
  scope: ForkDraftScope
  sourceSessionID: string
  anchor: ForkMessageAnchor
  unavailableMessage: string
}): Promise<Part[]> {
  const { client, scope, sourceSessionID, anchor, unavailableMessage } = input
  console.debug(
    `[session-graph] loading fork draft parts source=${sourceSessionID} store=${anchor.store} message=${anchor.messageID}`,
  )
  if (anchor.store === "legacy") {
    const result = await client.session.message({
      ...scope,
      sessionID: sourceSessionID,
      messageID: anchor.messageID,
    })
    if (result.data?.info.role !== "user") throw new Error(unavailableMessage)
    return result.data.parts
  }
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    const result = await client.v2.session.messages({
      ...scope,
      sessionID: sourceSessionID,
      cursor,
      limit: 100,
      order: "desc",
    })
    const message = result.data?.items.find((item) => item.id === anchor.messageID)
    if (message?.type === "user") return v2ForkParts(message)
    cursor = result.data?.cursor.next
    if (cursor && seen.has(cursor)) break
    if (cursor) seen.add(cursor)
  } while (cursor)
  throw new Error(unavailableMessage)
}

// Feed the same draft extractor as legacy messages, without executing content.
export function v2ForkParts(message: {
  id: string
  text: string
  files?: { uri: string; mime: string; name?: string; source?: { text: string; start: number; end: number } }[]
  agents?: { name: string; source?: { text: string; start: number; end: number } }[]
}): Part[] {
  const base = { sessionID: "", messageID: message.id }
  return [
    { ...base, id: `${message.id}:text`, type: "text", text: message.text },
    ...(message.files ?? []).map(
      (file, index): Part => ({
        ...base,
        id: `${message.id}:file:${index}`,
        type: "file",
        mime: file.mime,
        url: file.uri,
        filename: file.name,
        source: file.source
          ? {
              type: "file",
              path: file.uri,
              text: { value: file.source.text, start: file.source.start, end: file.source.end },
            }
          : undefined,
      }),
    ),
    ...(message.agents ?? []).map(
      (agent, index): Part => ({
        ...base,
        id: `${message.id}:agent:${index}`,
        type: "agent",
        name: agent.name,
        source: agent.source
          ? { value: agent.source.text, start: agent.source.start, end: agent.source.end }
          : undefined,
      }),
    ),
  ]
}
