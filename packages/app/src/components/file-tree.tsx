import { useFile } from "@/context/file"
import { encodeFilePath } from "@/context/file/path"
import { Collapsible } from "@opencode-ai/ui/collapsible"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import {
  createEffect,
  createMemo,
  For,
  Match,
  on,
  Show,
  splitProps,
  Switch,
  untrack,
  type ComponentProps,
  type JSXElement,
  type ParentProps,
} from "solid-js"
import { Dynamic } from "solid-js/web"
import type { FileNode } from "@opencode-ai/sdk/v2"

const MAX_DEPTH = 128
// Row geometry: [icon 16][gap 6][name]. Children indent by INDENT so the guide
// line under a folder sits at the center of that folder's icon.
const BASE = 6
const INDENT = 14
// Above this many children the expand/collapse height animation is skipped:
// animating the clip of a huge subtree costs more than it is worth.
const ANIMATE_LIMIT = 400

const indent = (level: number) => BASE + level * INDENT

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false

/**
 * Collapse animation. Kobalte's presence check unmounts the content in the same
 * tick as the close, before a CSS keyframe can start, so the height is animated
 * here first and the folder is marked collapsed when it finishes.
 */
const collapse = (el: HTMLElement | undefined, done: () => void) => {
  if (!el || !el.isConnected || el.dataset.animate === "false" || reducedMotion()) {
    done()
    return
  }
  const anim = el.animate(
    [
      { height: `${el.offsetHeight}px`, opacity: 1 },
      { height: "0px", opacity: 0.4 },
    ],
    // fill keeps the 0 height for the frame between finish and unmount.
    { duration: 160, easing: "cubic-bezier(0.32, 0.72, 0, 1)", fill: "forwards" },
  )
  // A cancelled animation (folder re-opened mid-collapse) rejects `finished`.
  anim.finished.then(done, () => undefined)
  return anim
}

function pathToFileUrl(filepath: string): string {
  return `file://${encodeFilePath(filepath)}`
}

type Kind = "add" | "del" | "mix"

type Filter = {
  files: Set<string>
  dirs: Set<string>
}

export function shouldListRoot(input: {
  level: number
  dir?: { expanded?: boolean; loaded?: boolean; loading?: boolean; dirty?: boolean; error?: string }
}) {
  if (input.level !== 0 && !input.dir?.expanded) return false
  if (input.dir?.loaded && !input.dir?.dirty) return false
  if (input.dir?.loading) return false
  if (input.dir?.error) return false
  return true
}

export function shouldListExpanded(input: {
  level: number
  dir?: { expanded?: boolean; loaded?: boolean; loading?: boolean }
}) {
  if (input.level === 0) return false
  if (!input.dir?.expanded) return false
  if (input.dir.loaded) return false
  if (input.dir.loading) return false
  return true
}

export function dirsToExpand(input: {
  level: number
  filter?: { dirs: Set<string> }
  expanded: (dir: string) => boolean
}) {
  if (input.level !== 0) return []
  if (!input.filter) return []
  return [...input.filter.dirs].filter((dir) => !input.expanded(dir))
}

const kindLabel = (kind: Kind) => {
  if (kind === "add") return "A"
  if (kind === "del") return "D"
  return "M"
}

const kindTextColor = (kind: Kind) => {
  if (kind === "add") return "color: var(--icon-diff-add-base)"
  if (kind === "del") return "color: var(--icon-diff-delete-base)"
  return "color: var(--icon-diff-modified-base)"
}

const kindDotColor = (kind: Kind) => {
  if (kind === "add") return "background-color: var(--icon-diff-add-base)"
  if (kind === "del") return "background-color: var(--icon-diff-delete-base)"
  return "background-color: var(--icon-diff-modified-base)"
}

const visibleKind = (node: FileNode, kinds?: ReadonlyMap<string, Kind>, marks?: Set<string>) => {
  const kind = kinds?.get(node.path)
  if (!kind) return
  if (!marks?.has(node.path)) return
  return kind
}

const buildDragImage = (target: HTMLElement) => {
  const icon =
    target.querySelector(".filetree-icon--mono") ??
    target.querySelector('[data-component="file-icon"]') ??
    target.querySelector("svg")
  const text = target.querySelector('[data-slot="filetree-name"]')
  if (!icon || !text) return

  const image = document.createElement("div")
  image.className =
    "flex items-center gap-x-2 px-2 py-1 bg-surface-raised-base rounded-md border border-border-base text-12-regular text-text-strong"
  image.style.position = "absolute"
  image.style.top = "-1000px"
  image.innerHTML = icon.outerHTML + text.outerHTML
  return image
}

const withFileDragImage = (event: DragEvent) => {
  const image = buildDragImage(event.currentTarget as HTMLElement)
  if (!image) return
  document.body.appendChild(image)
  event.dataTransfer?.setDragImage(image, 0, 12)
  setTimeout(() => document.body.removeChild(image), 0)
}

/**
 * Mono icon by default, original colors while the panel is hovered. Folders
 * use the folder / folder-open icon (expanded state) and carry the change
 * marker as a badge dot on the icon instead of a trailing dot.
 */
const TreeIcon = (props: { node: FileNode; expanded?: boolean; kind?: Kind }) => (
  <span class="filetree-iconpair size-4 shrink-0">
    <Switch>
      <Match when={props.node.ignored}>
        <FileIcon
          node={props.node}
          expanded={props.expanded}
          class="size-4 filetree-icon filetree-icon--mono"
          style="color: var(--icon-weak-base)"
          mono
        />
      </Match>
      <Match when={props.kind && props.node.type === "file"}>
        <FileIcon
          node={props.node}
          expanded={props.expanded}
          class="size-4 filetree-icon filetree-icon--mono"
          style={kindTextColor(props.kind!)}
          mono
        />
      </Match>
      <Match when={true}>
        <FileIcon
          node={props.node}
          expanded={props.expanded}
          class="size-4 filetree-icon filetree-icon--color opacity-0 group-hover/filetree:opacity-100"
        />
        <FileIcon
          node={props.node}
          expanded={props.expanded}
          class="size-4 filetree-icon filetree-icon--mono group-hover/filetree:opacity-0"
          mono
        />
      </Match>
    </Switch>
    <Show when={props.kind && props.node.type === "directory" && !props.node.ignored}>
      <span data-slot="filetree-badge" style={kindDotColor(props.kind!)} />
    </Show>
  </span>
)

const FileTreeNode = (
  p: ParentProps &
    ComponentProps<"div"> &
    ComponentProps<"button"> & {
      node: FileNode
      level: number
      active?: string
      nodeClass?: string
      draggable: boolean
      kinds?: ReadonlyMap<string, Kind>
      marks?: Set<string>
      as?: "div" | "button"
    },
) => {
  const [local, rest] = splitProps(p, [
    "node",
    "level",
    "active",
    "nodeClass",
    "draggable",
    "kinds",
    "marks",
    "as",
    "children",
    "class",
    "classList",
  ])
  const kind = () => visibleKind(local.node, local.kinds, local.marks)
  const active = () => !!kind() && !local.node.ignored
  const color = () => {
    const value = kind()
    if (!value) return
    return kindTextColor(value)
  }

  return (
    <Dynamic
      component={local.as ?? "div"}
      data-component="file-tree-node"
      data-active={local.node.path === local.active}
      classList={{
        "w-full min-w-0 h-[27px] flex items-center justify-start gap-x-1.5 rounded-md pr-1.5 py-0 text-left cursor-pointer": true,
        ...(local.classList ?? {}),
        [local.class ?? ""]: !!local.class,
        [local.nodeClass ?? ""]: !!local.nodeClass,
      }}
      style={`padding-left: ${indent(local.level)}px`}
      draggable={local.draggable}
      onDragStart={(event: DragEvent) => {
        if (!local.draggable) return
        event.dataTransfer?.setData("text/plain", `file:${local.node.path}`)
        event.dataTransfer?.setData("text/uri-list", pathToFileUrl(local.node.path))
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy"
        withFileDragImage(event)
      }}
      {...rest}
    >
      {local.children}
      <span
        data-slot="filetree-name"
        classList={{
          "flex-1 min-w-0 text-12-medium whitespace-nowrap truncate": true,
          "text-text-weaker": local.node.ignored,
          "text-text-weak": !local.node.ignored && !active(),
        }}
        style={active() ? color() : undefined}
      >
        {local.node.name}
      </span>
      {(() => {
        const value = kind()
        if (!value) return null
        if (local.node.type !== "file") return null
        return (
          <span data-slot="filetree-kind" class="shrink-0 w-4 text-center text-12-medium" style={kindTextColor(value)}>
            {kindLabel(value)}
          </span>
        )
      })()}
    </Dynamic>
  )
}

export default function FileTree(props: {
  path: string
  class?: string
  nodeClass?: string
  active?: string
  level?: number
  allowed?: readonly string[]
  modified?: readonly string[]
  kinds?: ReadonlyMap<string, Kind>
  draggable?: boolean
  onFileClick?: (file: FileNode) => void

  _filter?: Filter
  _marks?: Set<string>
  _kinds?: ReadonlyMap<string, Kind>
  _chain?: readonly string[]
}) {
  const file = useFile()
  const level = props.level ?? 0
  const draggable = () => props.draggable ?? true

  const key = (p: string) =>
    file
      .normalize(p)
      .replace(/[\\/]+$/, "")
      .replaceAll("\\", "/")
  const chain = props._chain ? [...props._chain, key(props.path)] : [key(props.path)]

  const filter = createMemo(() => {
    if (props._filter) return props._filter

    const allowed = props.allowed
    if (!allowed) return

    const files = new Set(allowed)
    const dirs = new Set<string>()

    for (const item of allowed) {
      const parts = item.split("/")
      const parents = parts.slice(0, -1)
      for (const [idx] of parents.entries()) {
        const dir = parents.slice(0, idx + 1).join("/")
        if (dir) dirs.add(dir)
      }
    }

    return { files, dirs }
  })

  const marks = createMemo(() => {
    if (props._marks) return props._marks

    const out = new Set<string>()
    for (const item of props.modified ?? []) out.add(item)
    for (const item of props.kinds?.keys() ?? []) out.add(item)
    if (out.size === 0) return
    return out
  })

  const kinds = createMemo(() => {
    if (props._kinds) return props._kinds
    return props.kinds
  })

  createEffect(() => {
    const current = filter()
    const dirs = dirsToExpand({
      level,
      filter: current,
      expanded: (dir) => untrack(() => file.tree.state(dir)?.expanded) ?? false,
    })
    for (const dir of dirs) file.tree.expand(dir)
  })

  createEffect(
    on(
      () => {
        const state = file.tree.state(props.path)
        return [props.path, state?.dirty, state?.loading, state?.loaded, state?.error, file.tree.demanded()] as const
      },
      ([path]) => {
        if (!file.tree.demanded()) return
        const dir = untrack(() => file.tree.state(path))
        if (!shouldListRoot({ level, dir })) return
        void file.tree.list(path)
      },
      { defer: false },
    ),
  )

  const nodes = createMemo(() => {
    const nodes = file.tree.children(props.path)
    const current = filter()
    if (!current) return nodes

    const parent = (path: string) => {
      const idx = path.lastIndexOf("/")
      if (idx === -1) return ""
      return path.slice(0, idx)
    }

    const leaf = (path: string) => {
      const idx = path.lastIndexOf("/")
      return idx === -1 ? path : path.slice(idx + 1)
    }

    const out = nodes.filter((node) => {
      if (node.type === "file") return current.files.has(node.path)
      return current.dirs.has(node.path)
    })

    const seen = new Set(out.map((node) => node.path))

    for (const dir of current.dirs) {
      if (parent(dir) !== props.path) continue
      if (seen.has(dir)) continue
      out.push({
        name: leaf(dir),
        path: dir,
        absolute: dir,
        type: "directory",
        ignored: false,
      })
      seen.add(dir)
    }

    for (const item of current.files) {
      if (parent(item) !== props.path) continue
      if (seen.has(item)) continue
      out.push({
        name: leaf(item),
        path: item,
        absolute: item,
        type: "file",
        ignored: false,
      })
      seen.add(item)
    }

    out.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === "directory" ? -1 : 1
      }
      return a.name.localeCompare(b.name)
    })

    return out
  })

  return (
    <div data-component="filetree" class={`flex flex-col ${props.class ?? ""}`}>
      <For each={nodes()}>
        {(node) => {
          const expanded = () => file.tree.state(node.path)?.expanded ?? false
          const kind = () => visibleKind(node, kinds(), marks())
          let content: HTMLElement | undefined
          let closing: Animation | undefined

          return (
            <Switch>
              <Match when={node.type === "directory"}>
                <Collapsible
                  variant="ghost"
                  class="w-full"
                  data-scope="filetree"
                  forceMount={false}
                  open={expanded()}
                  onOpenChange={(open) => {
                    if (open) return file.tree.expand(node.path)
                    // Clicking again while the collapse runs reverses it.
                    if (closing) {
                      closing.cancel()
                      closing = undefined
                      return
                    }
                    closing = collapse(content, () => {
                      closing = undefined
                      file.tree.collapse(node.path)
                    })
                  }}
                >
                  <Collapsible.Trigger>
                    <FileTreeNode
                      node={node}
                      level={level}
                      active={props.active}
                      nodeClass={props.nodeClass}
                      draggable={draggable()}
                      kinds={kinds()}
                      marks={marks()}
                    >
                      <TreeIcon node={node} expanded={expanded()} kind={kind()} />
                    </FileTreeNode>
                  </Collapsible.Trigger>
                  <Collapsible.Content
                    ref={content}
                    class="relative"
                    data-animate={file.tree.children(node.path).length <= ANIMATE_LIMIT}
                  >
                    <div
                      data-slot="filetree-guide"
                      class="absolute top-0 bottom-0 w-px pointer-events-none"
                      style={`left: ${indent(level) + 7}px`}
                    />
                    <Show
                      when={level < MAX_DEPTH && !chain.includes(key(node.path))}
                      fallback={<div class="px-2 py-1 text-12-regular text-text-weak">...</div>}
                    >
                      <FileTree
                        path={node.path}
                        level={level + 1}
                        allowed={props.allowed}
                        modified={props.modified}
                        kinds={props.kinds}
                        active={props.active}
                        draggable={props.draggable}
                        onFileClick={props.onFileClick}
                        _filter={filter()}
                        _marks={marks()}
                        _kinds={kinds()}
                        _chain={chain}
                      />
                    </Show>
                  </Collapsible.Content>
                </Collapsible>
              </Match>
              <Match when={node.type === "file"}>
                <FileTreeNode
                  node={node}
                  level={level}
                  active={props.active}
                  nodeClass={props.nodeClass}
                  draggable={draggable()}
                  kinds={kinds()}
                  marks={marks()}
                  as="button"
                  type="button"
                  onClick={() => props.onFileClick?.(node)}
                >
                  <TreeIcon node={node} kind={kind() && !node.ignored ? kind() : undefined} />
                </FileTreeNode>
              </Match>
            </Switch>
          )
        }}
      </For>
    </div>
  )
}
