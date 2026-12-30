import { createContext, createSignal, useContext, type ParentProps } from "solid-js"
import type { SessionBarDraft, SessionBarTab } from "@/context/layout"
import { sessionBarKey } from "@/context/layout"
import { sameWorkspacePath, workspaceKey } from "@/pages/layout/helpers"
import { isConfigRoute, resolveConfigReturnTarget, type ConfigReturnTarget } from "@/pages/config-navigation"
import { base64Encode } from "@opencode-ai/core/util/encode"
import {
  collectSessionTabSubtree,
  groupSessionTabs,
  pickSessionTabNeighbor,
} from "@/components/session/session-tab-groups"

export type PageTabKind = "home" | "project-tasks" | "scheduled" | "config"

export type PageTabEntry = {
  kind: PageTabKind
  href: string
  directory?: string
  /** Initial startup `/` before any other route was observed; auto-clears on leave. */
  ephemeral?: boolean
  origin?: ConfigReturnTarget
}

export type SessionTabsRoute = {
  pathname?: string
  href?: string
  state?: unknown
  directory: string
  id?: string
  draftID?: string
  session: boolean
}

export type SessionTabsTarget =
  | { type: "session"; directory: string; id: string }
  | { type: "draft"; directory: string; id: string }
  | { type: "home" }
  | { type: "project-tasks"; href?: string }
  | { type: "scheduled"; href?: string }
  | { type: "config"; href?: string; state?: unknown }

export function isProjectTasksRoute(pathname: string) {
  return /^\/(?:[^/]+\/)?project-tasks\/?$/.test(pathname)
}

export function isScheduledRoute(pathname: string) {
  return /^\/(?:[^/]+\/)?scheduled\/?$/.test(pathname)
}

export function pageKindFromPathname(pathname?: string): PageTabKind | undefined {
  if (!pathname) return
  if (pathname === "/") return "home"
  if (isProjectTasksRoute(pathname)) return "project-tasks"
  if (isScheduledRoute(pathname)) return "scheduled"
  if (isConfigRoute(pathname)) return "config"
  return
}

export type SessionTabsActivationResult = "navigated" | "superseded" | "failed"

export type SessionTabsNavigationSource = "activate" | "close" | "lifecycle" | "directory"

export function pickSessionTabsTarget(input: {
  tabs: SessionBarTab[]
  drafts: SessionBarDraft[]
  directory?: string
  fallback?: "global" | "home"
}): SessionTabsTarget {
  if (input.directory) {
    for (let i = input.tabs.length - 1; i >= 0; i--) {
      const tab = input.tabs[i]
      if (sameWorkspacePath(tab.directory, input.directory)) {
        return { type: "session", directory: tab.directory, id: tab.id }
      }
    }
    for (let i = input.drafts.length - 1; i >= 0; i--) {
      const draft = input.drafts[i]
      if (sameWorkspacePath(draft.directory, input.directory))
        return { type: "draft", directory: draft.directory, id: draft.id }
    }
    if (input.fallback === "home") return { type: "home" }
  }

  const tab = input.tabs.at(-1)
  if (tab) return { type: "session", directory: tab.directory, id: tab.id }
  const draft = input.drafts.at(-1)
  if (draft) return { type: "draft", directory: draft.directory, id: draft.id }
  return { type: "home" }
}

export function sessionTabsTargetHref(target: SessionTabsTarget) {
  if (target.type === "home") return "/"
  if (target.type === "project-tasks") return target.href || "/project-tasks"
  if (target.type === "scheduled") return target.href || "/scheduled"
  if (target.type === "config") return target.href || "/config"
  const base = `/${base64Encode(target.directory)}/session`
  return target.type === "session" ? `${base}/${target.id}` : `${base}/new/${target.id}`
}

export type SessionTabsClosePlan = {
  closing: SessionBarTab[]
  active: boolean
  target?: SessionTabsTarget
}

export type SessionTabsReconcileEntry = {
  tab: SessionBarTab
  state: "present" | "archived" | "deleted" | "unknown"
}

export type SessionTabsStoreAdapter = {
  all(): SessionBarTab[]
  drafts(): SessionBarDraft[]
  open(tab: SessionBarTab): void
  closeAll(tabs: SessionBarTab[]): void
  openDraft(draft: SessionBarDraft): void
  closeDraft(id: string): void
  /** Hand the draft's file tabs to the session it became. */
  moveDraftTabs(draft: SessionBarDraft, tab: SessionBarTab): void
  setInfo(
    directory: string,
    id: string,
    info: { directory?: string; title?: string; parentID?: string | null },
  ): string | undefined
}

export type SessionTabsPorts = {
  store: SessionTabsStoreAdapter
  route(): SessionTabsRoute
  parentID(tab: SessionBarTab): string | undefined
  prepare(target: SessionTabsTarget): Promise<void>
  yieldPaint?(target: SessionTabsTarget): Promise<void> | undefined
  navigate(target: SessionTabsTarget, options?: { replace?: boolean; source?: SessionTabsNavigationSource }): void
  cool(tabs: SessionBarTab[]): void
  markViewed(id: string): void
  remember(directory: string, id: string, root?: string): void
  closeTimeoutMs?: number
  scheduleTimeout(run: () => void, ms: number): ReturnType<typeof setTimeout>
  cancelTimeout(timer: ReturnType<typeof setTimeout>): void
}

export type SessionTabsCoordinator = {
  observeRoute(
    route: SessionTabsRoute,
    meta?: { title?: string; parentID?: string | null; root?: string; hidden?: boolean },
  ): void
  ensureOpen(tab: SessionBarTab): boolean
  createDraft(
    directory: string,
    source: "button" | "keybind" | "menu" | "slash" | "palette" | "deep-link" | "project-index",
  ): SessionBarDraft
  activate(target: SessionTabsTarget, options?: { replace?: boolean }): Promise<SessionTabsActivationResult>
  pages(): Partial<Record<PageTabKind, PageTabEntry>>
  pageTab(kind: PageTabKind): PageTabEntry | undefined
  openPage(kind: PageTabKind): Promise<SessionTabsActivationResult>
  requestClosePage(kind: PageTabKind): Promise<boolean>
  pendingTarget(): SessionTabsTarget | undefined
  /** The active draft being promoted, until the session route commits. Sole owner of draft-to-session handoff. */
  promotion(): { draft: SessionBarDraft; tab: SessionBarTab } | undefined
  cancelNavigation(reason: string): void
  updateMeta(
    directory: string,
    id: string,
    info: { directory?: string; title?: string; parentID?: string | null },
  ): void
  requestClose(tab: SessionBarTab): Promise<boolean>
  requestCloseDescendants(tab: SessionBarTab): Promise<boolean>
  requestCloseDraft(draft: SessionBarDraft): Promise<boolean>
  promoteDraft(tab: SessionBarTab, draft: SessionBarDraft, onCommit?: () => void): void
  restore(tab: SessionBarTab): void
  restoreDirectory(directory: string): void
  beginReconcile(directory: string): number
  reconcileDirectory(input: {
    directory: string
    epoch: number
    entries: SessionTabsReconcileEntry[]
  }): Promise<boolean>
  remove(tab: SessionBarTab, reason: "archived" | "deleted" | "workspace-removed", options?: { navigate?: boolean }): Promise<void>
  removeDirectory(directory: string, options?: { navigate?: boolean }): Promise<void>
  dispose(): void
}

const canonical = (value: string) => value.replace(/^\/private(?=\/(?:tmp|var)(?:\/|$))/, "")
const directoryEqual = (a: string, b: string) => canonical(a) === canonical(b)
const routeMatches = (route: SessionTabsRoute, tab: SessionBarTab) => route.session && route.id === tab.id

type CloseHandoff =
  | {
      token: number
      type: "tabs"
      closing: SessionBarTab[]
      matches(route: SessionTabsRoute): boolean
    }
  | {
      token: number
      type: "draft"
      draft: SessionBarDraft
      /** Set when the draft is promoting into this session; absent for a plain draft close. */
      tab?: SessionBarTab
      onCommit?: () => void
      matches(route: SessionTabsRoute): boolean
    }
  | {
      token: number
      type: "page"
      kind: PageTabKind
      previous: PageTabEntry
      matches(route: SessionTabsRoute): boolean
    }

type CloseHandoffInput = CloseHandoff extends infer T ? (T extends unknown ? Omit<T, "token"> : never) : never

type LifecycleTombstone = {
  token: number
  reason: "archived" | "deleted" | "workspace-removed"
  directory: string
  workspaceEpoch?: number
}

const lifecycleReasonRank: Record<LifecycleTombstone["reason"], number> = {
  "workspace-removed": 0,
  archived: 1,
  deleted: 2,
}

type NavigationIntent = {
  token: number
  source: SessionTabsNavigationSource
  target: SessionTabsTarget
  origin: string
  closeToken?: number
  /** Route keys of superseded previous targets so their late commits do not clear this intent. */
  stale?: Set<string>
}

const routePath = (href: string) => href.split(/[?#]/)[0] || "/"

const routeKey = (route: SessionTabsRoute) => {
  if (!route.session) return route.pathname === "/" ? "home" : `route:${route.pathname ?? "unknown"}`
  if (!route.id) return `draft:${route.draftID ?? "missing"}`
  return `session:${canonical(route.directory)}:${sessionBarKey({ directory: route.directory, id: route.id })}`
}

const targetKey = (target: SessionTabsTarget) => {
  if (target.type === "home") return "home"
  if (target.type === "project-tasks") return `route:${routePath(target.href ?? "/project-tasks")}`
  if (target.type === "scheduled") return `route:${routePath(target.href ?? "/scheduled")}`
  if (target.type === "config") return `route:${routePath(target.href ?? "/config")}`
  if (target.type === "draft") return `draft:${target.id}`
  return `session:${canonical(target.directory)}:${sessionBarKey(target)}`
}

const configReturnToTarget = (origin: ConfigReturnTarget): SessionTabsTarget | undefined => {
  if (origin.type === "session") return { type: "session", directory: origin.directory, id: origin.id }
  if (origin.type === "draft") return { type: "draft", directory: origin.directory, id: origin.id }
  const path = routePath(origin.href)
  if (path === "/") return { type: "home" }
  if (isProjectTasksRoute(path)) return { type: "project-tasks", href: origin.href }
  if (isScheduledRoute(path)) return { type: "scheduled", href: origin.href }
  return
}

const targetMatchesRoute = (target: SessionTabsTarget, route: SessionTabsRoute) => targetKey(target) === routeKey(route)

const targetMatchesTab = (target: SessionTabsTarget, tab: SessionBarTab) =>
  target.type === "session" && sessionBarKey(target) === sessionBarKey(tab)

const targetMatchesDraft = (target: SessionTabsTarget, draft: SessionBarDraft) =>
  target.type === "draft" && target.id === draft.id

export function planSessionTabClose(input: {
  tabs: SessionBarTab[]
  tab: SessionBarTab
  route: SessionTabsRoute
  parentID(tab: SessionBarTab): string | undefined
}): SessionTabsClosePlan | undefined {
  const key = sessionBarKey(input.tab)
  if (!input.tabs.some((item) => sessionBarKey(item) === key)) return

  const groups = groupSessionTabs(input.tabs, sessionBarKey, (tab) => {
    const parentID = input.parentID(tab)
    if (!parentID) return
    return sessionBarKey({ directory: tab.directory, id: parentID })
  })
  const subtree = collectSessionTabSubtree(
    input.tabs,
    sessionBarKey,
    (tab) => {
      const parentID = input.parentID(tab)
      if (!parentID) return
      return sessionBarKey({ directory: tab.directory, id: parentID })
    },
    key,
  )
  const closing = subtree.length > 0 ? subtree : [input.tab]
  const active = closing.some((item) => routeMatches(input.route, item))
  if (!active) return { closing, active }

  const closingKeys = new Set(closing.map(sessionBarKey))
  const roots = groups.map((group) => group.tab)
  const closedRoots = new Set(roots.filter((item) => closingKeys.has(sessionBarKey(item))).map(sessionBarKey))
  const neighbor = pickSessionTabNeighbor(groups, sessionBarKey, closedRoots, key)
  return {
    closing,
    active,
    // No neighbor means every tab is gone: show home instead of opening a
    // fresh draft for the project the user just closed out of.
    target: neighbor ? { type: "session", directory: neighbor.directory, id: neighbor.id } : { type: "home" },
  }
}

export function createSessionTabsCoordinator(ports: SessionTabsPorts): SessionTabsCoordinator {
  type PendingClose = {
    token: number
    timer: ReturnType<typeof setTimeout>
  }

  const [pages, setPages] = createSignal<Partial<Record<PageTabKind, PageTabEntry>>>({})
  let hasObservedRoute = false
  let lastObservedTarget: SessionTabsTarget | undefined
  const pageOrigins: Partial<Record<PageTabKind, SessionTabsTarget>> = {}

  const setPageEntry = (kind: PageTabKind, entry: PageTabEntry | undefined) => {
    setPages((current) => {
      const existing = current[kind]
      if (!entry) {
        if (!existing) return current
        const next = { ...current }
        delete next[kind]
        return next
      }
      if (
        existing &&
        existing.href === entry.href &&
        existing.directory === entry.directory &&
        existing.ephemeral === entry.ephemeral &&
        existing.origin === entry.origin
      ) {
        return current
      }
      return { ...current, [kind]: entry }
    })
  }

  const restorePendingPage = (handoff: CloseHandoff | undefined) => {
    if (!handoff || handoff.type !== "page") return
    if (pageKindFromPathname(ports.route().pathname) === handoff.kind) {
      setPageEntry(handoff.kind, handoff.previous)
    }
  }

  const pageTarget = (kind: PageTabKind): SessionTabsTarget => {
    const entry = pages()[kind]
    if (kind === "home") return { type: "home" }
    if (kind === "project-tasks") return { type: "project-tasks", href: entry?.href ?? "/project-tasks" }
    if (kind === "scheduled") return { type: "scheduled", href: entry?.href ?? "/scheduled" }
    return { type: "config", href: entry?.href ?? "/config", state: entry?.origin }
  }

  const targetMatchesPage = (target: SessionTabsTarget, kind: PageTabKind) => target.type === kind

  const invalidatePageNavigation = (kind: PageTabKind, reason: string) => {
    const intent = navigationIntent
    if (!intent || !targetMatchesPage(intent.target, kind)) return
    clearNavigation(intent, reason)
  }

  const isTargetAvailable = (target: SessionTabsTarget, excluding?: PageTabKind): boolean => {
    if (target.type === "session") {
      return ports.store.all().some((tab) => tab.id === target.id && sameWorkspacePath(tab.directory, target.directory))
    }
    if (target.type === "draft") {
      return ports.store
        .drafts()
        .some((draft) => draft.id === target.id && sameWorkspacePath(draft.directory, target.directory))
    }
    if (target.type === excluding) return false
    if (target.type === "home") {
      return Boolean(pages().home) || (ports.store.all().length === 0 && ports.store.drafts().length === 0)
    }
    return Boolean(pages()[target.type])
  }

  const resolvePageReturnTarget = (closing: PageTabKind, directory?: string): SessionTabsTarget => {
    const origin = pageOrigins[closing]
    if (origin && isTargetAvailable(origin, closing)) {
      if (origin.type === "config" || origin.type === "project-tasks" || origin.type === "scheduled") {
        return pageTarget(origin.type)
      }
      return origin
    }
    const fallback = pickSessionTabsTarget({
      tabs: ports.store.all(),
      drafts: ports.store.drafts(),
      directory,
    })
    if (fallback.type === "session" || fallback.type === "draft") return fallback
    const currentPages = pages()
    if (closing !== "config" && currentPages.config) return pageTarget("config")
    if (closing !== "project-tasks" && currentPages["project-tasks"]) return pageTarget("project-tasks")
    if (closing !== "scheduled" && currentPages.scheduled) return pageTarget("scheduled")
    return { type: "home" }
  }

  const observePageRoute = (route: SessionTabsRoute) => {
    const pageKind = route.session ? undefined : pageKindFromPathname(route.pathname)
    // Clear initial startup ephemeral home tab once the app leaves `/`.
    if (pageKind !== "home" && pages().home?.ephemeral) {
      setPageEntry("home", undefined)
    }

    if (pageKind) {
      if (closeHandoff?.type === "page" && closeHandoff.kind === pageKind) {
        console.debug(`[session-tabs] page observe ignored while closing kind=${pageKind}`)
        return
      }
      const href = route.href || route.pathname || (pageKind === "home" ? "/" : `/${pageKind}`)
      const prevKind = lastObservedTarget?.type
      if (pageKind === "config") {
        const resolved = resolveConfigReturnTarget(
          route.state as Readonly<Partial<ConfigReturnTarget>> | null | undefined,
          ports.store.all(),
          ports.store.drafts(),
        )
        const existingOrigin = prevKind === "config" ? pages().config?.origin : undefined
        const origin = resolved ?? existingOrigin
        const originTarget = origin ? configReturnToTarget(origin) : undefined
        if (originTarget && originTarget.type !== "config") {
          pageOrigins.config = originTarget
        } else if (prevKind !== "config" && lastObservedTarget) {
          pageOrigins.config = lastObservedTarget
        }
        setPageEntry("config", { kind: "config", href, directory: route.directory || undefined, origin })
        lastObservedTarget = { type: "config", href, state: origin }
        console.debug(`[session-tabs] page observed kind=config href=${href} origin=${origin?.href ?? "fallback"}`)
      } else if (pageKind === "home") {
        const ephemeral = !hasObservedRoute && !pages().home
        if (prevKind && prevKind !== "home" && lastObservedTarget) {
          pageOrigins.home = lastObservedTarget
        }
        setPageEntry("home", { kind: "home", href: "/", ephemeral })
        lastObservedTarget = { type: "home" }
        console.debug(`[session-tabs] page observed kind=home ephemeral=${String(ephemeral)}`)
      } else {
        if (prevKind !== pageKind && lastObservedTarget && lastObservedTarget.type !== pageKind) {
          pageOrigins[pageKind] = lastObservedTarget
        }
        setPageEntry(pageKind, { kind: pageKind, href, directory: route.directory || undefined })
        lastObservedTarget = { type: pageKind, href }
        console.debug(`[session-tabs] page observed kind=${pageKind} href=${href}`)
      }
      hasObservedRoute = true
      return
    }

    if (route.session && route.directory && route.id) {
      lastObservedTarget = { type: "session", directory: route.directory, id: route.id }
    } else if (route.session && route.directory && route.draftID) {
      lastObservedTarget = { type: "draft", directory: route.directory, id: route.draftID }
    } else {
      lastObservedTarget = undefined
    }
    hasObservedRoute = true
  }

  let pending: PendingClose | undefined
  let closeHandoff: CloseHandoff | undefined
  const [promotion, setPromotion] = createSignal<{ draft: SessionBarDraft; tab: SessionBarTab } | undefined>()
  const setCloseHandoff = (value: CloseHandoff | undefined) => {
    closeHandoff = value
    setPromotion(value?.type === "draft" && value.tab ? { draft: value.draft, tab: value.tab } : undefined)
  }
  let closeSequence = 0
  const lifecycleTombstones = new Map<string, LifecycleTombstone>()
  let lifecycleSequence = 0
  const workspaceEpochs = new Map<string, number>()
  const reconcileEpochs = new Map<string, number>()
  let reconcileSequence = 0
  let navigationIntent: NavigationIntent | undefined
  let navigationSequence = 0
  const [pendingNavigationTarget, setPendingNavigationTarget] = createSignal<SessionTabsTarget | undefined>(undefined)
  const setNavigationIntent = (value: NavigationIntent | undefined) => {
    navigationIntent = value
    setPendingNavigationTarget(value?.target)
  }

  const clearNavigation = (value: NavigationIntent, reason: string) => {
    if (navigationIntent?.token !== value.token) return
    setNavigationIntent(undefined)
    console.debug(
      `[session-tabs] navigation intent cleared token=${value.token} source=${value.source} target=${targetKey(value.target)} reason=${reason}`,
    )
  }

  const clearCloseNavigation = (token: number, reason: string) => {
    const intent = navigationIntent
    if (!intent || intent.closeToken !== token) return
    clearNavigation(intent, reason)
  }

  const beginNavigation = (
    target: SessionTabsTarget,
    source: NavigationIntent["source"],
    options?: { closeToken?: number },
  ) => {
    const previous = navigationIntent
    const nextKey = targetKey(target)
    const stale = previous ? new Set(previous.stale) : undefined
    if (previous) {
      const prevKey = targetKey(previous.target)
      if (prevKey !== nextKey) stale!.add(prevKey)
      stale!.delete(nextKey)
    }
    const value: NavigationIntent = {
      token: ++navigationSequence,
      source,
      target,
      origin: routeKey(ports.route()),
      closeToken: options?.closeToken,
      stale: stale && stale.size > 0 ? stale : undefined,
    }
    setNavigationIntent(value)
    if (previous) {
      console.debug(
        `[session-tabs] navigation intent superseded token=${previous.token} source=${previous.source} target=${targetKey(previous.target)} by=${value.token}`,
      )
    }
    console.debug(
      `[session-tabs] navigation intent started token=${value.token} source=${source} target=${targetKey(target)} origin=${value.origin}`,
    )
    return value
  }

  const ownsNavigation = (value: NavigationIntent) => navigationIntent?.token === value.token

  const invalidateTabNavigation = (tabs: SessionBarTab[], reason: string) => {
    const intent = navigationIntent
    if (!intent || !tabs.some((tab) => targetMatchesTab(intent.target, tab))) return
    clearNavigation(intent, reason)
  }

  const invalidateDraftNavigation = (draft: SessionBarDraft, reason: string) => {
    const intent = navigationIntent
    if (!intent || !targetMatchesDraft(intent.target, draft)) return
    clearNavigation(intent, reason)
  }

  const observeNavigation = (route: SessionTabsRoute) => {
    const intent = navigationIntent
    if (!intent) return
    if (targetMatchesRoute(intent.target, route)) {
      clearNavigation(intent, "route-committed")
      return
    }
    const key = routeKey(route)
    if (key === intent.origin) return
    if (intent.stale?.has(key)) {
      console.debug(`[session-tabs] ignore stale commit token=${intent.token} stale=${key}`)
      return
    }
    clearNavigation(intent, `route-diverged:${key}`)
  }

  const clearPending = (value = pending, options?: { committed?: boolean }) => {
    if (!value) return
    ports.cancelTimeout(value.timer)
    clearCloseNavigation(value.token, options?.committed ? "close-committed" : "close-cleared")
    if (closeHandoff?.token === value.token) {
      if (!options?.committed) restorePendingPage(closeHandoff)
      setCloseHandoff(undefined)
    }
    if (pending?.token === value.token) pending = undefined
  }

  const touchesTabs = (handoff: CloseHandoff, tabs: SessionBarTab[]) => {
    if (handoff.type === "tabs" && handoff.closing.some((c) => tabs.some((t) => sessionBarKey(t) === sessionBarKey(c))))
      return true
    const intent = navigationIntent
    return !!intent && intent.closeToken === handoff.token && tabs.some((t) => targetMatchesTab(intent.target, t))
  }

  const supersedePending = (reason: string, touches: (handoff: CloseHandoff) => boolean) => {
    const handoff = closeHandoff
    if (!handoff) return
    if (!touches(handoff)) {
      console.debug(`[session-tabs] close transaction kept token=${handoff.token} unrelated reason=${reason}`)
      return
    }
    const token = handoff.token
    if (pending?.token === token) clearPending(pending)
    else {
      clearCloseNavigation(token, `close-superseded:${reason}`)
      restorePendingPage(handoff)
      setCloseHandoff(undefined)
    }
    console.debug(`[session-tabs] close transaction superseded token=${token} reason=${reason}`)
  }

  const startPending = (input: CloseHandoffInput) => {
    clearPending()
    const token = ++closeSequence
    setCloseHandoff({ ...input, token } as CloseHandoff)
    const value: PendingClose = {
      token,
      timer: ports.scheduleTimeout(() => {
        if (closeHandoff?.token !== token) return
        console.debug(`[session-tabs] close transaction timeout token=${token}`)
        clearCloseNavigation(token, "close-timeout")
        restorePendingPage(closeHandoff)
        setCloseHandoff(undefined)
        pending = undefined
      }, ports.closeTimeoutMs ?? 10_000),
    }
    pending = value
    return value
  }

  const commitPending = (route: SessionTabsRoute) => {
    const handoff = closeHandoff
    if (!handoff || handoff.matches(route)) return
    const value = pending
    if (value?.token === handoff.token) clearPending(value, { committed: true })
    else {
      clearCloseNavigation(handoff.token, "close-committed")
      setCloseHandoff(undefined)
    }
    if (handoff.type === "tabs") {
      ports.store.closeAll(handoff.closing)
      ports.cool(handoff.closing)
    } else if (handoff.type === "draft") {
      if (handoff.tab) ports.store.moveDraftTabs(handoff.draft, handoff.tab)
      ports.store.closeDraft(handoff.draft.id)
      handoff.onCommit?.()
    }
    console.debug(`[session-tabs] close transaction committed token=${handoff.token} type=${handoff.type}`)
  }

  const navigate = async (target: SessionTabsTarget, transaction: PendingClose, options?: { replace?: boolean }) => {
    const intent = beginNavigation(target, "close", { closeToken: transaction.token })
    try {
      await ports.prepare(target)
      if (
        !ownsNavigation(intent) ||
        pending?.token !== transaction.token ||
        closeHandoff?.token !== transaction.token
      ) {
        console.debug(`[session-tabs] close transaction superseded token=${transaction.token}`)
        return false
      }
      ports.navigate(target, { replace: options?.replace, source: intent.source })
      console.debug(
        `[session-tabs] navigation intent navigated token=${intent.token} source=${intent.source} target=${targetKey(target)}`,
      )
      return true
    } catch (error) {
      clearPending(transaction)
      console.debug(`[session-tabs] close transaction aborted token=${transaction.token} error=${String(error)}`)
      return false
    }
  }

  const ensureOpen = (tab: SessionBarTab, visiting = new Set<string>()): boolean => {
    const key = sessionBarKey(tab)
    if (visiting.has(key)) {
      console.warn(`[session-tabs] ensure open blocked parent cycle key=${key}`)
      return false
    }
    visiting.add(key)
    const tombstone = lifecycleTombstones.get(key)
    if (tombstone) {
      const workspaceEpoch = workspaceEpochs.get(workspaceKey(canonical(tab.directory))) ?? 0
      if (!sameWorkspacePath(canonical(tombstone.directory), canonical(tab.directory))) {
        // Session IDs are global: a tombstone from another directory means the session was transferred.
        lifecycleTombstones.delete(key)
        console.debug(
          `[session-tabs] ensure open cleared moved-session tombstone key=${key} ownerToken=${tombstone.token} reason=${tombstone.reason} from=${tombstone.directory} to=${tab.directory}`,
        )
      } else if (tombstone.reason === "workspace-removed" && (tombstone.workspaceEpoch ?? 0) < workspaceEpoch) {
        lifecycleTombstones.delete(key)
        console.debug(
          `[session-tabs] ensure open cleared stale workspace tombstone key=${key} ownerToken=${tombstone.token} tombstoneEpoch=${tombstone.workspaceEpoch ?? 0} workspaceEpoch=${workspaceEpoch}`,
        )
      } else {
        console.debug(
          `[session-tabs] ensure open blocked key=${key} ownerToken=${tombstone.token} reason=${tombstone.reason}`,
        )
        return false
      }
    }
    if (typeof tab.parentID === "string" && tab.parentID !== tab.id) {
      if (!ensureOpen({ directory: tab.directory, id: tab.parentID }, visiting)) return false
    }
    ports.store.open(tab)
    return true
  }

  const coordinator: SessionTabsCoordinator = {
    observeRoute(route, meta) {
      commitPending(route)
      observeNavigation(route)
      observePageRoute(route)
      if (!route.session || !route.directory) return
      if (!route.id) return
      if (!meta?.hidden) {
        ensureOpen({ directory: route.directory, id: route.id, title: meta?.title, parentID: meta?.parentID })
      }
      ports.markViewed(route.id)
      ports.remember(route.directory, route.id, meta?.root)
    },
    ensureOpen,
    createDraft(directory, source) {
      const draft = { id: `draft_${crypto.randomUUID()}`, directory }
      console.debug(`[session-tabs] explicit draft created id=${draft.id} directory=${directory} source=${source}`)
      ports.store.openDraft(draft)
      return draft
    },
    pages,
    pageTab(kind) {
      return pages()[kind]
    },
    openPage(kind) {
      supersedePending(`open-page:${kind}`, (handoff) => handoff.type === "page" && handoff.kind === kind)
      return coordinator.activate(pageTarget(kind))
    },
    async requestClosePage(kind) {
      const route = ports.route()
      const active = !route.session && pageKindFromPathname(route.pathname) === kind
      const entry = pages()[kind] ?? {
        kind,
        href: route.href || route.pathname || (kind === "home" ? "/" : `/${kind}`),
        directory: route.directory || undefined,
      }
      console.debug(
        `[session-tabs] page close requested kind=${kind} active=${String(active)} pathname=${route.pathname ?? "none"}`,
      )
      if (!active) {
        invalidatePageNavigation(kind, `target-page-closed:${kind}`)
        setPageEntry(kind, undefined)
        return true
      }
      const target = resolvePageReturnTarget(kind, entry.directory)
      if (kind === "home" && target.type === "home") {
        console.debug("[session-tabs] page close skipped kind=home reason=no-return-target")
        return false
      }
      const transaction = startPending({
        type: "page",
        kind,
        previous: entry,
        matches: (value) => !value.session && pageKindFromPathname(value.pathname) === kind,
      })
      setPageEntry(kind, undefined)
      console.debug(
        `[session-tabs] page close transaction started token=${transaction.token} kind=${kind} target=${targetKey(target)}`,
      )
      const ok = await navigate(target, transaction, { replace: true })
      if (!ok && kind === "config" && target.type !== "home") {
        const fallbackTx = startPending({
          type: "page",
          kind,
          previous: entry,
          matches: (value) => !value.session && pageKindFromPathname(value.pathname) === kind,
        })
        setPageEntry(kind, undefined)
        return navigate({ type: "home" }, fallbackTx, { replace: true })
      }
      return ok
    },
    async activate(target, options) {
      if (target.type === "home" || target.type === "project-tasks" || target.type === "scheduled" || target.type === "config") {
        supersedePending(`activate-page:${target.type}`, (handoff) => handoff.type === "page" && handoff.kind === target.type)
      }
      if (targetMatchesRoute(target, ports.route())) {
        const current = navigationIntent
        if (current) clearNavigation(current, "activate-route-already-active")
        if (target.type === "session") ensureOpen({ directory: target.directory, id: target.id })
        console.debug(`[session-tabs] activate skipped route already active target=${targetKey(target)}`)
        return "navigated"
      }
      const intent = beginNavigation(target, "activate")
      try {
        const paint = !targetMatchesRoute(target, ports.route()) ? ports.yieldPaint?.(target) : undefined
        if (paint) {
          await Promise.all([ports.prepare(target), paint])
        } else {
          await ports.prepare(target)
        }
        if (!ownsNavigation(intent)) {
          console.debug(`[session-tabs] activation superseded token=${intent.token} target=${targetKey(target)}`)
          return "superseded"
        }
        ports.navigate(target, { ...options, source: intent.source })
        const opened =
          target.type === "session" ? ensureOpen({ directory: target.directory, id: target.id }) : undefined
        console.debug(
          `[session-tabs] navigation intent navigated token=${intent.token} source=${intent.source} target=${targetKey(target)} tab=${opened === undefined ? "n/a" : opened ? "open" : "blocked"}`,
        )
        if (targetMatchesRoute(target, ports.route())) {
          clearNavigation(intent, "route-already-active")
        }
        return "navigated"
      } catch (error) {
        clearNavigation(intent, "activation-failed")
        console.debug(`[session-tabs] activation failed target=${target.type} error=${String(error)}`)
        return "failed"
      }
    },
    pendingTarget() {
      return pendingNavigationTarget()
    },
    promotion,
    cancelNavigation(reason) {
      const intent = navigationIntent
      if (!intent) {
        console.debug(`[session-tabs] navigation intent cancel skipped reason=${reason} pending=false`)
        return
      }
      clearNavigation(intent, reason)
    },
    updateMeta(directory, id, info) {
      const key = sessionBarKey({ directory, id })
      if (!ports.store.all().some((tab) => sessionBarKey(tab) === key)) {
        console.debug(`[session-tabs] metadata update skipped missing key=${key}`)
        return
      }
      const targetDirectory = ports.store.setInfo(directory, id, info)
      if (!targetDirectory) return
      if (typeof info.parentID !== "string" || info.parentID === id) return
      ensureOpen({ directory: targetDirectory, id: info.parentID })
    },
    async requestClose(tab) {
      const plan = planSessionTabClose({
        tabs: ports.store.all(),
        tab,
        route: ports.route(),
        parentID: ports.parentID,
      })
      if (!plan) return false
      if (!plan.active) {
        invalidateTabNavigation(plan.closing, "target-closed")
        ports.store.closeAll(plan.closing)
        ports.cool(plan.closing)
        return true
      }
      const target = plan.target
      if (!target) return false
      const closingKeys = new Set(plan.closing.map(sessionBarKey))
      const transaction = startPending({
        type: "tabs",
        closing: plan.closing,
        matches: (route) =>
          route.session &&
          !!route.id &&
          plan.closing.some((item) => routeMatches(route, item)) &&
          closingKeys.has(sessionBarKey({ directory: route.directory, id: route.id })),
      })
      console.debug(
        `[session-tabs] close transaction started token=${transaction.token} closing=${plan.closing.map((item) => item.id).join(",")} target=${target.type}`,
      )
      return navigate(target, transaction)
    },
    async requestCloseDescendants(tab) {
      const all = ports.store.all()
      const closing = collectSessionTabSubtree(
        all,
        sessionBarKey,
        (item) => {
          const parentID = ports.parentID(item)
          if (!parentID) return
          return sessionBarKey({ directory: item.directory, id: parentID })
        },
        sessionBarKey(tab),
      ).slice(1)
      if (closing.length === 0) return false
      const route = ports.route()
      const active = closing.some((item) => routeMatches(route, item))
      if (!active) {
        invalidateTabNavigation(closing, "target-descendant-closed")
        ports.store.closeAll(closing)
        ports.cool(closing)
        return true
      }
      const target: SessionTabsTarget = { type: "session", directory: tab.directory, id: tab.id }
      const transaction = startPending({
        type: "tabs",
        closing,
        matches: (value) => closing.some((item) => routeMatches(value, item)),
      })
      return navigate(target, transaction)
    },
    async requestCloseDraft(draft) {
      const route = ports.route()
      const active = route.session && !route.id && route.draftID === draft.id
      console.debug(
        `[session-tabs] draft close requested id=${draft.id} directory=${draft.directory} active=${active} routeDirectory=${route.directory || "none"} routeID=${route.id ?? "none"}`,
      )
      if (!active) {
        invalidateDraftNavigation(draft, "target-draft-closed")
        ports.store.closeDraft(draft.id)
        return true
      }
      const last = ports.store.all().at(-1)
      const otherDraft = ports.store.drafts().find((item) => item.id !== draft.id)
      const target: SessionTabsTarget = last
        ? { type: "session", directory: last.directory, id: last.id }
        : otherDraft
          ? { type: "draft", directory: otherDraft.directory, id: otherDraft.id }
          : { type: "home" }
      const transaction = startPending({
        type: "draft",
        draft,
        matches: (value) => value.session && !value.id && value.draftID === draft.id,
      })
      console.debug(`[session-tabs] draft close transaction started token=${transaction.token} target=${target.type}`)
      return navigate(target, transaction)
    },
    promoteDraft(tab, draft, onCommit) {
      const route = ports.route()
      const active = route.session && !route.id && route.draftID === draft.id
      if (active) {
        supersedePending("draft-promoted", (handoff) => handoff.type === "draft" && handoff.draft.id === draft.id)
        invalidateDraftNavigation(draft, "target-draft-promoted")
        const transaction = startPending({
          type: "draft",
          draft,
          tab,
          onCommit,
          matches: (value) => value.session && !value.id && value.draftID === draft.id,
        })
        console.debug(
          `[session-tabs] draft promotion transaction started token=${transaction.token} draftID=${draft.id} directory=${draft.directory} sessionID=${tab.id}`,
        )
      } else {
        invalidateDraftNavigation(draft, "background-draft-promoted")
        ports.store.moveDraftTabs(draft, tab)
        ports.store.closeDraft(draft.id)
      }
      ensureOpen(tab)
    },
    restore(tab) {
      const key = sessionBarKey(tab)
      const owner = lifecycleTombstones.get(key)
      lifecycleTombstones.delete(key)
      console.debug(
        `[session-tabs] lifecycle restored key=${key} previousToken=${owner?.token ?? "none"} previousReason=${owner?.reason ?? "none"}`,
      )
    },
    restoreDirectory(directory) {
      const key = workspaceKey(canonical(directory))
      const epoch = (workspaceEpochs.get(key) ?? 0) + 1
      workspaceEpochs.set(key, epoch)
      let cleared = 0
      for (const [tabKey, owner] of lifecycleTombstones) {
        if (owner.reason !== "workspace-removed") continue
        if (!sameWorkspacePath(owner.directory, directory)) continue
        lifecycleTombstones.delete(tabKey)
        cleared += 1
      }
      console.debug(
        `[session-tabs] lifecycle directory restored directory=${directory} key=${key} epoch=${epoch} cleared=${cleared}`,
      )
    },
    beginReconcile(directory) {
      const key = workspaceKey(canonical(directory))
      const epoch = ++reconcileSequence
      reconcileEpochs.set(key, epoch)
      console.debug(`[session-tabs] reconcile reserved directory=${directory} key=${key} epoch=${epoch}`)
      return epoch
    },
    async reconcileDirectory(input) {
      const key = workspaceKey(canonical(input.directory))
      const current = reconcileEpochs.get(key) ?? 0
      if (input.epoch !== current) {
        console.debug(
          `[session-tabs] reconcile ignored stale directory=${input.directory} key=${key} epoch=${input.epoch} current=${current}`,
        )
        return false
      }
      console.debug(
        `[session-tabs] reconcile started directory=${input.directory} key=${key} epoch=${input.epoch} entries=${input.entries.length}`,
      )
      for (const entry of input.entries) {
        if ((reconcileEpochs.get(key) ?? 0) !== input.epoch) {
          console.debug(
            `[session-tabs] reconcile superseded directory=${input.directory} key=${key} epoch=${input.epoch}`,
          )
          return false
        }
        if (!directoryEqual(entry.tab.directory, input.directory)) continue
        if (entry.state === "unknown") {
          console.debug(
            `[session-tabs] reconcile retained unknown key=${sessionBarKey(entry.tab)} epoch=${input.epoch}`,
          )
          continue
        }
        if (entry.state === "present") {
          coordinator.updateMeta(entry.tab.directory, entry.tab.id, {
            title: entry.tab.title,
            parentID: entry.tab.parentID ?? null,
          })
          continue
        }
        await coordinator.remove(entry.tab, entry.state)
      }
      console.debug(`[session-tabs] reconcile committed directory=${input.directory} key=${key} epoch=${input.epoch}`)
      return true
    },
    async remove(tab, reason, options) {
      const key = sessionBarKey(tab)
      const open = ports.store.all().find((item) => sessionBarKey(item) === key)
      if (open && !sameWorkspacePath(canonical(open.directory), canonical(tab.directory))) {
        // A transfer publishes session.deleted in the source directory after the tab already moved.
        console.debug(
          `[session-tabs] lifecycle remove ignored moved session key=${key} reason=${reason} event-directory=${tab.directory} tab-directory=${open.directory}`,
        )
        return
      }
      const existing = lifecycleTombstones.get(key)
      if (existing) {
        if (lifecycleReasonRank[reason] > lifecycleReasonRank[existing.reason]) {
          lifecycleTombstones.set(key, {
            ...existing,
            reason,
            directory: tab.directory,
            workspaceEpoch: undefined,
          })
          console.debug(
            `[session-tabs] lifecycle remove upgraded key=${key} token=${existing.token} from=${existing.reason} to=${reason}`,
          )
          return
        }
        console.debug(
          `[session-tabs] lifecycle remove duplicate key=${key} incomingReason=${reason} ownerToken=${existing.token} ownerReason=${existing.reason}`,
        )
        return
      }
      const owner: LifecycleTombstone = { token: ++lifecycleSequence, reason, directory: tab.directory }
      lifecycleTombstones.set(key, owner)
      console.debug(`[session-tabs] lifecycle remove owner key=${key} token=${owner.token} reason=${reason}`)
      supersedePending(`lifecycle-${reason}`, (handoff) => touchesTabs(handoff, [tab]))
      invalidateTabNavigation([tab], `target-${reason}`)
      const route = ports.route()
      const plan = planSessionTabClose({
        tabs: ports.store.all(),
        tab,
        route,
        parentID: ports.parentID,
      })
      if (plan) invalidateTabNavigation(plan.closing, `target-${reason}`)
      if (!plan) {
        if (options?.navigate === false || !routeMatches(route, tab)) return
        const fallback = ports.store.all().at(-1)
        const target: SessionTabsTarget = fallback
          ? { type: "session", directory: fallback.directory, id: fallback.id }
          : { type: "home" }
        const intent = beginNavigation(target, "lifecycle")
        try {
          await ports.prepare(target)
          if (!ownsNavigation(intent) || lifecycleTombstones.get(key)?.token !== owner.token) {
            console.debug(
              `[session-tabs] lifecycle navigation superseded token=${intent.token} ownerToken=${owner.token} reason=${reason} id=${tab.id}`,
            )
            return
          }
          ports.navigate(target, { source: intent.source })
          console.debug(
            `[session-tabs] navigation intent navigated token=${intent.token} source=${intent.source} target=${targetKey(target)}`,
          )
        } catch (error) {
          clearNavigation(intent, "lifecycle-failed")
          console.debug(`[session-tabs] lifecycle missing-tab navigation failed id=${tab.id} error=${String(error)}`)
        }
        return
      }
      ports.store.closeAll(plan.closing)
      ports.cool(plan.closing)
      console.debug(`[session-tabs] lifecycle remove reason=${reason} id=${tab.id} active=${plan.active}`)
      if (options?.navigate === false || !plan.active || !plan.target) return
      const intent = beginNavigation(plan.target, "lifecycle")
      try {
        await ports.prepare(plan.target)
        if (!ownsNavigation(intent) || lifecycleTombstones.get(key)?.token !== owner.token) {
          console.debug(
            `[session-tabs] lifecycle navigation superseded token=${intent.token} ownerToken=${owner.token} reason=${reason} id=${tab.id}`,
          )
          return
        }
        ports.navigate(plan.target, { source: intent.source })
        console.debug(
          `[session-tabs] navigation intent navigated token=${intent.token} source=${intent.source} target=${targetKey(plan.target)}`,
        )
      } catch (error) {
        clearNavigation(intent, "lifecycle-failed")
        console.debug(`[session-tabs] lifecycle navigation failed reason=${reason} id=${tab.id} error=${String(error)}`)
      }
    },
    async removeDirectory(directory, options) {
      const closing = ports.store.all().filter((tab) => directoryEqual(tab.directory, directory))
      const gone = ports.store.drafts().filter((item) => directoryEqual(item.directory, directory))
      supersedePending("directory-removed", (handoff) =>
        handoff.type === "tabs"
          ? touchesTabs(handoff, closing)
          : handoff.type === "draft"
            ? gone.some((draft) => draft.id === handoff.draft.id)
            : false,
      )
      invalidateTabNavigation(closing, "target-directory-removed")
      for (const draft of gone) {
        invalidateDraftNavigation(draft, "target-directory-removed")
        ports.store.closeDraft(draft.id)
      }
      for (const tab of closing) {
        const key = sessionBarKey(tab)
        if (lifecycleTombstones.has(key)) continue
        const owner: LifecycleTombstone = {
          token: ++lifecycleSequence,
          reason: "workspace-removed",
          directory: tab.directory,
          workspaceEpoch: workspaceEpochs.get(workspaceKey(canonical(tab.directory))) ?? 0,
        }
        lifecycleTombstones.set(key, owner)
        console.debug(`[session-tabs] lifecycle remove owner key=${key} token=${owner.token} reason=${owner.reason}`)
      }
      if (closing.length === 0) return
      const route = ports.route()
      const active =
        closing.some((tab) => routeMatches(route, tab)) || (route.session && directoryEqual(route.directory, directory))
      ports.store.closeAll(closing)
      ports.cool(closing)
      console.debug(
        `[session-tabs] lifecycle remove directory=${directory} tabs=${closing.map((tab) => tab.id).join(",")} active=${active}`,
      )
      if (!active || options?.navigate === false) return
      const fallback = ports.store.all().at(-1)
      const target: SessionTabsTarget = fallback
        ? { type: "session", directory: fallback.directory, id: fallback.id }
        : { type: "home" }
      const intent = beginNavigation(target, "directory")
      try {
        await ports.prepare(target)
        if (!ownsNavigation(intent)) {
          console.debug(`[session-tabs] directory navigation superseded token=${intent.token} directory=${directory}`)
          return
        }
        ports.navigate(target, { source: intent.source })
        console.debug(
          `[session-tabs] navigation intent navigated token=${intent.token} source=${intent.source} target=${targetKey(target)}`,
        )
      } catch (error) {
        clearNavigation(intent, "directory-failed")
        console.debug(`[session-tabs] directory navigation failed directory=${directory} error=${String(error)}`)
      }
    },
    dispose() {
      if (pending) ports.cancelTimeout(pending.timer)
      console.debug(
        `[session-tabs] dispose handoff=${closeHandoff?.token ?? "none"} intent=${navigationIntent?.token ?? "none"}`,
      )
      pending = undefined
      setCloseHandoff(undefined)
      setNavigationIntent(undefined)
      setPages({})
      hasObservedRoute = false
      lastObservedTarget = undefined
      delete pageOrigins.home
      delete pageOrigins["project-tasks"]
      delete pageOrigins.scheduled
      delete pageOrigins.config
      lifecycleTombstones.clear()
      workspaceEpochs.clear()
      reconcileEpochs.clear()
    },
  }
  return coordinator
}

const SessionTabsContext = createContext<SessionTabsCoordinator>()

export function SessionTabsProvider(props: ParentProps<{ value: SessionTabsCoordinator }>) {
  return <SessionTabsContext.Provider value={props.value}>{props.children}</SessionTabsContext.Provider>
}

export function useSessionTabs() {
  const value = useContext(SessionTabsContext)
  if (!value) throw new Error("useSessionTabs must be used within SessionTabsProvider")
  return value
}
