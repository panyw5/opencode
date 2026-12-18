import type { SessionGraphEdge, SessionGraphNode } from "@opencode-ai/sdk/v2/client"

export type GraphNode = SessionGraphNode
export type GraphEdge = SessionGraphEdge
export type Point = { x: number; y: number }
export type Viewport = Point & { zoom: number }

export function fitViewport(
  layout: { width: number; height: number },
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
