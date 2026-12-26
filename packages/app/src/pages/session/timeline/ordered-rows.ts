import { children, createRenderEffect, mapArray, type Accessor, type JSX } from "solid-js"

export type OrderedPlacement = { inserted: number; moved: number; removed: number }

/**
 * Bring `parent`'s children to exactly `nodes`, in order, touching only what
 * changed. Nodes whose relative order is unchanged are never detached.
 *
 * Solid's `<For>` reconciler may `replaceChild` a short run of existing nodes
 * when many keys are prepended (e.g. scrolling a virtual list upward), which
 * detaches and reattaches whole rows. For long Markdown/KaTeX rows that forces
 * a full style recalc and layout-object rebuild of every moved subtree.
 */
export function placeOrderedChildren(parent: Node, nodes: readonly Node[]): OrderedPlacement {
  const keep = new Set(nodes)
  const result: OrderedPlacement = { inserted: 0, moved: 0, removed: 0 }
  for (const child of Array.from(parent.childNodes)) {
    if (keep.has(child)) continue
    parent.removeChild(child)
    result.removed++
  }
  let ref = parent.firstChild
  for (const node of nodes) {
    if (node === ref) {
      ref = ref.nextSibling
      continue
    }
    if (node.parentNode === parent) result.moved++
    else result.inserted++
    parent.insertBefore(node, ref)
  }
  return result
}

/**
 * Keyed list whose DOM order follows `keys` without moving surviving rows.
 * Renders a `display: contents` host so absolutely positioned rows keep the
 * surrounding positioned ancestor as their containing block.
 *
 * Two hidden edge elements stay the host's first and last children. Rows never
 * become or stop being `:first-child`/`:last-child`, so prepending a row while
 * scrolling up does not make Chromium invalidate the former first row's whole
 * subtree (measured 15k-33k elements per insert on long KaTeX sessions).
 */
export function OrderedRows(props: {
  keys: Accessor<readonly string[]>
  children: (key: string) => JSX.Element
  onPlace?: (placement: OrderedPlacement, count: number) => void
}) {
  const host = document.createElement("div")
  host.dataset.timelineRows = ""
  host.style.display = "contents"
  const edge = () => {
    const node = document.createElement("span")
    node.dataset.timelineRowsEdge = ""
    node.hidden = true
    return node
  }
  const head = edge()
  const tail = edge()
  const rows = mapArray(props.keys, (key) => children(() => props.children(key)))
  createRenderEffect(() => {
    const nodes = rows().flatMap((row) => row.toArray().filter((node): node is Node => node instanceof Node))
    const placement = placeOrderedChildren(host, [head, ...nodes, tail])
    props.onPlace?.(placement, nodes.length)
  })
  return host
}
