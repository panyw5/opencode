import type { SessionGraphEdge, SessionGraphNode, SessionGraphPage } from "@opencode-ai/sdk/v2/client"

export type GraphNode = SessionGraphNode
export type GraphEdge = SessionGraphEdge
export type GraphModel = { nodes: GraphNode[]; edges: GraphEdge[] }
export type Point = { x: number; y: number }
export type Viewport = Point & { zoom: number }
export function validViewport(value: unknown): Viewport | undefined {
  if (!value || typeof value !== "object") return
  const view = value as Viewport
  if (![view.x, view.y, view.zoom].every((item) => typeof item === "number" && Number.isFinite(item)) || view.zoom <= 0)
    return
  return { x: view.x, y: view.y, zoom: Math.max(0.15, Math.min(2.5, view.zoom)) }
}
export const card = { width: 224, height: 92, gapX: 72, gapY: 28 }

export function graphModel(page?: SessionGraphPage): GraphModel {
  if (!page) return { nodes: [], edges: [] }
  const nodes = [...new Map(page.nodes.map((node) => [node.id, node])).values()]
  const ids = new Set(nodes.map((node) => node.id))
  const edges = [...new Map([...page.edges, ...page.ancestorEdges].map((edge) => [edge.id, edge])).values()].filter(
    (edge) => ids.has(edge.source) && ids.has(edge.target),
  )
  return { nodes, edges }
}

export function relatives(model: GraphModel, id: string, direction: "incoming" | "outgoing") {
  const adjacent = new Map<string, string[]>()
  for (const edge of model.edges) {
    const [from, to] = direction === "outgoing" ? [edge.source, edge.target] : [edge.target, edge.source]
    adjacent.set(from, [...(adjacent.get(from) ?? []), to])
  }
  const seen = new Set<string>([id])
  const queue = [id]
  for (let index = 0; index < queue.length; index++) {
    for (const next of adjacent.get(queue[index]) ?? []) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(next)
    }
  }
  seen.delete(id)
  return seen
}

export function visibleGraph(model: GraphModel, collapsed: { incoming: string[]; outgoing: string[] }): GraphModel {
  const hidden = new Set<string>()
  for (const direction of ["incoming", "outgoing"] as const) {
    for (const id of collapsed[direction]) {
      for (const relative of relatives(model, id, direction)) hidden.add(relative)
    }
  }
  // Keep collapse handles reachable even in a malformed cyclic projection.
  for (const id of [...collapsed.incoming, ...collapsed.outgoing]) hidden.delete(id)
  return {
    nodes: model.nodes.filter((node) => !hidden.has(node.id)),
    edges: model.edges.filter((edge) => !hidden.has(edge.source) && !hidden.has(edge.target)),
  }
}

// Only topology enters the layout key. Runtime, titles and token updates cannot
// move a graph the user is reading.
export function topology(model: GraphModel) {
  return JSON.stringify([
    model.nodes.map((node) => node.id).sort(),
    model.edges.map((edge) => [edge.id, edge.source, edge.target]).sort((a, b) => a[0].localeCompare(b[0])),
  ])
}

export type GraphLayout = { positions: Map<string, Point>; width: number; height: number; cyclic: boolean }
export type LayoutAdapter = (model: GraphModel) => GraphLayout

export const layeredLayout: LayoutAdapter = (model) => {
  const ids = model.nodes.map((node) => node.id).sort()
  const degree = new Map(ids.map((id) => [id, 0]))
  const rank = new Map(ids.map((id) => [id, 0]))
  const children = new Map<string, string[]>()
  for (const edge of model.edges) {
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
    children.set(edge.source, [...(children.get(edge.source) ?? []), edge.target])
  }
  const queue = ids.filter((id) => !degree.get(id))
  const visited = new Set<string>()
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index]
    visited.add(id)
    for (const child of (children.get(id) ?? []).sort()) {
      rank.set(child, Math.max(rank.get(child) ?? 0, (rank.get(id) ?? 0) + 1))
      degree.set(child, (degree.get(child) ?? 0) - 1)
      if (!degree.get(child)) queue.push(child)
    }
  }
  const cyclic = visited.size !== ids.length
  const lastRank = Math.max(0, ...rank.values()) + 1
  for (const id of ids) if (!visited.has(id)) rank.set(id, lastRank)
  const rows = new Map<number, string[]>()
  for (const id of ids) rows.set(rank.get(id)!, [...(rows.get(rank.get(id)!) ?? []), id])
  const positions = new Map<string, Point>()
  for (const [column, nodes] of rows) {
    nodes.forEach((id, row) =>
      positions.set(id, {
        x: 32 + column * (card.width + card.gapX),
        y: 32 + row * (card.height + card.gapY),
      }),
    )
  }
  return {
    positions,
    width: Math.max(320, ...[...positions.values()].map((p) => p.x + card.width + 32)),
    height: Math.max(220, ...[...positions.values()].map((p) => p.y + card.height + 32)),
    cyclic,
  }
}

export function fitViewport(
  layout: Pick<GraphLayout, "width" | "height">,
  size: { width: number; height: number },
  minZoom = 0.15,
): Viewport {
  const zoom = Math.max(minZoom, Math.min(1, (size.width - 32) / layout.width, (size.height - 32) / layout.height))
  return { zoom, x: (size.width - layout.width * zoom) / 2, y: (size.height - layout.height * zoom) / 2 }
}

export function zoomViewport(view: Viewport, factor: number, pivot: Point, minZoom = 0.15): Viewport {
  const zoom = Math.max(minZoom, Math.min(2.5, view.zoom * factor))
  return {
    zoom,
    x: pivot.x - ((pivot.x - view.x) * zoom) / view.zoom,
    y: pivot.y - ((pivot.y - view.y) * zoom) / view.zoom,
  }
}

export function graphSessionHref(
  node: Pick<GraphNode, "openable" | "access" | "directory" | "id">,
  encode: (directory: string) => string,
  messageID?: string,
) {
  if (!node.openable || node.access !== "live" || !node.directory) return
  return `/${encode(node.directory)}/session/${node.id}${messageID ? `#message-${encodeURIComponent(messageID)}` : ""}`
}

export function sourceAnchor(edge: GraphEdge) {
  if (edge.type !== "fork" || edge.resolvedAnchor?.store === "remote") return
  if (edge.anchor?.kind === "message") return { messageID: edge.anchor.messageID, store: edge.anchor.store }
  if (edge.resolvedAnchor?.cutoffID)
    return { messageID: edge.resolvedAnchor.cutoffID, store: edge.resolvedAnchor.store }
}
