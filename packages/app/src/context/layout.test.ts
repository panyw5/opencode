import { describe, expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import {
  disposeFileViewerTabState,
  fileViewerTabDirty,
  fileViewerTabKey,
  fileViewerTabState,
} from "@opencode-ai/ui/file-viewer-registry"
import {
  addSessionBarDraft,
  createSessionKeyReader,
  cycleSessionBarIndex,
  dedupePersistedSessionBarTabs,
  ensureSessionKey,
  fileViewerTabCloseGuard,
  isSessionFileTab,
  migrateFilePreviewLayout,
  openSessionBarTab,
  pruneSessionKeys,
  removeSessionBarDraft,
  resolveRailProjects,
  sessionBarKey,
  shouldAutoCollapseFilePreview,
  updateSessionBarTabInfo,
  visibleSessionBarDrafts,
} from "./layout"
import { PersistTesting } from "@/utils/persist"

describe("project rail source", () => {
  test("uses the live list for additions in the main domain", () => {
    const cached = [{ worktree: "one" }]
    const live = [{ worktree: "two" }, { worktree: "one" }]

    expect(resolveRailProjects({ current: true, main: true, live, cached })).toBe(live)
  })

  test("uses the live list for removals in the main domain", () => {
    const cached = [{ worktree: "two" }, { worktree: "one" }]
    const live = [{ worktree: "one" }]

    expect(resolveRailProjects({ current: true, main: true, live, cached })).toBe(live)
  })

  test("keeps the cached rail while browsing another domain", () => {
    const cached = [{ worktree: "one" }]
    const live = [{ worktree: "agent" }]

    expect(resolveRailProjects({ current: true, main: false, live, cached })).toBe(cached)
  })
})

describe("layout session-key helpers", () => {
  test("couples touch and scroll seed in order", () => {
    const calls: string[] = []
    const result = ensureSessionKey(
      "dir/a",
      (key) => calls.push(`touch:${key}`),
      (key) => calls.push(`seed:${key}`),
    )

    expect(result).toBe("dir/a")
    expect(calls).toEqual(["touch:dir/a", "seed:dir/a"])
  })

  test("reads dynamic accessor keys lazily", () => {
    const seen: string[] = []

    createRoot((dispose) => {
      const [key, setKey] = createSignal("dir/one")
      const read = createSessionKeyReader(key, (value) => seen.push(value))

      expect(read()).toBe("dir/one")
      setKey("dir/two")
      expect(read()).toBe("dir/two")

      dispose()
    })

    expect(seen).toEqual(["dir/one", "dir/two"])
  })
})

describe("pruneSessionKeys", () => {
  test("keeps active key and drops lowest-used keys", () => {
    const drop = pruneSessionKeys({
      keep: "k4",
      max: 3,
      used: new Map([
        ["k1", 1],
        ["k2", 2],
        ["k3", 3],
        ["k4", 4],
      ]),
      view: ["k1", "k2", "k4"],
      tabs: ["k1", "k3", "k4"],
    })

    expect(drop).toEqual(["k1"])
    expect(drop.includes("k4")).toBe(false)
  })

  test("does not prune without keep key", () => {
    const drop = pruneSessionKeys({
      keep: undefined,
      max: 1,
      used: new Map([
        ["k1", 1],
        ["k2", 2],
      ]),
      view: ["k1"],
      tabs: ["k2"],
    })

    expect(drop).toEqual([])
  })
})

describe("session bar drafts", () => {
  const first = { id: "draft-1", directory: "/work/project" }
  const second = { id: "draft-2", directory: "/work/project" }

  test("allows multiple drafts in one workspace and deduplicates only by id", () => {
    expect(addSessionBarDraft([first], first)).toEqual([first])
    expect(addSessionBarDraft([first], second)).toEqual([first, second])
  })

  test("removes only the requested draft", () => {
    expect(removeSessionBarDraft([first, second], first.id)).toEqual([second])
  })

  test("keeps stored drafts after leaving the new-session route", () => {
    expect(visibleSessionBarDrafts([first])).toEqual([first])
  })

  test("hides a draft that is being closed on the current route", () => {
    expect(visibleSessionBarDrafts([first, second], first.id)).toEqual([second])
  })

  test("shows only drafts created in explicit state", () => {
    expect(visibleSessionBarDrafts([first, second])).toEqual([first, second])
  })

  test("cycles past the last session tab onto a draft", () => {
    expect(cycleSessionBarIndex(3, 1, 1)).toBe(2)
    expect(cycleSessionBarIndex(3, -1, 1)).toBe(0)
    expect(cycleSessionBarIndex(3, -1, -1)).toBe(2)
  })
})

describe("session bar tabs", () => {
  test("uses the globally unique session id as the logical key", () => {
    expect(sessionBarKey({ directory: "/work/one", id: "same" })).toBe(
      sessionBarKey({ directory: "/work/two", id: "same" }),
    )
  })

  test("deduplicates persisted tabs while keeping their first position", () => {
    const tabs = [
      { directory: "/work/one", id: "same", title: "Old" },
      { directory: "/work/two", id: "other", title: "Other" },
      { directory: "/work/one", id: "same", title: "New", parentID: "parent" },
    ]

    expect(dedupePersistedSessionBarTabs(tabs)).toEqual([
      { directory: "/work/one", id: "same", title: "New", parentID: "parent" },
      { directory: "/work/two", id: "other", title: "Other" },
    ])
  })

  test("preserves tab array identity when deduplication and metadata updates are no-ops", () => {
    const tabs = [{ directory: "/work/one", id: "same", title: "Current", parentID: null }]

    expect(dedupePersistedSessionBarTabs(tabs)).toBe(tabs)
    expect(
      updateSessionBarTabInfo(tabs, "same", {
        directory: "/work/one",
        title: "Current",
        parentID: null,
      }),
    ).toBe(tabs)
  })

  test("keeps runtime opens unique without repair passes", () => {
    const first = openSessionBarTab([], { directory: "/work/stale", id: "same", title: "Initial" })
    const repeated = openSessionBarTab(first, { directory: "/work/canonical", id: "same" })
    const updated = openSessionBarTab(repeated, {
      directory: "/work/canonical",
      id: "same",
      title: "Current",
      parentID: "parent",
    })

    expect(repeated).toBe(first)
    expect(updated).toEqual([{ directory: "/work/stale", id: "same", title: "Current", parentID: "parent" }])
    expect(new Set(updated.map((tab) => sessionBarKey(tab))).size).toBe(updated.length)
  })

  test("metadata updates preserve uniqueness and cannot create unknown tabs", () => {
    const tabs = [{ directory: "/work/one", id: "one", title: "One" }]
    const missing = updateSessionBarTabInfo(tabs, "missing", { title: "Missing", parentID: null })
    const updated = updateSessionBarTabInfo(tabs, "one", {
      directory: "/work/canonical",
      title: "Current",
      parentID: null,
    })

    expect(missing).toBe(tabs)
    expect(updated).toEqual([{ directory: "/work/canonical", id: "one", title: "Current", parentID: null }])
    expect(new Set(updated.map((tab) => sessionBarKey(tab))).size).toBe(updated.length)
  })

  test("treats macOS private tmp aliases as the same session tab", () => {
    const tabs = [
      { directory: "/tmp/workspace", id: "same", title: "Tmp" },
      { directory: "/private/tmp/workspace", id: "same", title: "Private tmp" },
    ]

    expect(dedupePersistedSessionBarTabs(tabs)).toEqual([
      { directory: "/tmp/workspace", id: "same", title: "Private tmp" },
    ])
  })

  test("deduplicates a session restored under two different directories", () => {
    const tabs = [
      { directory: "/work/canonical", id: "same", title: "Original" },
      { directory: "/work/stale-route", id: "same", title: "Updated" },
    ]

    expect(dedupePersistedSessionBarTabs(tabs)).toEqual([
      { directory: "/work/canonical", id: "same", title: "Updated" },
    ])
  })

  test("repairs a stale tab directory from canonical session metadata", () => {
    expect(
      updateSessionBarTabInfo([{ directory: "/work/stale-route", id: "same", title: "Old" }], "same", {
        directory: "/work/canonical",
        title: "Current",
        parentID: null,
      }),
    ).toEqual([{ directory: "/work/canonical", id: "same", title: "Current", parentID: null }])
  })
})

describe("file preview auto-collapse", () => {
  test("treats only non-context/review tabs as file tabs", () => {
    expect(isSessionFileTab("file://src/a.ts")).toBe(true)
    expect(isSessionFileTab("context")).toBe(false)
    expect(isSessionFileTab("review")).toBe(false)
  })

  test("collapses when no file tabs remain", () => {
    expect(shouldAutoCollapseFilePreview([])).toBe(true)
    expect(shouldAutoCollapseFilePreview(["context"])).toBe(true)
    expect(shouldAutoCollapseFilePreview(["context", "review"])).toBe(true)
  })

  test("keeps preview open while any file tab remains", () => {
    expect(shouldAutoCollapseFilePreview(["file://src/a.ts"])).toBe(false)
    expect(shouldAutoCollapseFilePreview(["context", "file://src/a.ts"])).toBe(false)
  })
})
describe("file preview wrap persistence", () => {
  const defaults = { filePreview: { wrap: true } }
  const load = (stored: Record<string, unknown>) =>
    JSON.parse(
      PersistTesting.normalize(defaults, JSON.stringify(stored), (value) => ({
        ...(value as Record<string, unknown>),
        filePreview: migrateFilePreviewLayout((value as Record<string, unknown>).filePreview),
      }))!,
    ).filePreview

  test("keeps a stored boolean wrap", () => {
    const stored = { wrap: false }
    expect(migrateFilePreviewLayout(stored)).toBe(stored)
    expect(load({ filePreview: { wrap: false } })).toEqual({ wrap: false })
  })
  test("falls back to wrap=true when the key is missing or legacy", () => {
    expect(load({})).toEqual({ wrap: true })
    expect(load({ filePreview: { opened: true } })).toEqual({ wrap: true })
    expect(load({ filePreview: "bad" })).toEqual({ wrap: true })
  })
  test("drops legacy keys next to a stored wrap", () => {
    expect(migrateFilePreviewLayout({ opened: true, wrap: false })).toEqual({ wrap: false })
  })
  test("keeps in-range editor font size and line height", () => {
    const stored = { wrap: false, fontSize: 15.5, lineHeight: 1.8 }
    expect(migrateFilePreviewLayout(stored)).toBe(stored)
    expect(load({ filePreview: { fontSize: 14 } })).toEqual({ wrap: true, fontSize: 14 })
    expect(migrateFilePreviewLayout({ wrap: true, fontSize: 99, lineHeight: "2" })).toEqual({ wrap: true })
  })
})

describe("file viewer tab close guard", () => {
  test("allows closing a file tab without viewer save state", () => {
    expect(fileViewerTabCloseGuard("file://src/a.ts", "dir/session")).toBe("dispose")
  })

  test("allows closing non-file tabs without touching viewer state", () => {
    expect(fileViewerTabCloseGuard("context", "dir/session")).toBe("allow")
    expect(fileViewerTabCloseGuard("review", "dir/session")).toBe("allow")
  })

  test("blocks a dirty file tab and keeps its save state", () => {
    const key = fileViewerTabKey("dir/session", "file://src/dirty.ts")
    const state = fileViewerTabState(key)
    state.setDirty(true)
    expect(fileViewerTabCloseGuard("file://src/dirty.ts", "dir/session")).toBe("block")
    expect(fileViewerTabState(key)).toBe(state)
    disposeFileViewerTabState(key)
  })

  test("disposing a clean file tab on close drops its save state", () => {
    const key = fileViewerTabKey("dir/session", "file://src/clean.ts")
    const state = fileViewerTabState(key)
    state.onSave(async () => {})
    expect(fileViewerTabCloseGuard("file://src/clean.ts", "dir/session")).toBe("dispose")
    expect(fileViewerTabDirty(key)).toBe(false)
    disposeFileViewerTabState(key)
  })
})
