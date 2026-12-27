import { describe, expect, test } from "bun:test"
import { collectSessionDiffStats } from "./session-file-changes"
import { sessionStatusHistoryKey } from "./session-status-history"

describe("sessionStatusHistoryKey", () => {
  test("is stable when child session order or array identity changes", () => {
    const first = sessionStatusHistoryKey("parent", ["child-b", "child-a", "child-a"])
    const second = sessionStatusHistoryKey("parent", ["child-a", "child-b"])
    expect(first).toBe(second)
  })

  test("changes with the current session or child set", () => {
    expect(sessionStatusHistoryKey("parent-a", ["child"])).not.toBe(sessionStatusHistoryKey("parent-b", ["child"]))
    expect(sessionStatusHistoryKey("parent", ["child-a"])).not.toBe(sessionStatusHistoryKey("parent", ["child-b"]))
  })
})

describe("collectSessionDiffStats", () => {
  test("sums additions and deletions and deduplicates normalized file paths", () => {
    const stats = collectSessionDiffStats(
      [
        { file: "/repo/src/a.ts", additions: 10, deletions: 2, status: "modified" },
        { file: "src/b.ts", additions: 5, deletions: 1, status: "added" },
        { file: "./src/a.ts", additions: 14, deletions: 3, status: "modified" },
      ],
      "/repo",
    )
    expect(stats.additions).toBe(19)
    expect(stats.deletions).toBe(4)
    expect(stats.byFile).toEqual({
      "src/a.ts": { additions: 14, deletions: 3 },
      "src/b.ts": { additions: 5, deletions: 1 },
    })
  })
})
