import { describe, expect, test } from "bun:test"
import type { ProjectTaskDetail, RecentProjectTask } from "@opencode-ai/sdk/v2/client"
import {
  buildProjectTasksCacheKey,
  canLeaveProjectTaskDetail,
  createProjectTaskEventTracker,
  createProjectTaskRefreshQueue,
  createProjectTasksCache,
  filterManagedProjectTasks,
  mergeProjectTaskDetailLoad,
} from "./project-tasks-utils"

const task = (id: string, overrides: Partial<RecentProjectTask> = {}): RecentProjectTask => ({
  id,
  projectID: "a",
  title: id,
  description: "",
  descriptionPath: "prd.md",
  status: "open",
  progress: { total: 0, completed: 0, inProgress: 0, pending: 0, cancelled: 0 },
  sessionCount: 0,
  sessionDirectories: [],
  directory: "/tmp/a",
  time: { created: 1, updated: 1 },
  recentAt: 1,
  ...overrides,
})

const detail = (id: string, overrides: Partial<ProjectTaskDetail> = {}): ProjectTaskDetail => ({
  id,
  projectID: "a",
  title: `Title ${id}`,
  description: "Server body",
  descriptionPath: `.project-tasks/${id}/prd.md`,
  progressPath: `.project-tasks/${id}/progress.md`,
  progressContent: "Server progress",
  status: "open",
  progress: { total: 0, completed: 0, inProgress: 0, pending: 0, cancelled: 0 },
  sessionCount: 0,
  sessionDirectories: [],
  time: { created: 1, updated: 1 },
  sessions: [],
  ...overrides,
})

const defaults = { projectID: "all", status: "active", query: "", sort: "recent" } as const

describe("project task manager", () => {
  test("unarchived includes completed tasks and all statuses includes archived tasks", () => {
    const tasks = [task("open"), task("done", { status: "done" }), task("archived", { status: "archived" })]
    expect(filterManagedProjectTasks(tasks, defaults).map((task) => task.id)).toEqual(["done", "open"])
    expect(filterManagedProjectTasks(tasks, { ...defaults, status: "all" })).toHaveLength(3)
    expect(filterManagedProjectTasks(tasks, { ...defaults, status: "archived" }).map((task) => task.id)).toEqual([
      "archived",
    ])
  })
  test("combines project and status filters", () => {
    const tasks = [task("a"), task("b", { projectID: "b", status: "in_progress" }), task("c", { projectID: "b" })]
    expect(
      filterManagedProjectTasks(tasks, { ...defaults, projectID: "b", status: "in_progress" }).map((task) => task.id),
    ).toEqual(["b"])
  })
  test("searches title, project, path and ID without mutating input", () => {
    const tasks = [
      task("ptask_unique", { title: "Release", projectName: "Physics", directory: "/tmp/custom-path" }),
      task("other"),
    ]
    for (const query of ["Release", "Physics", "custom-path", "ptask_unique"]) {
      expect(filterManagedProjectTasks(tasks, { ...defaults, query }).map((task) => task.id)).toEqual(["ptask_unique"])
    }
    expect(tasks.map((task) => task.id)).toEqual(["ptask_unique", "other"])
  })
  test("mixes creation and linked activity by recentAt, with deterministic creation ordering", () => {
    const tasks = [task("old", { recentAt: 100 }), task("new", { recentAt: 50, time: { created: 50, updated: 500 } })]
    expect(filterManagedProjectTasks(tasks, defaults).map((task) => task.id)).toEqual(["old", "new"])
    expect(filterManagedProjectTasks(tasks, { ...defaults, sort: "created" }).map((task) => task.id)).toEqual([
      "new",
      "old",
    ])
  })
})

describe("project task detail background refresh & leave protection", () => {
  test("updates detail, title, and body when editor has no unsaved edits", () => {
    const previous = detail("t1", { title: "Old title", description: "v1" })
    const incoming = detail("t1", { title: "New title", description: "v2", sessionCount: 1 })
    const merged = mergeProjectTaskDetailLoad(
      {
        detail: previous,
        fallbackTitle: "Old title",
        document: "description",
        titleDraft: "Old title",
        draft: "v1",
        saved: "v1",
        dirty: false,
      },
      incoming,
    )
    expect(merged).toEqual({
      detail: incoming,
      titleDraft: "New title",
      draft: "v2",
      saved: "v2",
      dirty: false,
      preservedDraft: false,
      preservedTitle: false,
    })
  })

  test("preserves unsaved body draft and edited title while updating detail metadata", () => {
    const previous = detail("t1", { title: "Old title", description: "v1" })
    const incoming = detail("t1", { title: "Remote title", description: "v2", sessionCount: 2 })
    const merged = mergeProjectTaskDetailLoad(
      {
        detail: previous,
        fallbackTitle: "Old title",
        document: "description",
        titleDraft: "User title ",
        draft: "User unsaved draft",
        saved: "v1",
        dirty: true,
      },
      incoming,
    )
    expect(merged.detail).toBe(incoming)
    expect(merged.titleDraft).toBe("User title ")
    expect(merged.draft).toBe("User unsaved draft")
    expect(merged.saved).toBe("v2")
    expect(merged.dirty).toBe(true)
    expect(merged.preservedDraft).toBe(true)
    expect(merged.preservedTitle).toBe(true)
  })

  test("preserves edited title even when body draft is clean", () => {
    const previous = detail("t1", { title: "Old title", description: "v1" })
    const incoming = detail("t1", { title: "Old title", description: "v2" })
    const merged = mergeProjectTaskDetailLoad(
      {
        detail: previous,
        fallbackTitle: "Old title",
        document: "description",
        titleDraft: "Edited title",
        draft: "v1",
        saved: "v1",
        dirty: false,
      },
      incoming,
    )
    expect(merged.titleDraft).toBe("Edited title")
    expect(merged.draft).toBe("v2")
    expect(merged.saved).toBe("v2")
    expect(merged.dirty).toBe(false)
    expect(merged.preservedTitle).toBe(true)
    expect(merged.preservedDraft).toBe(false)
  })

  test("preserves unsaved progress.md draft during background refresh", () => {
    const previous = detail("t1", { progressContent: "log v1" })
    const incoming = detail("t1", { progressContent: "log v2" })
    const merged = mergeProjectTaskDetailLoad(
      {
        detail: previous,
        fallbackTitle: previous.title,
        document: "progress",
        titleDraft: previous.title,
        draft: "my local progress",
        saved: "log v1",
        dirty: true,
      },
      incoming,
    )
    expect(merged.draft).toBe("my local progress")
    expect(merged.saved).toBe("log v2")
    expect(merged.dirty).toBe(true)
    expect(merged.preservedDraft).toBe(true)
  })

  test("applies restored snapshot only on initial load and not on subsequent refreshes", () => {
    const firstIncoming = detail("t1", { description: "server v1" })
    const first = mergeProjectTaskDetailLoad(
      {
        detail: undefined,
        fallbackTitle: firstIncoming.title,
        document: "description",
        titleDraft: firstIncoming.title,
        draft: "restored draft",
        saved: "",
        dirty: true,
        restoredDraft: "restored draft",
      },
      firstIncoming,
    )
    expect(first.draft).toBe("restored draft")
    expect(first.dirty).toBe(true)

    const secondIncoming = detail("t1", { description: "server v2" })
    const second = mergeProjectTaskDetailLoad(
      {
        detail: first.detail,
        fallbackTitle: firstIncoming.title,
        document: "description",
        titleDraft: firstIncoming.title,
        draft: "server v1",
        saved: "server v1",
        dirty: false,
        restoredDraft: undefined,
      },
      secondIncoming,
    )
    expect(second.draft).toBe("server v2")
    expect(second.dirty).toBe(false)
  })

  test("allows task switching during background refresh and clean initial load, while protecting in-flight saves", () => {
    // Background refresh (loading=false, pending=false), clean -> allow immediate switch
    expect(
      canLeaveProjectTaskDetail({
        pending: false,
        loading: false,
        dirty: false,
        embedded: true,
        titleDraft: "Task A",
        currentTitle: "Task A",
      }),
    ).toBe("allow")

    // Initial load (loading=true, pending=false), clean -> allow switching away
    expect(
      canLeaveProjectTaskDetail({
        pending: false,
        loading: true,
        dirty: false,
        embedded: true,
        titleDraft: "Task A",
        currentTitle: "Task A",
      }),
    ).toBe("allow")

    // Background refresh with dirty draft or dirty title -> save before switching
    expect(
      canLeaveProjectTaskDetail({
        pending: false,
        loading: false,
        dirty: true,
        embedded: true,
        titleDraft: "Task A",
        currentTitle: "Task A",
      }),
    ).toBe("save")
    expect(
      canLeaveProjectTaskDetail({
        pending: false,
        loading: false,
        dirty: false,
        embedded: true,
        titleDraft: "Task A renamed",
        currentTitle: "Task A",
      }),
    ).toBe("save")

    // In-flight save/archive/status mutation -> block switching to protect save
    expect(
      canLeaveProjectTaskDetail({
        pending: true,
        loading: false,
        dirty: false,
        embedded: true,
        titleDraft: "Task A",
        currentTitle: "Task A",
      }),
    ).toBe("block")
  })
})

describe("project task precise event filtering & refresh queue", () => {
  test("filters unrelated session.updated, session.deleted, and todo.updated events", () => {
    const tracker = createProjectTaskEventTracker()
    const tasks = [task("t1", { directory: "/proj/a", sessionCount: 1, sessionDirectories: ["/proj/a"] })]
    tracker.recordDetailSessions("t1", ["ses_mounted"])

    // Unmounted session update
    expect(
      tracker.classify({
        eventType: "session.updated",
        directory: "/proj/a",
        properties: { sessionID: "ses_other", info: { id: "ses_other" } },
        tasks,
        selectedID: "t1",
        selectedDetailLoaded: true,
      }),
    ).toMatchObject({ relevant: false })

    // Subsequent todo.updated for that unmounted session is filtered without lookup
    expect(
      tracker.classify({
        eventType: "todo.updated",
        directory: "/proj/a",
        properties: { sessionID: "ses_other", todos: [] },
        tasks,
        selectedID: "t1",
        selectedDetailLoaded: true,
      }),
    ).toMatchObject({ relevant: false })

    // Unmounted session delete
    expect(
      tracker.classify({
        eventType: "session.deleted",
        directory: "/proj/a",
        properties: { sessionID: "ses_other", info: { id: "ses_other" } },
        tasks,
        selectedID: "t1",
        selectedDetailLoaded: true,
      }),
    ).toMatchObject({ relevant: false })

    // todo.updated in a directory with no mounted tasks
    expect(
      tracker.classify({
        eventType: "todo.updated",
        directory: "/proj/other",
        properties: { sessionID: "ses_unknown", todos: [] },
        tasks,
        selectedID: "t1",
        selectedDetailLoaded: true,
      }),
    ).toMatchObject({ relevant: false })

    // todo.updated known unmounted from sync store
    expect(
      tracker.classify({
        eventType: "todo.updated",
        directory: "/proj/a",
        properties: { sessionID: "ses_sync_unmounted", todos: [] },
        tasks,
        selectedID: "t1",
        selectedDetailLoaded: true,
        lookupSessionMountedTask: () => ({ found: true, mountedTaskID: undefined }),
      }),
    ).toMatchObject({ relevant: false })
  })

  test("tracks mount, remount, unmount, delete, and todo updates per task without refreshing unrelated details", () => {
    const tracker = createProjectTaskEventTracker()
    const queue = createProjectTaskRefreshQueue()
    const tasks = [
      task("t1", { directory: "/proj/a", sessionCount: 1, sessionDirectories: ["/proj/a"] }),
      task("t2", { directory: "/proj/a", sessionCount: 1, sessionDirectories: ["/proj/a"] }),
    ]
    tracker.recordDetailSessions("t1", ["ses_1"])

    // Task t2 updated while t1 is selected -> list refreshes, t1 detail does NOT refresh
    const otherUpdate = tracker.classify({
      eventType: "project-task.updated",
      directory: "/proj/a",
      properties: { id: "t2" },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    expect(otherUpdate).toEqual({
      relevant: true,
      reason: "project-task.updated",
      refreshList: true,
      detailTaskIDs: ["t2"],
    })
    if (otherUpdate.relevant) queue.enqueue(otherUpdate)
    expect(queue.drain("t1")).toEqual({ refreshList: true, refreshSelectedDetail: false })

    // todo.updated for ses_1 (mounted on selected t1) -> refreshes list AND t1 detail
    const todoForSelected = tracker.classify({
      eventType: "todo.updated",
      directory: "/proj/a",
      properties: { sessionID: "ses_1", todos: [] },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    expect(todoForSelected).toMatchObject({ relevant: true, refreshList: true, detailTaskIDs: ["t1"] })
    if (todoForSelected.relevant) queue.enqueue(todoForSelected)
    expect(queue.drain("t1")).toEqual({ refreshList: true, refreshSelectedDetail: true })

    // ses_1 remounted from t1 to t2 -> affects BOTH t1 and t2 so selected t1 removes ses_1
    const remount = tracker.classify({
      eventType: "session.updated",
      directory: "/proj/a",
      properties: { sessionID: "ses_1", info: { id: "ses_1", mountedTaskID: "t2" } },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    expect(remount).toMatchObject({ relevant: true, refreshList: true, detailTaskIDs: ["t1", "t2"] })

    // ses_1 now unmounted from t2 -> affects t2 only (not t1!)
    const unmount = tracker.classify({
      eventType: "session.updated",
      directory: "/proj/a",
      properties: { sessionID: "ses_1", info: { id: "ses_1" } },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    expect(unmount).toMatchObject({ relevant: true, refreshList: true, detailTaskIDs: ["t2"] })

    // ses_2 deleted while mounted on t1 -> refreshes list AND t1 detail
    const deletedSession = tracker.classify({
      eventType: "session.deleted",
      directory: "/proj/a",
      properties: { sessionID: "ses_2", info: { id: "ses_2", mountedTaskID: "t1" } },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    expect(deletedSession).toMatchObject({ relevant: true, refreshList: true, detailTaskIDs: ["t1"] })
  })

  test("coalesces debounced events without dropping selected task and suppresses detail refresh on deletion", () => {
    const tracker = createProjectTaskEventTracker()
    const queue = createProjectTaskRefreshQueue()
    const tasks = [task("t1"), task("t2")]

    // t2 updates first, then t1 updates in the same debounce window -> both are tracked
    const e1 = tracker.classify({
      eventType: "project-task.updated",
      directory: "/proj/a",
      properties: { id: "t2" },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    const e2 = tracker.classify({
      eventType: "project-task.updated",
      directory: "/proj/a",
      properties: { id: "t1" },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    if (e1.relevant) queue.enqueue(e1)
    if (e2.relevant) queue.enqueue(e2)
    expect(queue.drain("t1")).toEqual({ refreshList: true, refreshSelectedDetail: true })

    // t1 updated then deleted in the same window -> list refreshes, detail refresh for deleted t1 is cancelled
    const u1 = tracker.classify({
      eventType: "project-task.updated",
      directory: "/proj/a",
      properties: { id: "t1" },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    const d1 = tracker.classify({
      eventType: "project-task.deleted",
      directory: "/proj/a",
      properties: { taskID: "t1" },
      tasks,
      selectedID: "t1",
      selectedDetailLoaded: true,
    })
    if (u1.relevant) queue.enqueue(u1)
    if (d1.relevant) queue.enqueue(d1)
    expect(queue.drain("t1")).toEqual({ refreshList: true, refreshSelectedDetail: false })
  })
})

describe("project tasks memory cache isolation & stale response guard", () => {
  test("isolates cache entries by domain, server key, url, sdk version, and client instance", () => {
    const clientA = {}
    const clientB = {}
    const base = {
      domain: "main",
      serverKey: "sidecar",
      url: "http://127.0.0.1:4096",
      sdkVersion: 1,
      client: clientA,
    }
    const keyBase = buildProjectTasksCacheKey(base)
    expect(buildProjectTasksCacheKey({ ...base })).toBe(keyBase)
    expect(buildProjectTasksCacheKey({ ...base, domain: "extra-agent/codex" })).not.toBe(keyBase)
    expect(buildProjectTasksCacheKey({ ...base, serverKey: "ssh:box" })).not.toBe(keyBase)
    expect(buildProjectTasksCacheKey({ ...base, url: "http://127.0.0.1:4097" })).not.toBe(keyBase)
    expect(buildProjectTasksCacheKey({ ...base, sdkVersion: 2 })).not.toBe(keyBase)
    expect(buildProjectTasksCacheKey({ ...base, client: clientB })).not.toBe(keyBase)
  })

  test("serves immediate cache on re-entry and blocks stale out-of-order responses from polluting cache", () => {
    const cache = createProjectTasksCache(2)
    const clientA = {}
    const clientB = {}
    const keyA = buildProjectTasksCacheKey({
      domain: "main",
      serverKey: "sidecar",
      url: "http://127.0.0.1:4096",
      sdkVersion: 1,
      client: clientA,
    })
    const keyB = buildProjectTasksCacheKey({
      domain: "main",
      serverKey: "ssh:remote",
      url: "http://127.0.0.1:5000",
      sdkVersion: 1,
      client: clientB,
    })

    const seq1 = cache.beginRequest(keyA)
    const seq2 = cache.beginRequest(keyA)

    // Newer request commits first
    expect(cache.commit(keyA, seq2, [task("fresh")])).toBe(true)
    // Late stale response from seq1 is rejected
    expect(cache.commit(keyA, seq1, [task("stale")])).toBe(false)
    expect(cache.get(keyA)?.map((item) => item.id)).toEqual(["fresh"])

    // Isolated server cache does not leak into keyB
    expect(cache.get(keyB)).toBeUndefined()
    const seqB = cache.beginRequest(keyB)
    expect(cache.commit(keyB, seqB, [task("remote")])).toBe(true)
    expect(cache.get(keyB)?.map((item) => item.id)).toEqual(["remote"])
    expect(cache.get(keyA)?.map((item) => item.id)).toEqual(["fresh"])

    // Returned array is a defensive copy
    const copy = cache.get(keyA)!
    copy.push(task("mutated"))
    expect(cache.get(keyA)?.map((item) => item.id)).toEqual(["fresh"])

    // Invalidation blocks in-flight requests from repopulating stale cache
    const seq3 = cache.beginRequest(keyA)
    cache.invalidate(keyA)
    expect(cache.get(keyA)).toBeUndefined()
    expect(cache.commit(keyA, seq3, [task("late-after-invalidate")])).toBe(false)
  })
})
