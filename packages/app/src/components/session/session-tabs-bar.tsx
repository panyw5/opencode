import { For, Show, createEffect, createMemo, on, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import type { PermissionRequest, Session } from "@opencode-ai/sdk/v2/client"
import { useLocation, useParams } from "@solidjs/router"
import {
  DragDropProvider,
  DragDropSensors,
  DragOverlay,
  SortableProvider,
  closestCenter,
  createSortable,
} from "@thisbeyond/solid-dnd"
import type { DragEvent } from "@thisbeyond/solid-dnd"
import { Button } from "@opencode-ai/ui/button"
import { ContextMenu } from "@opencode-ai/ui/context-menu"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Popover } from "@opencode-ai/ui/popover"
import { TextField } from "@opencode-ai/ui/text-field"
import { showToast } from "@opencode-ai/ui/toast"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { getFilename } from "@opencode-ai/core/util/path"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"

import {
  cycleSessionBarIndex,
  sessionBarKey,
  useLayout,
  visibleSessionBarDrafts,
  type SessionBarDraft,
  type SessionBarTab,
} from "@/context/layout"
import { useGlobalSync } from "@/context/global-sync"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useNotification } from "@/context/notification"
import { usePermission } from "@/context/permission"
import { useGlobalSDK } from "@/context/global-sdk"
import { useSettings } from "@/context/settings"
import {
  isProjectTasksRoute,
  isScheduledRoute,
  useSessionTabs,
  type PageTabKind,
} from "@/context/session-tabs"
import { useServer } from "@/context/server"
import { sessionTabOnServer } from "@/context/session-tab-owner"
import { displaySessionTitle, firstUserMessageText } from "@/utils/session-display-title"
import { pendingSessionSubmissions } from "@/components/prompt-input/pending-session"
import { ChannelIcon } from "@/components/session-channel-picker"
import { isConfigRoute } from "@/pages/config-navigation"
import { closeFocusedBrowserTab } from "@/browser/close-tab"
import { dict as enDict } from "@/i18n/en"
import { decode64 } from "@/utils/base64"
import { ConstrainDragYAxis, getDraggableId } from "@/utils/solid-dnd"
import { domainFromDirectory, extraAgentByDirectory, mainDomain } from "@/pages/layout/extra-agents"
import { projectOwner, sameWorkspacePath, workspaceKey } from "@/pages/layout/helpers"
import { working } from "@opencode-ai/ui/session-activity"
import { sessionPermissionRequest } from "@/pages/session/composer/session-request-tree"
import {
  collectSessionTabSubtree,
  groupSessionTabs,
  reorderSessionTabGroups,
  type SessionTabGroup,
} from "./session-tab-groups"
import { pickWarmDirectories, shouldFetchTabMeta } from "./session-tab-warm"
import { useNewSessionWithReference } from "./use-new-session-with-reference"
import { SessionShareDialog } from "./session-share-dialog"
import { SessionInfoCard, cleanSessionTitle } from "./session-info-card"

const SESSION_TAB_PERMISSION_EXIT_MS = 160

const apiErrorStatus = (error: unknown) => {
  const value = error as { status?: unknown; cause?: { status?: unknown }; response?: { status?: unknown } }
  return value?.status ?? value?.cause?.status ?? value?.response?.status
}

/**
 * Global session tabs bar. One tab per open session, across projects.
 * The ordered tab list is persisted in the Layout context (`sessionBar`);
 * the active tab is derived from the current route.
 */
export function SessionTabsBar() {
  const layout = useLayout()
  const dialog = useDialog()
  const settings = useSettings()
  const globalSync = useGlobalSync()
  const globalSDK = useGlobalSDK()
  const language = useLanguage()
  const command = useCommand()
  const sessionTabs = useSessionTabs()
  const params = useParams()
  const location = useLocation()
  type DictKey = keyof typeof enDict
  const kw = (...keys: DictKey[]) => (language.locale() === "en" ? undefined : keys.map((k) => enDict[k]).join(" "))

  const [state, setState] = createStore({
    activeDraggable: undefined as string | undefined,
    activeDraggableWidth: undefined as number | undefined,
    restoredChannels: {} as Record<string, string | undefined>,
  })
  let tabsViewport: HTMLDivElement | undefined
  const metadataLoads = new Set<string>()

  const tabs = createMemo(() => layout.sessionBar.all())
  const drafts = createMemo(() => layout.sessionBar.drafts())
  const tabAdvisor = (tab: SessionBarTab) => {
    const session = globalSync.session.info.get(tab.directory, tab.id)
    return session ? session.channel?.advisor : state.restoredChannels[tab.id]
  }
  const parentIDs = createMemo(() => {
    const result = new Map<string, string>()
    const directories = new Map<string, string>()
    for (const tab of tabs()) {
      directories.set(workspaceKey(tab.directory), tab.directory)
      if (typeof tab.parentID === "string") result.set(sessionBarKey(tab), tab.parentID)
    }

    for (const directory of directories.values()) {
      const [child] = globalSync.child(directory, { bootstrap: false })
      for (const session of child.session ?? []) {
        if (!session.parentID) continue
        result.set(sessionBarKey({ directory, id: session.id }), session.parentID)
      }
    }
    return result
  })
  const groups = createMemo(() =>
    groupSessionTabs(tabs(), sessionBarKey, (tab) => {
      const parentID = parentIDs().get(sessionBarKey(tab))
      if (!parentID) return undefined
      return sessionBarKey({ directory: tab.directory, id: parentID })
    }),
  )
  const groupsByKey = createMemo(() => new Map(groups().map((group) => [sessionBarKey(group.tab), group] as const)))
  const orderedTabs = createMemo(() =>
    groups().flatMap((group) => [group.tab, ...group.children.map((item) => item.tab)]),
  )
  const routeDir = createMemo(() => {
    const slug = params.dir
    if (!slug) return ""
    return decode64(slug) ?? ""
  })
  const onSessionRoute = createMemo(() => /\/session(?:\/|$)/.test(location.pathname))
  const onConfigRoute = createMemo(() => isConfigRoute(location.pathname))
  const onHomeRoute = createMemo(() => location.pathname === "/")
  const onProjectTasksRoute = createMemo(() => isProjectTasksRoute(location.pathname))
  const onScheduledRoute = createMemo(() => isScheduledRoute(location.pathname))
  const openPageTab = (kind: PageTabKind) => void sessionTabs.openPage(kind)
  const closePageTab = (kind: PageTabKind) => {
    if (kind === "config" && onConfigRoute()) dialog.closeOwnerBound()
    void sessionTabs.requestClosePage(kind)
  }
  // While a draft promotes into a real session the router transition keeps
  // params.id stale, so both the draft tab and the "no active tab" state would
  // flash for the whole transition. The handoff envelope marks the promotion;
  // hide the consumed draft entry and let its target session tab render active.
  // Must stay above activeTab, which reads it during setup.
  const promoting = createMemo(() => {
    if (!onSessionRoute()) return undefined
    if (params.id) return undefined
    const value = sessionTabs.promotion()
    return value && value.draft.id === params.draftID ? value : undefined
  })
  const pendingTarget = createMemo(() => sessionTabs.pendingTarget())
  type ActiveItem =
    | { kind: "home" }
    | { kind: "config" }
    | { kind: "project-tasks" }
    | { kind: "scheduled" }
    | { kind: "session"; tab: SessionBarTab }
    | { kind: "draft"; draft: SessionBarDraft }
  // Pending navigation takes precedence over the committed route.
  const active = createMemo<ActiveItem | undefined>(() => {
    const pending = pendingTarget()
    if (pending) {
      if (pending.type === "session") {
        const key = sessionBarKey(pending)
        const tab = tabs().find((item) => sessionBarKey(item) === key)
        return tab ? { kind: "session", tab } : undefined
      }
      if (pending.type === "draft") {
        const draft = drafts().find((d) => d.id === pending.id && sameWorkspacePath(d.directory, pending.directory))
        return draft ? { kind: "draft", draft } : undefined
      }
      if (pending.type === "project-tasks") return { kind: "project-tasks" }
      if (pending.type === "scheduled") return { kind: "scheduled" }
      if (pending.type === "config") return { kind: "config" }
      return { kind: "home" }
    }
    if (onHomeRoute()) return { kind: "home" }
    if (onConfigRoute()) return { kind: "config" }
    if (onProjectTasksRoute()) return { kind: "project-tasks" }
    if (onScheduledRoute()) return { kind: "scheduled" }
    const id = params.id
    const directory = routeDir()
    if (id && directory) {
      const key = sessionBarKey({ directory, id })
      const tab = tabs().find((item) => sessionBarKey(item) === key)
      return tab ? { kind: "session", tab } : undefined
    }
    const promoted = promoting()
    if (promoted) {
      const key = sessionBarKey(promoted.tab)
      const tab = tabs().find((t) => sessionBarKey(t) === key)
      return tab ? { kind: "session", tab } : undefined
    }
    if (!onSessionRoute() || id || !params.draftID) return undefined
    const draft = drafts().find((d) => d.id === params.draftID && sameWorkspacePath(d.directory, directory))
    return draft ? { kind: "draft", draft } : undefined
  })
  const isConfigActive = () => active()?.kind === "config"
  const isHomeActive = () => active()?.kind === "home"
  const isProjectTasksActive = () => active()?.kind === "project-tasks"
  const isScheduledActive = () => active()?.kind === "scheduled"
  const activeTab = createMemo(() => {
    const value = active()
    return value?.kind === "session" ? value.tab : undefined
  })
  const activeSession = createMemo(() => {
    const tab = activeTab()
    if (!tab) return undefined
    const [child] = globalSync.child(tab.directory, { bootstrap: false })
    return child.session.find((session) => session.id === tab.id)
  })
  const currentSessionTitle = createMemo(() => {
    const tab = activeTab()
    const title = displaySessionTitle(activeSession()?.title ?? tab?.title, () => {
      if (!tab) return undefined
      const [child] = globalSync.child(tab.directory, { bootstrap: false })
      return firstUserMessageText(child.message?.[tab.id], child.part ?? {})
    })
    return cleanTitle(title ?? language.t("session.tab.session"))
  })
  const projectName = (directory: string) => {
    const owner = projectOwner(directory, layout.projects.list())
    return owner?.project.name || getFilename(owner?.project.worktree ?? directory) || directory
  }
  const activeDraft = createMemo(() => {
    const value = active()
    return value?.kind === "draft" ? value.draft : undefined
  })
  const visibleDrafts = createMemo(() => {
    const pending = promoting()
    return visibleSessionBarDrafts(drafts(), pending?.draft.id)
  })
  const configTab = () => sessionTabs.pageTab("config")
  const projectTasksTab = () => sessionTabs.pageTab("project-tasks")
  const scheduledTab = () => sessionTabs.pageTab("scheduled")
  const homeTab = () => sessionTabs.pageTab("home")
  const showProjectTasksTab = createMemo(() => Boolean(projectTasksTab()) && settings.general.sessionTabsBar())
  const showScheduledTab = createMemo(() => Boolean(scheduledTab()) && settings.general.sessionTabsBar())
  const shown = createMemo(() => {
    if (configTab()) return true
    if (!settings.general.sessionTabsBar()) return false
    return (
      tabs().length > 0 ||
      visibleDrafts().length > 0 ||
      Boolean(projectTasksTab()) ||
      Boolean(scheduledTab())
    )
  })
  const showHomeTab = createMemo(() => Boolean(homeTab()) && settings.general.sessionTabsBar() && shown())

  const activeTabKey = createMemo(() => {
    const tab = activeTab()
    return tab ? sessionBarKey(tab) : undefined
  })
  const isActive = (tab: SessionBarTab) => activeTabKey() === sessionBarKey(tab)
  const isDraftActive = (draft: SessionBarDraft) => activeDraft()?.id === draft.id

  // Only the directory behind the active route warms its full session list on
  // cold start. Background-tab directories stay cold: their titles come from
  // the persisted tab state, and the first switch builds the backend instance.
  createEffect(() => {
    for (const directory of pickWarmDirectories(tabs(), routeDir())) {
      const [child] = globalSync.child(directory, { bootstrap: false })
      if (child.sessions === "ready" || child.sessions === "loading") continue
      void globalSync.project.loadSessions(directory, { silent: true })
    }
  })

  const server = useServer()
  /** Main-domain server whose sessions this window can currently verify. */
  const activeMainServer = () => (server.domain === mainDomain ? server.key : server.lastNonExtraAgent)
  /** Only a tab with a known owner may be evicted on 404. */
  const knownOwner = (tab: SessionBarTab) => !!extraAgentByDirectory(tab.directory) || !!layout.sessionBar.owner(tab)
  // `${marker}\n${workspaceKey}\n${tabKey}`: probe each tab at most once per runtime marker.
  const probed = new Set<string>()
  const probeKey = (marker: string, tab: SessionBarTab) =>
    `${marker}\n${workspaceKey(tab.directory)}\n${sessionBarKey(tab)}`
  const reconciliationInFlight = new Map<string, { marker: string; epoch: number }>()
  const reconcilePersistedTabs = async (directory: string, marker: string, all: SessionBarTab[]) => {
    const key = workspaceKey(directory)
    const snapshot = all.filter((tab) => !probed.has(probeKey(marker, tab)))
    if (snapshot.length === 0) return
    for (const tab of snapshot) probed.add(probeKey(marker, tab))
    const unmark = (reason: string) => {
      for (const tab of snapshot) probed.delete(probeKey(marker, tab))
      console.debug(
        `[session-tabs] persisted reconcile unmark directory=${directory} reason=${reason} tabs=${snapshot.length}`,
      )
    }

    const epoch = sessionTabs.beginReconcile(directory)
    reconciliationInFlight.set(key, { marker, epoch })
    console.debug(
      `[session-tabs] persisted reconcile requested directory=${directory} marker=${marker} epoch=${epoch} fresh=${snapshot.length}/${all.length}`,
    )
    try {
      const runtime = globalSDK.forDomain(domainFromDirectory(directory))
      const client = runtime.createClient({ directory, throwOnError: false })
      console.debug(`[session-tabs] persisted reconcile client ready directory=${directory} epoch=${epoch}`)
      const entries = await Promise.all(
        snapshot.map(async (tab) => {
          // A client-minted session whose create request is still in flight
          // legitimately 404s; probing it as "deleted" would evict the tab.
          if (pendingSessionSubmissions.creating(runtime.url, tab.directory, tab.id)) {
            console.debug(
              `[session-tabs] persisted reconcile probe directory=${tab.directory} id=${tab.id} epoch=${epoch} status=pending-create`,
            )
            return { tab, state: "unknown" as const }
          }
          try {
            const overview = globalSync.session.overview.current(tab.directory, tab.id)
            const result = overview
              ? { data: (await overview).session, response: undefined }
              : await client.session.get({ sessionID: tab.id })
            const value = result.data
            if (!value) {
              const status = result.response?.status
              console.debug(
                `[session-tabs] persisted reconcile probe directory=${tab.directory} id=${tab.id} epoch=${epoch} status=${String(status ?? "unknown")}`,
              )
              return { tab, state: status === 404 && knownOwner(tab) ? ("deleted" as const) : ("unknown" as const) }
            }
            return {
              tab: {
                directory: tab.directory,
                id: value.id,
                title: value.title,
                parentID: value.parentID,
              },
              state: value.time.archived ? ("archived" as const) : ("present" as const),
              advisor: value.channel?.advisor,
            }
          } catch (error) {
            const status = apiErrorStatus(error)
            console.debug(
              `[session-tabs] persisted reconcile probe directory=${tab.directory} id=${tab.id} epoch=${epoch} status=${String(status ?? "unknown")}`,
            )
            return { tab, state: status === 404 && knownOwner(tab) ? ("deleted" as const) : ("unknown" as const) }
          }
        }),
      )
      console.debug(
        `[session-tabs] persisted reconcile probes complete directory=${directory} epoch=${epoch} states=${entries.map((entry) => entry.state).join(",")}`,
      )
      const committed = await sessionTabs.reconcileDirectory({ directory, epoch, entries })
      const owner = activeMainServer()
      if (committed && owner && !extraAgentByDirectory(directory)) {
        layout.sessionBar.claim(
          entries.filter((entry) => entry.state === "present").map((entry) => entry.tab.id),
          owner,
        )
      }
      if (committed) {
        for (const entry of entries) {
          if (entry.state === "present") setState("restoredChannels", entry.tab.id, entry.advisor)
          // Release unknown entries (e.g. provisional creates or transient 5xx) so they can be re-probed later.
          if (entry.state === "unknown") probed.delete(probeKey(marker, entry.tab))
        }
      } else {
        unmark("superseded")
      }
    } catch (error) {
      unmark("failed")
      console.debug(
        `[session-tabs] persisted reconcile failed directory=${directory} epoch=${epoch} error=${String(error)}`,
      )
      await sessionTabs.reconcileDirectory({
        directory,
        epoch,
        entries: snapshot.map((tab) => ({ tab, state: "unknown" })),
      })
    } finally {
      if (reconciliationInFlight.get(key)?.epoch === epoch) reconciliationInFlight.delete(key)
    }
  }

  createEffect(() => {
    if (!layout.ready()) return
    const byDirectory = new Map<string, { directory: string; tabs: SessionBarTab[] }>()
    const active = activeMainServer()
    const skipped: string[] = []
    for (const tab of tabs()) {
      // A tab owned by another server cannot be verified here: this server
      // answers 404 for it, which used to evict every other server's tabs.
      if (!extraAgentByDirectory(tab.directory) && !sessionTabOnServer(layout.sessionBar.owner(tab), active)) {
        skipped.push(tab.id)
        continue
      }
      const key = workspaceKey(tab.directory)
      const found = byDirectory.get(key)
      if (found) found.tabs.push(tab)
      else byDirectory.set(key, { directory: tab.directory, tabs: [tab] })
    }
    const run = () => {
      for (const value of byDirectory.values()) {
        try {
          const runtime = globalSDK.forDomain(domainFromDirectory(value.directory))
          const marker = `${runtime.url}:${runtime.version}`
          void reconcilePersistedTabs(
            value.directory,
            marker,
            value.tabs.map((tab) => ({ ...tab })),
          )
        } catch (error) {
          console.debug(
            `[session-tabs] persisted reconcile unavailable directory=${value.directory} error=${String(error)}`,
          )
        }
      }
    }
    if (skipped.length)
      console.debug(`[session-tabs] persisted reconcile skip other-server active=${active ?? "none"} tabs=${skipped.join(",")}`)
    if (byDirectory.size === 0) return
    const requestIdle = Reflect.get(window, "requestIdleCallback") as typeof window.requestIdleCallback | undefined
    if (requestIdle) {
      const idleID = requestIdle.call(window, run, { timeout: 800 })
      onCleanup(() => {
        const cancelIdle = Reflect.get(window, "cancelIdleCallback") as typeof window.cancelIdleCallback | undefined
        cancelIdle?.call(window, idleID)
      })
      return
    }
    const timer = window.setTimeout(run, 300)
    onCleanup(() => window.clearTimeout(timer))
  })

  const fetchTabMeta = (tab: SessionBarTab) => {
    const key = sessionBarKey(tab)
    if (metadataLoads.has(key)) return
    metadataLoads.add(key)
    void globalSync.session.info
      .ensure(tab.directory, tab.id)
      .then((value) => {
        if (!value) return
        sessionTabs.updateMeta(tab.directory, tab.id, {
          directory: value.directory,
          title: value.title,
          parentID: value.parentID ?? null,
        })
      })
      .catch(() => undefined)
      .finally(() => metadataLoads.delete(key))
  }

  createEffect(() => {
    const active = activeMainServer()
    for (const tab of tabs()) {
      if (tab.parentID !== undefined) continue
      if (!extraAgentByDirectory(tab.directory) && !sessionTabOnServer(layout.sessionBar.owner(tab), active)) continue
      const [child] = globalSync.child(tab.directory, { bootstrap: false })
      const sessionsReady = child.sessions === "ready"
      const session = sessionsReady ? child.session.find((item) => item.id === tab.id) : undefined
      if (shouldFetchTabMeta({ title: tab.title, sessionsReady, sessionInList: !!session })) {
        fetchTabMeta(tab)
        continue
      }
      if (session) {
        sessionTabs.updateMeta(tab.directory, tab.id, {
          directory: session.directory,
          title: session.title,
          parentID: session.parentID ?? null,
        })
      }
    }
  })

  const open = (tab: SessionBarTab) => sessionTabs.activate({ type: "session", directory: tab.directory, id: tab.id })

  const openDraft = (draft: SessionBarDraft) => sessionTabs.activate({ type: "draft", ...draft })

  const subtreeFor = (tab: SessionBarTab) => {
    const all = orderedTabs()
    const tabKey = sessionBarKey(tab)
    const parentByKey = parentIDs()
    return collectSessionTabSubtree(
      all,
      sessionBarKey,
      (item) => {
        const parentID = parentByKey.get(sessionBarKey(item))
        if (!parentID) return undefined
        return sessionBarKey({ directory: item.directory, id: parentID })
      },
      tabKey,
    )
  }

  const close = (tab: SessionBarTab) => {
    if (isActive(tab)) {
      console.debug(`[session-tabs] close active dialog session=${tab.id}`)
      dialog.closeOwnerBound()
    }
    void sessionTabs.requestClose(tab)
  }

  const hasOpenDescendants = (tab: SessionBarTab) => subtreeFor(tab).length > 1

  const closeDescendants = (tab: SessionBarTab) => {
    void sessionTabs.requestCloseDescendants(tab)
  }

  const closeDraft = (draft = activeDraft()) => {
    if (!draft) return
    if (activeDraft()?.id === draft.id) {
      console.debug(`[session-tabs] close active dialog draft=${draft.id}`)
      dialog.closeOwnerBound()
    }
    console.debug(`[session-tabs] draft close delegated id=${draft.id} directory=${draft.directory}`)
    void sessionTabs.requestCloseDraft(draft)
  }

  // Cycle through open tabs, then any persisted draft tabs at the end.
  // Only top-level session tabs are cycled: subagent child tabs live inside
  // their parent's group, so an active child maps onto its parent root tab.
  const switchBy = (delta: number) => {
    const roots = groups().map((group) => group.tab)
    const draftRoots = visibleDrafts()
    const pageTabs: Array<{ open: () => void; active: boolean }> = []
    if (configTab()) pageTabs.push({ open: () => openPageTab("config"), active: isConfigActive() })
    if (showHomeTab()) pageTabs.push({ open: () => openPageTab("home"), active: isHomeActive() })
    if (showProjectTasksTab()) pageTabs.push({ open: () => openPageTab("project-tasks"), active: isProjectTasksActive() })
    if (showScheduledTab()) pageTabs.push({ open: () => openPageTab("scheduled"), active: isScheduledActive() })
    const pageStart = roots.length + draftRoots.length
    const count = pageStart + pageTabs.length
    if (count === 0) return
    const pageIndex = pageTabs.findIndex((item) => item.active)
    const draftIndex = draftRoots.findIndex((draft) => isDraftActive(draft))
    const sessionIndex = groups().findIndex(
      (group) => isActive(group.tab) || group.children.some((item) => isActive(item.tab)),
    )
    const index =
      pageIndex >= 0 ? pageStart + pageIndex : draftIndex >= 0 ? roots.length + draftIndex : sessionIndex
    const next = cycleSessionBarIndex(count, index, delta)
    if (next < 0) return
    if (next >= pageStart) {
      pageTabs[next - pageStart]?.open()
      return
    }
    if (next < roots.length) {
      const target = roots[next]
      if (!target) return
      console.debug(
        `[session-bar] switchBy delta=${delta} roots=${roots.map((tab) => tab.id).join(",")} drafts=${draftRoots.length} activeIndex=${index} target=${target.id}`,
      )
      void open(target)
      return
    }
    const draft = draftRoots[next - roots.length]
    if (!draft) return
    console.debug(
      `[session-bar] switchBy delta=${delta} roots=${roots.map((tab) => tab.id).join(",")} drafts=${draftRoots.length} activeIndex=${index} target=draft:${draft.id}`,
    )
    void openDraft(draft)
  }

  const closeActive = () => {
    if (isHomeActive()) return closePageTab("home")
    if (isProjectTasksActive()) return closePageTab("project-tasks")
    if (isScheduledActive()) return closePageTab("scheduled")
    if (isConfigActive()) return closePageTab("config")
    if (activeDraft()) {
      closeDraft()
      return
    }
    const active = tabs().find((tab) => isActive(tab))
    if (active) close(active)
  }

  command.register(() => [
    ...(onConfigRoute() ||
    (onHomeRoute() && showHomeTab()) ||
    (onProjectTasksRoute() && showProjectTasksTab()) ||
    (onScheduledRoute() && showScheduledTab())
      ? [
          {
            id: "tab.close",
            title: language.t("command.tab.close"),
            keywords: kw("command.tab.close"),
            category: language.t("command.category.file"),
            keybind: "mod+w",
            onSelect: closeActive,
          },
        ]
      : []),
    {
      id: "sessionTabs.close",
      title: language.t("command.sessionTabs.close"),
      keywords: kw("command.sessionTabs.close"),
      category: language.t("command.category.session"),
      disabled:
        !onConfigRoute() &&
        !(isHomeActive() && showHomeTab()) &&
        !(isProjectTasksActive() && showProjectTasksTab()) &&
        !(isScheduledActive() && showScheduledTab()) &&
        !activeDraft() &&
        !tabs().some((tab) => isActive(tab)),
      onSelect: (source) => {
        if (closeFocusedBrowserTab(source, command.trigger)) return
        console.debug(`[session-tabs] close active source=${source ?? "unknown"} target=${active()?.kind}`)
        closeActive()
      },
    },
    {
      id: "sessionTabs.previous",
      title: language.t("command.sessionTabs.previous"),
      keywords: kw("command.sessionTabs.previous"),
      category: language.t("command.category.session"),
      keybind: "mod+shift+[",
      disabled:
        !configTab() &&
        !showProjectTasksTab() &&
        !showScheduledTab() &&
        tabs().length === 0 &&
        visibleDrafts().length === 0,
      onSelect: () => switchBy(-1),
    },
    {
      id: "sessionTabs.next",
      title: language.t("command.sessionTabs.next"),
      keywords: kw("command.sessionTabs.next"),
      category: language.t("command.category.session"),
      keybind: "mod+shift+]",
      disabled:
        !configTab() &&
        !showProjectTasksTab() &&
        !showScheduledTab() &&
        tabs().length === 0 &&
        visibleDrafts().length === 0,
      onSelect: () => switchBy(1),
    },
  ])

  const keys = createMemo(() => groups().map((group) => sessionBarKey(group.tab)))
  const scrollTarget = createMemo(() => {
    if (isHomeActive() && showHomeTab()) return "home"
    if (isProjectTasksActive() && showProjectTasksTab()) return `project-tasks:${projectTasksTab()?.href}`
    if (isScheduledActive() && showScheduledTab()) return `scheduled:${scheduledTab()?.href}`
    if (isConfigActive()) return `config:${configTab()?.href}`
    const draft = activeDraft()
    if (draft) return `draft:${draft.id}:${tabs().length}:${visibleDrafts().length}`
    const active = tabs().find((tab) => isActive(tab))
    if (!active) return
    return `${sessionBarKey(active)}:${tabs().length}`
  })

  const compactSessionItem = (tab: SessionBarTab) => {
    const active = () => isActive(tab)
    const title = () => cleanTitle(tab.title ?? language.t("session.tab.session"))
    return (
      <div
        data-slot="compact-session-row"
        data-session-id={tab.id}
        data-active={active() ? "true" : undefined}
        class="flex min-w-0 items-center gap-1 rounded-[var(--radius-md)] pr-1"
        classList={{ "bg-surface-interactive-weak-hover": active() }}
      >
        <DropdownMenu.Item
          class="min-w-0 flex-1"
          onSelect={() => void open(tab)}
          aria-current={active() ? "page" : undefined}
        >
          <span class="flex size-5 shrink-0 items-center justify-center text-icon-weak" aria-hidden="true">
            <SessionTabBrand directory={tab.directory} advisor={tabAdvisor(tab)} />
          </span>
          <div class="flex min-w-0 flex-1 items-center gap-3">
            <DropdownMenu.ItemLabel class="min-w-0 flex-1 truncate text-13-medium text-text-strong">
              {title()}
            </DropdownMenu.ItemLabel>
            <DropdownMenu.ItemDescription class="max-w-[42%] shrink-0 truncate text-right text-11-regular text-text-weak">
              {projectName(tab.directory)}
            </DropdownMenu.ItemDescription>
          </div>
          <Show when={active()}>
            <Icon name="check-small" size="small" class="shrink-0 text-icon-weak" />
          </Show>
        </DropdownMenu.Item>
        <button
          type="button"
          data-action="compact-session-close"
          data-session-id={tab.id}
          class="flex size-8 shrink-0 items-center justify-center rounded-md text-icon-weak transition-colors hover:bg-surface-base-hover hover:text-text-strong active:bg-surface-base-active"
          aria-label={language.t("common.closeTab")}
          title={language.t("common.closeTab")}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            console.debug(`[session-tabs] compact close clicked id=${tab.id} directory=${tab.directory}`)
            close(tab)
          }}
        >
          <Icon name="close-small" size="small" />
        </button>
      </div>
    )
  }

  createEffect(() => {
    const target = scrollTarget()
    if (!shown() || !target) return

    let observer: IntersectionObserver | undefined
    const frame = requestAnimationFrame(() => {
      const viewport = tabsViewport
      const tab = viewport?.querySelector<HTMLElement>('[data-active="true"]')
      if (!tab || !viewport) return
      // Reading geometry in the activation frame forces layout of the entire
      // conversation. Let the browser report clipping after layout instead.
      if (typeof IntersectionObserver === "undefined") {
        tab.scrollIntoView({ block: "nearest", inline: "nearest" })
        return
      }
      observer = new IntersectionObserver(([entry]) => {
        observer?.disconnect()
        if (!entry || entry.intersectionRatio >= 1 || !tab.isConnected || tab.dataset.active !== "true") return
        if (entry.intersectionRect.width + 1 >= entry.boundingClientRect.width) return
        tab.scrollIntoView({ block: "nearest", inline: "nearest" })
      }, { root: viewport, threshold: 1 })
      observer.observe(tab)
    })
    onCleanup(() => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
    })
  })

  const handleDragStart = (event: unknown) => {
    const id = getDraggableId(event)
    if (!id) return
    const tab = Array.from(tabsViewport?.querySelectorAll<HTMLElement>('[data-component="session-tab"]') ?? []).find(
      (element) => element.dataset.sessionId === id,
    )
    const width = tab?.getBoundingClientRect().width
    setState({ activeDraggable: id, activeDraggableWidth: width })
    console.debug(`[session-tabs] drag start id=${id} width=${width ?? "unavailable"}`)
  }

  const handleDragOver = (event: DragEvent) => {
    const { draggable, droppable } = event
    if (!draggable || !droppable) return
    const reordered = reorderSessionTabGroups(groups(), draggable.id.toString(), droppable.id.toString(), sessionBarKey)
    layout.sessionBar.setOrder(
      reordered.flatMap((group) => [group.tab, ...group.children.map((item) => item.tab)]).map(sessionBarKey),
    )
  }

  const handleDragEnd = (event: unknown) => {
    const id = getDraggableId(event) ?? state.activeDraggable ?? "unknown"
    console.debug(`[session-tabs] drag end id=${id} width=${state.activeDraggableWidth ?? "unavailable"}`)
    setState({ activeDraggable: undefined, activeDraggableWidth: undefined })
  }

  return (
    <div
      data-component="session-tabs-bar"
      role="toolbar"
      aria-label={language.t("session.tabs.bar.label")}
      class="flex h-full min-w-0 flex-1 items-center gap-1 px-1 xl:pr-6"
      style={{ "--tabs-bar-height": "36px" }}
    >
      <Show when={onSessionRoute()}>
        <div data-slot="compact-session-heading" class="relative flex min-w-0 flex-1 items-center xl:hidden">
          <DropdownMenu gutter={4} placement="bottom-start">
            <DropdownMenu.Trigger
              data-action="compact-session-switch"
              class="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left hover:bg-surface-base-hover"
              aria-label={`${currentSessionTitle()} · ${language.t("session.tabs.bar.label")}`}
            >
              <span class="flex min-w-0 flex-1 flex-col">
                <span data-slot="compact-session-title" class="truncate text-13-medium text-text-strong">
                  {currentSessionTitle()}
                </span>
                <span data-slot="compact-session-project" class="truncate text-11-regular text-text-weak">
                  {projectName(routeDir())}
                </span>
              </span>
              <Icon name="chevron-down" size="small" class="shrink-0 text-icon-weak" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                class="session-child-agent-scrollbar w-[520px] max-w-[calc(100vw-32px)]"
                style={{
                  "max-height": "min(520px, calc(100dvh - 64px))",
                  "overflow-y": "auto",
                  "overscroll-behavior": "contain",
                }}
              >
                <DropdownMenu.Group>
                  <DropdownMenu.GroupLabel class="whitespace-normal break-words px-2 py-3 text-13-medium text-text-strong">
                    {currentSessionTitle()}
                  </DropdownMenu.GroupLabel>
                  <For each={orderedTabs()}>{(tab) => compactSessionItem(tab)}</For>
                  <For each={visibleDrafts()}>
                    {(draft) => {
                      const active = () => isDraftActive(draft)
                      return (
                        <div
                          data-slot="compact-session-row"
                          data-draft="true"
                          data-draft-id={draft.id}
                          data-active={active() ? "true" : undefined}
                          class="flex min-w-0 items-center gap-1 rounded-[var(--radius-md)] pr-1"
                          classList={{ "bg-surface-interactive-weak-hover": active() }}
                        >
                          <DropdownMenu.Item
                            class="min-w-0 flex-1"
                            onSelect={() => void openDraft(draft)}
                            aria-current={active() ? "page" : undefined}
                          >
                            <span
                              class="flex size-5 shrink-0 items-center justify-center text-icon-weak"
                              aria-hidden="true"
                            >
                              <SessionTabBrand directory={draft.directory} />
                            </span>
                            <div class="flex min-w-0 flex-1 items-center gap-3">
                              <DropdownMenu.ItemLabel class="min-w-0 flex-1 truncate text-13-medium text-text-strong">
                                {language.t("session.tab.session")}
                              </DropdownMenu.ItemLabel>
                              <DropdownMenu.ItemDescription class="max-w-[42%] shrink-0 truncate text-right text-11-regular text-text-weak">
                                {projectName(draft.directory)}
                              </DropdownMenu.ItemDescription>
                            </div>
                            <Show when={active()}>
                              <Icon name="check-small" size="small" class="shrink-0 text-icon-weak" />
                            </Show>
                          </DropdownMenu.Item>
                          <button
                            type="button"
                            data-action="compact-session-close"
                            data-draft-id={draft.id}
                            class="flex size-8 shrink-0 items-center justify-center rounded-md text-icon-weak transition-colors hover:bg-surface-base-hover hover:text-text-strong active:bg-surface-base-active"
                            aria-label={language.t("common.closeTab")}
                            title={language.t("common.closeTab")}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation()
                              console.debug(
                                `[session-tabs] compact draft close clicked id=${draft.id} directory=${draft.directory}`,
                              )
                              closeDraft(draft)
                            }}
                          >
                            <Icon name="close-small" size="small" />
                          </button>
                        </div>
                      )
                    }}
                  </For>
                </DropdownMenu.Group>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
        </div>
      </Show>
      <Show when={configTab()}>
        <div class="flex min-w-0 max-w-40 items-center xl:hidden">
          <PageTab
            page="config"
            active={isConfigActive()}
            onOpen={() => openPageTab("config")}
            onClose={() => closePageTab("config")}
          />
        </div>
      </Show>
      <Show when={showHomeTab()}>
        <div class="flex min-w-0 max-w-40 items-center xl:hidden">
          <PageTab
            page="home"
            active={isHomeActive()}
            onOpen={() => openPageTab("home")}
            onClose={() => closePageTab("home")}
          />
        </div>
      </Show>
      <Show when={showProjectTasksTab()}>
        <div class="flex min-w-0 max-w-40 items-center xl:hidden">
          <PageTab
            page="project-tasks"
            active={isProjectTasksActive()}
            onOpen={() => openPageTab("project-tasks")}
            onClose={() => closePageTab("project-tasks")}
          />
        </div>
      </Show>
      <Show when={showScheduledTab()}>
        <div class="flex min-w-0 max-w-40 items-center xl:hidden">
          <PageTab
            page="scheduled"
            active={isScheduledActive()}
            onOpen={() => openPageTab("scheduled")}
            onClose={() => closePageTab("scheduled")}
          />
        </div>
      </Show>
      <Show when={shown()}>
        <div class="hidden min-w-0 flex-1 items-center xl:flex">
          <DragDropProvider
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragOver={handleDragOver}
            collisionDetector={closestCenter}
          >
            <DragDropSensors />
            <ConstrainDragYAxis />
            <div ref={tabsViewport} class="flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar">
              <Show when={settings.general.sessionTabsBar()}>
                <SortableProvider ids={keys()}>
                  <For each={keys()}>
                    {(key) => (
                      <SessionTabGroup
                        tabKey={key}
                        group={() => groupsByKey().get(key)}
                        advisor={tabAdvisor}
                        active={(tab) => isActive(tab)}
                        hasOpenDescendants={hasOpenDescendants}
                        projectName={projectName}
                        onOpen={(tab) => void open(tab)}
                        onClose={close}
                        onCloseDescendants={closeDescendants}
                      />
                    )}
                  </For>
                </SortableProvider>
                <For each={visibleDrafts()}>
                  {(draft) => (
                    <DraftTab
                      draft={draft}
                      active={isDraftActive(draft)}
                      onOpen={() => void openDraft(draft)}
                      onClose={() => closeDraft(draft)}
                    />
                  )}
                </For>
              </Show>
              <Show when={configTab()}>
                <PageTab
                  page="config"
                  active={isConfigActive()}
                  onOpen={() => openPageTab("config")}
                  onClose={() => closePageTab("config")}
                />
              </Show>
              <Show when={showHomeTab()}>
                <PageTab
                  page="home"
                  active={isHomeActive()}
                  onOpen={() => openPageTab("home")}
                  onClose={() => closePageTab("home")}
                />
              </Show>
              <Show when={showProjectTasksTab()}>
                <PageTab
                  page="project-tasks"
                  active={isProjectTasksActive()}
                  onOpen={() => openPageTab("project-tasks")}
                  onClose={() => closePageTab("project-tasks")}
                />
              </Show>
              <Show when={showScheduledTab()}>
                <PageTab
                  page="scheduled"
                  active={isScheduledActive()}
                  onOpen={() => openPageTab("scheduled")}
                  onClose={() => closePageTab("scheduled")}
                />
              </Show>
            </div>
            <DragOverlay>
              <Show when={state.activeDraggable} keyed>
                {(key) => {
                  const title = () => tabs().find((item) => sessionBarKey(item) === key)?.title
                  return (
                    <div
                      data-component="tabs-drag-preview"
                      style={{
                        width: state.activeDraggableWidth ? `${state.activeDraggableWidth}px` : undefined,
                        "flex-shrink": 0,
                      }}
                    >
                      <span class="truncate px-2 text-13-medium">{title() ?? ""}</span>
                    </div>
                  )
                }}
              </Show>
            </DragOverlay>
          </DragDropProvider>
        </div>
      </Show>
    </div>
  )
}

const cleanTitle = cleanSessionTitle

const sessionTabPermissionLayoutEvent = "opencode:session-tab-permission-layout"

// Stable fallbacks for the transient window where a tab group is missing while
// its tab is being removed from the bar. Placeholder values only; the item is
// disposed by the end of the same flush.
const NO_SESSION_TABS: SessionBarTab[] = []
const MISSING_SESSION_TAB: SessionBarTab = { directory: "", id: "" }

function SessionTabBrand(props: { directory: string; advisor?: string }) {
  const extra = createMemo(() => extraAgentByDirectory(props.directory))
  return (
    <Show
      when={!props.advisor && extra()}
      fallback={
        <Show when={props.advisor ?? "opencode"} keyed>
          {(id) => <ChannelIcon id={id} class="size-4 shrink-0" />}
        </Show>
      }
    >
      {(agent) => <Icon name={agent().icon} size="small" />}
    </Show>
  )
}

function SessionTabGroup(props: {
  tabKey: string
  group: () => SessionTabGroup<SessionBarTab> | undefined
  advisor: (tab: SessionBarTab) => string | undefined
  active: (tab: SessionBarTab) => boolean
  hasOpenDescendants: (tab: SessionBarTab) => boolean
  projectName: (directory: string) => string
  onOpen: (tab: SessionBarTab) => void
  onClose: (tab: SessionBarTab) => void
  onCloseDescendants: (tab: SessionBarTab) => void
}) {
  const autoRevealDuration = 500
  const hoverOpenDelay = 200
  const sortable = createSortable(props.tabKey)
  const language = useLanguage()
  const globalSync = useGlobalSync()
  const permission = usePermission()
  const [state, setState] = createStore({ open: false, keepOpen: false })
  let closeTimer: number | undefined
  let autoCloseTimer: number | undefined
  let hoverTimer: number | undefined
  let permissionCloseTimer: number | undefined
  let revealFrame: number | undefined
  let childrenViewport: HTMLDivElement | undefined
  let tabTriggerEl: HTMLElement | undefined
  let skipAutoRevealID: string | undefined
  let parentContextMenuOpen = false
  // A tab group can be transiently missing while a tab is being closed: the
  // group map drops the key before the `<For>` item is disposed, and this
  // component's effects/getters may still run in between. Render through it
  // instead of throwing and crashing the renderer.
  const group = () => props.group()
  const rootTab = () => group()?.tab ?? MISSING_SESSION_TAB
  const rootDirectory = rootTab().directory
  const [rootChild] = rootDirectory ? globalSync.child(rootDirectory, { bootstrap: false }) : [undefined]
  const childrenByKey = createMemo(
    () => new Map(group()?.children.map((item) => [sessionBarKey(item.tab), item] as const) ?? []),
  )
  const childKeys = createMemo(() => [...childrenByKey().keys()])

  const permissionRequest = createMemo(() => {
    const value = group()?.tab
    if (!value || !rootChild) return undefined
    return sessionPermissionRequest(rootChild.session, rootChild.permission, value.id, (item) => {
      return !permission.autoResponds(item, value.directory)
    })
  })
  const [permissionCapsule, setPermissionCapsule] = createStore({
    request: undefined as PermissionRequest | undefined,
    closing: false,
  })
  createEffect(() => {
    const request = permissionRequest()
    if (request) {
      if (permissionCloseTimer !== undefined) window.clearTimeout(permissionCloseTimer)
      permissionCloseTimer = undefined
      setPermissionCapsule({ request, closing: false })
      return
    }
    if (!permissionCapsule.request || permissionCapsule.closing) return
    setPermissionCapsule("closing", true)
    console.debug(
      `[session-tab-permission] close animation request=${permissionCapsule.request.id} session=${permissionCapsule.request.sessionID}`,
    )
    permissionCloseTimer = window.setTimeout(() => {
      permissionCloseTimer = undefined
      setPermissionCapsule({ request: undefined, closing: false })
    }, SESSION_TAB_PERMISSION_EXIT_MS)
  })
  let permissionLog = ""
  createEffect(() => {
    if (!rootChild) return
    const tab = group()?.tab
    if (!tab) return
    const requestCount = Object.values(rootChild.permission).reduce((total, items) => total + (items?.length ?? 0), 0)
    const selected = permissionRequest()
    const next = `${requestCount}:${selected?.id ?? "none"}`
    if (next === permissionLog) return
    permissionLog = next
    console.debug(
      `[session-tab-permission] state tab=${tab.id} sessions=${rootChild.session.length} requests=${requestCount} selected=${selected?.id ?? "none"}`,
    )
  })

  createEffect(() => {
    if (group()) return
    console.debug(`[session-bar] tab group missing during update tabKey=${props.tabKey}`)
  })
  // The info card stays available without children. Only a list that just became
  // empty (last child closed) dismisses it, so a plain hover on a childless tab
  // is not closed by unrelated group updates.
  createEffect(
    on(
      () => group()?.children.length ?? 0,
      (count, previous) => {
        if (count > 0 || !previous) return
        setState({ open: false, keepOpen: false })
        console.debug(`[session-bar] info card closed after last child parent=${group()?.tab.id ?? "none"}`)
      },
      { defer: true },
    ),
  )

  const cancelClose = () => {
    if (closeTimer === undefined) return
    window.clearTimeout(closeTimer)
    closeTimer = undefined
  }
  const cancelAutoClose = () => {
    if (autoCloseTimer === undefined) return
    window.clearTimeout(autoCloseTimer)
    autoCloseTimer = undefined
  }
  const cancelHover = () => {
    if (hoverTimer === undefined) return
    window.clearTimeout(hoverTimer)
    hoverTimer = undefined
  }
  const closeNow = (reason?: string) => {
    const hadPending = hoverTimer !== undefined
    const wasOpen = state.open
    cancelHover()
    cancelClose()
    cancelAutoClose()
    if (wasOpen || state.keepOpen) setState({ open: false, keepOpen: false })
    if (reason && (wasOpen || hadPending)) {
      console.debug(
        `[session-bar] info card dismissed parent=${group()?.tab.id ?? "none"} reason=${reason} wasOpen=${wasOpen} hadPending=${hadPending}`,
      )
    }
  }
  const open = () => {
    if (parentContextMenuOpen || sortable.isActiveDraggable) return
    if (!group()) return
    cancelHover()
    cancelClose()
    cancelAutoClose()
    setState("open", true)
  }
  // Pointer hover on the tab itself opens the card after a short delay so
  // sweeping across the tab bar does not flash a card on every tab.
  const hoverOpen = () => {
    if (state.open) return open()
    cancelHover()
    hoverTimer = window.setTimeout(() => {
      hoverTimer = undefined
      console.debug(`[session-bar] info card hover open parent=${group()?.tab.id ?? "none"}`)
      open()
    }, hoverOpenDelay)
  }
  const close = () => {
    cancelHover()
    cancelClose()
    cancelAutoClose()
    if (state.keepOpen) {
      console.debug(`[session-bar] child list retained for batch close parent=${group()?.tab.id ?? "none"}`)
      return
    }
    console.debug(`[session-bar] child list close scheduled parent=${group()?.tab.id ?? "none"}`)
    closeTimer = window.setTimeout(() => {
      closeTimer = undefined
      setState("open", false)
      console.debug(`[session-bar] child list hidden parent=${group()?.tab.id ?? "none"}`)
    }, 150)
  }
  const closeChild = (tab: SessionBarTab, descendants = false) => {
    cancelClose()
    cancelAutoClose()
    // Batch closing ends on outside click, Escape, selection, or an empty list.
    setState("keepOpen", true)
    // Keep focus inside the persistent list when its focused row is removed.
    childrenViewport?.focus({ preventScroll: true })
    console.debug(
      `[session-bar] child list close tab=${tab.id} parent=${group()?.tab.id ?? "none"} descendants=${descendants} remainingOpen=${state.open}`,
    )
    if (descendants) props.onCloseDescendants(tab)
    else props.onClose(tab)
  }
  const activeChildID = createMemo(() => group()?.children.find((item) => props.active(item.tab))?.tab.id)

  createEffect(
    on(activeChildID, (childID, previousChildID) => {
      if (!childID) return
      const value = group()
      if (!value || !value.children.length) return
      if (skipAutoRevealID === childID) {
        skipAutoRevealID = undefined
        cancelClose()
        cancelAutoClose()
        console.debug(
          `[session-bar] skip auto reveal for clicked child id=${childID} parent=${value.tab.id} previous=${previousChildID ?? "none"}`,
        )
        return
      }
      cancelClose()
      cancelAutoClose()
      setState("open", true)
      console.debug(
        `[session-bar] auto reveal child id=${childID} parent=${value.tab.id} previous=${previousChildID ?? "none"}`,
      )
      if (revealFrame !== undefined) cancelAnimationFrame(revealFrame)
      revealFrame = requestAnimationFrame(() => {
        revealFrame = undefined
        childrenViewport
          ?.querySelector<HTMLElement>('[data-component="session-tab"][data-active="true"]')
          ?.scrollIntoView({ block: "nearest" })
      })
      autoCloseTimer = window.setTimeout(() => {
        autoCloseTimer = undefined
        setState("open", false)
        console.debug(`[session-bar] auto hide child id=${childID} parent=${value.tab.id}`)
      }, autoRevealDuration)
    }),
  )
  const groupActive = () => {
    const value = group()
    if (!value) return false
    return props.active(value.tab) || value.children.some((item) => props.active(item.tab))
  }
  const trigger = () => (
    <div
      class="flex h-full min-w-28 items-center"
      onMouseEnter={hoverOpen}
      onMouseLeave={close}
    >
      <SessionTab
        tab={rootTab()}
        advisor={props.advisor(rootTab())}
        active={groupActive()}
        relatedTabs={group()?.children.map((item) => item.tab) ?? NO_SESSION_TABS}
        childCount={group()?.children.length ?? 0}
        hasPermission={Boolean(permissionCapsule.request)}
        onTriggerRef={(el) => (tabTriggerEl = el)}
        preventPopoverToggle
        hasOpenDescendants={props.hasOpenDescendants(rootTab())}
        onMenuOpenChange={(open) => {
          parentContextMenuOpen = open
          if (open) closeNow("context-menu")
        }}
        onOpen={() => {
          const value = group()
          if (value) props.onOpen(value.tab)
        }}
        onClose={() => {
          const value = group()
          if (value) props.onClose(value.tab)
        }}
        onCloseDescendants={() => {
          const value = group()
          if (value) props.onCloseDescendants(value.tab)
        }}
      />
    </div>
  )

  onCleanup(() => {
    cancelHover()
    cancelClose()
    cancelAutoClose()
    if (permissionCloseTimer !== undefined) window.clearTimeout(permissionCloseTimer)
    if (revealFrame !== undefined) cancelAnimationFrame(revealFrame)
  })

  return (
    <div use:sortable class="h-full flex min-w-28 items-center" classList={{ "opacity-0": sortable.isActiveDraggable }}>
      <Popover
        open={state.open}
        onOpenChange={(open) => {
          if (open) {
            console.debug(`[session-bar] info card trigger toggle ignored parent=${group()?.tab.id ?? "none"}`)
            return
          }
          console.debug(`[session-bar] info card toggle parent=${group()?.tab.id ?? "none"} open=false`)
          closeNow()
        }}
        placement="bottom-start"
        class="session-tab-children-popover"
        trigger={trigger()}
        triggerProps={{ role: "presentation", tabIndex: -1, class: "min-w-28" }}
      >
        <div
          ref={childrenViewport}
          data-component="session-tab-children"
          tabIndex={-1}
          class="flex w-full flex-col gap-2 outline-none"
          onMouseEnter={open}
          onMouseLeave={close}
          onFocusIn={open}
          onFocusOut={close}
        >
          <SessionInfoCard
            sessionID={(group()?.tab ?? MISSING_SESSION_TAB).id}
            directory={(group()?.tab ?? MISSING_SESSION_TAB).directory}
            title={(group()?.tab ?? MISSING_SESSION_TAB).title}
            projectName={props.projectName(group()?.tab.directory ?? "")}
          />
          <Show when={childKeys().length}>
            <div class="flex flex-col gap-1.5">
              <div
                data-slot="session-tab-children-heading"
                class="flex items-center gap-1.5 px-1 text-11-medium text-text-weaker"
              >
                <Icon name="branch" size="small" class="[transform:scaleY(-1)]" />
                <span class="flex-1">{language.t("session.tab.info.children")}</span>
                <span class="rounded-full bg-surface-base-active px-1.5 text-10-medium text-text-weak">
                  {childKeys().length}
                </span>
              </div>
              <div class="session-child-agent-scrollbar flex max-h-64 flex-col gap-1.5 overflow-y-auto">
                <For each={childKeys()}>
                  {(key) => {
                    // Grouping creates new descriptors on every tab update. Key by session
                    // identity so closing one row does not remount all its siblings.
                    const item = () => childrenByKey().get(key)
                    const tab = () => item()?.tab ?? MISSING_SESSION_TAB
                    return (
                      <div class="flex min-w-0" style={{ "padding-left": `${((item()?.depth ?? 1) - 1) * 12}px` }}>
                        <SessionTab
                          tab={tab()}
                          advisor={props.advisor(tab())}
                          active={props.active(tab())}
                          nested
                          hasOpenDescendants={props.hasOpenDescendants(tab())}
                          onMenuOpenChange={(menuOpen) => {
                            if (menuOpen) {
                              cancelClose()
                              cancelAutoClose()
                              setState("open", true)
                              return
                            }
                            close()
                          }}
                          onOpen={() => {
                            if (!props.active(tab())) skipAutoRevealID = tab().id
                            setState({ open: false, keepOpen: false })
                            props.onOpen(tab())
                          }}
                          onClose={() => closeChild(tab())}
                          onCloseDescendants={() => closeChild(tab(), true)}
                        />
                      </div>
                    )
                  }}
                </For>
              </div>
            </div>
          </Show>
        </div>
      </Popover>
      <Show when={permissionCapsule.request} keyed>
        {(request) => (
          <SessionTabPermissionCapsule
            request={request}
            directory={rootTab().directory}
            anchor={() => tabTriggerEl}
            closing={permissionCapsule.closing}
            onInteract={(reason) => closeNow(`permission-capsule:${reason}`)}
            onView={() => {
              closeNow("permission-capsule:view")
              const value = group()
              if (value) props.onOpen(value.tab)
            }}
          />
        )}
      </Show>
    </div>
  )
}

function SessionTab(props: {
  tab: SessionBarTab
  advisor?: string
  active: boolean
  nested?: boolean
  relatedTabs?: SessionBarTab[]
  childCount?: number
  hasPermission?: boolean
  onTriggerRef?: (el: HTMLElement) => void
  preventPopoverToggle?: boolean
  hasOpenDescendants: boolean
  onMenuOpenChange?: (open: boolean) => void
  onOpen: () => void
  onClose: () => void
  onCloseDescendants: () => void
}) {
  const globalSync = useGlobalSync()
  const globalSDK = useGlobalSDK()
  const layout = useLayout()
  const sessionTabs = useSessionTabs()
  const language = useLanguage()
  const notification = useNotification()
  const dialog = useDialog()
  const [state, setState] = createStore({ generatingTitle: false })
  const reference = useNewSessionWithReference()
  const [child] = globalSync.child(props.tab.directory, { bootstrap: false })

  const session = createMemo(() => (child.session ?? []).find((item) => item.id === props.tab.id))
  const subagent = createMemo(() => !!(session()?.parentID ?? props.tab.parentID))
  const title = createMemo(() => {
    const raw = displaySessionTitle(session()?.title || props.tab.title, () =>
      firstUserMessageText(child.message?.[props.tab.id], child.part ?? {}),
    )
    if (!raw) return language.t("session.tab.session")
    return cleanTitle(raw)
  })

  // Keep persisted tab metadata fresh so labels and parent grouping are available
  // immediately after a restart, before project sessions finish loading.
  createEffect(() => {
    const value = session()
    if (!value) return
    if (value.title === props.tab.title && value.parentID === props.tab.parentID) return
    sessionTabs.updateMeta(props.tab.directory, props.tab.id, {
      title: value.title,
      parentID: value.parentID ?? null,
    })
  })

  const groupTabs = () => [props.tab, ...(props.relatedTabs ?? [])]
  const busy = createMemo(() =>
    groupTabs().some((tab) =>
      working(globalSync.session.status.get(props.tab.directory, tab.id), child.message[tab.id]),
    ),
  )
  const unseen = createMemo(() =>
    groupTabs().reduce((total, tab) => total + notification.session.unseenCount(tab.id), 0),
  )

  const copy = () => {
    const text = `Session ID: ${props.tab.id}\nProject path: ${props.tab.directory}`
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    console.debug(`[session-tab] copy info id=${props.tab.id} dir=${props.tab.directory}`)
    if (!clipboard?.writeText) {
      console.debug(`[session-tab] clipboard unavailable id=${props.tab.id}`)
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: "Clipboard unavailable",
      })
      return
    }
    void clipboard.writeText(text).then(
      () => {
        console.debug(`[session-tab] copied info id=${props.tab.id} dir=${props.tab.directory}`)
        showToast({
          variant: "success",
          icon: "circle-check",
          title: language.t("session.share.copy.copied"),
          description: text,
        })
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        console.debug(`[session-tab] copy failed id=${props.tab.id} err=${message}`)
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: message,
        })
      },
    )
  }

  const showInSidebar = () => {
    console.debug(
      `[session-tab] show in sidebar id=${props.tab.id} dir=${props.tab.directory} selected=${layout.sidebar.project() ?? "none"} opened=${layout.sidebar.opened()}`,
    )
    layout.sidebar.revealSession(props.tab.directory, props.tab.id)
  }

  const generateTitle = () => {
    if (state.generatingTitle) {
      console.debug(`[session-tab] generate title ignored id=${props.tab.id} reason=in-flight`)
      return
    }

    setState("generatingTitle", true)
    const domain = domainFromDirectory(props.tab.directory)
    console.debug(`[session-tab] generate title start id=${props.tab.id} dir=${props.tab.directory} domain=${domain}`)
    const [, setSessionStore] = globalSync.child(props.tab.directory, { bootstrap: false })
    void globalSDK
      .forDomain(domain)
      .client.session.generateTitle(
        {
          sessionID: props.tab.id,
          directory: props.tab.directory,
        },
        { throwOnError: true },
      )
      .then(
        (result) => {
          const data =
            result && typeof result === "object" && "data" in result
              ? (result as { data?: Session }).data
              : (result as Session | undefined)
          console.debug(`[session-tab] generate title response id=${props.tab.id} title=${data?.title ?? ""}`)
          if (data?.title) {
            setSessionStore("session", (list) =>
              list.map((item) => (item.id === props.tab.id ? { ...item, title: data.title } : item)),
            )
            sessionTabs.updateMeta(props.tab.directory, props.tab.id, {
              title: data.title,
              parentID: data.parentID ?? props.tab.parentID ?? null,
            })
            console.debug(`[session-tab] generate title state updated id=${props.tab.id}`)
          }
          showToast({
            variant: "success",
            icon: "circle-check",
            title: language.t("toast.session.generateTitle.success.title"),
            description: data?.title,
          })
        },
        (err: unknown) => {
          const message =
            err instanceof Error
              ? err.message
              : typeof err === "object" && err && "message" in err
                ? String((err as { message: unknown }).message)
                : String(err)
          console.debug(`[session-tab] generate title failed id=${props.tab.id} err=${message}`)
          showToast({
            variant: "error",
            title: language.t("toast.session.generateTitle.failed.title"),
            description: message,
          })
        },
      )
      .finally(() => {
        setState("generatingTitle", false)
        console.debug(`[session-tab] generate title settled id=${props.tab.id}`)
      })
  }

  const editTitle = () => {
    console.debug(`[session-tab] edit title open id=${props.tab.id} dir=${props.tab.directory}`)
    dialog.showForOwner(() => (
      <DialogEditSessionTitle directory={props.tab.directory} sessionID={props.tab.id} initialTitle={title()} />
    ))
  }

  return (
    <ContextMenu modal={false} onOpenChange={props.onMenuOpenChange}>
      <ContextMenu.Trigger
        ref={(el: HTMLElement) => props.onTriggerRef?.(el)}
        as="div"
        role="button"
        tabIndex={0}
        data-component="session-tab"
        data-session-id={props.tab.id}
        data-directory={props.tab.directory}
        data-active={props.active ? "true" : undefined}
        data-subagent={subagent() ? "true" : undefined}
        data-permission={props.hasPermission ? "true" : undefined}
        class="group relative flex cursor-pointer select-none items-center gap-1.5 rounded-[10px] pl-2 pr-1 text-13-medium"
        classList={{
          "h-7 min-w-28 max-w-80": !props.nested,
          "w-full min-w-0 py-1.5": !!props.nested,
          "bg-surface-interactive-weak-hover text-text-strong": props.active,
          "session-tab-inactive text-text-weak hover:bg-surface-base-hover hover:text-text-base": !props.active,
        }}
        onClick={(event: MouseEvent) => {
          if (props.preventPopoverToggle) event.stopPropagation()
          props.onOpen()
        }}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          if (props.preventPopoverToggle) event.stopPropagation()
          props.onOpen()
        }}
        onMouseDown={(event: MouseEvent) => {
          if (event.button === 1) event.preventDefault()
        }}
        onAuxClick={(event: MouseEvent) => {
          if (event.button !== 1) return
          event.preventDefault()
          props.onClose()
        }}
      >
        <span class="session-tab-main-icon flex shrink-0" aria-hidden="true">
          <SessionTabBrand directory={props.tab.directory} advisor={props.advisor} />
        </span>
        <span class="min-w-0 flex-1 truncate">{title()}</span>
        <Show when={busy()}>
          <span
            data-slot="session-tab-busy-dot"
            class="size-1.5 shrink-0 rounded-full"
            style={{ "background-color": "var(--icon-base)" }}
            aria-hidden
          />
        </Show>
        <Show when={!busy() && unseen() > 0}>
          <span
            class="size-1.5 shrink-0 rounded-full"
            style={{ "background-color": "var(--surface-info-base)" }}
            aria-hidden
          />
        </Show>
        <Show when={(props.childCount ?? 0) > 0}>
          <span
            data-slot="session-tab-child-count"
            class="flex shrink-0 items-center gap-0.5 rounded-md bg-surface-base-active px-1 text-10-medium text-text-weaker"
            aria-hidden="true"
          >
            <Icon name="branch" size="small" class="[transform:scaleY(-1)]" />
            {props.childCount}
          </span>
        </Show>
        <span
          data-action="session-tab-close"
          class="session-tab-close flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-icon-base transition-[opacity,background-color,color,box-shadow] hover:bg-surface-base-hover hover:text-text-strong"
          classList={{
            "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100": !props.active,
            "opacity-100": props.active,
          }}
          role="button"
          tabIndex={-1}
          aria-label={language.t("common.closeTab")}
          onClick={(event) => {
            event.stopPropagation()
            props.onClose()
          }}
        >
          <Icon name="close-small" size="small" />
        </span>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content>
          <ContextMenu.Item
            data-action="session-tab-reference-new"
            data-session={base64Encode(props.tab.id)}
            disabled={reference.pending()}
            onSelect={() => void reference.create(props.tab)}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="quote-open" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("session.referenceNew")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Item
            data-action="session-tab-copy-reference"
            data-session={base64Encode(props.tab.id)}
            disabled={reference.pending()}
            onSelect={() => void reference.copy(props.tab)}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="copy" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("session.copyReference")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Item
            data-action="session-tab-copy-info"
            data-session={base64Encode(props.tab.id)}
            onSelect={copy}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="copy" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("session.copyInfo")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Separator />
          <ContextMenu.Item
            data-action="session-tab-show-in-sidebar"
            data-session={base64Encode(props.tab.id)}
            onSelect={showInSidebar}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="sidebar" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("command.sessionTabs.showInSidebar")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Item
            data-action="session-tab-close-descendants"
            data-session={base64Encode(props.tab.id)}
            disabled={!props.hasOpenDescendants}
            onSelect={props.onCloseDescendants}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base [transform:scaleY(-1)]">
                <Icon name="branch" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("command.sessionTabs.closeDescendants")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Item
            data-action="session-tab-close"
            data-session={base64Encode(props.tab.id)}
            onSelect={props.onClose}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="close-small" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("command.sessionTabs.close")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Separator />
          <ContextMenu.Item
            data-action="session-tab-generate-title"
            data-session={base64Encode(props.tab.id)}
            disabled={state.generatingTitle}
            onSelect={generateTitle}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="refresh" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("session.generateTitle")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Item
            data-action="session-tab-edit-title"
            data-session={base64Encode(props.tab.id)}
            onSelect={editTitle}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="edit" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("session.editTitle")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Separator />
          <ContextMenu.Item
            onSelect={() =>
              dialog.show(() => (
                <SessionShareDialog
                  directory={props.tab.directory}
                  sessionID={props.tab.id}
                  title={session()?.title || props.tab.title || "Session"}
                />
              ))
            }
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="share" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("share.open")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu>
  )
}

function DialogEditSessionTitle(props: { directory: string; sessionID: string; initialTitle: string }) {
  const dialog = useDialog()
  const globalSync = useGlobalSync()
  const globalSDK = useGlobalSDK()
  const language = useLanguage()
  const [state, setState] = createStore({ title: props.initialTitle, saving: false })

  const save = () => {
    if (state.saving) return
    const title = state.title.trim()
    if (!title) return
    const domain = domainFromDirectory(props.directory)
    setState("saving", true)
    console.debug(`[session-tab] edit title start id=${props.sessionID} dir=${props.directory} domain=${domain}`)
    const [, setSessionStore] = globalSync.child(props.directory, { bootstrap: false })
    void globalSDK
      .forDomain(domain)
      .client.session.update(
        {
          sessionID: props.sessionID,
          directory: props.directory,
          title,
        },
        { throwOnError: true },
      )
      .then(
        () => {
          setSessionStore("session", (list) =>
            list.map((item) => (item.id === props.sessionID ? { ...item, title } : item)),
          )
          dialog.close()
          console.debug(`[session-tab] edit title saved id=${props.sessionID} title=${title}`)
          showToast({
            variant: "success",
            icon: "circle-check",
            title: language.t("toast.session.updateTitle.success.title"),
            description: title,
          })
        },
        (err: unknown) => {
          const message =
            err instanceof Error
              ? err.message
              : typeof err === "object" && err && "message" in err
                ? String((err as { message: unknown }).message)
                : String(err)
          console.debug(`[session-tab] edit title failed id=${props.sessionID} err=${message}`)
          showToast({
            variant: "error",
            title: language.t("common.requestFailed"),
            description: message,
          })
        },
      )
      .finally(() => {
        setState("saving", false)
        console.debug(`[session-tab] edit title settled id=${props.sessionID}`)
      })
  }

  const handleSubmit = (event: SubmitEvent) => {
    event.preventDefault()
    save()
  }

  return (
    <Dialog title={language.t("session.editTitle")} fit class="w-full max-w-[480px] mx-auto">
      <form onSubmit={handleSubmit} class="flex flex-col gap-6 p-6 pt-0">
        <TextField
          autofocus
          type="text"
          placeholder={language.t("session.editTitle.placeholder")}
          value={state.title}
          onChange={(v) => setState("title", v)}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key !== "Enter") return
            event.preventDefault()
            save()
          }}
        />
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="large" onClick={() => dialog.close()}>
            {language.t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" size="large" disabled={state.saving || !state.title.trim()}>
            {state.saving ? language.t("common.saving") : language.t("common.save")}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

function SessionTabPermissionCapsule(props: {
  request: PermissionRequest
  directory: string
  anchor: () => HTMLElement | undefined
  closing: boolean
  onInteract?: (reason: string) => void
  onView: () => void
}) {
  const mountedAt = performance.now()
  const permission = usePermission()
  const responding = () => props.closing || permission.replyState(props.request, props.directory) === "responding"
  const language = useLanguage()
  const [state, setState] = createStore({
    left: 8,
    top: 8,
    positioned: false,
  })
  let capsuleEl: HTMLDivElement | undefined
  let animationFrame: number | undefined
  let lastPosition = ""

  createEffect(() => {
    const state = props.closing ? "closing" : "open"
    if (animationFrame !== undefined) window.cancelAnimationFrame(animationFrame)
    animationFrame = window.requestAnimationFrame(() => {
      animationFrame = undefined
      if (!capsuleEl) return
      const style = getComputedStyle(capsuleEl)
      console.debug(
        `[session-tab-permission] animation style request=${props.request.id} state=${state} elapsed=${Math.round(performance.now() - mountedAt)}ms name=${style.animationName} duration=${style.animationDuration} visibility=${style.visibility} opacity=${style.opacity} transform=${style.transform} reduced=${String(window.matchMedia("(prefers-reduced-motion: reduce)").matches)}`,
      )
    })
  })

  const position = () => {
    const anchor = props.anchor()
    if (!anchor || !capsuleEl) return
    const rect = anchor.getBoundingClientRect()
    const width = capsuleEl.offsetWidth
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8))
    const permissionTabs = Array.from(
      document.querySelectorAll<HTMLElement>('[data-component="session-tab"][data-permission="true"]'),
    )
    const stackIndex = Math.max(0, permissionTabs.indexOf(anchor))
    const top = rect.bottom + 6 + stackIndex * (capsuleEl.offsetHeight + 4)
    const nextPosition = `${left}:${top}`
    if (nextPosition === lastPosition) return
    lastPosition = nextPosition
    setState({ left, top, positioned: true })
    console.debug(
      `[session-tab-permission] position changed request=${props.request.id} session=${props.request.sessionID} elapsed=${Math.round(performance.now() - mountedAt)}ms stack=${stackIndex} left=${Math.round(left)} top=${Math.round(top)} width=${width}`,
    )
  }

  createEffect(() => {
    console.debug(
      `[session-tab-permission] show request=${props.request.id} session=${props.request.sessionID} directory=${props.directory}`,
    )
    const frame = window.requestAnimationFrame(() => {
      position()
      window.dispatchEvent(new Event(sessionTabPermissionLayoutEvent))
    })
    const anchor = props.anchor()
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position)
    if (anchor) observer?.observe(anchor)
    if (capsuleEl) observer?.observe(capsuleEl)
    window.addEventListener("resize", position)
    window.addEventListener("scroll", position, true)
    window.addEventListener(sessionTabPermissionLayoutEvent, position)
    onCleanup(() => {
      window.cancelAnimationFrame(frame)
      if (animationFrame !== undefined) window.cancelAnimationFrame(animationFrame)
      observer?.disconnect()
      window.removeEventListener("resize", position)
      window.removeEventListener("scroll", position, true)
      window.removeEventListener(sessionTabPermissionLayoutEvent, position)
      window.requestAnimationFrame(() => window.dispatchEvent(new Event(sessionTabPermissionLayoutEvent)))
      console.debug(`[session-tab-permission] hide request=${props.request.id} session=${props.request.sessionID}`)
    })
  })

  const decide = (response: "once" | "reject") => {
    if (responding()) {
      console.debug(`[session-tab-permission] decide ignored request=${props.request.id} reason=in-flight`)
      return
    }
    console.debug(
      `[session-tab-permission] decide start request=${props.request.id} session=${props.request.sessionID} response=${response}`,
    )
    void permission.respond({
        sessionID: props.request.sessionID,
        permissionID: props.request.id,
        response,
        directory: props.directory,
      })
      .then(() => {
        console.debug(
          `[session-tab-permission] decide success request=${props.request.id} session=${props.request.sessionID} response=${response}`,
        )
      })
      .catch((error: unknown) => {
        const description = error instanceof Error ? error.message : String(error)
        console.error(
          `[session-tab-permission] decide failed request=${props.request.id} session=${props.request.sessionID} response=${response} error=${description}`,
        )
        showToast({ variant: "error", title: language.t("common.requestFailed"), description })
      })
  }

  const view = () => {
    console.debug(`[session-tab-permission] view request=${props.request.id} session=${props.request.sessionID}`)
    props.onView()
  }

  return (
    <Portal>
      <div
        ref={capsuleEl}
        data-component="session-tab-permission-capsule"
        data-session-id={props.request.sessionID}
        data-state={props.closing ? "closing" : "open"}
        data-positioned={state.positioned ? "true" : "false"}
        role="group"
        aria-label={language.t("notification.permission.title")}
        class="fixed z-[60] flex items-center gap-1.5 rounded-full border px-2 py-1 text-text-strong"
        style={{
          left: `${state.left}px`,
          top: `${state.top}px`,
          visibility: state.positioned ? "visible" : "hidden",
        }}
        onMouseEnter={() => props.onInteract?.("hover")}
        onPointerDown={(event: PointerEvent) => {
          event.stopPropagation()
          props.onInteract?.("pointerdown")
        }}
        onMouseDown={(event: MouseEvent) => event.stopPropagation()}
        onClick={(event: MouseEvent) => {
          event.stopPropagation()
          props.onInteract?.("click")
        }}
        onDblClick={(event: MouseEvent) => event.stopPropagation()}
        onFocusIn={(event: FocusEvent) => {
          event.stopPropagation()
          props.onInteract?.("focusin")
        }}
        onAnimationStart={(event: AnimationEvent) => {
          console.debug(
            `[session-tab-permission] animation start request=${props.request.id} state=${props.closing ? "closing" : "open"} elapsed=${Math.round(performance.now() - mountedAt)}ms visible=${String(getComputedStyle(event.currentTarget as Element).visibility === "visible")} name=${event.animationName}`,
          )
        }}
        onAnimationEnd={(event: AnimationEvent) => {
          console.debug(
            `[session-tab-permission] animation end request=${props.request.id} state=${props.closing ? "closing" : "open"} name=${event.animationName}`,
          )
        }}
      >
        <span class="flex shrink-0 text-text-warning-base" aria-hidden="true">
          <Icon name="warning" size="small" />
        </span>
        <span class="whitespace-nowrap px-0.5 text-12-medium">{language.t("notification.permission.title")}</span>
        <Button
          data-action="session-tab-permission-allow-once"
          size="small"
          variant="primary"
          class="rounded-full"
          disabled={responding()}
          onClick={() => decide("once")}
        >
          {language.t("ui.permission.allowOnce")}
        </Button>
        <Button
          data-action="session-tab-permission-reject"
          size="small"
          variant="ghost"
          class="rounded-full"
          disabled={responding()}
          onClick={() => decide("reject")}
        >
          {language.t("ui.permission.deny")}
        </Button>
        <Button
          data-action="session-tab-permission-view"
          size="small"
          variant="ghost"
          class="rounded-full"
          disabled={responding()}
          onClick={view}
        >
          {language.t("session.tabs.permission.view")}
        </Button>
      </div>
    </Portal>
  )
}

function PageTab(props: { page: PageTabKind; active: boolean; onOpen: () => void; onClose: () => void }) {
  const language = useLanguage()
  const command = useCommand()
  const title = () => {
    if (props.page === "home") return language.t("home.title")
    if (props.page === "project-tasks") return language.t("projectTask.title")
    if (props.page === "scheduled") return language.t("scheduled.title")
    return language.t("config.title")
  }
  const centered = () => props.page === "home"
  return (
    <div
      data-component={`${props.page}-tab`}
      data-active={props.active ? "true" : undefined}
      role="button"
      aria-label={title()}
      aria-current={props.active ? "page" : undefined}
      tabIndex={0}
      class="group relative flex h-7 min-w-28 max-w-80 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-[10px] text-13-medium"
      classList={{
        "justify-center px-7": centered(),
        "pl-2 pr-1": !centered(),
        "bg-surface-interactive-weak-hover text-text-strong": props.active,
        "session-tab-inactive text-text-weak hover:bg-surface-base-hover hover:text-text-base": !props.active,
      }}
      onClick={props.onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return
        event.preventDefault()
        props.onOpen()
      }}
    >
      <Show
        when={!centered()}
        fallback={
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M2 7 8 2l6 5v7h-4V9H6v5H2Z" />
          </svg>
        }
      >
        <Icon
          name={
            props.page === "project-tasks"
              ? "checklist"
              : props.page === "scheduled"
                ? "clock"
                : "settings-gear"
          }
          size="small"
        />
      </Show>
      <span class="min-w-0 truncate" classList={{ "flex-1": !centered() }}>{title()}</span>
      <button
        type="button"
        data-action={`${props.page}-tab-close`}
        classList={{ "absolute right-1": centered() }}
        class="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-icon-base hover:bg-surface-base-hover hover:text-text-strong"
        aria-label={language.t("common.closeTab")}
        title={[language.t("common.closeTab"), command.keybind("tab.close")].filter(Boolean).join(" · ")}
        onClick={(event) => {
          event.stopPropagation()
          props.onClose()
        }}
      >
        <Icon name="close-small" size="small" />
      </button>
    </div>
  )
}

function DraftTab(props: { draft: SessionBarDraft; active: boolean; onOpen: () => void; onClose: () => void }) {
  const language = useLanguage()

  return (
    <div class="h-full flex min-w-28 items-center">
      <div
        data-component="session-tab"
        data-draft="true"
        data-directory={props.draft.directory}
        data-draft-id={props.draft.id}
        data-active={props.active ? "true" : undefined}
        role="button"
        aria-selected={props.active}
        tabIndex={0}
        class="group relative flex h-7 min-w-28 max-w-80 cursor-pointer select-none items-center gap-1.5 rounded-[10px] pl-2 pr-1 text-13-medium italic"
        classList={{
          "bg-surface-interactive-weak-hover text-text-strong": props.active,
          "session-tab-inactive text-text-weak hover:bg-surface-base-hover hover:text-text-base": !props.active,
        }}
        onClick={() => {
          console.debug(
            `[session-bar] draft click id=${props.draft.id} directory=${props.draft.directory} active=${String(props.active)}`,
          )
          props.onOpen()
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          console.debug(
            `[session-bar] draft key id=${props.draft.id} directory=${props.draft.directory} key=${event.key}`,
          )
          props.onOpen()
        }}
      >
        <span class="session-tab-main-icon flex shrink-0" aria-hidden="true">
          <SessionTabBrand directory={props.draft.directory} />
        </span>
        <span class="min-w-0 flex-1 truncate">{language.t("command.session.new")}</span>
        <span
          data-action="session-tab-close"
          class="session-tab-close flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-icon-base transition-[opacity,background-color,color,box-shadow] hover:bg-surface-base-hover hover:text-text-strong"
          classList={{
            "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100": !props.active,
            "opacity-100": props.active,
          }}
          role="button"
          tabIndex={-1}
          aria-label={language.t("common.closeTab")}
          onClick={(event) => {
            event.stopPropagation()
            console.debug(`[session-tabs] draft close clicked id=${props.draft.id} directory=${props.draft.directory}`)
            props.onClose()
          }}
        >
          <Icon name="close-small" size="small" />
        </span>
      </div>
    </div>
  )
}
