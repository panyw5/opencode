import { describe, expect, test } from "bun:test"
import type { FileNode } from "@opencode-ai/sdk/v2"
import { breadcrumbSegments, flattenPickerRows, moveHighlight, pickerTarget, sortPickerEntries } from "./file-preview-path"

const node = (path: string, type: FileNode["type"] = "file"): FileNode => ({
  name: path.split("/").at(-1)!,
  path,
  absolute: "/repo/" + path,
  type,
  ignored: false,
})

describe("breadcrumbSegments", () => {
  test("splits a nested path into root, directories, and file", () => {
    expect(breadcrumbSegments("/repo", "src/lib/a.ts")).toEqual([
      { kind: "root", name: "repo", path: "", absolute: "/repo" },
      { kind: "directory", name: "src", path: "src", absolute: "/repo/src" },
      { kind: "directory", name: "lib", path: "src/lib", absolute: "/repo/src/lib" },
      { kind: "file", name: "a.ts", path: "src/lib/a.ts", absolute: "/repo/src/lib/a.ts" },
    ])
  })

  test("filesystem root `/` keeps a single separator", () => {
    expect(breadcrumbSegments("/", "src/a.ts")).toEqual([
      { kind: "root", name: "/", path: "", absolute: "/" },
      { kind: "directory", name: "src", path: "src", absolute: "/src" },
      { kind: "file", name: "a.ts", path: "src/a.ts", absolute: "/src/a.ts" },
    ])
  })

  test("trims trailing separators from the root", () => {
    expect(breadcrumbSegments("/repo/", "a.ts")).toEqual(breadcrumbSegments("/repo", "a.ts"))
    expect(breadcrumbSegments("/repo//", "a.ts")[0]).toEqual({ kind: "root", name: "repo", path: "", absolute: "/repo" })
  })

  test("accepts a Windows root and keeps its inner backslashes", () => {
    const segments = breadcrumbSegments("C:\\repo", "src/a.ts")
    expect(segments[0]).toEqual({ kind: "root", name: "repo", path: "", absolute: "C:\\repo" })
    expect(segments.at(-1)).toEqual({ kind: "file", name: "a.ts", path: "src/a.ts", absolute: "C:\\repo/src/a.ts" })
    expect(breadcrumbSegments("C:\\repo\\", "src/a.ts")).toEqual(segments)
  })

  test("normalizes backslashes in the relative path", () => {
    expect(breadcrumbSegments("/repo", "src\\a.ts").map((s) => s.path)).toEqual(["", "src", "src/a.ts"])
  })

  test("single-component path yields root and file only", () => {
    expect(breadcrumbSegments("/repo", "a.ts")).toEqual([
      { kind: "root", name: "repo", path: "", absolute: "/repo" },
      { kind: "file", name: "a.ts", path: "a.ts", absolute: "/repo/a.ts" },
    ])
  })

  test("empty relative path yields only the root segment", () => {
    expect(breadcrumbSegments("/repo", "")).toEqual([{ kind: "root", name: "repo", path: "", absolute: "/repo" }])
  })
})

describe("pickerTarget", () => {
  const [root, src, lib, file] = breadcrumbSegments("/repo", "src/lib/a.ts")

  test("root lists the workspace root and highlights the first component", () => {
    expect(pickerTarget(root, "src/lib/a.ts")).toEqual({ directory: "", highlight: "src" })
    expect(pickerTarget(root, "")).toEqual({ directory: "", highlight: "" })
  })

  test("directory lists its parent and highlights itself", () => {
    expect(pickerTarget(src, "src/lib/a.ts")).toEqual({ directory: "", highlight: "src" })
    expect(pickerTarget(lib, "src/lib/a.ts")).toEqual({ directory: "src", highlight: "src/lib" })
  })

  test("file lists its containing directory and highlights itself", () => {
    expect(pickerTarget(file, "src/lib/a.ts")).toEqual({ directory: "src/lib", highlight: "src/lib/a.ts" })
  })
})

describe("sortPickerEntries", () => {
  test("empty list returns an empty list", () => {
    expect(sortPickerEntries([])).toEqual([])
  })

  test("directories first, then files, natural and case-insensitive order", () => {
    const input = [
      node("file10"),
      node("Zeta", "directory"),
      node("file2"),
      node("Beta.ts"),
      node("alpha", "directory"),
      node("alpha.ts"),
    ]
    const sorted = sortPickerEntries(input)
    expect(sorted.map((n) => n.name)).toEqual(["alpha", "Zeta", "alpha.ts", "Beta.ts", "file2", "file10"])
    expect(input[0].name).toBe("file10") // input untouched
    expect(sorted).not.toBe(input)
  })
})

describe("flattenPickerRows", () => {
  const tree: Record<string, FileNode[]> = {
    "": [node("src", "directory"), node("docs", "directory"), node("README.md")],
    src: [node("src/lib", "directory"), node("src/main.ts")],
    "src/lib": [node("src/lib/util.ts")],
  }
  const children = (dir: string) => tree[dir]

  test("collapsed directories contribute no children", () => {
    const rows = flattenPickerRows({ directory: "", expanded: new Set(), children })
    expect(rows.map((r) => [r.node.path, r.depth, r.expanded])).toEqual([
      ["src", 0, false],
      ["docs", 0, false],
      ["README.md", 0, false],
    ])
  })

  test("expanded directories list children depth-first", () => {
    const rows = flattenPickerRows({ directory: "", expanded: new Set(["src", "src/lib"]), children })
    expect(rows.map((r) => [r.node.path, r.depth, r.expanded])).toEqual([
      ["src", 0, true],
      ["src/lib", 1, true],
      ["src/lib/util.ts", 2, false],
      ["src/main.ts", 1, false],
      ["docs", 0, false],
      ["README.md", 0, false],
    ])
  })

  test("expanded but unloaded directory contributes no children", () => {
    const rows = flattenPickerRows({ directory: "", expanded: new Set(["docs"]), children })
    expect(rows.map((r) => [r.node.path, r.expanded])).toEqual([
      ["src", false],
      ["docs", true],
      ["README.md", false],
    ])
  })

  test("unloaded listing directory yields no rows", () => {
    expect(flattenPickerRows({ directory: "missing", expanded: new Set(), children })).toEqual([])
  })
})

describe("moveHighlight", () => {
  test("returns -1 when there are no entries", () => {
    expect(moveHighlight(0, 1, 0)).toBe(-1)
    expect(moveHighlight(-1, -1, 0)).toBe(-1)
  })

  test("moves from no highlight (-1) to the first entry", () => {
    expect(moveHighlight(-1, 1, 3)).toBe(0)
    expect(moveHighlight(-1, -1, 3)).toBe(0)
  })

  test("clamps at both ends", () => {
    expect(moveHighlight(0, -1, 3)).toBe(0)
    expect(moveHighlight(2, 1, 3)).toBe(2)
    expect(moveHighlight(1, 1, 3)).toBe(2)
    expect(moveHighlight(1, -1, 3)).toBe(0)
  })
})
