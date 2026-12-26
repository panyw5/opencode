import type { FileNode } from "@opencode-ai/sdk/v2"

export type BreadcrumbSegment = {
  kind: "root" | "directory" | "file"
  name: string
  path: string
  absolute: string
}

export type PickerRow = { node: FileNode; depth: number; expanded: boolean }

export const PICKER_VIRTUALIZE_THRESHOLD = 200

export const FILE_PREVIEW_PATH_TEXT_CLASS =
  "font-[-apple-system,BlinkMacSystemFont,'Segoe_UI',ui-sans-serif,system-ui,sans-serif] text-[length:clamp(13px,calc(var(--font-size-base)-4px),14px)] leading-5 tracking-normal"

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

const components = (path: string) => path.replace(/\\/g, "/").split("/").filter(Boolean)

const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")))

/** Root first, then each directory, then the file. Accepts "/" or "\\" in root, trims trailing separators. */
export function breadcrumbSegments(root: string, relative: string): BreadcrumbSegment[] {
  const base = root.replace(/[\\/]+$/, "") || root.slice(0, 1)
  const prefix = /[\\/]$/.test(base) ? base : base + "/"
  const parts = components(relative)
  return [
    { kind: "root", name: base.split(/[\\/]/).filter(Boolean).at(-1) ?? base, path: "", absolute: base },
    ...parts.map((name, i) => {
      const path = parts.slice(0, i + 1).join("/")
      return {
        kind: i === parts.length - 1 ? ("file" as const) : ("directory" as const),
        name,
        path,
        absolute: prefix + path,
      }
    }),
  ]
}

/** Directory to list and entry to highlight when `segment` is activated for `file`. */
export function pickerTarget(segment: BreadcrumbSegment, file: string): { directory: string; highlight: string } {
  if (segment.kind === "root") return { directory: "", highlight: components(file)[0] ?? "" }
  return { directory: parent(segment.path), highlight: segment.path }
}

/** Directories first, then files; each group ordered by case-insensitive natural compare. Returns a new array. */
export function sortPickerEntries(nodes: readonly FileNode[]): FileNode[] {
  return [...nodes].sort((a, b) =>
    a.type === b.type ? collator.compare(a.name, b.name) : a.type === "directory" ? -1 : 1,
  )
}

/** Depth-first visible rows under `directory` given the local expanded set; unloaded dirs contribute no children. */
export function flattenPickerRows(input: {
  directory: string
  expanded: ReadonlySet<string>
  children: (dir: string) => readonly FileNode[] | undefined
}): PickerRow[] {
  const walk = (dir: string, depth: number): PickerRow[] =>
    (input.children(dir) ?? []).flatMap((node) => {
      const expanded = input.expanded.has(node.path)
      return [{ node, depth, expanded }, ...(expanded && node.type === "directory" ? walk(node.path, depth + 1) : [])]
    })
  return walk(input.directory, 0)
}

/** Next highlight index for an arrow key; clamps to [0, count - 1], returns -1 when count is 0. */
export function moveHighlight(index: number, delta: -1 | 1, count: number): number {
  if (count === 0) return -1
  return Math.min(Math.max(index + delta, 0), count - 1)
}
