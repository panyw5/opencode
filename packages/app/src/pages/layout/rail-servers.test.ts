import { describe, expect, test } from "bun:test"
import { mergeRailProjects, railProjectId, type RailServerGroup } from "./rail-servers"

const groups: RailServerGroup[] = [
  { key: "sidecar", bucket: "local", label: "Local", ssh: false },
  { key: "ssh:me@box", bucket: "ssh:me@box", label: "Box", ssh: true },
]
const stored: Record<string, Array<{ worktree: string; expanded: boolean }>> = {
  local: [{ worktree: "/l/a", expanded: true }, { worktree: "/same", expanded: true }],
  "ssh:me@box": [{ worktree: "/same", expanded: false }, { worktree: "/r/b", expanded: true }],
}
const read = (bucket: string) => stored[bucket] ?? []

describe("mergeRailProjects", () => {
  test("keeps group order and tags tiles by server while local is active", () => {
    const live = [{ worktree: "/l/a", expanded: true, name: "A" }, { worktree: "/same", expanded: true }]
    const merged = mergeRailProjects({ activeBucket: "local", groups, live, stored: read, cached: () => [] })
    expect(merged.map((p) => [p.worktree, p.railServer?.key, p.railServer?.active])).toEqual([
      ["/l/a", "sidecar", true],
      ["/same", "sidecar", true],
      ["/same", "ssh:me@box", false],
      ["/r/b", "ssh:me@box", false],
    ])
    expect(merged[0].name).toBe("A")
  })

  test("same order while the ssh server is active; inactive tiles use cached metadata", () => {
    const live = [{ worktree: "/same", expanded: false }, { worktree: "/r/b", expanded: true }]
    const merged = mergeRailProjects({
      activeBucket: "ssh:me@box",
      groups,
      live,
      stored: read,
      cached: (bucket) => (bucket === "local" ? [{ worktree: "/l/a", expanded: true, name: "Cached A" }] : []),
    })
    expect(merged.map((p) => [p.worktree, p.railServer?.active])).toEqual([
      ["/l/a", false],
      ["/same", false],
      ["/same", true],
      ["/r/b", true],
    ])
    expect(merged[0].name).toBe("Cached A")
    expect(new Set(merged.map(railProjectId)).size).toBe(4)
  })

  test("unknown active server and local-only setups are unchanged", () => {
    const live = [{ worktree: "/x", expanded: true }]
    expect(mergeRailProjects({ activeBucket: "http://h", groups, live, stored: read, cached: () => [] })).toBe(live)
    expect(
      mergeRailProjects({ activeBucket: "local", groups: groups.slice(0, 1), live, stored: read, cached: () => [] }),
    ).toBe(live)
  })
})
