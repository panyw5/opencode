import type { Branch } from "./fork-data"

type Preview = Branch["messages"][number]
export type Bubble = {
  branch: Branch
  message?: Preview
  first: boolean
  parent?: Bubble
  children: Bubble[]
  column: number
  row: number
}

function boundary(parent: Branch, edge: NonNullable<Branch["edge"]>) {
  const anchor = edge.anchor
  if (anchor?.kind === "message") {
    const i = parent.messages.findIndex((m) => m.id === anchor.messageID)
    if (i >= 0) return i + Number(anchor.side === "after")
  }
  const snapshot = edge.resolvedAnchor
  if (snapshot?.precision === "exact-local") {
    const i = parent.messages.findIndex((m) => m.id === snapshot.cutoffID)
    return i >= 0 ? i + 1 : Math.min(snapshot.count, parent.messages.length)
  }
  return parent.messages.length
}

export function forkTree(branches: Branch[], sessionID: string, activeId?: string) {
  const nodes: Bubble[] = []
  const roots: Bubble[] = []
  const paths = new Map<string, (Bubble | undefined)[]>()
  const byId = new Map(branches.map((b) => [b.node.id, b]))
  const children = new Map<string, Branch[]>()
  const queue: Branch[] = []
  for (const branch of branches) {
    const source = branch.edge?.source
    if (!source || !byId.has(source)) queue.push(branch)
    else {
      if (!children.has(source)) children.set(source, [])
      children.get(source)!.push(branch)
    }
  }
  let active: Bubble | undefined
  for (const branch of queue) {
    const { node, edge, messages } = branch
    queue.push(...(children.get(node.id) ?? []))
    const source = edge && byId.get(edge.source)
    const path = source && paths.get(source.node.id)
    const end = source && edge ? boundary(source, edge) : 0
    let parent = path?.[end]
    if (node.access === "deleted") {
      paths.set(node.id, [parent])
      continue
    }
    let first = true
    const add = (message?: Preview) => {
      const bubble: Bubble = {
        branch,
        message,
        first,
        parent,
        children: [],
        column: 0,
        row: parent ? parent.row + 1 : 0,
      }
      if (parent) parent.children.push(bubble)
      else roots.push(bubble)
      nodes.push(bubble)
      first = false
      parent = bubble
      return bubble
    }
    // Native copies receive fresh IDs. Keep a mapping even for invisible tool
    // steps so a later fork inside a copied prefix finds the original bubble.
    let copied = 0
    if (source && edge?.strategy === "native-copy" && path) {
      while (copied < end && copied < messages.length) {
        const a = source.messages[copied]
        const b = messages[copied]
        if (a.role !== b.role || a.text !== b.text) break
        copied++
      }
    }
    const history = copied && path ? path.slice(0, copied + 1) : [parent]
    // Each turn owns one reply per branch. Keep raw offsets for fork anchors
    // while advancing the preview and jump target to the last visible reply.
    const replies = new Map<string, Bubble>()
    for (let i = copied; i < messages.length; i++) {
      const message = messages[i]
      const reply = message.role === "assistant" ? replies.get(message.userID) : undefined
      if (message.text) {
        if (reply) reply.message = message
        else if (message.role === "assistant") replies.set(message.userID, add(message))
        else add(message)
      }
      history.push(reply ?? parent)
    }
    if (first) {
      add()
      history[history.length - 1] = parent
    }
    paths.set(node.id, history)
    if (node.id === sessionID) {
      const index = messages.findIndex((m) => m.id === activeId)
      active = index >= 0 ? (history[index + 1] ?? parent) : parent
    }
  }

  // Each subtree owns a contiguous range of leaf columns. Iterate to support
  // long transcripts without depending on the JavaScript call stack.
  let columns = 0
  let rows = 0
  const stack = roots.reverse()
  while (stack.length) {
    const bubble = stack.pop()!
    rows = Math.max(rows, bubble.row + 1)
    if (!bubble.children.length) bubble.column = columns++
    for (let i = bubble.children.length - 1; i >= 0; i--) stack.push(bubble.children[i])
  }
  for (let i = nodes.length - 1; i >= 0; i--) {
    const list = nodes[i].children
    if (list.length) nodes[i].column = (list[0].column + list[list.length - 1].column) / 2
  }
  return { nodes, columns, rows, active }
}
