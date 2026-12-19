import type { Message, Part, Session } from "@opencode-ai/sdk/v2/client"
import { useGlobalSDK } from "@/context/global-sdk"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import type { GraphNode, GraphEdge } from "./model"
import { graphNodeScope } from "./scope"

export type Branch = {
  node: Pick<GraphNode, "id" | "directory" | "workspaceID" | "title" | "access" | "openable"> & {
    runtime?: GraphNode["runtime"]
    capabilities?: GraphNode["capabilities"]
  }
  edge?: GraphEdge
  messages: ReturnType<typeof preview>[]
  failed?: boolean
}

function preview({ info, parts }: { info: Message; parts: Part[] }) {
  const text = parts
    .flatMap((p) => {
      if (p.type === "text" && !p.synthetic && !p.ignored) return [p.text]
      if (p.type === "file") return [p.filename || p.mime]
      return []
    })
    .join("\n\n")
    .trim()
  return {
    id: info.id,
    role: info.role,
    userID: info.role === "user" ? info.id : info.parentID,
    text,
    ...(info.role === "user" ? { agent: info.agent, model: info.model } : {}),
  }
}

export function timelineBranch(
  session: Session,
  messages: Message[],
  parts: (id: string) => Part[],
  history?: { complete: boolean; cursor?: string },
) {
  const { id, title, directory, workspaceID, projectID } = session
  const branch: Branch = {
    node: { id, title, directory, workspaceID, access: "live", openable: true },
    messages: messages.map((info) => {
      const items = parts(info.id)
      if (!items?.length) history = undefined
      return preview({ info, parts: items ?? [] })
    }),
  }
  if (!branch.messages.some((m) => m.text)) return
  return {
    branch,
    history,
    session: { directory, workspaceID, projectID },
    owner: session,
    updated: session.time.updated,
  }
}

export type TimelineBranch = ReturnType<typeof timelineBranch>

// Retain just the last confirmed transcript per client, never graph permissions.
// Recheck the graph before using it, including on a rapid close/reopen.
const recent = new WeakMap<
  object,
  { initial: NonNullable<TimelineBranch>; messages: Branch["messages"]; expires: number }
>()

const familyCache = new Map<string, { branches: Branch[]; expires: number }>()

export function cachedForkFamily(directory: string, sessionID: string): Branch[] | undefined {
  const hit = familyCache.get(`${directory}\0${sessionID}`)
  if (!hit || hit.expires <= Date.now()) return undefined
  return hit.branches
}

export function useForkData() {
  const sdk = useGlobalSDK()
  return async (directory: string, sessionID: string, signal: AbortSignal, initial?: TimelineBranch) => {
    const client = sdk.forDomain(domainFromDirectory(directory)).client.session
    const options = { signal, throwOnError: true } as const
    const session = initial?.session ?? (await client.get({ directory, sessionID }, options)).data
    const scope = { directory: session.directory, workspace: session.workspaceID, projectID: session.projectID }
    const branches = new Map<string, Branch>()
    const incoming = new Map<string, GraphEdge>()
    const pending = new Set([sessionID])
    for (const focus of pending) {
      let cursor: string | undefined
      do {
        const { data: page } = await client.graph(
          {
            ...scope,
            scope: "project",
            focus,
            relationTypes: "fork",
            direction: "both",
            depth: "4",
            limit: "100",
            cursor,
          },
          options,
        )
        for (const node of page.nodes) {
          if (!branches.has(node.id)) branches.set(node.id, { node, messages: [] })
          if (node.openable && (node.unexpanded.incoming || node.unexpanded.outgoing)) pending.add(node.id)
        }
        for (const edge of [...page.edges, ...page.ancestorEdges]) {
          if (edge.type === "fork") incoming.set(edge.target, edge)
        }
        cursor = page.nextCursor
      } while (cursor)
    }
    if (!branches.has(sessionID)) throw new Error("Session missing from fork graph")
    const family = new Set([sessionID])
    const adjacent = new Map<string, Set<string>>()
    for (const { source, target } of incoming.values()) {
      if (!branches.has(source) || !branches.has(target)) continue
      if (!adjacent.has(source)) adjacent.set(source, new Set())
      if (!adjacent.has(target)) adjacent.set(target, new Set())
      adjacent.get(source)!.add(target)
      adjacent.get(target)!.add(source)
    }
    for (const id of family) for (const next of adjacent.get(id) ?? []) family.add(next)
    const queue = family.values()
    async function worker() {
      for (const id of queue) {
        signal.throwIfAborted()
        const branch = branches.get(id)!
        branch.edge = incoming.get(id)
        const { node } = branch
        if (!node.openable || node.access !== "live" || !node.directory) continue
        const target = graphNodeScope(scope, node)
        const cached =
          id === sessionID && target.directory === session.directory && target.workspace === session.workspaceID
            ? initial
            : undefined
        if (cached?.history?.complete) {
          branch.messages = cached.branch.messages
          continue
        }
        const last = recent.get(client)
        const reusable = node.runtime !== "busy" && node.runtime !== "retry"
        if (
          reusable &&
          cached &&
          last &&
          last.expires > Date.now() &&
          last.initial.owner === cached.owner &&
          last.initial.updated === cached.updated &&
          last.initial.branch.node.id === id &&
          last.initial.session.directory === node.directory &&
          last.initial.session.workspaceID === target.workspace &&
          last.initial.session.projectID === session.projectID &&
          last.initial.branch.messages.length === cached.branch.messages.length &&
          cached.branch.messages.every(
            (m, i) => m.id === last.initial.branch.messages[i].id && m.text === last.initial.branch.messages[i].text,
          )
        ) {
          console.debug("[fork-map] reused confirmed transcript")
          branch.messages = last.messages
          continue
        }
        try {
          let before = cached?.history?.cursor
          const pages: Branch["messages"][] = []
          if (before && cached) pages.push(cached.branch.messages)
          do {
            const result = await client.messages(
              {
                ...target,
                sessionID: id,
                limit: 100,
                before,
              },
              options,
            )
            pages.push(result.data.map(preview))
            before = result.response.headers.get("x-next-cursor") ?? undefined
          } while (before)
          const seen = new Set<string>()
          branch.messages = pages
            .reverse()
            .flat()
            .filter((message) => {
              if (seen.has(message.id)) return false
              seen.add(message.id)
              return true
            })
          if (cached && !signal.aborted && reusable) {
            recent.set(client, { initial: cached, messages: branch.messages, expires: Date.now() + 30000 })
          }
        } catch {
          signal.throwIfAborted()
          console.warn(`[fork-map] preview unavailable session=${id}`)
          if (cached) branch.messages = cached.branch.messages
          branch.failed = true
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, family.size) }, worker))
    console.debug(`[fork-map] loaded branches=${family.size}`)
    const result = Array.from(family, (id) => branches.get(id)!)
    if (!signal.aborted) {
      const expires = Date.now() + 60_000
      for (const item of result) {
        const dir = item.node.directory ?? directory
        familyCache.set(`${dir}\0${item.node.id}`, { branches: result, expires })
      }
      familyCache.set(`${directory}\0${sessionID}`, { branches: result, expires })
    }
    return result
  }
}
