import { describe, expect, test } from "bun:test"
import { sessionBarKey, updateSessionBarTabInfo, type SessionBarDraft, type SessionBarTab } from "./layout"
import {
  createSessionTabsCoordinator,
  isProjectTasksRoute,
  isScheduledRoute,
  pickSessionTabsTarget,
  planSessionTabClose,
  sessionTabsTargetHref,
  type SessionTabsNavigationSource,
  type SessionTabsRoute,
  type SessionTabsPorts,
  type SessionTabsTarget,
} from "./session-tabs"

const tab = (id: string, directory = "/repo", parentID?: string): SessionBarTab => ({ directory, id, parentID })
const draft = (id: string, directory = "/repo"): SessionBarDraft => ({ id, directory })

describe("session tab fallback", () => {
  test("prefers the latest tab in the requested workspace", () => {
    const target = pickSessionTabsTarget({
      tabs: [tab("other", "/other"), tab("first"), tab("latest")],
      drafts: [],
      directory: "/repo",
    })

    expect(target).toEqual({ type: "session", directory: "/repo", id: "latest" })
    expect(sessionTabsTargetHref(target)).toBe("/L3JlcG8/session/latest")
  })

  test("falls back across workspaces before going home", () => {
    expect(pickSessionTabsTarget({ tabs: [tab("other", "/other")], drafts: [], directory: "/missing" })).toEqual({
      type: "session",
      directory: "/other",
      id: "other",
    })
    expect(pickSessionTabsTarget({ tabs: [], drafts: [draft("draft-1", "/draft")], directory: "/missing" })).toEqual({
      type: "draft",
      directory: "/draft",
      id: "draft-1",
    })
  })

  test("can keep project-index fallback inside the requested directory", () => {
    expect(
      pickSessionTabsTarget({
        tabs: [tab("channel", "/channels/cc")],
        drafts: [],
        directory: "/repo",
        fallback: "home",
      }),
    ).toEqual({ type: "home" })
  })

  test("keeps existing session tabs on equivalent workspace aliases", () => {
    for (const [stored, route] of [
      ["/private/tmp/project", "/tmp/project"],
      ["/tmp/project", "/private/tmp/project"],
      ["/private/var/project", "/var/project"],
    ]) {
      expect(
        pickSessionTabsTarget({
          tabs: [tab("session-alias", stored)],
          drafts: [],
          directory: route,
          fallback: "home",
        }),
      ).toEqual({ type: "session", directory: stored, id: "session-alias" })
    }
  })

  test("does not select a session tab in an unrelated directory", () => {
    expect(
      pickSessionTabsTarget({
        tabs: [tab("session-other", "/private/tmp/other")],
        drafts: [],
        directory: "/tmp/project",
        fallback: "home",
      }),
    ).toEqual({ type: "home" })
  })

  test("keeps a /private/tmp draft visible on an equivalent /tmp route", () => {
    const target = pickSessionTabsTarget({
      tabs: [],
      drafts: [draft("draft-alias", "/private/tmp/project")],
      directory: "/tmp/project",
      fallback: "home",
    })
    expect(target).toEqual({ type: "draft", directory: "/private/tmp/project", id: "draft-alias" })
  })

  test("does not treat unrelated directories as aliases", () => {
    const target = pickSessionTabsTarget({
      tabs: [],
      drafts: [draft("draft-other", "/private/tmp/other")],
      directory: "/tmp/project",
      fallback: "home",
    })
    expect(target).toEqual({ type: "home" })
  })

  test("uses home only when no session or draft tab exists", () => {
    expect(pickSessionTabsTarget({ tabs: [], drafts: [], directory: "/repo" })).toEqual({ type: "home" })
    expect(sessionTabsTargetHref({ type: "home" })).toBe("/")
    expect(sessionTabsTargetHref({ type: "project-tasks" })).toBe("/project-tasks")
    expect(sessionTabsTargetHref({ type: "project-tasks", href: "/L3JlcG8/project-tasks?task=1" })).toBe(
      "/L3JlcG8/project-tasks?task=1",
    )
    expect(sessionTabsTargetHref({ type: "scheduled" })).toBe("/scheduled")
    expect(sessionTabsTargetHref({ type: "scheduled", href: "/scheduled?task=2" })).toBe("/scheduled?task=2")
    expect(isProjectTasksRoute("/project-tasks")).toBe(true)
    expect(isProjectTasksRoute("/L3JlcG8/project-tasks/")).toBe(true)
    expect(isProjectTasksRoute("/scheduled")).toBe(false)
    expect(isScheduledRoute("/scheduled")).toBe(true)
    expect(isScheduledRoute("/L3JlcG8/scheduled/")).toBe(true)
    expect(isScheduledRoute("/project-tasks")).toBe(false)
  })
})

function harness(input?: {
  tabs?: SessionBarTab[]
  drafts?: SessionBarDraft[]
  route?: SessionTabsRoute
  timeoutMs?: number
}) {
  let tabs = [...(input?.tabs ?? [])]
  let drafts = [...(input?.drafts ?? [])]
  const movedTabs: string[] = []
  let route = input?.route ?? ({ directory: "/repo", session: true } satisfies SessionTabsRoute)
  let failPrepare = false
  const prepareQueue: Promise<void>[] = []
  const yieldQueue: Promise<void>[] = []
  let useYieldPaint = false
  const targets: SessionTabsTarget[] = []
  const navigationOptions: Array<{ replace?: boolean; source?: SessionTabsNavigationSource } | undefined> = []
  const cooled: string[][] = []
  const viewed: string[] = []
  const remembered: string[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()

  const ports: SessionTabsPorts = {
    store: {
      all: () => tabs,
      drafts: () => drafts,
      open(value) {
        const key = sessionBarKey(value)
        const index = tabs.findIndex((item) => sessionBarKey(item) === key)
        if (index < 0) {
          tabs.push(value)
          return
        }
        tabs[index] = {
          ...tabs[index],
          title: value.title ?? tabs[index].title,
          parentID: value.parentID === undefined ? tabs[index].parentID : value.parentID,
        }
      },
      closeAll(values) {
        const closing = new Set(values.map(sessionBarKey))
        tabs = tabs.filter((item) => !closing.has(sessionBarKey(item)))
      },
      openDraft(value) {
        if (!drafts.some((item) => item.id === value.id)) drafts.push(value)
      },
      moveDraftTabs(from, to) {
        movedTabs.push(`${from.id}->${to.id}`)
      },
      closeDraft(id) {
        drafts = drafts.filter((item) => item.id !== id)
      },
      setInfo(directory, id, info) {
        const current = tabs.find((item) => item.id === id)
        if (!current) return
        if (!info.directory && current.directory !== directory) return
        tabs = updateSessionBarTabInfo(tabs, id, info)
        return tabs.find((item) => item.id === id)?.directory
      },
    },
    route: () => route,
    parentID: (value) => value.parentID ?? undefined,
    async prepare() {
      if (failPrepare) throw new Error("prepare failed")
      const next = prepareQueue.shift()
      if (next) await next
    },
    get yieldPaint() {
      if (!useYieldPaint) return undefined
      return async () => {
        const next = yieldQueue.shift()
        if (next) await next
      }
    },
    navigate(target, options) {
      targets.push(target)
      navigationOptions.push(options)
    },
    cool(values) {
      cooled.push(values.map((item) => item.id))
    },
    markViewed(id) {
      viewed.push(id)
    },
    remember(directory, id, root) {
      remembered.push(`${directory}:${id}:${root ?? ""}`)
    },
    closeTimeoutMs: input?.timeoutMs,
    scheduleTimeout(run, ms) {
      const timer = setTimeout(run, ms)
      timers.add(timer)
      return timer
    },
    cancelTimeout(timer) {
      clearTimeout(timer)
      timers.delete(timer)
    },
  }
  const coordinator = createSessionTabsCoordinator(ports)

  return {
    coordinator,
    remount: () => createSessionTabsCoordinator(ports),
    tabs: () => tabs,
    drafts: () => drafts,
    movedTabs,
    targets,
    navigationOptions,
    cooled,
    viewed,
    remembered,
    setRoute(value: SessionTabsRoute) {
      route = value
    },
    setFailPrepare(value: boolean) {
      failPrepare = value
    },
    queuePrepare(value: Promise<void>) {
      prepareQueue.push(value)
    },
    queueYieldPaint(value: Promise<void>) {
      useYieldPaint = true
      yieldQueue.push(value)
    },
    dispose() {
      coordinator.dispose()
      for (const timer of timers) clearTimeout(timer)
    },
  }
}

describe("session tabs coordinator", () => {
  test.each(["/config", "/repo/config", "/scheduled", "/project-tasks", "/repo"])(
    "Home navigates from %s and only commits at the root",
    async (pathname) => {
      const h = harness({ route: { directory: "", session: false, pathname } })
      await h.coordinator.activate({ type: "home" })
      expect(h.targets).toEqual([{ type: "home" }])
      expect(h.coordinator.pendingTarget()).toEqual({ type: "home" })
      const home = { directory: "", session: false, pathname: "/" }
      h.setRoute(home)
      h.coordinator.observeRoute(home)
      expect(h.coordinator.pendingTarget()).toBeUndefined()
      await h.coordinator.activate({ type: "home" })
      expect(h.targets).toHaveLength(1)
      h.dispose()
    },
  )

  test("project-tasks and scheduled targets navigate and commit on matching routes", async () => {
    const h = harness({ route: { directory: "", session: false, pathname: "/" } })
    await h.coordinator.activate({ type: "project-tasks" })
    expect(h.targets).toEqual([{ type: "project-tasks" }])
    expect(h.coordinator.pendingTarget()).toEqual({ type: "project-tasks" })
    const projectTasksRoute = { directory: "", session: false, pathname: "/project-tasks" }
    h.setRoute(projectTasksRoute)
    h.coordinator.observeRoute(projectTasksRoute)
    expect(h.coordinator.pendingTarget()).toBeUndefined()

    await h.coordinator.activate({ type: "scheduled", href: "/scheduled?task=1" })
    expect(h.targets).toEqual([{ type: "project-tasks" }, { type: "scheduled", href: "/scheduled?task=1" }])
    expect(h.coordinator.pendingTarget()).toEqual({ type: "scheduled", href: "/scheduled?task=1" })
    const scheduledRoute = { directory: "", session: false, pathname: "/scheduled" }
    h.setRoute(scheduledRoute)
    h.coordinator.observeRoute(scheduledRoute)
    expect(h.coordinator.pendingTarget()).toBeUndefined()
    h.dispose()
  })

  test("id-less route observation never creates a draft", () => {
    const h = harness()

    h.coordinator.observeRoute({ directory: "/repo", session: true })

    expect(h.drafts()).toEqual([])
    h.dispose()
  })

  test("only an explicit creation command creates a draft", () => {
    const h = harness()

    const first = h.coordinator.createDraft("/repo", "button")
    const second = h.coordinator.createDraft("/repo", "keybind")

    expect(first.id).not.toBe(second.id)
    expect(h.drafts()).toEqual([first, second])
    h.dispose()
  })

  test("route observation ensures one tab without requiring a project root", () => {
    const h = harness()
    const route = { directory: "/repo", id: "one", session: true }
    h.coordinator.observeRoute(route, { title: "One" })
    h.coordinator.observeRoute(route, { title: "Updated", root: "/repo" })
    expect(h.tabs()).toEqual([{ directory: "/repo", id: "one", title: "Updated", parentID: undefined }])
    expect(h.viewed).toEqual(["one", "one"])
    expect(h.remembered).toEqual(["/repo:one:", "/repo:one:/repo"])
    h.dispose()
  })

  test("the same session observed through a stale directory keeps one tab", () => {
    const h = harness()
    h.coordinator.observeRoute({ directory: "/repo/canonical", id: "one-directory", session: true })
    h.coordinator.observeRoute({ directory: "/repo/stale", id: "one-directory", session: true })

    expect(h.tabs()).toEqual([{ directory: "/repo/canonical", id: "one-directory", parentID: undefined }])
    h.dispose()
  })

  test("canonical metadata relocates a tab opened from a stale route", () => {
    const h = harness({ tabs: [tab("relocate", "/repo/stale")] })
    h.coordinator.updateMeta("/repo/stale", "relocate", {
      directory: "/repo/canonical",
      title: "Canonical",
      parentID: null,
    })

    expect(h.tabs()).toEqual([{ directory: "/repo/canonical", id: "relocate", title: "Canonical", parentID: null }])
    h.dispose()
  })

  test("stale non-authoritative metadata cannot overwrite a relocated tab", () => {
    const h = harness({ tabs: [tab("relocated", "/repo/canonical")] })

    h.coordinator.updateMeta("/repo/stale", "relocated", {
      title: "Stale",
      parentID: "wrong-parent",
    })

    expect(h.tabs()).toEqual([{ directory: "/repo/canonical", id: "relocated", parentID: undefined }])
    h.dispose()
  })

  test("authoritative metadata may update a relocated tab from a stale request", () => {
    const h = harness({ tabs: [tab("relocated-authoritative", "/repo/canonical")] })

    h.coordinator.updateMeta("/repo/stale", "relocated-authoritative", {
      directory: "/repo/canonical",
      title: "Canonical",
      parentID: null,
    })

    expect(h.tabs()).toEqual([
      { directory: "/repo/canonical", id: "relocated-authoritative", title: "Canonical", parentID: null },
    ])
    h.dispose()
  })

  test("opening a child creates its available parent through the coordinator", () => {
    const h = harness({ route: { directory: "/parent-open", session: true } })

    h.coordinator.ensureOpen(tab("child", "/parent-open", "parent"))

    expect(h.tabs()).toEqual([
      { directory: "/parent-open", id: "parent" },
      { directory: "/parent-open", id: "child", parentID: "parent" },
    ])
    h.dispose()
  })

  test("a tombstoned parent blocks a late child open", async () => {
    const directory = "/blocked-parent"
    const h = harness({ route: { directory, session: true } })

    await h.coordinator.remove(tab("parent", directory), "archived")
    const opened = h.coordinator.ensureOpen(tab("child", directory, "parent"))

    expect(opened).toBe(false)
    expect(h.tabs()).toEqual([])
    h.dispose()
  })

  test("metadata cannot recreate a tombstoned parent", async () => {
    const directory = "/parent-tombstone"
    const parent = tab("parent", directory)
    const child = tab("child", directory)
    const h = harness({
      tabs: [child],
      route: { directory, id: child.id, session: true },
    })

    await h.coordinator.remove(parent, "archived")
    h.coordinator.updateMeta(directory, child.id, { parentID: parent.id })

    expect(h.tabs()).toEqual([{ directory, id: child.id, parentID: parent.id }])
    h.dispose()
  })

  test("metadata for an already closed child cannot create its parent", () => {
    const h = harness({ route: { directory: "/closed-child", session: true } })

    h.coordinator.updateMeta("/closed-child", "child", { parentID: "parent" })

    expect(h.tabs()).toEqual([])
    h.dispose()
  })

  test("reopening a workspace clears only its workspace removal tombstones", async () => {
    const directory = "/workspace-reopen"
    const victim = tab("workspace-session", directory)
    const h = harness({
      tabs: [victim],
      route: { directory, id: victim.id, session: true },
    })

    await h.coordinator.removeDirectory(directory, { navigate: false })
    h.coordinator.ensureOpen(victim)
    expect(h.tabs()).toEqual([])

    h.coordinator.restoreDirectory(directory)
    h.coordinator.ensureOpen(victim)
    expect(h.tabs()).toEqual([victim])
    h.dispose()
  })

  test("reopening a workspace preserves archived session tombstones", async () => {
    const directory = "/workspace-archived"
    const victim = tab("archived-session", directory)
    const h = harness({
      tabs: [victim],
      route: { directory, session: true },
    })

    await h.coordinator.remove(victim, "archived")
    h.coordinator.restoreDirectory(directory)
    h.coordinator.ensureOpen(victim)

    expect(h.tabs()).toEqual([])
    h.dispose()
  })

  test("workspace reopen uses canonical directory aliases", async () => {
    const victim = tab("aliased-session", "/private/tmp/workspace-alias")
    const h = harness({
      tabs: [victim],
      route: { directory: "/tmp/workspace-alias", id: victim.id, session: true },
    })

    await h.coordinator.removeDirectory("/tmp/workspace-alias", { navigate: false })
    h.coordinator.restoreDirectory("/tmp/workspace-alias")
    h.coordinator.ensureOpen(victim)

    expect(h.tabs()).toEqual([victim])
    h.dispose()
  })

  test("confirmed deletion upgrades a workspace tombstone before reopen", async () => {
    const directory = "/workspace-deleted"
    const victim = tab("deleted-session", directory)
    const h = harness({
      tabs: [victim],
      route: { directory, session: true },
    })

    await h.coordinator.removeDirectory(directory, { navigate: false })
    const epoch = h.coordinator.beginReconcile(directory)
    await h.coordinator.reconcileDirectory({
      directory,
      epoch,
      entries: [{ tab: victim, state: "deleted" }],
    })
    h.coordinator.restoreDirectory(directory)
    h.coordinator.ensureOpen(victim)

    expect(h.tabs()).toEqual([])
    h.dispose()
  })

  test("authoritative reconciliation removes confirmed missing tabs and retains unknown tabs", async () => {
    const directory = "/reconcile"
    const missing = tab("missing", directory)
    const unknown = tab("unknown", directory)
    const h = harness({
      tabs: [missing, unknown],
      route: { directory, session: true },
    })
    const epoch = h.coordinator.beginReconcile(directory)

    expect(
      await h.coordinator.reconcileDirectory({
        directory,
        epoch,
        entries: [
          { tab: missing, state: "deleted" },
          { tab: unknown, state: "unknown" },
        ],
      }),
    ).toBe(true)

    expect(h.tabs()).toEqual([unknown])
    h.dispose()
  })

  test("reconciliation updates confirmed entries without pruning omitted paginated entries", async () => {
    const directory = "/reconcile-partial"
    const present = { ...tab("present", directory), title: "Old" }
    const omitted = tab("omitted", directory)
    const h = harness({
      tabs: [present, omitted],
      route: { directory, session: true },
    })
    const epoch = h.coordinator.beginReconcile(directory)

    expect(
      await h.coordinator.reconcileDirectory({
        directory,
        epoch,
        entries: [{ tab: { ...present, title: "Updated" }, state: "present" }],
      }),
    ).toBe(true)

    expect(h.tabs()).toEqual([{ ...present, title: "Updated", parentID: null }, omitted])
    h.dispose()
  })

  test("a late present reconciliation cannot clear a newer archive tombstone", async () => {
    const directory = "/reconcile-late-present"
    const victim = tab("stale-epoch-victim", directory)
    const h = harness({
      tabs: [victim],
      route: { directory, session: true },
    })
    const epoch = h.coordinator.beginReconcile(directory)

    await h.coordinator.remove(victim, "archived")
    await h.coordinator.reconcileDirectory({
      directory,
      epoch,
      entries: [{ tab: victim, state: "present" }],
    })
    h.coordinator.ensureOpen(victim)

    expect(h.tabs()).toEqual([])
    h.dispose()
  })

  test("a stale reconciliation epoch cannot remove tabs", async () => {
    const directory = "/reconcile-epoch"
    const victim = tab("victim", directory)
    const h = harness({
      tabs: [victim],
      route: { directory, session: true },
    })
    const stale = h.coordinator.beginReconcile(directory)
    const current = h.coordinator.beginReconcile(directory)

    expect(
      await h.coordinator.reconcileDirectory({
        directory,
        epoch: stale,
        entries: [{ tab: victim, state: "deleted" }],
      }),
    ).toBe(false)
    expect(h.tabs()).toEqual([victim])

    expect(
      await h.coordinator.reconcileDirectory({
        directory,
        epoch: current,
        entries: [{ tab: victim, state: "deleted" }],
      }),
    ).toBe(true)
    expect(h.tabs()).toEqual([])
    h.dispose()
  })

  test("reconciliation only applies entries from its directory", async () => {
    const kept = tab("kept", "/reconcile-a")
    const h = harness({
      tabs: [kept],
      route: { directory: "/reconcile-a", session: true },
    })
    const epoch = h.coordinator.beginReconcile("/reconcile-b")

    expect(
      await h.coordinator.reconcileDirectory({
        directory: "/reconcile-b",
        epoch,
        entries: [{ tab: kept, state: "deleted" }],
      }),
    ).toBe(true)
    expect(h.tabs()).toEqual([kept])
    h.dispose()
  })

  test("a newer activation prevents an older prepared target from navigating late", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two"), tab("three")],
      route: { directory: "/repo", id: "three", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const first = h.coordinator.activate({ type: "session", directory: "/repo", id: "one" })

    expect(await h.coordinator.activate({ type: "session", directory: "/repo", id: "two" })).toBe("navigated")
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "two" }])

    release()
    expect(await first).toBe("superseded")
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "two" }])
    h.dispose()
  })

  test("successful activation opens a missing session tab without waiting for a route observation", async () => {
    const h = harness({ route: { directory: "/repo", id: "current", session: true } })

    expect(await h.coordinator.activate({ type: "session", directory: "/repo", id: "scheduled" })).toBe("navigated")
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "scheduled" }])
    expect(h.tabs()).toEqual([{ directory: "/repo", id: "scheduled" }])
    h.dispose()
  })

  test("failed activation does not open a missing session tab", async () => {
    const h = harness({ route: { directory: "/repo", id: "current", session: true } })
    h.setFailPrepare(true)

    expect(await h.coordinator.activate({ type: "session", directory: "/repo", id: "scheduled" })).toBe("failed")
    expect(h.targets).toEqual([])
    expect(h.tabs()).toEqual([])
    h.dispose()
  })

  test("a confirmed restore lets activation reopen an archived session tab", async () => {
    const archived = tab("scheduled-archived")
    const h = harness({ route: { directory: "/repo", session: true } })
    await h.coordinator.remove(archived, "archived")

    h.coordinator.restore(archived)
    expect(await h.coordinator.activate({ type: "session", directory: "/repo", id: archived.id })).toBe("navigated")
    expect(h.tabs()).toEqual([archived])
    h.dispose()
  })

  test("a domain selection cancels an activation before it can navigate", async () => {
    const h = harness({
      tabs: [tab("channel", "/channels/cc")],
      route: { directory: "/repo", id: "current", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const activation = h.coordinator.activate({ type: "session", directory: "/channels/cc", id: "channel" })

    h.coordinator.cancelNavigation("project-selected")
    release()

    expect(await activation).toBe("superseded")
    expect(h.targets).toEqual([])
    h.dispose()
  })

  test("closing a pending activation target prevents it from reopening late", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two")],
      route: { directory: "/repo", id: "two", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const activation = h.coordinator.activate({ type: "session", directory: "/repo", id: "one" })

    expect(await h.coordinator.requestClose(tab("one"))).toBe(true)
    expect(h.tabs().map((item) => item.id)).toEqual(["two"])

    release()
    expect(await activation).toBe("superseded")
    expect(h.targets).toEqual([])
    expect(h.tabs().map((item) => item.id)).toEqual(["two"])
    h.dispose()
  })

  test("closing an unrelated background tab keeps the pending activation", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two"), tab("three")],
      route: { directory: "/repo", id: "three", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const activation = h.coordinator.activate({ type: "session", directory: "/repo", id: "one" })

    expect(await h.coordinator.requestClose(tab("two"))).toBe(true)
    expect(h.tabs().map((item) => item.id)).toEqual(["one", "three"])

    release()
    expect(await activation).toBe("navigated")
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "one" }])
    h.dispose()
  })

  test("a newer activation prevents a lifecycle fallback from navigating late", async () => {
    const h = harness({
      tabs: [tab("lifecycle-one"), tab("lifecycle-two")],
      route: { directory: "/repo", id: "lifecycle-one", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const removal = h.coordinator.remove(tab("lifecycle-one"), "deleted")

    expect(await h.coordinator.activate({ type: "session", directory: "/repo", id: "lifecycle-two" })).toBe("navigated")
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "lifecycle-two" }])

    release()
    await removal
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "lifecycle-two" }])
    h.dispose()
  })

  test("activation reports failure separately and forwards replace navigation", async () => {
    const h = harness({ tabs: [tab("one")] })
    h.setFailPrepare(true)
    expect(await h.coordinator.activate({ type: "session", directory: "/repo", id: "one" })).toBe("failed")
    expect(h.targets).toEqual([])

    h.setFailPrepare(false)
    expect(await h.coordinator.activate({ type: "session", directory: "/repo", id: "one" }, { replace: true })).toBe(
      "navigated",
    )
    expect(h.navigationOptions).toEqual([{ replace: true, source: "activate" }])
    h.dispose()
  })

  test("active close retains the tab until fallback route commits", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two")],
      route: { directory: "/repo", id: "two", session: true },
    })
    expect(await h.coordinator.requestClose(tab("two"))).toBe(true)
    expect(h.tabs().map((item) => item.id)).toEqual(["one", "two"])
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "one" }])

    h.setRoute({ directory: "/repo", id: "one", session: true })
    h.coordinator.observeRoute({ directory: "/repo", id: "one", session: true })
    expect(h.tabs().map((item) => item.id)).toEqual(["one"])
    expect(h.cooled).toEqual([["two"]])
    h.dispose()
  })

  test("closing the last active tab navigates home instead of a draft", async () => {
    const h = harness({
      tabs: [tab("one")],
      route: { directory: "/repo", id: "one", session: true },
    })
    expect(await h.coordinator.requestClose(tab("one"))).toBe(true)
    expect(h.targets).toEqual([{ type: "home" }])

    h.setRoute({ directory: "", session: false, pathname: "/" })
    h.coordinator.observeRoute({ directory: "", session: false, pathname: "/" })
    expect(h.tabs()).toEqual([])
    expect(h.drafts()).toEqual([])
    h.dispose()
  })

  test("a stale route directory still treats the same session id as active", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two", "/repo/canonical")],
      route: { directory: "/repo/stale", id: "two", session: true },
    })

    expect(await h.coordinator.requestClose(tab("two", "/repo/canonical"))).toBe(true)
    expect(h.tabs().map((item) => item.id)).toEqual(["one", "two"])
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "one" }])
    h.dispose()
  })

  test("dispose drops the close handoff so a remounted adapter does not commit it", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two", "/other")],
      route: { directory: "/other", id: "two", session: true },
    })
    expect(await h.coordinator.requestClose(tab("two", "/other"))).toBe(true)
    h.coordinator.dispose()

    const next = h.remount()
    h.setRoute({ directory: "/repo", id: "one", session: true })
    next.observeRoute({ directory: "/repo", id: "one", session: true })
    expect(h.tabs().map((item) => item.id)).toEqual(["one", "two"])
    next.dispose()
    h.dispose()
  })

  test("a disposed coordinator cannot perform a late navigation", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two", "/other"), tab("three")],
      route: { directory: "/other", id: "two", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const first = h.coordinator.requestClose(tab("two", "/other"))

    h.coordinator.dispose()
    release()
    expect(await first).toBe(false)
    expect(h.targets).toEqual([])
    h.dispose()
  })

  test("failed fallback preparation aborts close and retains the tab", async () => {
    const h = harness({ tabs: [tab("one")], route: { directory: "/repo", id: "one", session: true } })
    h.setFailPrepare(true)
    expect(await h.coordinator.requestClose(tab("one"))).toBe(false)
    expect(h.tabs().map((item) => item.id)).toEqual(["one"])
    expect(h.targets).toEqual([])
    h.dispose()
  })

  test("a timed out transaction cannot navigate when preparation finishes late", async () => {
    const h = harness({
      tabs: [tab("one")],
      route: { directory: "/repo", id: "one", session: true },
      timeoutMs: 1,
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const closing = h.coordinator.requestClose(tab("one"))
    await new Promise((resolve) => setTimeout(resolve, 5))
    release()
    expect(await closing).toBe(false)
    expect(h.targets).toEqual([])
    expect(h.tabs().map((item) => item.id)).toEqual(["one"])
    h.dispose()
  })

  test("non-active close commits immediately without navigation", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two")],
      route: { directory: "/repo", id: "one", session: true },
    })
    expect(await h.coordinator.requestClose(tab("two"))).toBe(true)
    expect(h.tabs().map((item) => item.id)).toEqual(["one"])
    expect(h.targets).toEqual([])
    expect(h.cooled).toEqual([["two"]])
    h.dispose()
  })

  test("confirmed lifecycle removal tombstones an old route", async () => {
    const victim = tab("tombstoned-one")
    const h = harness({ tabs: [victim], route: { directory: "/repo", id: victim.id, session: true } })
    await h.coordinator.remove(victim, "deleted")
    expect(h.tabs()).toEqual([])
    h.coordinator.observeRoute({ directory: "/repo", id: victim.id, session: true })
    expect(h.tabs()).toEqual([])
    h.dispose()
  })

  test("transfer source deletion does not close the moved tab", async () => {
    const moved = tab("moved-late", "/target")
    const h = harness({ tabs: [moved], route: { directory: "/target", id: moved.id, session: true } })
    await h.coordinator.remove(tab(moved.id, "/source"), "deleted")
    expect(h.tabs().map((item) => item.id)).toEqual([moved.id])
    h.dispose()
  })

  test("source tombstone does not block opening a moved session in its new directory", async () => {
    const source = tab("moved-early", "/source")
    const h = harness({ tabs: [source], route: { directory: "/source", id: source.id, session: true } })
    await h.coordinator.remove(source, "deleted")
    expect(h.tabs()).toEqual([])
    h.coordinator.observeRoute({ directory: "/target", id: source.id, session: true })
    expect(h.tabs().map((item) => [item.directory, item.id])).toEqual([["/target", source.id]])
    h.dispose()
  })

  test("authoritative lifecycle removal supersedes an in-flight user close", async () => {
    const fallback = tab("close-race-one")
    const victim = tab("close-race-two")
    const h = harness({
      tabs: [fallback, victim],
      route: { directory: "/repo", id: victim.id, session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const closing = h.coordinator.requestClose(victim)

    await h.coordinator.remove(victim, "deleted")
    expect(h.tabs().map((item) => item.id)).toEqual([fallback.id])
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: fallback.id }])

    release()
    expect(await closing).toBe(false)
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: fallback.id }])
    h.dispose()
  })

  test("a duplicate lifecycle remove does not navigate after the owner completes", async () => {
    const victim = tab("duplicate-completed")
    const fallback = tab("duplicate-fallback")
    const h = harness({
      tabs: [fallback, victim],
      route: { directory: "/repo", id: victim.id, session: true },
    })

    await h.coordinator.remove(victim, "archived")
    await h.coordinator.remove(victim, "archived")

    expect(h.tabs().map((item) => item.id)).toEqual([fallback.id])
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: fallback.id }])
    h.dispose()
  })

  test("the first lifecycle remove keeps ownership while a duplicate arrives in flight", async () => {
    const victim = tab("duplicate-inflight")
    const fallback = tab("duplicate-inflight-fallback")
    const h = harness({
      tabs: [fallback, victim],
      route: { directory: "/repo", id: victim.id, session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const owner = h.coordinator.remove(victim, "archived")

    await h.coordinator.remove(victim, "archived")
    expect(h.targets).toEqual([])

    release()
    await owner
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: fallback.id }])
    h.dispose()
  })

  test("restoring a session revokes its in-flight lifecycle navigation owner", async () => {
    const victim = tab("restore-inflight")
    const fallback = tab("restore-inflight-fallback")
    const h = harness({
      tabs: [fallback, victim],
      route: { directory: "/repo", id: victim.id, session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const removal = h.coordinator.remove(victim, "archived")

    h.coordinator.restore(victim)
    release()
    await removal

    expect(h.targets).toEqual([])
    h.coordinator.ensureOpen(victim)
    expect(h.tabs().map((item) => item.id)).toEqual([fallback.id, victim.id])
    h.dispose()
  })

  test("explicit and event-driven restore notifications are idempotent", async () => {
    const victim = tab("restore-duplicate")
    const h = harness({
      tabs: [victim],
      route: { directory: "/repo", id: victim.id, session: true },
    })

    await h.coordinator.remove(victim, "archived")
    h.coordinator.restore(victim)
    h.coordinator.restore(victim)
    h.coordinator.observeRoute({ directory: "/repo", id: victim.id, session: true })

    expect(h.tabs().map((item) => item.id)).toEqual([victim.id])
    h.dispose()
  })

  test("draft close waits for the target route before removing the draft", async () => {
    const h = harness({
      tabs: [tab("one")],
      drafts: [draft("draft-close")],
      route: { directory: "/repo", draftID: "draft-close", session: true },
    })
    expect(await h.coordinator.requestCloseDraft(draft("draft-close"))).toBe(true)
    expect(h.drafts()).toEqual([draft("draft-close")])
    h.coordinator.observeRoute({ directory: "/repo", id: "one", session: true })
    expect(h.drafts()).toEqual([])
    h.dispose()
  })

  test("draft promotion keeps the active draft until the session route commits", () => {
    const promoted = tab("promoted")
    const h = harness({
      drafts: [draft("draft-promote")],
      route: { directory: "/repo", draftID: "draft-promote", session: true },
    })

    h.coordinator.promoteDraft(promoted, draft("draft-promote"))
    expect(h.drafts()).toEqual([draft("draft-promote")])
    expect(h.tabs()).toEqual([promoted])
    expect(h.coordinator.promotion()).toEqual({ draft: draft("draft-promote"), tab: promoted })
    expect(h.movedTabs).toEqual([])

    h.coordinator.observeRoute({ directory: "/repo", id: promoted.id, session: true })
    expect(h.drafts()).toEqual([])
    expect(h.movedTabs).toEqual(["draft-promote->promoted"])
    expect(h.coordinator.promotion()).toBeUndefined()
    h.dispose()
  })

  test("a timed-out promotion clears without moving file tabs", async () => {
    const h = harness({
      timeoutMs: 1,
      drafts: [draft("draft-stuck")],
      route: { directory: "/repo", draftID: "draft-stuck", session: true },
    })
    h.coordinator.promoteDraft(tab("stuck"), draft("draft-stuck"))
    expect(h.coordinator.promotion()?.draft.id).toBe("draft-stuck")
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.coordinator.promotion()).toBeUndefined()
    expect(h.movedTabs).toEqual([])
    h.dispose()
  })

  test("a background promotion moves file tabs immediately and never becomes the active promotion", () => {
    const h = harness({
      drafts: [draft("draft-bg")],
      route: { directory: "/repo", id: "other", session: true },
    })
    h.coordinator.promoteDraft(tab("bg"), draft("draft-bg"))
    expect(h.coordinator.promotion()).toBeUndefined()
    expect(h.movedTabs).toEqual(["draft-bg->bg"])
    expect(h.drafts()).toEqual([])
    h.dispose()
  })

  test("closing a draft is not reported as a promotion", async () => {
    const h = harness({
      tabs: [tab("one")],
      drafts: [draft("draft-close-only")],
      route: { directory: "/repo", draftID: "draft-close-only", session: true },
    })
    void h.coordinator.requestCloseDraft(draft("draft-close-only"))
    expect(h.coordinator.promotion()).toBeUndefined()
    h.dispose()
  })

  test("pendingTarget tracks optimistic activation until the route commits", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two")],
      route: { directory: "/repo", id: "one", session: true },
    })

    const target: SessionTabsTarget = { type: "session", directory: "/repo", id: "two" }
    const pending = h.coordinator.activate(target)
    expect(h.coordinator.pendingTarget()).toEqual(target)

    expect(await pending).toBe("navigated")
    expect(h.coordinator.pendingTarget()).toEqual(target)

    h.coordinator.observeRoute({ directory: "/repo", id: "two", session: true })
    expect(h.coordinator.pendingTarget()).toBeUndefined()
    h.dispose()
  })

  test("pendingTarget clears immediately when activating the already-active route", async () => {
    const h = harness({
      tabs: [tab("one")],
      route: { directory: "/repo", id: "one", session: true },
    })

    const target: SessionTabsTarget = { type: "session", directory: "/repo", id: "one" }
    expect(await h.coordinator.activate(target)).toBe("navigated")
    expect(h.coordinator.pendingTarget()).toBeUndefined()
    h.dispose()
  })

  test("rapid activation during yieldPaint supersedes the earlier navigation and updates pendingTarget", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two"), tab("three")],
      route: { directory: "/repo", id: "one", session: true },
    })

    let releaseFirst!: () => void
    let releaseSecond!: () => void
    h.queueYieldPaint(new Promise<void>((resolve) => (releaseFirst = resolve)))
    h.queueYieldPaint(new Promise<void>((resolve) => (releaseSecond = resolve)))

    const firstTarget: SessionTabsTarget = { type: "session", directory: "/repo", id: "two" }
    const secondTarget: SessionTabsTarget = { type: "session", directory: "/repo", id: "three" }

    const first = h.coordinator.activate(firstTarget)
    expect(h.coordinator.pendingTarget()).toEqual(firstTarget)

    const second = h.coordinator.activate(secondTarget)
    expect(h.coordinator.pendingTarget()).toEqual(secondTarget)

    releaseFirst()
    expect(await first).toBe("superseded")
    expect(h.targets).toEqual([])

    releaseSecond()
    expect(await second).toBe("navigated")
    expect(h.targets).toEqual([secondTarget])

    h.coordinator.observeRoute({ directory: "/repo", id: "three", session: true })
    expect(h.coordinator.pendingTarget()).toBeUndefined()
    h.dispose()
  })

  test("pendingTarget clears when prepare fails", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two")],
      route: { directory: "/repo", id: "one", session: true },
    })
    h.setFailPrepare(true)

    expect(await h.coordinator.activate({ type: "session", directory: "/repo", id: "two" })).toBe("failed")
    expect(h.coordinator.pendingTarget()).toBeUndefined()
    h.dispose()
  })

  test("late commit of a superseded target does not clear the newer intent", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two"), tab("three")],
      route: { directory: "/repo", id: "one", session: true },
    })
    let releaseA!: () => void
    let releaseB!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (releaseA = resolve)))
    h.queuePrepare(new Promise<void>((resolve) => (releaseB = resolve)))
    const a: SessionTabsTarget = { type: "session", directory: "/repo", id: "two" }
    const b: SessionTabsTarget = { type: "session", directory: "/repo", id: "three" }
    const first = h.coordinator.activate(a)
    const second = h.coordinator.activate(b)
    expect(h.coordinator.pendingTarget()).toEqual(b)

    h.setRoute({ directory: "/repo", id: "two", session: true })
    h.coordinator.observeRoute({ directory: "/repo", id: "two", session: true })
    expect(h.coordinator.pendingTarget()).toEqual(b)

    releaseB()
    expect(await second).toBe("navigated")
    releaseA()
    expect(await first).toBe("superseded")
    expect(h.targets).toEqual([b])
    h.dispose()
  })

  test("triple-switch ignores a late commit from the first superseded target", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two"), tab("three"), tab("four")],
      route: { directory: "/repo", id: "one", session: true },
    })
    let releaseA!: () => void
    let releaseB!: () => void
    let releaseC!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (releaseA = resolve)))
    h.queuePrepare(new Promise<void>((resolve) => (releaseB = resolve)))
    h.queuePrepare(new Promise<void>((resolve) => (releaseC = resolve)))
    const a: SessionTabsTarget = { type: "session", directory: "/repo", id: "two" }
    const b: SessionTabsTarget = { type: "session", directory: "/repo", id: "three" }
    const c: SessionTabsTarget = { type: "session", directory: "/repo", id: "four" }
    const first = h.coordinator.activate(a)
    const second = h.coordinator.activate(b)
    const third = h.coordinator.activate(c)

    h.setRoute({ directory: "/repo", id: "two", session: true })
    h.coordinator.observeRoute({ directory: "/repo", id: "two", session: true })
    expect(h.coordinator.pendingTarget()).toEqual(c)

    releaseC()
    expect(await third).toBe("navigated")
    releaseA()
    releaseB()
    expect(await first).toBe("superseded")
    expect(await second).toBe("superseded")
    expect(h.targets).toEqual([c])
    h.dispose()
  })

  test("external route jumps still clear the intent as route-diverged", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two"), tab("other", "/other")],
      route: { directory: "/repo", id: "one", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const pendingActivation = h.coordinator.activate({ type: "session", directory: "/repo", id: "two" })
    expect(h.coordinator.pendingTarget()).toBeDefined()

    h.setRoute({ directory: "/other", id: "other", session: true })
    h.coordinator.observeRoute({ directory: "/other", id: "other", session: true })
    expect(h.coordinator.pendingTarget()).toBeUndefined()

    release()
    expect(await pendingActivation).toBe("superseded")
    h.dispose()
  })

  test("removing an unrelated tab keeps the in-flight close transaction", async () => {
    const h = harness({
      tabs: [tab("bg", "/other"), tab("one"), tab("two")],
      route: { directory: "/repo", id: "two", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const closing = h.coordinator.requestClose(tab("two"))

    await h.coordinator.remove(tab("bg", "/other"), "deleted", { navigate: false })
    release()
    expect(await closing).toBe(true)
    expect(h.targets).toEqual([{ type: "session", directory: "/repo", id: "one" }])

    h.setRoute({ directory: "/repo", id: "one", session: true })
    h.coordinator.observeRoute({ directory: "/repo", id: "one", session: true })
    expect(h.tabs().map((item) => item.id)).toEqual(["one"])
    h.dispose()
  })

  test("removing the fallback target cancels the in-flight close transaction", async () => {
    const h = harness({
      tabs: [tab("one"), tab("two")],
      route: { directory: "/repo", id: "two", session: true },
    })
    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const closing = h.coordinator.requestClose(tab("two"))

    await h.coordinator.remove(tab("one"), "deleted", { navigate: false })
    release()
    expect(await closing).toBe(false)
    expect(h.targets).toEqual([])
    h.dispose()
  })

  test("two coordinator instances are isolated and dispose cleans up completely", async () => {
    const a = harness({
      tabs: [tab("one"), tab("two")],
      route: { directory: "/repo", id: "two", session: true },
    })
    const b = harness({
      tabs: [tab("x"), tab("y")],
      route: { directory: "/repo", id: "y", session: true },
    })
    let release!: () => void
    a.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const closingA = a.coordinator.requestClose(tab("two"))
    expect(a.coordinator.pendingTarget()).toBeDefined()
    expect(b.coordinator.pendingTarget()).toBeUndefined()

    expect(await b.coordinator.requestClose(tab("y"))).toBe(true)
    b.setRoute({ directory: "/repo", id: "x", session: true })
    b.coordinator.observeRoute({ directory: "/repo", id: "x", session: true })
    expect(b.tabs().map((item) => item.id)).toEqual(["x"])
    expect(a.tabs().map((item) => item.id)).toEqual(["one", "two"])

    a.coordinator.dispose()
    expect(a.coordinator.pendingTarget()).toBeUndefined()
    release()
    expect(await closingA).toBe(false)
    expect(a.targets).toEqual([])

    a.setRoute({ directory: "/repo", id: "one", session: true })
    a.coordinator.observeRoute({ directory: "/repo", id: "one", session: true })
    expect(a.tabs().map((item) => item.id)).toEqual(["one", "two"])
    a.dispose()
    b.dispose()
  })
})

describe("planSessionTabClose", () => {
  test("closing a parent includes descendants and picks another root", () => {
    const parent = tab("parent")
    const child = tab("child", "/repo", "parent")
    const other = tab("other")
    const plan = planSessionTabClose({
      tabs: [other, parent, child],
      tab: parent,
      route: { directory: "/repo", id: "child", session: true },
      parentID: (value) => value.parentID ?? undefined,
    })
    expect(plan?.closing.map((item) => item.id)).toEqual(["parent", "child"])
    expect(plan?.target).toEqual({ type: "session", directory: "/repo", id: "other" })
  })

  test("closing the only tab plans home instead of a project draft", () => {
    const plan = planSessionTabClose({
      tabs: [tab("one")],
      tab: tab("one"),
      route: { directory: "/repo", id: "one", session: true },
      parentID: (value) => value.parentID ?? undefined,
    })
    expect(plan?.target).toEqual({ type: "home" })
  })
})

describe("unified page tabs lifecycle", () => {
  test("startup home tab is ephemeral and clears on leaving, then pins when revisited", () => {
    const h = harness({
      tabs: [tab("one")],
      route: { pathname: "/", directory: "", session: false },
    })

    h.coordinator.observeRoute({ pathname: "/", href: "/", directory: "", session: false })
    expect(h.coordinator.pageTab("home")?.ephemeral).toBe(true)

    h.setRoute({ directory: "/repo", id: "one", session: true })
    h.coordinator.observeRoute({ directory: "/repo", id: "one", session: true })
    expect(h.coordinator.pageTab("home")).toBeUndefined()

    h.setRoute({ pathname: "/", directory: "", session: false })
    h.coordinator.observeRoute({ pathname: "/", href: "/", directory: "", session: false })
    expect(h.coordinator.pageTab("home")?.ephemeral).toBe(false)

    h.setRoute({ pathname: "/project-tasks", directory: "", session: false })
    h.coordinator.observeRoute({ pathname: "/project-tasks", href: "/project-tasks", directory: "", session: false })
    expect(h.coordinator.pageTab("home")).toBeDefined()
    expect(h.coordinator.pageTab("project-tasks")?.href).toBe("/project-tasks")
    h.dispose()
  })

  test("closing active project-tasks returning to home stays closed across delayed transition commits", async () => {
    const h = harness({
      tabs: [tab("one")],
      route: { directory: "/repo", id: "one", session: true },
    })
    h.coordinator.observeRoute({ directory: "/repo", id: "one", session: true })

    h.setRoute({ pathname: "/", directory: "", session: false })
    h.coordinator.observeRoute({ pathname: "/", href: "/", directory: "", session: false })

    h.setRoute({ pathname: "/project-tasks", directory: "", session: false })
    h.coordinator.observeRoute({ pathname: "/project-tasks", href: "/project-tasks", directory: "", session: false })
    expect(h.coordinator.pageTab("project-tasks")).toBeDefined()

    expect(await h.coordinator.requestClosePage("project-tasks")).toBe(true)
    expect(h.coordinator.pageTab("project-tasks")).toBeUndefined()
    expect(h.targets.at(-1)).toEqual({ type: "home" })

    // A spurious observeRoute before the router transition commits must not re-add the closing tab.
    h.coordinator.observeRoute({ pathname: "/project-tasks", href: "/project-tasks", directory: "", session: false })
    expect(h.coordinator.pageTab("project-tasks")).toBeUndefined()

    // Once the transition commits `/`, the handoff completes cleanly and the tab stays closed.
    h.setRoute({ pathname: "/", directory: "", session: false })
    h.coordinator.observeRoute({ pathname: "/", href: "/", directory: "", session: false })
    expect(h.coordinator.pageTab("project-tasks")).toBeUndefined()
    expect(h.coordinator.pageTab("home")).toBeDefined()
    h.dispose()
  })

  test("closing a background page tab removes it immediately and cancels pending navigation to it", async () => {
    const h = harness({
      tabs: [tab("one")],
      route: { directory: "/repo", id: "one", session: true },
    })
    h.coordinator.observeRoute({ pathname: "/scheduled", href: "/scheduled", directory: "", session: false })
    h.setRoute({ directory: "/repo", id: "one", session: true })
    h.coordinator.observeRoute({ directory: "/repo", id: "one", session: true })
    expect(h.coordinator.pageTab("scheduled")).toBeDefined()

    let release!: () => void
    h.queuePrepare(new Promise<void>((resolve) => (release = resolve)))
    const opening = h.coordinator.openPage("scheduled")
    expect(h.coordinator.pendingTarget()).toEqual({ type: "scheduled", href: "/scheduled" })

    expect(await h.coordinator.requestClosePage("scheduled")).toBe(true)
    expect(h.coordinator.pageTab("scheduled")).toBeUndefined()
    expect(h.coordinator.pendingTarget()).toBeUndefined()
    release()
    expect(await opening).toBe("superseded")
    expect(h.targets).toEqual([])
    h.dispose()
  })

  test("config tab tracks origin via observeRoute and restores on failed close or returns on close", async () => {
    const h = harness({
      tabs: [tab("one")],
      route: { directory: "/repo", id: "one", session: true },
    })
    h.coordinator.observeRoute({ directory: "/repo", id: "one", session: true })

    h.setRoute({ pathname: "/config", directory: "", session: false })
    h.coordinator.observeRoute({
      pathname: "/config",
      href: "/config?section=models",
      state: { type: "session", href: "/L3JlcG8/session/one", directory: "/repo", id: "one" },
      directory: "",
      session: false,
    })
    expect(h.coordinator.pageTab("config")?.href).toBe("/config?section=models")

    expect(await h.coordinator.requestClosePage("config")).toBe(true)
    expect(h.coordinator.pageTab("config")).toBeUndefined()
    expect(h.targets.at(-1)).toEqual({ type: "session", directory: "/repo", id: "one" })
    h.dispose()
  })

  test("closing home with no other tabs is a safe no-op", async () => {
    const h = harness({
      tabs: [],
      route: { pathname: "/", directory: "", session: false },
    })
    h.coordinator.observeRoute({ pathname: "/", href: "/", directory: "", session: false })
    expect(await h.coordinator.requestClosePage("home")).toBe(false)
    expect(h.coordinator.pageTab("home")).toBeDefined()
    expect(h.targets).toEqual([])
    h.dispose()
  })
})
