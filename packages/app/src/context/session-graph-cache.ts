import type { SessionGraphPage } from "@opencode-ai/sdk/v2/client"

export type GraphQuery = {
  server: string
  domain: string
  directory: string
  workspace?: string
  projectID?: string
  locationID?: string
  scope?: "directory" | "location" | "project"
  focus?: string
  direction?: "ancestors" | "descendants" | "both"
  relationTypes?: string
  depth?: number
  limit?: number
}
export type GraphState = {
  page?: SessionGraphPage
  loading: boolean
  stale: boolean
  error?: unknown
}
export type GraphEvent = { type: string; properties?: unknown; syncEvent?: { aggregateID: string; seq: number } }
type Entry = {
  query: GraphQuery
  state: GraphState
  generation: number
  listeners: Set<(state: GraphState) => void>
  request?: Promise<void>
  abort?: AbortController
}

export function graphKey(query: GraphQuery) {
  // Server URL alone is not an identity: domains may use the same transport URL
  // with different credentials/routing. The provider adds its runtime version.
  return JSON.stringify([
    query.server,
    query.domain,
    query.directory,
    query.workspace ?? null,
    query.projectID ?? null,
    query.locationID ?? null,
    query.scope ?? "directory",
    query.focus ?? null,
    query.direction ?? "both",
    [...new Set((query.relationTypes ?? "fork,subagent,consultation").split(","))].sort(),
    query.depth ?? 2,
    query.limit ?? 100,
  ])
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return
  if ("code" in error && typeof error.code === "string") return error.code
  if ("data" in error) return errorCode(error.data)
  if ("error" in error) return errorCode(error.error)
}

function merge(previous: SessionGraphPage, page: SessionGraphPage): SessionGraphPage {
  if (previous.snapshotVersion !== page.snapshotVersion) throw { code: "GRAPH_SNAPSHOT_EXPIRED" }
  const nodes = new Map(previous.nodes.map((node) => [node.id, { ...node, unexpanded: { ...node.unexpanded } }]))
  const fresh = new Set(page.nodes.map((node) => node.id))
  for (const node of page.nodes) nodes.set(node.id, node)
  const edges = new Map(previous.edges.map((edge) => [edge.id, edge]))
  for (const edge of page.edges) {
    if (!edges.has(edge.id)) {
      const source = nodes.get(edge.source)
      const target = nodes.get(edge.target)
      if (source && !fresh.has(source.id)) source.unexpanded.outgoing = Math.max(0, source.unexpanded.outgoing - 1)
      if (target && !fresh.has(target.id)) target.unexpanded.incoming = Math.max(0, target.unexpanded.incoming - 1)
    }
    edges.set(edge.id, edge)
  }
  return {
    ...page,
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    ancestors: [...new Set([...previous.ancestors, ...page.ancestors])],
    ancestorEdges: [
      ...new Map([...previous.ancestorEdges, ...page.ancestorEdges].map((edge) => [edge.id, edge])).values(),
    ],
    truncated:
      !!page.nextCursor || [...nodes.values()].some((node) => node.unexpanded.incoming + node.unexpanded.outgoing > 0),
  }
}

export function createSessionGraphCache(options: {
  fetch: (query: GraphQuery, cursor: string | undefined, signal: AbortSignal) => Promise<SessionGraphPage>
  maxEntries?: number
  maxNodes?: number
}) {
  const entries = new Map<string, Entry>()
  const sequences = new Map<string, number>()
  const metadata = new Map<string, string>()
  let disposed = false
  const notify = (entry: Entry, state: GraphState) => {
    entry.state = state
    for (const listener of entry.listeners) listener(state)
  }
  const ensure = (query: GraphQuery) => {
    if (disposed) throw new Error("Session graph cache disposed")
    const key = graphKey(query)
    const found = entries.get(key)
    if (found) {
      entries.delete(key)
      entries.set(key, found)
      return found
    }
    if (entries.size >= (options.maxEntries ?? 32)) {
      const candidate = [...entries].find(([, entry]) => entry.listeners.size === 0)
      if (!candidate) throw new Error("Too many active graph queries")
      candidate[1].abort?.abort()
      candidate[1].generation++
      entries.delete(candidate[0])
    }
    const entry: Entry = {
      query: { ...query },
      state: { loading: false, stale: true },
      generation: 0,
      listeners: new Set(),
    }
    entries.set(key, entry)
    return entry
  }
  const load = (entry: Entry, next = false): Promise<void> => {
    if (entry.request) return entry.request
    const cursor = next ? entry.state.page?.nextCursor : undefined
    if (next && !cursor) return Promise.resolve()
    if (next && (entry.state.page?.nodes.length ?? 0) + (entry.query.limit ?? 100) > (options.maxNodes ?? 5000)) {
      notify(entry, { ...entry.state, error: { code: "GRAPH_CACHE_LIMIT", message: "Refocus to explore more nodes" } })
      return Promise.resolve()
    }
    const generation = entry.generation
    const abort = new AbortController()
    entry.abort = abort
    notify(entry, { ...entry.state, loading: true, error: undefined })
    const current = () => !disposed && entry.generation === generation && !abort.signal.aborted
    const request = Promise.resolve().then(async () => {
      try {
        if (!current()) return
        const page = await options.fetch(entry.query, cursor, abort.signal)
        if (!current()) return
        const result = cursor && entry.state.page ? merge(entry.state.page, page) : page
        notify(entry, { page: result, loading: false, stale: false })
      } catch (error) {
        if (!current()) return
        if (
          cursor &&
          ["GRAPH_SNAPSHOT_EXPIRED", "GRAPH_CURSOR_INVALID", "GRAPH_CURSOR_SCOPE"].includes(errorCode(error) ?? "")
        ) {
          // Do not mix snapshots or retry a stale cursor. Restart once without
          // one; a second failure stays visible until an explicit refresh.
          notify(entry, { loading: true, stale: true })
          try {
            const page = await options.fetch(entry.query, undefined, abort.signal)
            if (current()) notify(entry, { page, loading: false, stale: false })
          } catch (error) {
            if (current()) notify(entry, { loading: false, stale: true, error })
          }
          return
        }
        notify(entry, { loading: false, stale: true, error })
      } finally {
        if (entry.request === request) entry.request = undefined
        if (entry.abort === abort) entry.abort = undefined
      }
    })
    entry.request = request
    return request
  }
  const invalidate = (predicate: (query: GraphQuery, state: GraphState) => boolean) => {
    for (const entry of entries.values()) {
      if (!predicate(entry.query, entry.state)) continue
      entry.generation++
      entry.abort?.abort()
      entry.request = undefined
      notify(entry, { loading: false, stale: true })
      if (entry.listeners.size) void load(entry)
    }
  }
  return {
    read(query: GraphQuery) {
      return ensure(query).state
    },
    refresh(query: GraphQuery) {
      const entry = ensure(query)
      invalidate((candidate) => graphKey(candidate) === graphKey(query))
      return load(entry)
    },
    next(query: GraphQuery) {
      return load(ensure(query), true)
    },
    watch(query: GraphQuery, listener: (state: GraphState) => void) {
      const entry = ensure(query)
      entry.listeners.add(listener)
      listener(entry.state)
      if (entry.state.stale) void load(entry)
      return () => {
        entry.listeners.delete(listener)
      }
    },
    event(server: string, domain: string, event: GraphEvent) {
      const same = (query: GraphQuery) => query.server === server && query.domain === domain
      const sequencePrefix = `${JSON.stringify([server, domain])}:`
      if (
        event.type === "server.connected" ||
        event.type === "global.disposed" ||
        event.type === "server.disconnected"
      ) {
        for (const key of sequences.keys()) if (key.startsWith(sequencePrefix)) sequences.delete(key)
        for (const key of metadata.keys()) if (key.startsWith(sequencePrefix)) metadata.delete(key)
        invalidate(same)
        return
      }
      if (event.type === "sync" && event.syncEvent) {
        const key = `${sequencePrefix}${event.syncEvent.aggregateID}`
        const previous = sequences.get(key)
        if (previous !== undefined && event.syncEvent.seq !== previous + 1) invalidate(same)
        if (sequences.size > 10000) sequences.clear()
        sequences.set(key, Math.max(previous ?? -1, event.syncEvent.seq))
        return
      }
      if (event.type === "session.status") {
        const id = (event.properties as { sessionID?: string } | undefined)?.sessionID
        invalidate(
          (query, state) => same(query) && (state.loading || !!state.page?.nodes.some((node) => node.id === id)),
        )
        return
      }
      if (event.type === "project.updated") {
        const project = event.properties as Record<string, unknown> | undefined
        if (!project) return
        const key = `${sequencePrefix}project:${String(project.id)}`
        // Request admission touches project timestamps and emits this event.
        // Invalidating on that touch makes every graph response cancel itself.
        const { time: _, ...identity } = project
        const stamp = JSON.stringify(identity)
        if (metadata.get(key) === stamp) return
        if (metadata.size > 10000) metadata.clear()
        metadata.set(key, stamp)
        invalidate(same)
        return
      }
      if (event.type === "session.updated") {
        const info = (event.properties as { info?: Record<string, unknown> } | undefined)?.info
        if (!info) return
        const stampKey = `${sequencePrefix}${String(info.id)}`
        const stamp = JSON.stringify([
          info.title,
          info.directory,
          info.projectID,
          info.locationID,
          info.workspaceID,
          info.parentID,
          !!info.external,
          !!info.channel,
          (info.time as { archived?: number } | undefined)?.archived,
        ])
        const unchanged = metadata.get(stampKey) === stamp
        if (metadata.size > 10000) metadata.clear()
        metadata.set(stampKey, stamp)
        if (unchanged) return
        invalidate((query, state) => {
          if (!same(query)) return false
          const node = state.page?.nodes.find((node) => node.id === info.id)
          if (!node)
            return (
              ["title", "parentID", "external", "channel", "directory", "locationID", "projectID", "workspaceID"].some(
                (key) => key in info,
              ) || !!(info.time && typeof info.time === "object" && "archived" in info.time)
            )
          if (["external", "channel", "parentID"].some((key) => key in info)) {
            const kind = info.external ? "consultation" : info.channel ? "acp" : info.parentID ? "subagent" : "native"
            if (kind !== node.kind) return true
          }
          const time = info.time as { archived?: number | null } | undefined
          if (time && "archived" in time && !!time.archived !== node.archived) return true
          return ["title", "directory", "locationID", "projectID", "workspaceID"].some(
            (key) => key in info && info[key] !== node[key as keyof typeof node],
          )
        })
        return
      }
      if (
        [
          "session.created",
          "session.deleted",
          "workspace.updated",
          "session.next.prompted",
          "session.next.synthetic",
          "session.next.shell.started",
          "message.removed",
        ].includes(event.type) ||
        event.type.startsWith("session.fork.")
      ) {
        invalidate(same)
      }
    },
    dispose() {
      disposed = true
      for (const entry of entries.values()) {
        entry.generation++
        entry.abort?.abort()
        entry.listeners.clear()
      }
      entries.clear()
      sequences.clear()
      metadata.clear()
    },
  }
}
