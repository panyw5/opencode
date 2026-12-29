import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  ParentProps,
  Show,
  untrack,
  type Accessor,
} from "solid-js"
import { useBeforeLeave, useLocation, useNavigate, useParams } from "@solidjs/router"
import { useLayout, type LocalProject } from "@/context/layout"
import { createSessionViews } from "./session/timeline/keepalive"
import {
  createSessionTabsCoordinator,
  SessionTabsProvider,
  sessionTabsTargetHref,
  type SessionTabsRoute,
  type SessionTabsTarget,
} from "@/context/session-tabs"
import {
  createConfigReturnTarget,
  resolveConfigReturnTarget,
  resolveBrowserSessionTarget,
  type ConfigReturnTarget,
} from "@/pages/config-navigation"
import { collectMissingAncestorTabs } from "@/components/session/session-bar-parent"
import { createSessionContentGap } from "@/pages/session/session-content-gap"
import { useGlobalSync } from "@/context/global-sync"
import { onSessionLifecycle } from "@/context/global-sync/session-lifecycle"
import { Persist, persisted } from "@/utils/persist"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { decode64 } from "@/utils/base64"
import { ResizeHandle } from "@opencode-ai/ui/resize-handle"
import { Button } from "@opencode-ai/ui/button"
import { Icon, type IconName } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { InlineInput } from "@opencode-ai/ui/inline-input"
import { Tooltip, TooltipKeybind } from "@opencode-ai/ui/tooltip"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Dialog } from "@opencode-ai/ui/dialog"
import { getFilename } from "@opencode-ai/core/util/path"
import { Session } from "@opencode-ai/sdk/v2/client"
import { usePlatform } from "@/context/platform"
import { createUpdateNotification } from "./layout/update-notification"
import { useSettings } from "@/context/settings"
import { createStore, produce, reconcile } from "solid-js/store"
import { DragDropProvider, DragDropSensors, DragOverlay, SortableProvider, closestCenter } from "@thisbeyond/solid-dnd"
import type { DragEvent } from "@thisbeyond/solid-dnd"
import { useProviders } from "@/hooks/use-providers"
import { showCompactToast, showToast, Toast, toaster } from "@opencode-ai/ui/toast"
import { useGlobalSDK } from "@/context/global-sdk"
import { clearWorkspaceTerminals } from "@/context/terminal"
import { SESSION_CACHE_LIMIT, dropSessionCaches, pickSessionCacheEvictions } from "@/context/global-sync/session-cache"
import {
  clearSessionPrefetchDirectory,
  clearSessionPrefetch,
  getSessionPrefetch,
  isSessionPrefetchCurrent,
  isSessionCold,
  runSessionPrefetch,
  setSessionPrefetch,
  shouldSkipSessionPrefetch,
  neighboringMessagePrefetch,
} from "@/context/global-sync/session-prefetch"
import { useNotification } from "@/context/notification"
import { usePermission } from "@/context/permission"
import { Binary } from "@opencode-ai/core/util/binary"
import { playSoundById } from "@/utils/sound"
import { setNavigate } from "@/utils/notification-click"
import { createAttentionRequestTracker } from "@/utils/attention-requests"
import { Worktree as WorktreeState } from "@/utils/worktree"
import { requestConfigPageRefresh } from "@/utils/config-reload"
import { prefetchConfigPage } from "@/utils/prefetch-config"
import { ComponentMountProfile } from "@/utils/component-mount-profile"
import { createMediaQuery } from "@solid-primitives/media"
import { BrowserDock } from "@/pages/layout/browser-dock"

import { useDialog } from "@opencode-ai/ui/context/dialog"
import { takeArchiveDrop } from "@/extensions/install-local"
import { triggerFileFind } from "@opencode-ai/ui/pierre/file-find"
import { useTheme, type ColorScheme } from "@opencode-ai/ui/theme"
import { DialogSelectProvider } from "@/components/dialog-select-provider"
import { DialogSelectFile, DialogSessionContentSearch } from "@/components/dialog-select-file"
import { mergeRecentSessions, RECENT_SESSION_LIMIT } from "@/components/dialog-recent-sessions-utils"
import { HOME_COMMAND_IDS, NEW_SESSION_COMMAND_IDS } from "@/components/dialog-select-file-utils"
import { DialogSelectServer } from "@/components/dialog-select-server"
import { DialogSettings } from "@/components/dialog-settings"
import { useCommand, type CommandOption } from "@/context/command"
import { ConstrainDragXAxis, getDraggableId } from "@/utils/solid-dnd"
import { DialogSelectDirectory } from "@/components/dialog-select-directory"
import { DialogEditProject } from "@/components/dialog-edit-project"
import { DialogSelectTheme } from "@/components/dialog-select-theme"
import { themeOptionCurrent, themeOptionIDs, themeOptionName, themeOptionTarget } from "@/components/theme-options"
import { DialogSwitchProject } from "@/components/dialog-switch-project"
import { DialogTransferSession } from "@/components/dialog-transfer-session"
import { DialogRecentSessions } from "@/components/dialog-recent-sessions"
import { DebugBar } from "@/components/debug-bar"
import { QuickAssistant } from "@/components/quick-assistant"
import { resolveDropComposer } from "@/components/prompt-input/composer-boundary"
import { Titlebar } from "@/components/titlebar"
import { Spinner } from "@opencode-ai/ui/spinner"
import { projectsKey, ServerConnection, useServer } from "@/context/server"
import { useLanguage, type Locale } from "@/context/language"
import { dict as enDict } from "@/i18n/en"
import {
  canonicalWorkspaceDir,
  displayName,
  effectiveWorkspaceOrder,
  errorMessage,
  findImChannelByDirectory,
  collectForkGroupSessions,
  groupSessionsWithForks,
  imChannelMetaKey,
  imChannelProject,
  isInitialSessionLoad,
  latestProjectSession,
  latestRootSession,
  permissionAlertUsesToast,
  projectOwner,
  resolveNewSessionDirectory,
  resolveChannelDirectory,
  sessionByOneBasedIndex,
  shouldPreferSidebarForNewSession,
  sortedProjectSessions,
  sameWorkspacePath,
  sortedRootSessions,
  stripScheduledSessionTitle,
  waitForMatch,
  workspaceKey,
  workspacePathContext,
  workspacePathAliases,
} from "./layout/helpers"
import {
  domainFromDirectory,
  extraAgentActive,
  enabledExtraAgents,
  extraAgentByDirectory,
  extraAgentConfig,
  extraAgentDir,
  extraAgentLabelKey,
  extraAgentProject,
  isExtraAgentDirectory,
  mainDomain,
  sidebarExtraAgents,
} from "./layout/extra-agents"
import {
  collectNewSessionDeepLinks,
  collectOpenProjectDeepLinks,
  deepLinkEvent,
  drainPendingDeepLinks,
} from "./layout/deep-links"
import { createInlineEditorController } from "./layout/inline-editor"
import { PRESENT_TASK_OPEN_EVENT, type PresentedTaskOpenRequest } from "./layout/open-task"
import {
  ImChannelSidebar,
  LocalWorkspace,
  SortableWorkspace,
  WorkspaceDragOverlay,
  type WorkspaceSidebarContext,
} from "./layout/sidebar-workspace"
import {
  ProjectDragOverlay,
  RemoteServerProject,
  SortableProject,
  ProjectSessionSwitchCue,
  type ProjectSidebarContext,
} from "./layout/sidebar-project"
import {
  createSessionSwitchTrackerState,
  stepSessionSwitchTracker,
  type SessionSwitchEvent,
} from "./layout/sidebar-project-helpers"
import { mergeRailProjects, type RailServerGroup } from "./layout/rail-servers"
import { createSshServersState, waitForSshServerReady } from "@/ssh/state"
import { sshConnectionKey, sshServerLabel } from "@/ssh/target"
import { SidebarContent } from "./layout/sidebar-shell"
import { ScoopJoin } from "./layout/scoop-join"
import { ProjectTaskDetailDialog, ProjectTasksPanel, type ProjectTaskEditorStash } from "./layout/project-tasks-panel"
import {
  ScheduledTaskFormDialog,
  ScheduledTasksPanel,
  type ScheduledTaskEditorStash,
} from "./layout/scheduled-tasks-panel"
import { AgentsMdDialog } from "@/components/agents-md-dialog"
import { visibleSidebarActionCount } from "./layout/sidebar-quick-actions"
import { NotificationBell } from "./layout/notification-bell"
import {
  panelStashId,
  projectTaskEditorStashId,
  scheduledEditorStashId,
  stashRailEntry,
  unstashRailEntry,
  type SidebarPanelKind,
  type StashedRailEntry,
  type StashedSidebarPanel,
} from "./layout/sidebar-panel-stash"
import { animateToSidebarStash } from "./layout/sidebar-panel-stash-motion"

const QUICK_ASSISTANT_DIR = "quick-assistant"

function joinPath(root: string, child: string) {
  const slash = /^[A-Za-z]:\\|\\\\/.test(root) || root.includes("\\") ? "\\" : "/"
  return root.replace(/[\\/]+$/, "") + slash + child
}

type SidebarQuickAction = {
  icon: IconName
  label: string
  onSelect: () => void
  disabled?: boolean
}

function SidebarQuickActions(props: { primary: SidebarQuickAction; actions: SidebarQuickAction[]; moreLabel: string }) {
  const [visibleCount, setVisibleCount] = createSignal(props.actions.length)
  let ref: HTMLDivElement | undefined

  onMount(() => {
    const observer = new ResizeObserver((entries) => {
      const width = ref?.getBoundingClientRect().width ?? 0
      const next = visibleSidebarActionCount(width, props.actions.length)
      if (next === visibleCount()) return
      console.debug(
        `[sidebar-actions] resize width=${Math.round(width)} actions=${props.actions.length} visible=${next} overflow=${props.actions.length - next}`,
      )
      setVisibleCount(next)
    })
    observer.observe(ref!)
    onCleanup(() => observer.disconnect())
  })

  const visible = createMemo(() => props.actions.slice(0, visibleCount()))
  const overflow = createMemo(() => props.actions.slice(visible().length))

  return (
    <div ref={ref} class="sidebar-actions">
      <Tooltip placement="bottom" value={props.primary.label}>
        <IconButton
          icon={props.primary.icon}
          variant="ghost"
          size="large"
          class="sidebar-action-button sidebar-action-button-primary size-10 shrink-0"
          aria-label={props.primary.label}
          onClick={props.primary.onSelect}
        />
      </Tooltip>
      <For each={visible()}>
        {(action) => (
          <Tooltip placement="bottom" value={action.label}>
            <IconButton
              icon={action.icon}
              variant="ghost"
              size="large"
              class="sidebar-action-button size-10 shrink-0"
              aria-label={action.label}
              disabled={action.disabled}
              onClick={action.onSelect}
            />
          </Tooltip>
        )}
      </For>
      <Show when={overflow().length > 0}>
        <DropdownMenu modal>
          <DropdownMenu.Trigger
            as={IconButton}
            icon="dot-grid"
            variant="ghost"
            size="large"
            class="sidebar-action-button size-10 shrink-0"
            aria-label={props.moreLabel}
          />
          <DropdownMenu.Portal>
            <DropdownMenu.Content class="mt-1">
              <For each={overflow()}>
                {(action) => (
                  <DropdownMenu.Item disabled={action.disabled} onSelect={action.onSelect}>
                    <Icon name={action.icon} class="size-4 shrink-0 text-icon-base" />
                    <DropdownMenu.ItemLabel>{action.label}</DropdownMenu.ItemLabel>
                  </DropdownMenu.Item>
                )}
              </For>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu>
      </Show>
    </div>
  )
}

/**
 * Renders nothing; exposes a `useDialog()` handle whose owner sits inside
 * `SessionTabsProvider`. Dialogs re-shown through it keep the context the
 * sidebar panels had when they stashed themselves (e.g. `useSessionTabs`).
 */
function DialogRestoreHost(props: { onReady: (dialog: ReturnType<typeof useDialog>) => void }): null {
  const dialog = useDialog()
  onMount(() => props.onReady(dialog))
  return null
}

export default function Layout(props: ParentProps) {
  type CurrentProject = LocalProject & {
    root: string
    entry: string
  }

  const [store, setStore, , ready] = persisted(
    Persist.global("layout.page", ["layout.page.v1"]),
    createStore({
      lastProjectSession: {} as { [directory: string]: { directory: string; id: string; at: number } },
      activeProject: undefined as string | undefined,
      activeWorkspace: undefined as string | undefined,
      workspaceOrder: {} as Record<string, string[]>,
      workspaceName: {} as Record<string, string>,
      workspaceBranchName: {} as Record<string, Record<string, string>>,
      workspaceExpanded: {} as Record<string, boolean>,
      gettingStartedDismissed: false,
      sidebarPanel: "project" as "project" | SidebarPanelKind,
    }),
  )

  // Parked work (minimized sidebar panels, editor dialogs put down mid-edit)
  // is a scratch pad — intentionally NOT persisted, so a restart starts clean.
  const [stash, setStash] = createStore({ items: [] as StashedRailEntry[] })
  // Dialog handle captured inside SessionTabsProvider (see DialogRestoreHost).
  let stashDialog: ReturnType<typeof useDialog> | undefined

  const pageReady = createMemo(() => ready())
  let booted = false

  let scrollContainerRef: HTMLDivElement | undefined
  let dialogRun = 0
  let dialogDead = false

  const params = useParams()
  const globalSDK = useGlobalSDK()
  const globalSync = useGlobalSync()
  const layout = useLayout()
  const layoutReady = createMemo(() => layout.ready())
  const platform = usePlatform()
  const updateAvailable = createUpdateNotification(platform)
  const settings = useSettings()
  const server = useServer()
  const notification = useNotification()
  const permission = usePermission()
  const location = useLocation<ConfigReturnTarget>()
  const navigate = useNavigate()
  setNavigate(navigate)
  const providers = useProviders()
  const dialog = useDialog()
  const command = useCommand()
  const theme = useTheme()
  const language = useLanguage()
  const desktopSidebar = createMediaQuery("(min-width: 1280px)")
  const [reloadingBackend, setReloadingBackend] = createSignal(false)
  createEffect(() => {
    if (!import.meta.env.DEV) return
    if (platform.platform !== "desktop") return
    console.debug("[layout] debug bar disabled on desktop dev")
  })
  type DictKey = keyof typeof enDict
  const kw = (...keys: DictKey[]) => (language.locale() === "en" ? undefined : keys.map((k) => enDict[k]).join(" "))
  // Keep the route slug, resolved directory, and comparison key separate.
  // Most bugs in the project rail/sidebar flow came from mixing these layers.
  const routeSlug = createMemo(() => params.dir)
  const initialDirectory = decode64(routeSlug())
  const routeDir = createMemo(() => {
    const slug = routeSlug()
    if (!slug) return ""
    const dir = decode64(slug)
    if (!dir) return ""
    // Prefer the synced child directory because the raw route value may be a
    // non-canonical path that later resolves to a normalized worktree path.
    return canonicalWorkspaceDir(dir, globalSync.peek(dir, { bootstrap: false })[0].path.directory)
  })
  // Use this only for equality checks, never as a directory source.
  const routeKey = createMemo(() => workspaceKey(routeDir()))
  // Treat the project rail as having no active directory while the config
  // route is mounted. The URL still carries the project slug so existing
  // resolvers keep working, but the icon should not look "selected".
  const onConfigRoute = createMemo(() => /\/config(?:\/|$)/.test(location.pathname))
  const onSessionRoute = createMemo(() => /\/session(?:\/|$)/.test(location.pathname))
  const onHomeRoute = createMemo(() => location.pathname === "/")
  const sessionDockVisible = createMediaQuery(
    platform.platform === "web" ? "(min-width: 1024px)" : "(min-width: 768px)",
  )
  // Bottom-right floating actions (notification bell + quick assistant) hide
  // when the session content column reaches the viewport edge and would run
  // underneath them. Hidden only while the quick-assistant panel is closed —
  // an open panel is a fixed-position child of the same container.
  let floatingActions: HTMLDivElement | undefined
  const [mainEl, setMainEl] = createSignal<HTMLElement>()
  const floatingGap = createSessionContentGap(mainEl)
  const [floatingWidth, setFloatingWidth] = createSignal(170)
  const [floatingHidden, setFloatingHidden] = createSignal(false)
  const floatingPanelOpen = () =>
    !!floatingActions?.querySelector('[data-component="quick-assistant-panel"]:not([hidden])')
  const updateFloatingHidden = () => {
    // Source control has a full-height action footer at the floating buttons' anchor.
    // Leave the existing gap-based visibility policy intact for the other panels.
    if (onSessionRoute() && sessionDockVisible() && layout.rightPanel.active() === "git") {
      setFloatingHidden(true)
      return
    }
    if (!onSessionRoute() || !floatingGap().measured) {
      setFloatingHidden(false)
      return
    }
    const need = floatingWidth() + 28 // right-5 inset plus a small clearance
    const gap = floatingGap().right
    setFloatingHidden((was) => (was ? gap < need + 8 : gap < need))
  }
  const floatingObserver = new MutationObserver(() => {
    if (floatingPanelOpen()) setFloatingHidden(false)
  })
  const floatingSizer = new ResizeObserver((entries) => {
    const width = entries[0]?.contentRect.width
    if (width) setFloatingWidth(width)
  })
  onCleanup(() => {
    floatingObserver.disconnect()
    floatingSizer.disconnect()
  })

  createEffect(() => {
    onSessionRoute()
    updateFloatingHidden()
    if (floatingPanelOpen()) setFloatingHidden(false)
  })
  createEffect(() => {
    console.debug(
      `[floating-actions] hidden=${String(floatingHidden())} gap=${String(Math.round(floatingGap().right))} measured=${String(floatingGap().measured)} width=${String(Math.round(floatingWidth()))}`,
    )
  })
  const scheduledPanelActive = createMemo(() => store.sidebarPanel === "scheduled")
  const projectTasksPanelActive = createMemo(() => store.sidebarPanel === "projectTasks")
  const [pendingSessionSelection, setPendingSessionSelection] = createSignal<
    { directory: string; id: string } | undefined
  >()
  let pendingSessionSelectionTimer: ReturnType<typeof setTimeout> | undefined
  const sessionRouteMatches = (directory: string, id: string) =>
    params.id === id && workspaceKey(routeDir()) === workspaceKey(directory)

  function clearPendingSessionSelection() {
    setPendingSessionSelection(undefined)
    if (pendingSessionSelectionTimer === undefined) return
    clearTimeout(pendingSessionSelectionTimer)
    pendingSessionSelectionTimer = undefined
  }

  function selectSession(session: Pick<Session, "id" | "directory">) {
    if (sessionRouteMatches(session.directory, session.id)) {
      clearPendingSessionSelection()
      return
    }
    setPendingSessionSelection({ directory: session.directory, id: session.id })
    if (pendingSessionSelectionTimer !== undefined) clearTimeout(pendingSessionSelectionTimer)
    pendingSessionSelectionTimer = setTimeout(() => {
      pendingSessionSelectionTimer = undefined
      setPendingSessionSelection(undefined)
    }, 3000)
  }

  onCleanup(clearPendingSessionSelection)
  createEffect(() => {
    const pending = pendingSessionSelection()
    if (!pending) return
    if (!sessionRouteMatches(pending.directory, pending.id)) return
    clearPendingSessionSelection()
  })
  createEffect(
    on(
      () => [pageReady(), location.pathname] as const,
      ([isReady, pathname]) => {
        if (!isReady) return
        if (!/\/(?:config|scheduled|project-tasks|session)(?:\/|$)/.test(pathname)) return
        if (untrack(() => store.sidebarPanel) === "project") return
        setStore("sidebarPanel", "project")
      },
    ),
  )
  const canConfigureExtraAgents = createMemo(
    () =>
      platform.platform === "desktop" &&
      !!(
        platform.getOpenclawConfig ||
        platform.getHermesConfig ||
        platform.getGenericagentConfig ||
        platform.cliAgents
      ),
  )
  const availableThemeEntries = createMemo(() => theme.ids().map((id) => [id, theme.themes()[id]] as const))
  const colorSchemeOrder: ColorScheme[] = ["system", "light", "dark"]
  const colorSchemeKey: Record<ColorScheme, "theme.scheme.system" | "theme.scheme.light" | "theme.scheme.dark"> = {
    system: "theme.scheme.system",
    light: "theme.scheme.light",
    dark: "theme.scheme.dark",
  }
  const colorSchemeLabel = (scheme: ColorScheme) => language.t(colorSchemeKey[scheme])
  const waitServer = (key: ServerConnection.Key) =>
    waitForMatch(
      () => server.key,
      (value) => value === key,
    )
  const [state, setState] = createStore({
    autoselect: !initialDirectory,
    busyWorkspaces: {} as Record<string, boolean>,
    scrollSessionKey: undefined as string | undefined,
    nav: undefined as HTMLElement | undefined,
    sortNow: Date.now(),
    sizing: false,
    previewSidebarWidth: undefined as number | undefined,
  })

  const [findbar, setFindbar] = createStore({
    open: false,
    q: "",
  })
  const [switching, setSwitching] = createSignal<string | undefined>()
  let findInput: HTMLInputElement | undefined

  const closeFindbar = () => {
    setFindbar("open", false)
  }

  const openFindbar = (seed?: string) => {
    const q = seed?.trim() || findbar.q
    if (triggerFileFind("open", q || undefined)) {
      closeFindbar()
      return
    }
    if (!platform.find) return
    setFindbar({ open: true, q })
    queueMicrotask(() => {
      findInput?.focus()
      findInput?.select()
    })
  }

  const runFindbar = (dir: 1 | -1) => {
    if (triggerFileFind(dir === 1 ? "next" : "previous")) {
      closeFindbar()
      return
    }
    const q = findbar.q.trim()
    if (!q) return
    void platform.find?.(q, dir)
  }

  const findbarKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      closeFindbar()
      return
    }
    if (event.key !== "Enter") return
    event.preventDefault()
    event.stopPropagation()
    runFindbar(event.shiftKey ? -1 : 1)
  }

  const editor = createInlineEditorController()
  const setBusy = (directory: string, value: boolean) => {
    const key = workspaceKey(directory)
    if (value) {
      setState("busyWorkspaces", key, true)
      return
    }
    setState(
      "busyWorkspaces",
      produce((draft) => {
        delete draft[key]
      }),
    )
  }
  const isBusy = (directory: string) => !!state.busyWorkspaces[workspaceKey(directory)]
  const sortNow = () => state.sortNow
  let sizet: number | undefined
  let sortNowInterval: ReturnType<typeof setInterval> | undefined
  const sortNowTimeout = setTimeout(
    () => {
      setState("sortNow", Date.now())
      sortNowInterval = setInterval(() => setState("sortNow", Date.now()), 60_000)
    },
    60_000 - (Date.now() % 60_000),
  )

  onCleanup(() => {
    dialogDead = true
    dialogRun += 1
    clearTimeout(sortNowTimeout)
    if (sortNowInterval) clearInterval(sortNowInterval)
    if (sizet !== undefined) clearTimeout(sizet)
  })

  onMount(() => {
    const stop = () => {
      setState("sizing", false)
      setState("previewSidebarWidth", undefined)
    }
    const blur = () => reset()
    const hide = () => {
      if (document.visibilityState !== "hidden") return
      reset()
    }
    window.addEventListener("pointerup", stop)
    window.addEventListener("pointercancel", stop)
    window.addEventListener("blur", stop)
    window.addEventListener("blur", blur)
    document.addEventListener("visibilitychange", hide)
    onCleanup(() => {
      window.removeEventListener("pointerup", stop)
      window.removeEventListener("pointercancel", stop)
      window.removeEventListener("blur", stop)
      window.removeEventListener("blur", blur)
      document.removeEventListener("visibilitychange", hide)
    })
  })

  const sidebarExpanded = createMemo(() => layout.sidebar.opened())
  const sidebarReduced = createMemo(() => false)
  const reset = () => undefined

  createEffect(() => {
    if (!state.autoselect) return
    const dir = params.dir
    if (!dir) return
    const directory = decode64(dir)
    if (!directory) return
    setState("autoselect", false)
  })

  const editorOpen = editor.editorOpen
  const openEditor = editor.openEditor
  const closeEditor = editor.closeEditor
  const setEditor = editor.setEditor
  const InlineEditor = editor.InlineEditor

  const clearSidebarHoverState = () => {
    if (layout.sidebar.opened()) return
    reset()
  }

  const navigateWithSidebarReset = (href: string) => {
    clearSidebarHoverState()
    navigate(href)
    layout.mobileSidebar.hide()
  }

  function cycleTheme(direction = 1) {
    const ids = themeOptionIDs(
      availableThemeEntries().map(([id]) => id),
      theme.mode(),
    )
    if (ids.length === 0) return
    const currentIndex = ids.indexOf(themeOptionCurrent(theme.themeId(), theme.mode()))
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + direction + ids.length) % ids.length
    const nextThemeId = ids[nextIndex]
    theme.setTheme(themeOptionTarget(nextThemeId, theme.themeId(), theme.mode()))
    showToast({
      title: language.t("toast.theme.title"),
      description: themeOptionName(nextThemeId, theme.name(nextThemeId), theme.mode()),
    })
  }

  function cycleColorScheme(direction = 1) {
    const current = theme.colorScheme()
    const currentIndex = colorSchemeOrder.indexOf(current)
    const nextIndex =
      currentIndex === -1 ? 0 : (currentIndex + direction + colorSchemeOrder.length) % colorSchemeOrder.length
    const next = colorSchemeOrder[nextIndex]
    theme.setColorScheme(next)
    showToast({
      title: language.t("toast.scheme.title"),
      description: colorSchemeLabel(next),
    })
  }

  function setLocale(next: Locale) {
    if (next === language.locale()) return
    language.setLocale(next)
    showToast({
      title: language.t("toast.language.title"),
      description: language.t("toast.language.description", { language: language.label(next) }),
    })
  }

  function cycleLanguage(direction = 1) {
    const locales = language.locales
    const currentIndex = locales.indexOf(language.locale())
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + direction + locales.length) % locales.length
    const next = locales[nextIndex]
    if (!next) return
    setLocale(next)
  }

  const useSDKNotificationToasts = () =>
    onMount(() => {
      const toastBySession = new Map<string, number>()
      const acceptRequest = createAttentionRequestTracker()

      const dismissSessionAlert = (sessionKey: string) => {
        const toastId = toastBySession.get(sessionKey)
        if (toastId === undefined) return
        toaster.dismiss(toastId)
        toastBySession.delete(sessionKey)
      }

      const unsub = globalSDK.listenAll((e) => {
        if (e.details?.type === "worktree.ready") {
          setBusy(e.name, false)
          WorktreeState.ready(e.name)
          return
        }

        if (e.details?.type === "worktree.failed") {
          setBusy(e.name, false)
          WorktreeState.failed(e.name, e.details.properties?.message ?? language.t("common.requestFailed"))
          return
        }

        if (
          e.details?.type === "question.replied" ||
          e.details?.type === "question.rejected" ||
          e.details?.type === "permission.replied"
        ) {
          const props = e.details.properties as { sessionID: string }
          const sessionKey = `${e.name}:${props.sessionID}`
          dismissSessionAlert(sessionKey)
          notification.bell.dismissSession(props.sessionID)
          return
        }

        if (e.details?.type !== "permission.asked" && e.details?.type !== "question.asked") return
        const title =
          e.details.type === "permission.asked"
            ? language.t("notification.permission.title")
            : language.t("notification.question.title")
        const icon = e.details.type === "permission.asked" ? ("shield-check" as const) : ("question-mark" as const)
        const directory = e.name
        const quickAssistantDirectory = globalSync.data.path.config
          ? workspaceKey(joinPath(globalSync.data.path.config, QUICK_ASSISTANT_DIR))
          : ""
        if (quickAssistantDirectory && workspaceKey(directory) === quickAssistantDirectory) return
        const props = e.details.properties
        if (e.details.type === "permission.asked" && permission.autoResponds(e.details.properties, directory)) {
          console.debug(`[notification] skipped automatic permission session=${props.sessionID} request=${props.id}`)
          return
        }

        const [store] = globalSync.child(directory, { bootstrap: false })
        const session = store.session.find((s) => s.id === props.sessionID)
        const sessionKey = `${directory}:${props.sessionID}`

        const sessionTitle = session?.title ?? language.t("command.session.new")
        const projectName = getFilename(directory)
        const description =
          e.details.type === "permission.asked"
            ? language.t("notification.permission.description", { sessionTitle, projectName })
            : language.t("notification.question.description", { sessionTitle, projectName })
        const href = `/${base64Encode(directory)}/session/${props.sessionID}`

        if (!acceptRequest(directory, e.details.type, props.id)) {
          console.debug(`[notification] skipped duplicate type=${e.details.type} request=${props.id}`)
          return
        }
        console.debug(`[notification] attention type=${e.details.type} session=${props.sessionID} request=${props.id}`)

        if (e.details.type === "permission.asked") {
          if (settings.sounds.permissionsEnabled()) {
            void playSoundById(settings.sounds.permissions())
          }
          if (settings.notifications.permissions()) {
            void platform.notify(title, description, href, { attention: true })
          }
        }

        if (e.details.type === "question.asked") {
          if (settings.notifications.agent()) {
            void platform.notify(title, description, href, { attention: true })
          }
        }

        const currentSession = params.id
        if (
          e.details.type === "permission.asked" &&
          !permissionAlertUsesToast({
            sessionID: props.sessionID,
            sessions: store.session,
            currentSessionID: workspaceKey(directory) === routeKey() ? currentSession : undefined,
            openSessionIDs: layout.sessionBar
              .all()
              .filter((tab) => workspaceKey(tab.directory) === workspaceKey(directory))
              .map((tab) => tab.id),
          })
        ) {
          console.debug(
            `[notification] permission handled by current view or tab capsule session=${props.sessionID} directory=${directory}`,
          )
          return
        }

        if (workspaceKey(directory) === routeKey() && props.sessionID === currentSession) return
        if (workspaceKey(directory) === routeKey() && session?.parentID === currentSession) return

        dismissSessionAlert(sessionKey)

        // Compact toast is the only live surface for asks (no bell live toast —
        // the entry already lands in the bell's unread list via pushActionNeeded).
        notification.pushActionNeeded({
          type: e.details.type === "permission.asked" ? "permission" : "question",
          directory,
          session: props.sessionID,
          title: sessionTitle,
          live: false,
        })
        const toastId = showCompactToast({
          icon,
          title: sessionTitle,
          duration: 3000,
          goLabel: language.t("notification.action.goToSession"),
          dismissLabel: language.t("common.dismiss"),
          onGo: () => navigate(href),
        })
        toastBySession.set(sessionKey, toastId)
      })
      onCleanup(unsub)

      createEffect(() => {
        const currentSession = params.id
        if (!routeDir() || !currentSession) return
        const sessionKey = `${routeDir()}:${currentSession}`
        dismissSessionAlert(sessionKey)
        const [store] = globalSync.child(routeDir(), { bootstrap: false })
        const childSessions = store.session.filter((s) => s.parentID === currentSession)
        for (const child of childSessions) {
          dismissSessionAlert(`${routeDir()}:${child.id}`)
        }
      })
    })

  useSDKNotificationToasts()

  function scrollToSession(sessionId: string, sessionKey: string) {
    if (!scrollContainerRef) return
    if (state.scrollSessionKey === sessionKey) return
    const element = scrollContainerRef.querySelector(`[data-session-id="${sessionId}"]`)
    if (!element) return
    const containerRect = scrollContainerRef.getBoundingClientRect()
    const elementRect = element.getBoundingClientRect()
    if (elementRect.top >= containerRect.top && elementRect.bottom <= containerRect.bottom) {
      setState("scrollSessionKey", sessionKey)
      return
    }
    setState("scrollSessionKey", sessionKey)
    element.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }

  function resolveProject(directory: string | undefined) {
    if (!directory) return
    const extra = extraAgentByDirectory(directory)
    if (extra) {
      return {
        extra: extra.directory,
        project: extraAgentProject(extra.id),
        root: extra.directory,
      }
    }

    // IM channels are independent session domains (like extra agents), not
    // nested filters under OpenCode project lists.
    const im = findImChannelByDirectory(
      directory,
      globalSync.data.config.channels,
      globalSync.data.path.config || "",
      globalSync.data.path.home || "",
    )
    if (im) {
      return {
        extra: im.directory,
        project: imChannelProject(im.name, im.directory),
        root: im.directory,
      }
    }

    const projects = layout.projects.list()
    const owner = projectOwner(directory, projects)
    if (owner) return { project: owner.project, root: owner.root }

    const key = workspaceKey(directory)
    const known = Object.entries(store.workspaceOrder).find(
      ([root, dirs]) => workspaceKey(root) === key || dirs.some((item) => workspaceKey(item) === key),
    )
    if (!known) return

    const root = known[0]
    const projectByRoot = projects.find((item) => workspaceKey(item.worktree) === workspaceKey(root))
    return {
      project: projectByRoot,
      root,
    }
  }

  /** Active IM channel when the route directory is a channel work folder. */
  const activeImChannel = createMemo(() =>
    findImChannelByDirectory(
      routeDir(),
      globalSync.data.config.channels,
      globalSync.data.path.config || "",
      globalSync.data.path.home || "",
    ),
  )

  const currentProject = createMemo(() => {
    const active = resolveProject(routeDir())
    if (!active?.project) return
    return {
      ...active.project,
      root: active.root,
      entry: active.extra ?? active.root,
    } satisfies CurrentProject
  })
  // currentProject is rebuilt when project metadata changes. Effects that only
  // care about the route root must not rerun for an equivalent project object.
  const currentProjectRoot = createMemo(() => currentProject()?.root)

  function restoreSessionSidebarProject(source: string) {
    // Rail clicks only preview another project. Session-scoped entry points
    // must resolve their scope again instead of reusing that temporary choice.
    if (!onSessionRoute()) return
    const root = currentProjectRoot() ?? routeDir()
    if (!root) return
    console.debug(
      `[sidebar-project] session-open source=${source} session=${params.id ?? "draft"} selected-root=${layout.sidebar.project() ?? "none"} target-root=${root} route-directory=${routeDir()}`,
    )
    setSidebarProjectRoot(root)
  }

  // Directories the user just closed. The route-registration effect must not
  // immediately re-open them while navigation catches up (especially when the
  // closed tile is a /tmp ↔ /private/tmp alias of the current route).
  const recentlyClosed = new Map<string, number>()
  const markRecentlyClosed = (directory: string) => {
    const at = Date.now()
    for (const alias of workspacePathAliases(directory)) {
      recentlyClosed.set(workspaceKey(alias), at)
    }
  }
  const wasRecentlyClosed = (directory: string) => {
    const now = Date.now()
    for (const [key, at] of recentlyClosed) {
      if (now - at > 5_000) recentlyClosed.delete(key)
    }
    return workspacePathAliases(directory).some((alias) => {
      const at = recentlyClosed.get(workspaceKey(alias))
      return at !== undefined && now - at <= 5_000
    })
  }

  createEffect(
    on(
      () => [pageReady(), globalSync.data.ready, routeDir()] as const,
      ([ready, globalReady, directory]) => {
        // Channel config arrives with the global bootstrap. Waiting prevents an
        // IM work directory from being persisted as an ordinary project first.
        if (!ready || !globalReady || !directory) return
        const im = findImChannelByDirectory(
          directory,
          globalSync.data.config.channels,
          globalSync.data.path.config || "",
          globalSync.data.path.home || "",
        )
        if (im) {
          console.debug(`[layout] skipped IM channel project registration channel=${im.name} directory=${directory}`)
          return
        }
        if (wasRecentlyClosed(directory)) {
          console.debug(`[layout] skipped recently-closed route directory=${directory}`)
          return
        }
        if (resolveProject(directory)) return
        console.debug(`[layout] untracked route stays outside project rail directory=${directory}`)
        sessionTabs.restoreDirectory(directory)
      },
      { defer: true },
    ),
  )

  const currentProjectDirs = createMemo(() => {
    const project = currentProject()
    if (!project) return [] as string[]
    return workspaceIds(project)
  })

  // Signal-based one-shot task: the resource's value was never read (only
  // `.loading` gated startup UI), so a plain signal avoids the createResource
  // machinery without changing the gating behavior.
  const [autoselectDone, setAutoselectDone] = createSignal(false)
  void (async () => {
    try {
      await ready.promise
      await layout.ready.promise
      if (!untrack(() => state.autoselect)) return
      if (onConfigRoute()) {
        console.debug("[layout] skipping auto-selection for config route")
        return
      }
      if (routeDir()) {
        console.debug(`[layout] skipping auto-selection for explicit route directory=${routeDir()}`)
        return
      }

      const list = layout.projects.list()
      const last = server.projects.last()

      if (list.length === 0) {
        // Ownership cutover: do not auto-resurrect a closed project via
        // lastProject. The user must explicitly open a project.
        return
      }

      const next = list.find((project) => project.worktree === last) ?? list[0]
      if (!next) return
      await openProject(next.worktree, true)
    } catch (err) {
      console.warn("[layout] auto-selection failed", err)
    } finally {
      setAutoselectDone(true)
    }
  })()

  const workspaceName = (directory: string, projectId?: string, branch?: string) => {
    const key = workspaceKey(directory)
    const direct = store.workspaceName[key] ?? store.workspaceName[directory]
    if (direct) return direct
    if (!projectId) return
    if (!branch) return
    return store.workspaceBranchName[projectId]?.[branch]
  }

  const setWorkspaceName = (directory: string, next: string, projectId?: string, branch?: string) => {
    const key = workspaceKey(directory)
    setStore("workspaceName", key, next)
    if (!projectId) return
    if (!branch) return
    if (!store.workspaceBranchName[projectId]) {
      setStore("workspaceBranchName", projectId, {})
    }
    setStore("workspaceBranchName", projectId, branch, next)
  }

  const workspaceLabel = (directory: string, branch?: string, projectId?: string) =>
    workspaceName(directory, projectId, branch) ?? branch ?? getFilename(directory)

  const workspaceSetting = createMemo(() => {
    const project = currentProject()
    if (!project) return false
    if (project.vcs !== "git") return false
    return layout.sidebar.workspaces(project.worktree)()
  })

  const visibleSessionDirs = createMemo(() => {
    const project = currentProject()
    if (!project) return [] as string[]
    if (!workspaceSetting()) return [project.worktree]

    const activeDir = routeDir()
    return workspaceIds(project).filter((directory) => {
      const expanded = store.workspaceExpanded[directory] ?? directory === project.worktree
      const active = workspaceKey(directory) === workspaceKey(activeDir)
      return expanded || active
    })
  })

  createEffect(() => {
    if (!pageReady()) return
    if (!layoutReady()) return
    const projects = layout.projects.list()
    for (const [directory, expanded] of Object.entries(store.workspaceExpanded)) {
      if (!expanded) continue
      const project = projectOwner(directory, projects)?.project
      if (!project) continue
      if (project.vcs === "git" && layout.sidebar.workspaces(project.worktree)()) continue
      setStore("workspaceExpanded", directory, false)
    }
  })

  const currentSessions = createMemo(() => {
    globalSync.version
    const now = Date.now()
    const project = currentProject()
    const dirs = !workspaceSetting() && project ? workspaceIds(project) : visibleSessionDirs()
    if (dirs.length === 0) return [] as Session[]

    if (!workspaceSetting()) {
      return sortedProjectSessions(
        dirs.map((dir) => globalSync.child(dir, { bootstrap: false })[0]),
        now,
      )
    }
    const result: Session[] = []
    for (const dir of dirs) {
      const [dirStore] = globalSync.child(dir, { bootstrap: false })
      const dirSessions = sortedRootSessions(dirStore, now)
      result.push(...dirSessions)
    }
    return result
  })

  const projectContentLoading = createMemo(() => {
    // Session selection pending is only for sidebar highlight. Using it here
    // unmounts the session page, which paints a blank frame before remount.
    const pending = switching()
    if (!pending) return false
    const project = currentProject()
    if (!project || workspaceKey(project.root) !== workspaceKey(pending)) return false
    const stores = currentProjectDirs().map((directory) => globalSync.child(directory, { bootstrap: false })[0])
    return isInitialSessionLoad(stores)
  })

  const startup = createMemo(() => {
    const page = pageReady()
    const layout = layoutReady()
    const selecting = !autoselectDone()
    const dir = routeDir()
    if (!page || !layout || selecting) {
      return false
    }
    if (!dir) {
      return true
    }
    const [child] = globalSync.child(dir, { bootstrap: false })
    const sessionCount = child.session.length
    return sessionCount > 0 || child.sessions === "ready" || child.status === "complete"
  })

  createEffect(() => {
    if (booted) return
    if (!startup()) return
    booted = true
    queueMicrotask(() => {
      window.dispatchEvent(new CustomEvent("opencode:startup-interactive"))
    })
  })

  type PrefetchQueue = {
    inflight: Set<string>
    pending: string[]
    pendingSet: Set<string>
    running: number
  }

  const prefetchChunk = 80
  const prefetchConcurrency = 2
  const prefetchPendingLimit = 2
  const prefetchToken = { value: 0 }
  const prefetchAttempts = new Set<string>()
  const prefetchQueues = new Map<string, PrefetchQueue>()

  const PREFETCH_MAX_SESSIONS_PER_DIR = SESSION_CACHE_LIMIT
  const prefetchedByDir = new Map<string, Set<string>>()

  const lruFor = (directory: string) => {
    const existing = prefetchedByDir.get(directory)
    if (existing) return existing
    const created = new Set<string>()
    prefetchedByDir.set(directory, created)
    return created
  }

  const markPrefetched = (directory: string, sessionID: string) => {
    const preserve = new Set(globalSync.session.protectedCaches(directory))
    if (params.id && workspaceKey(directory) === routeKey()) preserve.add(params.id)
    return pickSessionCacheEvictions({
      seen: lruFor(directory),
      keep: sessionID,
      limit: PREFETCH_MAX_SESSIONS_PER_DIR,
      preserve,
      overflowStore: () => globalSync.child(directory, { bootstrap: false })[0],
    })
  }

  createEffect(() => {
    const active = new Set(visibleSessionDirs())
    for (const directory of [...prefetchedByDir.keys()]) {
      if (active.has(directory)) continue
      prefetchedByDir.delete(directory)
    }
  })

  createEffect(() => {
    routeDir()
    globalSDK.url

    prefetchToken.value += 1
    prefetchAttempts.clear()
  })

  createEffect(() => {
    const visible = new Set(visibleSessionDirs())
    for (const [directory, q] of [...prefetchQueues]) {
      if (visible.has(directory)) continue
      clearSessionPrefetchDirectory(directory)
      prefetchedByDir.delete(directory)
      q.pending.length = 0
      q.pendingSet.clear()
      if (q.running === 0) prefetchQueues.delete(directory)
    }
  })

  const queueFor = (directory: string) => {
    const existing = prefetchQueues.get(directory)
    if (existing) return existing

    const created: PrefetchQueue = {
      inflight: new Set(),
      pending: [],
      pendingSet: new Set(),
      running: 0,
    }
    prefetchQueues.set(directory, created)
    return created
  }

  async function prefetchMessages(directory: string, sessionID: string, token: number) {
    return runSessionPrefetch({
      directory,
      sessionID,
      task: (rev) =>
        globalSync.session.messages
          .load({ directory, sessionID, limit: prefetchChunk, mode: "prepend" })
          .then((result) => {
            if (prefetchToken.value !== token) return
            if (!isSessionPrefetchCurrent(directory, sessionID, rev)) return

            const stale = markPrefetched(directory, sessionID)
            if (stale.length > 0) {
              clearSessionPrefetch(directory, stale)
              globalSync.session.clear(directory, stale)
              const [, setStore] = globalSync.child(directory, { bootstrap: false })
              setStore(
                produce((draft) => {
                  dropSessionCaches(draft, stale)
                }),
              )
            }
            const meta = {
              count: result.count,
              cursor: result.cursor,
              complete: result.complete,
              at: Date.now(),
            }
            return meta
          })
          .catch((error) => {
            // A failed prefetch leaves no message cache, so retain a short-lived
            // marker to prevent reactive session updates from immediately requeueing it.
            console.error(
              `[layout] session prefetch failed directory=${directory} sessionID=${sessionID} err=${error instanceof Error ? error.message : String(error)}`,
            )
            if (prefetchToken.value === token && isSessionPrefetchCurrent(directory, sessionID, rev)) {
              setSessionPrefetch({ directory, sessionID, count: 0, complete: false })
            }
            return undefined
          }),
    })
  }

  const pumpPrefetch = (directory: string) => {
    const q = queueFor(directory)
    if (q.running >= prefetchConcurrency) return

    const sessionID = q.pending.shift()
    if (!sessionID) return

    q.pendingSet.delete(sessionID)
    q.inflight.add(sessionID)
    q.running += 1

    const token = prefetchToken.value

    void prefetchMessages(directory, sessionID, token).finally(() => {
      q.running -= 1
      q.inflight.delete(sessionID)
      pumpPrefetch(directory)
    })
  }

  const prefetchSession = (session: Session, priority: "high" | "low" = "low") => {
    // Session records (especially legacy rows in the shared DB) may persist the
    // `directory` with platform-native separators (e.g. "D:\\chat"), while the
    // rest of the app keys workspaces by the normalized forward-slash form via
    // workspaceKey(). Normalize at the entry point so prefetch, the SDK query,
    // and the shared child store land on the same keys as the page's
    // sync.session.sync (which uses sdk.directory).
    const directory = session.directory ? workspaceKey(session.directory) : session.directory
    if (!directory) return
    if (isSessionCold(directory, session.id)) return

    const [store] = globalSync.child(directory, { bootstrap: false })
    const cached = untrack(() => {
      const info = getSessionPrefetch(directory, session.id)
      return shouldSkipSessionPrefetch({
        message: store.message[session.id] !== undefined,
        info,
        chunk: prefetchChunk,
      })
    })
    if (cached) return

    const attemptKey = `${directory}\n${session.id}`
    if (prefetchAttempts.has(attemptKey)) return
    // Session and event writes can re-run this effect before prefetch metadata is
    // observable. One navigation gets one opportunistic request per session.
    prefetchAttempts.add(attemptKey)

    const q = queueFor(directory)
    if (q.inflight.has(session.id)) return
    if (q.pendingSet.has(session.id)) {
      if (priority !== "high") return
      const index = q.pending.indexOf(session.id)
      if (index > 0) {
        q.pending.splice(index, 1)
        q.pending.unshift(session.id)
      }
      return
    }

    const lru = lruFor(directory)
    const known = lru.has(session.id)
    if (!known && lru.size >= PREFETCH_MAX_SESSIONS_PER_DIR && priority !== "high") return

    if (priority === "high") q.pending.unshift(session.id)
    if (priority !== "high") q.pending.push(session.id)
    q.pendingSet.add(session.id)

    while (q.pending.length > prefetchPendingLimit) {
      const dropped = q.pending.pop()
      if (!dropped) continue
      q.pendingSet.delete(dropped)
    }

    pumpPrefetch(directory)
  }

  const warm = (sessions: Session[], index: number) => {
    for (const session of neighboringMessagePrefetch(sessions, index)) prefetchSession(session, "high")
  }

  createEffect(() => {
    const sessions = currentSessions()
    if (sessions.length === 0) return

    if (!params.id) return

    const index = params.id ? sessions.findIndex((s) => s.id === params.id) : 0
    if (index === -1) return

    warm(sessions, index)
  })

  function navigateSessionByOffset(offset: number) {
    const sessions = currentSessions()
    if (sessions.length === 0) return

    const sessionIndex = params.id ? sessions.findIndex((s) => s.id === params.id) : -1

    let targetIndex: number
    if (sessionIndex === -1) {
      targetIndex = offset > 0 ? 0 : sessions.length - 1
    } else {
      targetIndex = (sessionIndex + offset + sessions.length) % sessions.length
    }

    const session = sessions[targetIndex]
    if (!session) return

    prefetchSession(session, "high")
    warm(sessions, targetIndex)

    navigateToSession(session)
  }

  function navigateSessionByIndex(index: number) {
    const sessions = groupSessionsWithForks(currentSessions(), Date.now()).map((group) => group.session)
    const session = sessionByOneBasedIndex(sessions, index)
    if (!session) return

    prefetchSession(session, "high")
    warm(sessions, index - 1)

    navigateToSession(session)
  }

  function navigateProjectByOffset(offset: number) {
    const projects = layout.projects.list()
    if (projects.length === 0) return

    const current = currentProject()?.root
    const fallback = routeDir() ? projectRoot(routeDir()) : undefined
    const active = current ?? fallback
    const index = active ? projects.findIndex((project) => project.worktree === active) : -1

    const target =
      index === -1
        ? offset > 0
          ? projects[0]
          : projects[projects.length - 1]
        : projects[(index + offset + projects.length) % projects.length]
    if (!target) return

    // Warm the full instance in the background; session list loading stays independent.
    globalSync.project.warm(target.worktree)
    openProject(target.worktree)
  }

  function navigateSessionByUnseen(offset: number) {
    const sessions = currentSessions()
    if (sessions.length === 0) return

    const hasUnseen = sessions.some((session) => notification.session.unseenCount(session.id) > 0)
    if (!hasUnseen) return

    const activeIndex = params.id ? sessions.findIndex((s) => s.id === params.id) : -1
    const start = activeIndex === -1 ? (offset > 0 ? -1 : 0) : activeIndex

    for (let i = 1; i <= sessions.length; i++) {
      const index = offset > 0 ? (start + i) % sessions.length : (start - i + sessions.length) % sessions.length
      const session = sessions[index]
      if (!session) continue
      if (notification.session.unseenCount(session.id) === 0) continue

      prefetchSession(session, "high")
      warm(sessions, index)

      navigateToSession(session)
      return
    }
  }

  async function archiveSession(session: Session, extraSessions: readonly Session[] = []) {
    const [rootStore] = globalSync.child(session.directory, { bootstrap: false })
    const candidates = new Map<string, Session>()
    candidates.set(session.id, session)
    for (const extra of extraSessions) {
      if (!candidates.has(extra.id)) candidates.set(extra.id, extra)
    }
    if (extraSessions.length > 0) {
      for (const item of collectForkGroupSessions(session, rootStore.session)) {
        if (!candidates.has(item.id)) candidates.set(item.id, item)
      }
    }
    const targets = Array.from(candidates.values())
    const archivedAt = Date.now()
    console.info(
      `[session-archive] start root=${session.id} dir=${session.directory} count=${targets.length} ids=${targets.map((t) => t.id).join(",")}`,
    )

    const results = await Promise.allSettled(
      targets.map(async (target) => {
        await globalSDK.client.session.update(
          {
            directory: target.directory,
            sessionID: target.id,
            time: { archived: archivedAt },
          },
          { throwOnError: true },
        )
        return target
      }),
    )

    const archived: Session[] = []
    const failed: { target: Session; reason: unknown }[] = []
    for (let i = 0; i < results.length; i++) {
      const result = results[i]
      const target = targets[i]
      if (result.status === "fulfilled") {
        archived.push(result.value)
      } else {
        failed.push({ target, reason: result.reason })
        console.error(
          `[session-archive] failed id=${target.id} dir=${target.directory} error=${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
          result.reason,
        )
      }
    }

    const byDir = new Map<string, Set<string>>()
    for (const item of archived) {
      const set = byDir.get(item.directory)
      if (set) set.add(item.id)
      else byDir.set(item.directory, new Set([item.id]))
    }

    for (const [directory, ids] of byDir) {
      const [, setStore] = globalSync.child(directory)
      setStore(
        produce((draft) => {
          for (const id of ids) {
            const match = Binary.search(draft.session, id, (s) => s.id)
            if (match.found) draft.session.splice(match.index, 1)
          }
        }),
      )
    }

    for (const item of archived) {
      await sessionTabs.remove(
        { directory: item.directory, id: item.id, title: item.title, parentID: item.parentID },
        "archived",
      )
    }

    console.info(`[session-archive] done root=${session.id} archived=${archived.length} failed=${failed.length}`)

    if (failed.length > 0) {
      const first = failed[0].reason
      const description = first instanceof Error ? first.message : String(first)
      showToast({ variant: "error", title: language.t("common.requestFailed"), description })
    }
  }

  function transferSession(session: Session) {
    const sourceRoot = projectRoot(session.directory)
    const client = globalSDK.client
    dialog.show(() => (
      <DialogTransferSession
        title={stripScheduledSessionTitle(session.title)}
        projects={layout.projects.rail().filter((project) => !sameWorkspacePath(project.worktree, sourceRoot))}
        onTransfer={async (targetDirectory, mode) => {
          const [sourceStore] = globalSync.child(session.directory, { bootstrap: false })
          const descendants: Session[] = []
          const queue = [session.id]
          while (queue.length) {
            const parent = queue.shift()!
            for (const child of sourceStore.session.filter((item) => item.parentID === parent)) {
              descendants.push(child)
              queue.push(child.id)
            }
          }
          const { data } = await client.session
            .transfer({
              sessionID: session.id,
              directory: session.directory,
              targetDirectory,
              mode,
            })
            .catch((error: unknown) => {
              if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
                throw new Error(error.message)
              }
              throw error
            })
          if (!data) throw new Error(language.t("common.requestFailed"))
          if (mode === "move") {
            // The backend moves the whole session tree; mirror that for every known descendant.
            const moved = [data, ...descendants.map((child) => ({ ...child, directory: data.directory }))]
            console.info(
              `[session-transfer] moved root=${data.id} children=${descendants.length} from=${session.directory} to=${data.directory}`,
            )
            const ids = new Set(moved.map((item) => item.id))
            for (const [root, recent] of Object.entries(store.lastProjectSession)) {
              if (ids.has(recent.id) && sameWorkspacePath(recent.directory, session.directory)) {
                clearLastProjectSession(root)
              }
            }
            for (const item of moved) {
              layout.sessionBar.setInfo(session.directory, item.id, {
                directory: item.directory,
                title: item.title,
                parentID: item.parentID ?? null,
              })
              sessionTabs.restore(item)
            }
            void globalSync.project.loadSessions(session.directory, { silent: true, force: true })
          }
          void globalSync.project.loadSessions(data.directory, { silent: true, force: true })
          navigateToSession(data)
          showToast({
            variant: "success",
            title: language.t(mode === "move" ? "session.transfer.moved" : "session.transfer.copied"),
          })
        }}
      />
    ))
  }

  async function reloadBackendFromCommand() {
    if (!platform.reloadBackend || reloadingBackend()) return
    setReloadingBackend(true)
    await platform
      .reloadBackend()
      .then(async () => {
        await globalSync.bootstrap()
        requestConfigPageRefresh()
        showToast({
          variant: "success",
          title: language.t("toast.server.reloadBackend.success.title"),
          description: language.t("toast.server.reloadBackend.success.description"),
          duration: 1800,
        })
      })
      .catch((err: unknown) => {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: err instanceof Error ? err.message : String(err),
          duration: 2200,
        })
      })
      .finally(() => setReloadingBackend(false))
  }

  command.register("layout", () => {
    const commands: CommandOption[] = [
      {
        id: "session.new",
        title: language.t("command.session.new"),
        keywords: kw("command.session.new"),
        category: language.t("command.category.session"),
        keybind: "mod+shift+s",
        slash: "new",
        onSelect: (source) => {
          // Home has no project context, so ask which project the session
          // belongs to, then jump straight into its new-session view.
          if (onHomeRoute()) {
            const canPick = layout.projects.list().length > 0 || enabledExtraAgents(server.list).length > 0
            console.debug(
              `[session-new] source=${source ?? "unknown"} route=${location.pathname} home-picker=${canPick}`,
            )
            if (!canPick) return
            dialog.show(
              () => (
                <DialogSwitchProject
                  onSelect={(directory) =>
                    openNewDraft(directory, source ?? "menu", () => {
                      layout.sidebar.close()
                      layout.mobileSidebar.hide()
                    })
                  }
                  current={() => currentProject()?.entry}
                  loadSessions={loadRecentSessions}
                  currentSessionID={() => params.id}
                  onSelectSession={navigateToSession}
                />
              ),
              undefined,
              {
                modal: false,
                preventScroll: false,
              },
            )
            return
          }
          const routeDirectory = routeDir()
          const sessionDirectory =
            params.id && routeDirectory
              ? globalSync
                  .child(routeDirectory, { bootstrap: false })[0]
                  .session.find((session) => session.id === params.id)?.directory
              : undefined
          const sidebarDirectory = layout.sidebar.project()
          const sidebarOpened = layout.sidebar.opened()
          const preferSidebar = shouldPreferSidebarForNewSession(source, sidebarOpened)
          const directory = resolveNewSessionDirectory({
            sessionDirectory,
            routeDirectory,
            sidebarDirectory,
            preferSidebar,
          })
          console.debug(
            `[session-new] source=${source ?? "unknown"} route=${location.pathname} session=${params.id || "none"} session-directory=${sessionDirectory || "none"} route-directory=${routeDirectory || "none"} sidebar-project=${sidebarDirectory || "none"} sidebar-opened=${sidebarOpened} prefer-sidebar=${preferSidebar} target=${directory || "none"}`,
          )
          if (!directory) return
          openNewDraft(directory, source ?? "menu", () => {
            layout.sidebar.close()
            layout.mobileSidebar.hide()
          })
        },
      },
      {
        id: "command.palette",
        title: language.t("command.palette"),
        description: language.t("palette.search.commands"),
        keywords: kw("command.palette"),
        category: language.t("command.category.view"),
        keybind: "mod+shift+p",
        onSelect: (source) => {
          const home = onHomeRoute()
          const newSession = !!params.dir && !!params.draftID && !params.id
          const defaultCommandIds = home ? HOME_COMMAND_IDS : newSession ? NEW_SESSION_COMMAND_IDS : undefined
          console.debug(
            `[command-palette] open source=${source ?? "unknown"} scope=layout home=${home ? "true" : "false"} new-session=${newSession ? "true" : "false"}`,
          )
          dialog.show(() => <DialogSelectFile mode="commands" defaultCommandIds={defaultCommandIds} />, undefined, {
            modal: false,
            preventScroll: false,
          })
        },
      },
      {
        id: "sidebar.toggle",
        title: language.t("command.sidebar.toggle"),
        keywords: kw("command.sidebar.toggle"),
        category: language.t("command.category.view"),
        keybind: "mod+b",
        onSelect: () => {
          // xl breakpoint = 1280px; below that the desktop sidebar is
          // CSS-hidden and the mobile overlay sidebar is used instead.
          if (window.innerWidth < 1280) {
            if (!layout.mobileSidebar.opened()) restoreSessionSidebarProject("sidebar-toggle-mobile")
            layout.mobileSidebar.toggle()
          } else {
            if (!layout.sidebar.opened()) restoreSessionSidebarProject("sidebar-toggle")
            layout.sidebar.toggle()
          }
        },
      },
      {
        id: "projectTask.open",
        title: language.t("command.projectTask.open"),
        description: language.t("command.projectTask.open.description"),
        keywords: kw("command.projectTask.open", "command.projectTask.open.description"),
        category: language.t("command.category.view"),
        // Rail can select a project without navigating (empty session list); allow open then.
        disabled: !params.dir && !layout.sidebar.project(),
        onSelect: () => openProjectTasksPanel(),
      },
      {
        id: "page.find",
        title: language.t("command.page.find"),
        description: language.t("command.page.find.description"),
        keywords: kw("command.page.find", "command.page.find.description"),
        category: language.t("command.category.view"),
        keybind: "mod+f",
        onSelect: () => openFindbar(window.getSelection?.()?.toString().trim() || ""),
      },
      {
        id: "session.content.search",
        title: language.t("command.session.content.search"),
        description: language.t("command.session.content.search.description"),
        keywords: kw("command.session.content.search", "command.session.content.search.description"),
        category: language.t("command.category.session"),
        keybind: "mod+shift+f",
        onSelect: () => {
          const directory = (params.dir ? decode64(params.dir) : undefined) || layout.sidebar.project() || undefined
          dialog.show(() => <DialogSessionContentSearch directory={directory} />, undefined, {
            modal: false,
            preventScroll: false,
          })
        },
      },
      {
        id: "project.open",
        title: language.t("command.project.open"),
        keywords: kw("command.project.open"),
        category: language.t("command.category.project"),
        keybind: "mod+o",
        onSelect: () => chooseProject(),
      },
      {
        id: "project.switch",
        title: language.t("command.project.switch"),
        keywords: kw("command.project.switch"),
        category: language.t("command.category.project"),
        keybind: "mod+t",
        disabled: layout.projects.list().length === 0 && enabledExtraAgents(server.list).length === 0,
        onSelect: () => {
          dialog.show(
            () => (
              <DialogSwitchProject
                onSelect={switchProjectFromDialog}
                onSelectNewSession={openNewSessionFromDialog}
                current={() => currentProject()?.entry}
                loadSessions={loadRecentSessions}
                currentSessionID={() => params.id}
                onSelectSession={navigateToSession}
              />
            ),
            undefined,
            {
              modal: false,
              preventScroll: false,
            },
          )
        },
      },
      {
        id: "project.previous",
        title: language.t("command.project.previous"),
        category: language.t("command.category.project"),
        keybind: "mod+alt+arrowup",
        onSelect: () => navigateProjectByOffset(-1),
      },
      {
        id: "project.next",
        title: language.t("command.project.next"),
        category: language.t("command.category.project"),
        keybind: "mod+alt+arrowdown",
        onSelect: () => navigateProjectByOffset(1),
      },
      {
        id: "provider.connect",
        title: language.t("command.provider.connect"),
        keywords: kw("command.provider.connect"),
        category: language.t("command.category.provider"),
        onSelect: () => connectProvider(),
      },
      {
        id: "server.switch",
        title: language.t("command.server.switch"),
        keywords: kw("command.server.switch"),
        category: language.t("command.category.server"),
        onSelect: () => openServer(),
      },
      {
        id: "server.reloadBackend",
        title: language.t("command.server.reloadBackend"),
        description: language.t("command.server.reloadBackend.description"),
        keywords: kw("command.server.reloadBackend", "command.server.reloadBackend.description"),
        category: language.t("command.category.server"),
        disabled: !platform.reloadBackend || reloadingBackend(),
        onSelect: () => void reloadBackendFromCommand(),
      },
      {
        id: "app.reloadFrontend",
        title: language.t("command.app.reloadFrontend"),
        description: language.t("command.app.reloadFrontend.description"),
        keywords: kw("command.app.reloadFrontend", "command.app.reloadFrontend.description"),
        category: language.t("command.category.view"),
        onSelect: () => {
          console.debug(`[command-palette] reload frontend platform=${platform.platform}`)
          if (platform.runDesktopMenuAction) {
            void platform.runDesktopMenuAction("view.reload")
            return
          }
          window.location.reload()
        },
      },
      {
        id: "settings.open",
        title: language.t("command.settings.open"),
        keywords: kw("command.settings.open"),
        category: language.t("command.category.settings"),
        keybind: "mod+comma",
        onSelect: () => openSettings(),
      },
      {
        id: "config.open",
        title: language.t("command.config.open"),
        keywords: kw("command.config.open"),
        category: language.t("command.category.settings"),
        keybind: "mod+shift+comma",
        onSelect: () => openConfig(),
      },
      {
        id: "project.openInFinder",
        title:
          platform.os === "macos"
            ? language.t("command.project.openInFinder")
            : platform.os === "windows"
              ? language.t("command.project.openInFileExplorer")
              : language.t("command.project.openInFileManager"),
        category: language.t("command.category.project"),
        disabled: !params.dir || (platform.os === "windows" ? !platform.openPath : !platform.openInFinder),
        onSelect: async () => {
          const dir = params.dir ? decode64(params.dir) : null
          if (!dir) return
          if (platform.os === "windows" && platform.openPath) {
            await platform.openPath(dir)
            return
          }
          if (platform.openInFinder) await platform.openInFinder(dir)
        },
      },
      {
        id: "project.openInVscode",
        title: language.t("command.project.openInVscode"),
        keywords: kw("command.project.openInVscode"),
        category: language.t("command.category.project"),
        disabled: !params.dir || (platform.os === "windows" ? !platform.openPath : !platform.openInVscode),
        onSelect: async () => {
          const dir = params.dir ? decode64(params.dir) : null
          if (!dir) return
          if (platform.os === "windows" && platform.openPath) {
            await platform.openPath(dir, "code")
            return
          }
          if (platform.openInVscode) await platform.openInVscode(dir)
        },
      },
      {
        id: "project.openInCursor",
        title: language.t("command.project.openInCursor"),
        keywords: kw("command.project.openInCursor"),
        category: language.t("command.category.project"),
        disabled: !params.dir || !platform.openInEditor,
        onSelect: async () => {
          const dir = params.dir ? decode64(params.dir) : null
          if (dir && platform.openInEditor) await platform.openInEditor("cursor", dir)
        },
      },
      {
        id: "project.openInSublime",
        title: language.t("command.project.openInSublime"),
        keywords: kw("command.project.openInSublime"),
        category: language.t("command.category.project"),
        disabled: !params.dir || !platform.openInEditor,
        onSelect: async () => {
          const dir = params.dir ? decode64(params.dir) : null
          if (dir && platform.openInEditor) await platform.openInEditor("sublime", dir)
        },
      },
      {
        id: "project.openInZed",
        title: language.t("command.project.openInZed"),
        keywords: kw("command.project.openInZed"),
        category: language.t("command.category.project"),
        disabled: !params.dir || !platform.openInEditor,
        onSelect: async () => {
          const dir = params.dir ? decode64(params.dir) : null
          if (dir && platform.openInEditor) await platform.openInEditor("zed", dir)
        },
      },
      {
        id: "project.openInEditor",
        title: language.t("command.project.openInEditor"),
        keywords: kw("command.project.openInEditor"),
        category: language.t("command.category.project"),
        disabled: !params.dir || !platform.openInEditor,
        onSelect: async () => {
          const dir = params.dir ? decode64(params.dir) : null
          if (dir && platform.openInEditor && platform.getDefaultEditor) {
            const editor = (await platform.getDefaultEditor()) || "vscode"
            await platform.openInEditor(editor, dir)
          }
        },
      },
      {
        id: "session.recent",
        title: language.t("command.session.recent"),
        description: language.t("command.session.recent.description"),
        keywords: kw("command.session.recent", "command.session.recent.description"),
        category: language.t("command.category.session"),
        slash: "recent",
        suggested: currentSessions().length > 0 || location.pathname === "/",
        onSelect: () => {
          dialog.show(
            () => (
              <DialogRecentSessions
                load={loadRecentSessions}
                currentSessionID={() => params.id}
                onSelect={navigateToSession}
              />
            ),
            undefined,
            {
              modal: false,
              preventScroll: false,
            },
          )
        },
      },
      {
        id: "session.previous",
        title: language.t("command.session.previous"),
        keywords: kw("command.session.previous"),
        category: language.t("command.category.session"),
        keybind: "alt+arrowup",
        disabled: currentSessions().length === 0,
        onSelect: () => navigateSessionByOffset(-1),
      },
      {
        id: "session.next",
        title: language.t("command.session.next"),
        keywords: kw("command.session.next"),
        category: language.t("command.category.session"),
        keybind: "alt+arrowdown",
        disabled: currentSessions().length === 0,
        onSelect: () => navigateSessionByOffset(1),
      },
      {
        id: "session.previous.unseen",
        title: language.t("command.session.previous.unseen"),
        keywords: kw("command.session.previous.unseen"),
        category: language.t("command.category.session"),
        keybind: "shift+alt+arrowup",
        disabled: currentSessions().length === 0,
        onSelect: () => navigateSessionByUnseen(-1),
      },
      {
        id: "session.next.unseen",
        title: language.t("command.session.next.unseen"),
        keywords: kw("command.session.next.unseen"),
        category: language.t("command.category.session"),
        keybind: "shift+alt+arrowdown",
        disabled: currentSessions().length === 0,
        onSelect: () => navigateSessionByUnseen(1),
      },
      ...[1, 2, 3, 4, 5].map((index) => ({
        id: `session.jump.${index}`,
        title: language.t("command.session.jump", { index }),
        keywords: kw("command.session.jump"),
        category: language.t("command.category.session"),
        keybind: `mod+${index}`,
        disabled: currentSessions().length < index,
        onSelect: () => navigateSessionByIndex(index),
      })),
      {
        id: "session.archive",
        title: language.t("command.session.archive"),
        keywords: kw("command.session.archive"),
        category: language.t("command.category.session"),
        keybind: "mod+shift+backspace",
        disabled: !params.dir || !params.id,
        onSelect: () => {
          const session = currentSessions().find((s) => s.id === params.id)
          if (session) archiveSession(session)
        },
      },
      {
        id: "workspace.new",
        title: language.t("workspace.new"),
        keywords: kw("workspace.new"),
        category: language.t("command.category.workspace"),
        keybind: "mod+shift+w",
        disabled: !workspaceSetting(),
        onSelect: () => {
          const project = currentProject()
          if (!project) return
          return createWorkspace(project)
        },
      },
      {
        id: "workspace.toggle",
        title: language.t("command.workspace.toggle"),
        description: language.t("command.workspace.toggle.description"),
        keywords: kw("command.workspace.toggle", "command.workspace.toggle.description"),
        category: language.t("command.category.workspace"),
        slash: "workspace",
        disabled: !currentProject() || currentProject()?.vcs !== "git",
        onSelect: () => {
          const project = currentProject()
          if (!project) return
          if (project.vcs !== "git") return
          const wasEnabled = layout.sidebar.workspaces(project.worktree)()
          layout.sidebar.toggleWorkspaces(project.worktree)
          showToast({
            title: wasEnabled
              ? language.t("toast.workspace.disabled.title")
              : language.t("toast.workspace.enabled.title"),
            description: wasEnabled
              ? language.t("toast.workspace.disabled.description")
              : language.t("toast.workspace.enabled.description"),
          })
        },
      },
      {
        id: "theme.cycle",
        title: language.t("command.theme.cycle"),
        keywords: kw("command.theme.cycle"),
        category: language.t("command.category.theme"),
        keybind: "mod+shift+t",
        onSelect: () => cycleTheme(1),
      },
      {
        id: "theme.select",
        title: language.t("command.theme.select"),
        keywords: kw("command.theme.select"),
        category: language.t("command.category.theme"),
        onSelect: () => dialog.show(() => <DialogSelectTheme />),
      },
    ]

    for (const id of themeOptionIDs(
      availableThemeEntries().map(([id]) => id),
      theme.mode(),
    )) {
      commands.push({
        id: `theme.set.${id}`,
        title: language.t("command.theme.set", { theme: themeOptionName(id, theme.name(id), theme.mode()) }),
        category: language.t("command.category.theme"),
        onSelect: () => theme.setTheme(themeOptionTarget(id, theme.themeId(), theme.mode())),
      })
    }

    commands.push({
      id: "theme.scheme.cycle",
      title: language.t("command.theme.scheme.cycle"),
      keywords: kw("command.theme.scheme.cycle"),
      category: language.t("command.category.theme"),
      onSelect: () => cycleColorScheme(1),
    })

    for (const scheme of colorSchemeOrder) {
      commands.push({
        id: `theme.scheme.${scheme}`,
        title: language.t("command.theme.scheme.set", { scheme: colorSchemeLabel(scheme) }),
        category: language.t("command.category.theme"),
        onSelect: () => theme.commitPreview(),
        onHighlight: () => {
          theme.previewColorScheme(scheme)
          return () => theme.cancelPreview()
        },
      })
    }

    commands.push({
      id: "language.cycle",
      title: language.t("command.language.cycle"),
      keywords: kw("command.language.cycle"),
      category: language.t("command.category.language"),
      onSelect: () => cycleLanguage(1),
    })

    for (const locale of language.locales) {
      commands.push({
        id: `language.set.${locale}`,
        title: language.t("command.language.set", { language: language.label(locale) }),
        category: language.t("command.category.language"),
        onSelect: () => setLocale(locale),
      })
    }

    if (!platform.remoteMode) return commands
    return commands.filter(
      (item) => !["config.open", "provider.connect", "server.switch", "server.reloadBackend"].includes(item.id),
    )
  })

  function connectProvider() {
    const run = ++dialogRun
    void import("@/components/dialog-select-provider").then((x) => {
      if (dialogDead || dialogRun !== run) return
      dialog.show(() => <x.DialogSelectProvider />)
    })
  }

  function openServer() {
    const run = ++dialogRun
    void import("@/components/dialog-select-server").then((x) => {
      if (dialogDead || dialogRun !== run) return
      dialog.show(() => <x.DialogSelectServer />)
    })
  }

  const configReturnTarget = () =>
    createConfigReturnTarget({
      pathname: location.pathname,
      search: location.search,
      hash: location.hash,
      directory: routeDir(),
      id: params.id,
      draftID: params.draftID,
      session: onSessionRoute(),
    }) ?? resolveConfigReturnTarget(location.state, layout.sessionBar.all(), layout.sessionBar.drafts())

  function openSettings() {
    console.debug(
      `[settings-nav] open-settings pathname=${location.pathname} dir=${params.dir ?? "none"} projects=${layout.projects.list().length}`,
    )
    const run = ++dialogRun
    void import("@/components/dialog-settings").then((x) => {
      if (dialogDead || dialogRun !== run) {
        console.debug(`[settings-nav] open-settings cancelled dead=${dialogDead} run=${dialogRun}/${run}`)
        return
      }
      console.debug("[settings-nav] open-settings show-dialog")
      dialog.show(() => <x.DialogSettings returnTarget={configReturnTarget()} />)
    })
  }

  function openConfig(section?: string, pick?: string) {
    const clickAt = performance.now()
    ;(window as Window & { __configNavClickAt?: number }).__configNavClickAt = clickAt
    console.info(
      `[config-perf] click open-config t=${clickAt.toFixed(1)} pathname=${location.pathname} dir=${params.dir ?? "none"} section=${section ?? "none"} pick=${pick ?? "none"}`,
    )
    const directory =
      params.dir ||
      server.projects.last() ||
      layout.projects.list()[0]?.worktree ||
      globalSync.data.project[0]?.worktree
    const q = new URLSearchParams()
    if (section) q.set("section", section)
    if (pick) q.set("pick", pick)
    const slug = params.dir || (directory ? base64Encode(directory) : undefined)
    const path = slug ? `/${slug}/config` : "/config"
    const next = q.size ? `${path}?${q.toString()}` : path
    const returnTarget = configReturnTarget()
    if (!slug) console.debug("[settings-nav] open-config using global-route reason=no-directory")
    console.info(
      `[config-perf] navigate target=${next} return=${returnTarget?.href ?? "fallback"} sinceClick=${(performance.now() - clickAt).toFixed(1)}ms`,
    )
    batch(() => {
      setStore("sidebarPanel", "project")
      if (platform.platform === "desktop" && layout.sidebar.opened()) {
        layout.sidebar.close()
      }
      navigate(next, { state: returnTarget })
    })
  }

  function pushStashEntry(entry: StashedRailEntry) {
    setStash("items", (items) => stashRailEntry(items, entry))
  }

  function removeStashEntry(id: string) {
    setStash("items", (items) => unstashRailEntry(items, id))
  }

  /** Reopen a parked item without forgetting its restore record. */
  function restoreStashEntry(entry: StashedRailEntry) {
    console.debug(`[sidebar-panel] restore entry id=${entry.id}`)
    try {
      entry.restore()
    } catch (error) {
      console.error(
        `[sidebar-panel] restore failed id=${entry.id} error=${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * Scope a sidebar panel is bound to right now. This follows the sidebar
   * selection (which survives navigation), not the route — the same rule the
   * panel components themselves use for `projectID` / `directory`.
   */
  function activePanelScope(kind: SidebarPanelKind): StashedSidebarPanel {
    const project = sidebarProject()
    return { kind, projectID: project?.id ?? "", directory: project?.root ?? routeDir() }
  }

  /** Opening a panel by any other path takes it off the rail stash. */
  function clearStashedPanel(kind: SidebarPanelKind) {
    const scope = activePanelScope(kind)
    if (!scope.directory) return
    removeStashEntry(panelStashId(kind, scope.directory))
  }

  function openProjectTasksPanel() {
    // Prefer the sidebar-selected project: rail clicks can select a project
    // without navigating when it has no sessions, so params.dir may be empty.
    const directory = layout.sidebar.project() ?? routeDir()
    console.debug(
      `[layout] open-project-tasks directory=${directory || "none"} route-dir=${params.dir ?? "none"} pathname=${location.pathname}`,
    )
    if (!directory) return
    clearStashedPanel("projectTasks")
    setStore("sidebarPanel", "projectTasks")
    layout.sidebar.open()
  }

  function openScheduledPanel() {
    // Same as project tasks: sidebar may have a selected project while the
    // main route is still "/" (no sessions / home empty state).
    const directory = layout.sidebar.project() ?? routeDir()
    console.debug(
      `[layout] open-scheduled directory=${directory || "none"} route-dir=${params.dir ?? "none"} on-session=${onSessionRoute()} pathname=${location.pathname}`,
    )
    if (!directory) return
    clearStashedPanel("scheduled")
    setStore("sidebarPanel", "scheduled")
    layout.sidebar.open()
  }

  /**
   * One-shot jump requested by a chat task card. The panel owning the task opens
   * its detail dialog for the ID and then clears the request.
   */
  const [presentedTaskFocus, setPresentedTaskFocus] = createSignal<{ kind: SidebarPanelKind; taskID: string }>()

  onMount(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<PresentedTaskOpenRequest>).detail
      if (!detail?.taskID) return
      console.debug(`[layout] present-task-open kind=${detail.kind} task=${detail.taskID} session=${detail.sessionID}`)
      restoreSessionSidebarProject("present-task-open")
      if (detail.kind === "project_task") {
        openProjectTasksPanel()
        setPresentedTaskFocus({ kind: "projectTasks", taskID: detail.taskID })
        return
      }
      openScheduledPanel()
      setPresentedTaskFocus({ kind: "scheduled", taskID: detail.taskID })
    }
    window.addEventListener(PRESENT_TASK_OPEN_EVENT, handler as EventListener)
    onCleanup(() => window.removeEventListener(PRESENT_TASK_OPEN_EVENT, handler as EventListener))
  })

  /**
   * Minimize the panel sitting in the sidebar slot: it moves onto the rail
   * stash (under the home button) and the sidebar collapses, freeing the work
   * area. Several panels can be stashed at once and reconnected with one click.
   */
  async function minimizeSidebarPanel(kind: SidebarPanelKind, source: HTMLElement) {
    const scope = activePanelScope(kind)
    console.debug(
      `[sidebar-panel] minimize kind=${kind} directory=${scope.directory || "none"} projectID=${scope.projectID || "none"}`,
    )
    if (!scope.directory) return
    pushStashEntry({
      id: panelStashId(kind, scope.directory),
      label: `${panelKindLabel(kind)} · ${getFilename(scope.directory)}`,
      icon: kind === "scheduled" ? "clock" : "checklist",
      restore: () => restoreSidebarPanel(scope),
    })
    await animateToSidebarStash(source)
    batch(() => {
      setStore("sidebarPanel", "project")
      layout.sidebar.close()
    })
  }

  /** Reopen a minimized panel, restoring the project it was minimized from. */
  function restoreSidebarPanel(scope: StashedSidebarPanel) {
    console.debug(
      `[sidebar-panel] restore kind=${scope.kind} directory=${scope.directory} projectID=${scope.projectID || "none"}`,
    )
    setSidebarProjectRoot(scope.directory)
    batch(() => {
      setStore("sidebarPanel", scope.kind)
      layout.sidebar.open()
    })
  }

  const panelKindLabel = (kind: SidebarPanelKind) =>
    kind === "scheduled" ? language.t("scheduled.title") : language.t("projectTask.title")

  /**
   * Park a scheduled task editor dialog (create or edit) with its form state.
   * Restoring re-shows the dialog from the snapshot; saving supersedes any
   * parked editing session, which the panel dismisses via `onSaved`.
   */
  async function stashScheduledTaskEditor(payload: ScheduledTaskEditorStash, source: HTMLElement) {
    const directory = payload.directory || activePanelScope("scheduled").directory
    if (!directory) return
    const id = scheduledEditorStashId(payload.task?.id, directory)
    const title = payload.snapshot.name.trim() || payload.task?.name || language.t("scheduled.create")
    console.debug(`[sidebar-panel] stash scheduled-editor id=${id} title=${title}`)
    pushStashEntry({
      id,
      label: title,
      icon: "clock",
      restore: () => {
        console.debug(`[sidebar-panel] restore scheduled-editor id=${id}`)
        ;(stashDialog ?? dialog).show(() => (
          <ScheduledTaskFormDialog
            task={payload.task}
            projectID={payload.projectID}
            projectName={payload.projectName}
            directory={payload.directory}
            initialState={payload.snapshot}
            minimizeLabel={language.t("sidebar.panels.minimize")}
            onMinimize={(snapshot, nextSource) => stashScheduledTaskEditor({ ...payload, snapshot }, nextSource)}
            onSaved={() => Promise.resolve()}
          />
        ))
      },
    })
    await animateToSidebarStash(source)
  }

  /** Park a project task detail dialog with its draft editing state. */
  async function stashProjectTaskEditor(payload: ProjectTaskEditorStash, source: HTMLElement) {
    const directory = payload.directory
    if (!directory) return
    const id = projectTaskEditorStashId(payload.task.id, directory)
    console.debug(`[sidebar-panel] stash project-task-editor id=${id} title=${payload.task.title}`)
    pushStashEntry({
      id,
      label: payload.task.title,
      icon: "sticky-note",
      restore: () => {
        console.debug(`[sidebar-panel] restore project-task-editor id=${id}`)
        ;(stashDialog ?? dialog).show(() => (
          <ProjectTaskDetailDialog
            task={payload.task}
            directory={payload.directory}
            projectName={payload.projectName}
            client={globalSDK.createClient({ directory: payload.directory.replace(/\\/g, "/"), throwOnError: true })}
            initialState={payload.snapshot}
            minimizeLabel={language.t("sidebar.panels.minimize")}
            onMinimize={(snapshot, nextSource) => stashProjectTaskEditor({ ...payload, snapshot }, nextSource)}
            onChanged={() => Promise.resolve()}
          />
        ))
      },
    })
    await animateToSidebarStash(source)
  }

  function imChannelMeta(type: string) {
    const key = imChannelMetaKey(type)
    const label = language.t(key)
    console.debug(`[layout] imChannelMeta type=${type} key=${key} label=${label}`)
    return label
  }

  /** Resolve the channel's own work directory (not an OpenCode project). */
  function channelWorkDirectory(name: string, entry?: { directory?: string } | null): string {
    const home = globalSync.data.path.home || ""
    const configDir = globalSync.data.path.config || ""
    return resolveChannelDirectory(name, entry?.directory, configDir, home)
  }

  let sidebarDomainRequest = 0

  /**
   * Select an IM session list without changing the current page or its tabs,
   * just like selecting a project on the rail.
   */
  async function openImChannel(name: string) {
    const request = ++sidebarDomainRequest
    const current = sidebarImChannel()?.name
    console.debug(`[layout] openImChannel request=${request} name=${name} current=${current ?? "none"}`)
    const entry = globalSync.data.config.channels?.[name]
    if (!entry || entry.enabled === false) {
      console.debug(`[layout] openImChannel unavailable name=${name} enabled=${entry?.enabled}`)
      showToast({
        title: language.t("sidebar.im.toast.unavailable"),
        description: language.t("sidebar.im.toast.configure"),
        actions: [
          {
            label: language.t("config.channels.title"),
            onClick: () =>
              openConfig(
                "channels",
                entry?.type === "discord"
                  ? "channels:discord"
                  : entry?.type === "qq"
                    ? "channels:qq"
                    : entry?.type === "wechat"
                      ? "channels:wechat"
                      : "channels:feishu",
              ),
          },
        ],
      })
      return
    }

    const dir = channelWorkDirectory(name, entry)
    if (current === name && store.sidebarPanel === "project" && layout.sidebar.opened()) {
      console.debug(`[layout] openImChannel collapse name=${name} directory=${dir} navigated=false`)
      layout.sidebar.close()
      return
    }

    console.debug(`[layout] openImChannel workdir=${dir}`)
    sessionTabs.cancelNavigation("im-channel-selected")
    // The sidebar selection is independent of the session route. Going through
    // ProjectIndexRoute here would create a draft just for opening the list.
    batch(() => {
      setSidebarProjectRoot(dir)
      setStore("sidebarPanel", "project")
      layout.sidebar.open()
    })
    console.debug(
      `[sidebar-project] select-im-domain directory=${dir} route-directory=${routeDir() || "none"} navigated=false`,
    )

    const loadStartedAt = performance.now()
    console.debug(`[layout] openImChannel load-start name=${name} directory=${dir}`)
    try {
      await globalSync.project.loadSessions(dir, { silent: true })
      console.debug(
        `[layout] openImChannel load-end name=${name} directory=${dir} elapsed=${(performance.now() - loadStartedAt).toFixed(1)}ms`,
      )
    } catch (error) {
      console.error(
        `[layout] openImChannel load-error name=${name} directory=${dir} error=${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (request !== sidebarDomainRequest) {
      console.debug(
        `[layout] openImChannel stale request=${request} current-request=${sidebarDomainRequest} name=${name} directory=${dir}`,
      )
      return
    }

    const [child] = globalSync.child(dir, { bootstrap: false })
    console.debug(
      `[layout] openImChannel opened name=${name} type=${entry.type} count=${child.session.length} route-directory=${routeDir() || "none"} navigated=false`,
    )
  }

  function openExtraAgent(id: Parameters<typeof extraAgentDir>[0]) {
    const request = ++sidebarDomainRequest
    console.debug(
      `[layout] open extra agent request=${request} id=${id} current=${server.current?.integration ?? "none"} directory=${routeDir() || "none"}`,
    )
    const conn = server.list.find((item) => item.integration === id)
    if (!conn) {
      const cfg = extraAgentConfig(id)
      showToast({
        title: `${language.t(extraAgentLabelKey(id) as keyof typeof enDict)} ${language.t("config.claws.badge.disabled")}`,
        description: language.t("config.claws.field.enabledDescription"),
        actions: cfg
          ? [
              {
                label: language.t("config.claws.title"),
                onClick: () => openConfig(cfg.section, cfg.pick),
              },
            ]
          : undefined,
      })
      return
    }
    const directory = extraAgentDir(id)
    sessionTabs.cancelNavigation("extra-agent-selected")
    setSidebarProjectRoot(directory)
    setStore("sidebarPanel", "project")
    layout.sidebar.open()
    console.debug(`[sidebar-project] select-extra-domain request=${request} id=${id} directory=${directory}`)
    if (
      extraAgentActive(id, {
        directory: routeDir(),
        integration: server.current?.integration,
        pathname: location.pathname,
      })
    ) {
      console.debug(
        `[layout] extra agent already active id=${id} directory=${routeDir() || "none"} path=${location.pathname}`,
      )
      return
    }
    console.debug(`[layout] navigate to extra agent request=${request} id=${id} directory=${directory}`)
    void navigateToProject(directory, { sidebarDomainRequest: request })
  }

  function projectRoot(directory: string) {
    return resolveProject(directory)?.root ?? directory
  }

  function activeProjectRoot(directory: string) {
    return currentProject()?.root ?? projectRoot(directory)
  }

  function cachedProjectSession(root: string) {
    const project = layout.projects.list().find((item) => workspaceKey(item.worktree) === workspaceKey(root))
    if (!project) return

    const dirs = workspaceIds(project)
    if (dirs.length === 0) return

    const recent = store.lastProjectSession[root]
    const known =
      recent && dirs.some((item) => workspaceKey(item) === workspaceKey(recent.directory)) ? recent : undefined
    const stores = dirs.map((item) => globalSync.child(item, { bootstrap: false })[0])
    const session = latestProjectSession(
      {
        root,
        dirs,
        recent: known,
        stores,
      },
      Date.now(),
    )
    return session
  }

  function warmProjectSessions(root: string) {
    const [child] = globalSync.child(root, { bootstrap: false })
    if (child.sessions === "ready" || child.sessions === "loading") return
    void globalSync.project.loadSessions(root, { silent: true })
    globalSync.project.warm(root)
  }

  function rememberSessionRoute(directory: string, id: string, root = activeProjectRoot(directory)) {
    const current = store.lastProjectSession[root]
    if (current?.id === id && workspaceKey(current.directory) === workspaceKey(directory)) return root
    setStore("lastProjectSession", root, { directory, id, at: Date.now() })
    return root
  }

  function clearLastProjectSession(root: string) {
    if (!store.lastProjectSession[root]) return
    setStore(
      "lastProjectSession",
      produce((draft) => {
        delete draft[root]
      }),
    )
  }

  function openAncestorSessionTabs(directory: string, parentID: string, sessions: Session[]) {
    const byID = new Map(sessions.map((session) => [session.id, session]))
    const key = workspaceKey(directory)
    const openIDs = new Set(
      layout.sessionBar
        .all()
        .filter((tab) => workspaceKey(tab.directory) === key)
        .map((tab) => tab.id),
    )
    const chain = collectMissingAncestorTabs(openIDs, parentID, byID)
    for (const item of chain.reverse()) {
      sessionTabs.ensureOpen({ directory, id: item.id, title: item.title, parentID: item.parentID })
    }
    if (chain.length > 0) {
      console.debug(
        `[session-bar] opened ${chain.length} ancestor tab(s) for subagent session parent=${parentID} directory=${directory}`,
      )
    }
  }

  async function ensureSessionBarMeta(directory: string, id: string) {
    console.debug(`[session-bar] ensure meta start directory=${directory} id=${id}`)
    try {
      const seen = new Set<string>()
      let currentID: string | undefined = id
      let lookupDirectory = directory
      while (currentID && !seen.has(currentID)) {
        const sessionID: string = currentID
        seen.add(sessionID)
        console.debug(`[session-bar] ensure meta lookup directory=${lookupDirectory} id=${sessionID}`)
        const value = await globalSync.session.info.ensure(lookupDirectory, sessionID)
        if (!value) {
          console.debug(`[session-bar] ensure meta miss directory=${lookupDirectory} id=${sessionID}`)
          return
        }
        const canonicalDirectory = value.directory || lookupDirectory
        sessionTabs.updateMeta(lookupDirectory, currentID, {
          directory: canonicalDirectory,
          title: value.title,
          parentID: value.parentID ?? null,
        })
        console.debug(
          `[session-bar] ensure meta ok id=${currentID} lookup-directory=${lookupDirectory} canonical-directory=${canonicalDirectory} parentID=${value.parentID ?? "null"} title=${value.title?.slice(0, 40) ?? ""}`,
        )
        if (currentID === id && !sameWorkspacePath(canonicalDirectory, directory)) {
          const activeWrongRoute = params.id === id && sameWorkspacePath(routeDir(), directory)
          console.warn(
            `[session-bar] canonical directory mismatch id=${id} route-directory=${directory} session-directory=${canonicalDirectory} active=${activeWrongRoute}`,
          )
          if (activeWrongRoute) {
            console.debug(`[session-bar] redirect canonical session id=${id} directory=${canonicalDirectory}`)
            navigateWithSidebarReset(`/${base64Encode(canonicalDirectory)}/session/${id}`)
          }
        }
        lookupDirectory = canonicalDirectory
        currentID = value.parentID
      }
    } catch (error) {
      console.debug(`[session-bar] ensure meta error directory=${directory} id=${id}`, error)
      const value = error as { status?: unknown; cause?: { status?: unknown }; response?: { status?: unknown } }
      const status = value?.status ?? value?.cause?.status ?? value?.response?.status
      if (status === 404) {
        // A 404 only proves deletion on the server that owns the session. A
        // restored route can point at another server's session (e.g. reload
        // while an SSH tab was active): switch there instead of evicting.
        const tab = layout.sessionBar.all().find((item) => item.id === id)
        const owner = tab ? layout.sessionBar.owner(tab) : undefined
        const main = server.domain === mainDomain ? server.key : server.lastNonExtraAgent
        if (!extraAgentByDirectory(directory) && (!owner || owner !== main)) {
          console.debug(
            `[session-tabs] session miss on non-owner directory=${directory} id=${id} owner=${owner ?? "unknown"} active=${main ?? "none"}`,
          )
          if (owner) void activateServer(owner as ServerConnection.Key).catch((err) => serverSwitchFailed(owner, err))
          return
        }
        console.debug(`[session-tabs] authoritative session miss directory=${directory} id=${id}`)
        await sessionTabs.remove({ directory, id }, "deleted")
      }
    }
  }

  const currentSessionTabsRoute = (): SessionTabsRoute => ({
    pathname: location.pathname,
    href: `${location.pathname}${location.search}${location.hash}`,
    state: location.state,
    directory: routeDir(),
    id: params.id,
    draftID: params.draftID,
    session: onSessionRoute(),
  })

  const prepareSessionTabsTarget = async (target: SessionTabsTarget) => {
    if (target.type !== "session" && target.type !== "draft") return
    const extra = extraAgentByDirectory(target.directory)
    if (extra) {
      const conn = server.list.find((item) => item.integration === extra.id)
      if (!conn) throw new Error(`Missing server connection for ${extra.id}`)
      const key = ServerConnection.key(conn)
      server.setActive(key)
      const matched = await waitForMatch(
        () => server.key,
        (value) => value === key,
      )
      if (!matched) throw new Error(`Timed out selecting server ${key}`)
      return
    }
    // Session tabs from every server share one bar: opening one owned by
    // another server switches to it first.
    const tab =
      target.type === "session"
        ? layout.sessionBar.all().find((item) => item.id === target.id)
        : layout.sessionBar.drafts().find((item) => item.id === target.id)
    const owner = tab ? layout.sessionBar.owner(tab) : undefined
    const main = server.domain === mainDomain ? server.key : server.lastNonExtraAgent
    if (owner && owner !== main) {
      console.debug(`[session-tabs] prepare switch-server target=${target.type}:${target.id} owner=${owner} active=${main}`)
      try {
        await activateServer(owner as ServerConnection.Key)
      } catch (error) {
        serverSwitchFailed(owner, error)
        throw error
      }
      return
    }
    if (server.domain === mainDomain) return
    const key = server.lastNonExtraAgent
    if (!key) throw new Error("Missing main server connection")
    server.setActive(key)
    const matched = await waitForMatch(
      () => server.key,
      (value) => value === key,
    )
    if (!matched) throw new Error(`Timed out selecting server ${key}`)
  }

  const promotedDraftBySession = new Map<string, string>()

  const sessionTabs = createSessionTabsCoordinator({
    store: {
      all: layout.sessionBar.all,
      drafts: layout.sessionBar.drafts,
      open: (tab) => layout.sessionBar.open(tab.directory, tab.id, tab.title, tab.parentID, tab.server),
      closeAll: layout.sessionBar.closeAll,
      openDraft: layout.sessionBar.openDraft,
      closeDraft: layout.sessionBar.closeDraft,
      moveDraftTabs: (draft, tab) => {
        promotedDraftBySession.set(tab.id, draft.id)
        if (promotedDraftBySession.size > 32) {
          const oldest = promotedDraftBySession.keys().next().value
          if (oldest !== undefined) promotedDraftBySession.delete(oldest)
        }
        layout.sessionBar.moveDraftTabs(draft, tab)
      },
      setInfo: layout.sessionBar.setInfo,
    },
    route: currentSessionTabsRoute,
    parentID(tab) {
      if (typeof tab.parentID === "string") return tab.parentID
      const [child] = globalSync.child(tab.directory, { bootstrap: false })
      return child.session.find((item) => item.id === tab.id)?.parentID
    },
    prepare: prepareSessionTabsTarget,
    // A warm route can commit its timeline and controls in the same paint.
    yieldPaint(target) {
      if (target.type === "session" && views.status(target.directory, target.id) !== "cold") return
      if (typeof requestAnimationFrame !== "function") return Promise.resolve()
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return Promise.resolve()
      const started = performance.now()
      return new Promise<void>((resolve) => {
        let settled = false
        let frame: number | undefined
        const done = (source: "channel" | "timeout") => {
          if (settled) return
          settled = true
          clearTimeout(fallback)
          if (frame !== undefined) cancelAnimationFrame(frame)
          console.debug(
            `[session-tabs] yield-paint complete source=${source} ms=${(performance.now() - started).toFixed(1)}`,
          )
          resolve()
        }
        const fallback = setTimeout(() => done("timeout"), 32)
        frame = requestAnimationFrame(() => {
          frame = undefined
          if (typeof MessageChannel === "function") {
            const channel = new MessageChannel()
            channel.port1.onmessage = () => done("channel")
            channel.port2.postMessage(null)
            return
          }
          setTimeout(() => done("timeout"), 0)
        })
      })
    },
    navigate(target, options) {
      const href = sessionTabsTargetHref(target)
      if (
        options?.source &&
        options.source !== "activate" &&
        (target.type === "session" || target.type === "draft") &&
        layout.sidebar.opened()
      ) {
        if (!sidebarProjectRoot()) {
          const current = sidebarProject()?.root
          if (current) setSidebarProjectRoot(current)
        }
        sidebarRouteSuppressed = {
          directory: target.directory,
          id: target.type === "session" ? target.id : undefined,
        }
        console.debug(
          `[sidebar-project] route-sync suppress armed directory=${target.directory} id=${target.type === "session" ? target.id : "draft"} source=${options.source} root=${sidebarProjectRoot() ?? "none"}`,
        )
      } else {
        sidebarRouteSuppressed = undefined
      }
      navigate(href, { replace: options?.replace, state: target.type === "config" ? target.state : undefined })
    },
    cool(tabs) {
      const byDirectory = new Map<string, { directory: string; ids: string[] }>()
      for (const tab of tabs) {
        const key = workspaceKey(tab.directory)
        const found = byDirectory.get(key)
        if (found) found.ids.push(tab.id)
        else byDirectory.set(key, { directory: tab.directory, ids: [tab.id] })
      }
      for (const value of byDirectory.values()) globalSync.session.cool(value.directory, value.ids)
    },
    markViewed: notification.session.markViewed,
    remember(directory, id, root) {
      rememberSessionRoute(directory, id, root ?? activeProjectRoot(directory))
      requestAnimationFrame(() => scrollToSession(id, `${directory}:${id}`))
    },
    scheduleTimeout: (run, ms) => setTimeout(run, ms),
    cancelTimeout: (timer) => clearTimeout(timer),
  })
  const views = createSessionViews()
  const stopSessionLifecycle = onSessionLifecycle((event) => {
    const tab = {
      directory: event.directory,
      id: event.session.id,
      title: event.session.title,
      parentID: event.session.parentID,
    }
    if (event.type === "restored") {
      sessionTabs.restore(tab)
      return
    }
    for (const [root, recent] of Object.entries(store.lastProjectSession)) {
      if (recent.id !== event.session.id || workspaceKey(recent.directory) !== workspaceKey(event.directory)) continue
      clearLastProjectSession(root)
    }
    void sessionTabs.remove(tab, event.type)
  })
  onCleanup(() => {
    stopSessionLifecycle()
    sessionTabs.dispose()
  })

  const openNewDraft = (
    directory: string,
    source: Parameters<typeof sessionTabs.createDraft>[1],
    hideSidebar: () => void,
  ) => {
    const draft = sessionTabs.createDraft(directory, source)
    clearSidebarHoverState()
    void sessionTabs.activate({ type: "draft", ...draft }).then((result) => {
      console.debug(`[session-new] draft activate id=${draft.id} source=${source} result=${result}`)
    })
    hideSidebar()
  }

  async function navigateToProject(directory: string | undefined, options?: { sidebarDomainRequest?: number }) {
    if (!directory) return
    console.debug(`[project-switch] request directory=${directory} navigated=true`)
    const extra = extraAgentByDirectory(directory)
    if (extra) {
      setSwitching(undefined)
      console.debug(`[project-switch] open extra-agent directory=${extra.directory}`)
      const conn = server.list.find((item) => item.integration === extra.id)
      if (conn) {
        const key = ServerConnection.key(conn)
        server.setActive(key)
        await waitServer(key)
      }
      if (options?.sidebarDomainRequest !== undefined && options.sidebarDomainRequest !== sidebarDomainRequest) {
        console.debug(
          `[project-switch] stale extra-agent request=${options.sidebarDomainRequest} current-request=${sidebarDomainRequest} directory=${extra.directory}`,
        )
        return
      }
      navigateWithSidebarReset(`/${base64Encode(extra.directory)}`)
      return
    }

    if (server.domain !== mainDomain) {
      const key = server.lastNonExtraAgent
      if (key) {
        server.setActive(key)
        await waitServer(key)
      }
    }
    if (options?.sidebarDomainRequest !== undefined && options.sidebarDomainRequest !== sidebarDomainRequest) {
      console.debug(
        `[project-switch] stale project request=${options.sidebarDomainRequest} current-request=${sidebarDomainRequest} directory=${directory}`,
      )
      return
    }

    const root = projectRoot(directory)
    warmProjectSessions(root)
    const session = cachedProjectSession(root)
    if (session) {
      setSwitching(undefined)
      console.debug(`[project-switch] restore session root=${root} directory=${session.directory} id=${session.id}`)
      navigateWithSidebarReset(`/${base64Encode(session.directory)}/session/${session.id}`)
      return
    }

    setSwitching(undefined)
    console.debug(`[project-switch] no cached session root=${root}; resolving project-index fallback`)
    navigateWithSidebarReset(`/${base64Encode(root)}`)
  }

  function navigateToSession(session: Pick<Session, "id" | "directory"> | undefined) {
    if (!session) return
    selectSession(session)
    setSwitching(undefined)
    navigateWithSidebarReset(`/${base64Encode(session.directory)}/session/${session.id}`)
  }

  async function loadRecentSessions() {
    console.debug(`[recent-sessions] load start limit=${RECENT_SESSION_LIMIT}`)
    try {
      const result = await globalSDK.client.experimental.session.list({ roots: true, limit: RECENT_SESSION_LIMIT })
      const sessions = mergeRecentSessions([result.data ?? []])
      console.debug(
        `[recent-sessions] load success sessions=${sessions.length} items=${sessions.map((session) => `${session.project?.worktree ?? "unknown"}:${session.directory}:${session.id}`).join("|") || "none"}`,
      )
      return sessions
    } catch (error) {
      console.error(`[recent-sessions] load failed err=${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  function openProject(directory: string, navigate = true) {
    console.debug(`[project-open] layout directory=${directory} navigate=${navigate}`)
    sessionTabs.restoreDirectory(directory)
    layout.projects.open(directory)
    if (navigate) return navigateToProject(directory)
  }

  const handleDeepLinks = (urls: string[]) => {
    if (!server.isLocal()) return

    for (const directory of collectOpenProjectDeepLinks(urls)) {
      openProject(directory)
    }

    for (const link of collectNewSessionDeepLinks(urls)) {
      openProject(link.directory, false)
      const draft = sessionTabs.createDraft(link.directory, "deep-link")
      const base = sessionTabsTargetHref({ type: "draft", ...draft })
      const href = link.prompt ? `${base}?prompt=${encodeURIComponent(link.prompt)}` : base
      navigateWithSidebarReset(href)
    }
  }

  onMount(() => {
    const api = window.api?.browser
    if (platform.platform !== "desktop" || !api) return
    let disposed = false
    let lastRequest = 0
    const present = (request: { id: number }) => {
      if (disposed || request.id <= lastRequest) return
      lastRequest = request.id
      if (onSessionRoute()) return
      let target = resolveBrowserSessionTarget({
        origin: location.state,
        tabs: layout.sessionBar.all(),
        drafts: layout.sessionBar.drafts(),
        directory: routeDir(),
      })
      if (target.type === "home") {
        const directory = routeDir() || layout.projects.list()[0]?.worktree || globalSync.data.path.directory
        if (!directory) {
          console.warn(`[browser-panel] no workspace available request=${request.id}`)
          return
        }
        target = { type: "draft", ...sessionTabs.createDraft(directory, "button") }
      }
      console.debug(`[browser-panel] restore session request=${request.id} target=${sessionTabsTargetHref(target)}`)
      void sessionTabs.activate(target, { replace: onConfigRoute() }).then((result) => {
        console.debug(`[browser-panel] restore result=${result} request=${request.id}`)
      })
    }
    const stop = api.onPresented(present)
    void api.getPresentation().then((request) => {
      if (request) present(request)
    })
    onCleanup(() => {
      disposed = true
      stop()
    })
  })

  onMount(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ urls: string[] }>).detail
      const urls = detail?.urls ?? []
      if (urls.length === 0) return
      handleDeepLinks(urls)
    }

    handleDeepLinks(drainPendingDeepLinks(window))
    window.addEventListener(deepLinkEvent, handler as EventListener)
    onCleanup(() => window.removeEventListener(deepLinkEvent, handler as EventListener))
  })

  const [folderDragging, setFolderDragging] = createSignal(false)
  const [fileDragging, setFileDragging] = createSignal(false)

  onMount(() => {
    if (platform.platform !== "desktop") return

    const dragDropEventName = "opencode:drag-drop"
    let dragSeq = 0

    const handler = async (event: Event) => {
      const detail = (
        event as CustomEvent<{
          type: string
          paths: string[]
          hasFiles?: boolean
          position: { x: number; y: number }
        }>
      ).detail
      if (!detail) return

      if (detail.type === "enter") {
        const hinted = detail.hasFiles === true || detail.paths.length > 0
        const seq = ++dragSeq
        console.debug(`[drag-drop] enter paths=${detail.paths.length} hasFiles=${hinted} seq=${seq}`)
        if (!hinted) return
        if (detail.paths.length > 0 && platform.filterDirectories) {
          const dirs = await platform.filterDirectories(detail.paths).catch((error): string[] => {
            console.debug(
              `[drag-drop] enter filter failed err=${error instanceof Error ? error.message : String(error)}`,
            )
            return []
          })
          if (seq !== dragSeq) return
          setFolderDragging(dirs.length > 0)
          setFileDragging(dirs.length < detail.paths.length)
          return
        }
        setFolderDragging(true)
        setFileDragging(false)
        return
      }

      if (detail.type === "leave") {
        dragSeq += 1
        console.debug("[drag-drop] leave")
        setFolderDragging(false)
        setFileDragging(false)
        return
      }

      if (detail.type !== "drop") return
      const dropComposer = resolveDropComposer(detail.position)
      const dropScope = dropComposer?.dataset.promptScope

      dragSeq += 1
      setFolderDragging(false)
      setFileDragging(false)
      console.debug(
        `[drag-drop] drop paths=${detail.paths.length} filter=${!!platform.filterDirectories} ready=${server.ready()}`,
      )
      if (detail.paths.length === 0) {
        console.debug("[drag-drop] drop ignored empty-paths")
        return
      }
      if (!platform.filterDirectories) {
        console.debug("[drag-drop] drop ignored missing-filterDirectories")
        return
      }

      const dirs = await platform.filterDirectories(detail.paths).catch((error): string[] => {
        console.debug(`[drag-drop] drop filter failed err=${error instanceof Error ? error.message : String(error)}`)
        return []
      })
      const files = detail.paths.filter((path) => !dirs.includes(path))
      console.debug(`[drag-drop] classified dirs=${dirs.length} files=${files.length}`)

      // A drop consisting solely of .tgz archives claims the extension
      // install flow (desktop) when the Extensions config section is open.
      if (dirs.length === 0 && files.length > 0 && takeArchiveDrop(files)) {
        console.debug(`[drag-drop] archive drop consumed files=${files.length}`)
        return
      }

      if (dirs.length > 0) {
        for (const dir of dirs) {
          console.debug(`[drag-drop] open project dir=${dir}`)
          openProject(dir, false)
        }
        await navigateToProject(dirs[0])
      }

      if (files.length > 0) {
        if (!dropComposer?.isConnected || dropComposer.dataset.promptScope !== dropScope) {
          console.debug("[prompt-isolation] native drop skipped detached or changed composer")
          return
        }
        console.debug(
          `[prompt-isolation] native drop routed composer=${dropComposer.dataset.promptComposer} scope=${dropScope} files=${files.length}`,
        )
        window.dispatchEvent(
          new CustomEvent("opencode:file-drop", {
            detail: { paths: files, composerID: dropComposer.dataset.promptComposer, scope: dropScope },
          }),
        )
      }
    }

    window.addEventListener(dragDropEventName, handler as EventListener)
    onCleanup(() => window.removeEventListener(dragDropEventName, handler as EventListener))
  })

  async function renameProject(project: LocalProject, next: string) {
    const current = displayName(project)
    if (next === current) return
    const name = next === getFilename(project.worktree) ? "" : next

    if (project.id && project.id !== "global") {
      await globalSDK.client.project.update({ projectID: project.id, directory: project.worktree, name })
      return
    }

    globalSync.project.meta(project.worktree, { name })
  }

  const renameWorkspace = (directory: string, next: string, projectId?: string, branch?: string) => {
    const current = workspaceName(directory, projectId, branch) ?? branch ?? getFilename(directory)
    if (current === next) return
    setWorkspaceName(directory, next, projectId, branch)
  }

  function closeProject(directory: string) {
    const list = layout.projects.list()
    const matches = list.filter((item) => sameWorkspacePath(item.worktree, directory))
    console.debug(
      `[project-close] request directory=${directory} matches=${matches.map((item) => item.worktree).join("|") || "none"} list=${list.length} route=${routeDir() || "none"}`,
    )
    if (matches.length === 0) {
      // Still mark closed so a lingering route cannot resurrect a just-removed alias.
      markRecentlyClosed(directory)
      void sessionTabs.removeDirectory(directory, { navigate: false })
      layout.projects.close(directory)
      return
    }

    const index = list.findIndex((item) => sameWorkspacePath(item.worktree, directory))
    const next =
      list.find((item, i) => i > index && !sameWorkspacePath(item.worktree, directory)) ??
      list.find((item) => !sameWorkspacePath(item.worktree, directory))
    const routeMatches = sameWorkspacePath(routeDir() || "", directory)
    const active =
      routeMatches ||
      matches.some((item) => sameWorkspacePath(currentProject()?.root ?? "", item.worktree)) ||
      sameWorkspacePath(currentProject()?.root ?? "", directory)

    markRecentlyClosed(directory)
    for (const item of matches) void sessionTabs.removeDirectory(item.worktree, { navigate: false })
    void sessionTabs.removeDirectory(directory, { navigate: false })

    if (!active) {
      for (const item of matches) layout.projects.close(item.worktree)
      // Also close the requested path in case it differs from stored worktrees.
      layout.projects.close(directory)
      console.debug(`[project-close] closed-inactive directory=${directory} removed=${matches.length}`)
      return
    }

    if (!next) {
      for (const item of matches) layout.projects.close(item.worktree)
      layout.projects.close(directory)
      console.debug(`[project-close] closed-last directory=${directory} navigate=/`)
      navigate("/")
      return
    }

    console.debug(
      `[project-close] closed-active directory=${directory} next=${next.worktree} removed=${matches.length}`,
    )
    navigateWithSidebarReset(`/${base64Encode(next.worktree)}`)
    for (const item of matches) layout.projects.close(item.worktree)
    layout.projects.close(directory)
    queueMicrotask(() => {
      void navigateToProject(next.worktree)
    })
  }

  function toggleProjectWorkspaces(project: LocalProject) {
    const enabled = layout.sidebar.workspaces(project.worktree)()
    if (enabled) {
      layout.sidebar.toggleWorkspaces(project.worktree)
      return
    }
    if (project.vcs !== "git") return
    layout.sidebar.toggleWorkspaces(project.worktree)
  }

  const showEditProjectDialog = (project: LocalProject) => {
    const run = ++dialogRun
    void import("@/components/dialog-edit-project").then((x) => {
      if (dialogDead || dialogRun !== run) return
      dialog.show(() => <x.DialogEditProject project={project} />)
    })
  }

  async function chooseProject() {
    function resolve(result: string | string[] | null) {
      if (Array.isArray(result)) {
        for (const directory of result) {
          openProject(directory, false)
        }
        navigateToProject(result[0])
      } else if (result) {
        openProject(result)
      }
    }

    if (platform.openDirectoryPickerDialog && server.isLocal()) {
      const result = await platform.openDirectoryPickerDialog?.({
        title: language.t("command.project.open"),
        multiple: true,
      })
      resolve(result)
    } else {
      const run = ++dialogRun
      void import("@/components/dialog-select-directory").then((x) => {
        if (dialogDead || dialogRun !== run) return
        dialog.show(
          () => <x.DialogSelectDirectory multiple={true} onSelect={resolve} />,
          () => resolve(null),
        )
      })
    }
  }

  const deleteWorkspace = async (root: string, directory: string, leaveDeletedWorkspace = false) => {
    if (directory === root) return

    const current = routeDir()
    const currentKey = workspaceKey(current)
    const deletedKey = workspaceKey(directory)
    const shouldLeave = leaveDeletedWorkspace || (!!params.dir && currentKey === deletedKey)
    if (!leaveDeletedWorkspace && shouldLeave) {
      navigateWithSidebarReset(`/${base64Encode(root)}`)
    }

    setBusy(directory, true)

    const result = await globalSDK.client.worktree
      .remove({ directory: root, worktreeRemoveInput: { directory } })
      .then((x) => x.data)
      .catch((err) => {
        showToast({
          title: language.t("workspace.delete.failed.title"),
          description: errorMessage(err, language.t("common.requestFailed")),
        })
        return false
      })

    setBusy(directory, false)

    if (!result) return

    void sessionTabs.removeDirectory(directory, { navigate: false })

    if (workspaceKey(store.lastProjectSession[root]?.directory ?? "") === workspaceKey(directory)) {
      clearLastProjectSession(root)
    }

    globalSync.set(
      "project",
      produce((draft) => {
        const project = draft.find((item) => item.worktree === root)
        if (!project) return
        project.sandboxes = (project.sandboxes ?? []).filter((sandbox) => sandbox !== directory)
      }),
    )
    setStore("workspaceOrder", root, (order) => (order ?? []).filter((workspace) => workspace !== directory))

    layout.projects.close(directory)
    sessionTabs.restoreDirectory(root)
    layout.projects.open(root)

    if (shouldLeave) return

    const nextCurrent = routeDir()
    const nextKey = workspaceKey(nextCurrent)
    const project = layout.projects.list().find((item) => item.worktree === root)
    const dirs = project
      ? effectiveWorkspaceOrder(root, [root, ...(project.sandboxes ?? [])], store.workspaceOrder[root])
      : [root]
    const valid = dirs.some((item) => workspaceKey(item) === nextKey)

    if (params.dir && projectRoot(nextCurrent) === root && !valid) {
      navigateWithSidebarReset(`/${base64Encode(root)}`)
    }
  }

  const resetWorkspace = async (root: string, directory: string) => {
    if (directory === root) return
    setBusy(directory, true)

    const progress = showToast({
      persistent: true,
      title: language.t("workspace.resetting.title"),
      description: language.t("workspace.resetting.description"),
    })
    const dismiss = () => toaster.dismiss(progress)

    const sessions: Session[] = await globalSDK.client.session
      .list({ directory })
      .then((x) => x.data ?? [])
      .catch(() => [])

    clearWorkspaceTerminals(
      directory,
      sessions.map((s) => s.id),
      platform,
      workspacePathContext({ os: platform.os, isLocal: !!server.isLocal(), directory }),
    )
    await globalSDK.client.instance.dispose({ directory }).catch(() => undefined)

    const result = await globalSDK.client.worktree
      .reset({ directory: root, worktreeResetInput: { directory } })
      .then((x) => x.data)
      .catch((err) => {
        showToast({
          title: language.t("workspace.reset.failed.title"),
          description: errorMessage(err, language.t("common.requestFailed")),
        })
        return false
      })

    if (!result) {
      setBusy(directory, false)
      dismiss()
      return
    }

    const archivedAt = Date.now()
    await Promise.all(
      sessions
        .filter((session) => session.time.archived === undefined)
        .map((session) =>
          globalSDK.client.session
            .update({
              sessionID: session.id,
              directory: session.directory,
              time: { archived: archivedAt },
            })
            .catch(() => undefined),
        ),
    )

    setBusy(directory, false)
    dismiss()

    showToast({
      title: language.t("workspace.reset.success.title"),
      description: language.t("workspace.reset.success.description"),
      actions: [
        {
          label: language.t("command.session.new"),
          onClick: () => openNewDraft(directory, "button", () => layout.mobileSidebar.hide()),
        },
        {
          label: language.t("common.dismiss"),
          onClick: "dismiss",
        },
      ],
    })
  }

  function DialogDeleteWorkspace(props: { root: string; directory: string }) {
    const name = createMemo(() => getFilename(props.directory))
    const [data, setData] = createStore({
      status: "loading" as "loading" | "ready" | "error",
      dirty: false,
    })

    onMount(() => {
      globalSDK.client.file
        .status({ directory: props.directory })
        .then((x) => {
          const files = x.data ?? []
          const dirty = files.length > 0
          setData({ status: "ready", dirty })
        })
        .catch(() => {
          setData({ status: "error", dirty: false })
        })
    })

    const handleDelete = () => {
      const leaveDeletedWorkspace = !!params.dir && routeKey() === workspaceKey(props.directory)
      if (leaveDeletedWorkspace) {
        navigateWithSidebarReset(`/${base64Encode(props.root)}`)
      }
      dialog.close()
      void deleteWorkspace(props.root, props.directory, leaveDeletedWorkspace)
    }

    const description = () => {
      if (data.status === "loading") return language.t("workspace.status.checking")
      if (data.status === "error") return language.t("workspace.status.error")
      if (!data.dirty) return language.t("workspace.status.clean")
      return language.t("workspace.status.dirty")
    }

    return (
      <Dialog title={language.t("workspace.delete.title")} fit>
        <div class="flex flex-col gap-4 pl-6 pr-2.5 pb-3">
          <div class="flex flex-col gap-1">
            <span class="text-14-regular text-text-strong">
              {language.t("workspace.delete.confirm", { name: name() })}
            </span>
            <span class="text-12-regular text-text-weak">{description()}</span>
          </div>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" size="large" onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </Button>
            <Button variant="primary" size="large" disabled={data.status === "loading"} onClick={handleDelete}>
              {language.t("workspace.delete.button")}
            </Button>
          </div>
        </div>
      </Dialog>
    )
  }

  function DialogResetWorkspace(props: { root: string; directory: string }) {
    const name = createMemo(() => getFilename(props.directory))
    const [state, setState] = createStore({
      status: "loading" as "loading" | "ready" | "error",
      dirty: false,
      sessions: [] as Session[],
    })

    const refresh = async () => {
      const sessions = await globalSDK.client.session
        .list({ directory: props.directory })
        .then((x) => x.data ?? [])
        .catch(() => [])
      const active = sessions.filter((session) => session.time.archived === undefined)
      setState({ sessions: active })
    }

    onMount(() => {
      globalSDK.client.file
        .status({ directory: props.directory })
        .then((x) => {
          const files = x.data ?? []
          const dirty = files.length > 0
          setState({ status: "ready", dirty })
          void refresh()
        })
        .catch(() => {
          setState({ status: "error", dirty: false })
        })
    })

    const handleReset = () => {
      dialog.close()
      void resetWorkspace(props.root, props.directory)
    }

    const archivedCount = () => state.sessions.length

    const description = () => {
      if (state.status === "loading") return language.t("workspace.status.checking")
      if (state.status === "error") return language.t("workspace.status.error")
      if (!state.dirty) return language.t("workspace.status.clean")
      return language.t("workspace.status.dirty")
    }

    const archivedLabel = () => {
      const count = archivedCount()
      if (count === 0) return language.t("workspace.reset.archived.none")
      if (count === 1) return language.t("workspace.reset.archived.one")
      return language.t("workspace.reset.archived.many", { count })
    }

    return (
      <Dialog title={language.t("workspace.reset.title")} fit>
        <div class="flex flex-col gap-4 pl-6 pr-2.5 pb-3">
          <div class="flex flex-col gap-1">
            <span class="text-14-regular text-text-strong">
              {language.t("workspace.reset.confirm", { name: name() })}
            </span>
            <span class="text-12-regular text-text-weak">
              {description()} {archivedLabel()} {language.t("workspace.reset.note")}
            </span>
          </div>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" size="large" onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </Button>
            <Button variant="primary" size="large" disabled={state.status === "loading"} onClick={handleReset}>
              {language.t("workspace.reset.button")}
            </Button>
          </div>
        </div>
      </Dialog>
    )
  }

  function DialogArchivedSessions(props: { project: LocalProject }) {
    const [state, setState] = createStore({
      status: "loading" as "loading" | "ready" | "error",
      sessions: [] as Session[],
    })

    const load = async () => {
      const dirs = [props.project.worktree, ...(props.project.sandboxes ?? [])]
      const rows = await Promise.all(
        dirs.map((directory) =>
          globalSDK.client.session
            .list({ directory, roots: "true", archived: "true" })
            .then((x) => x.data ?? [])
            .catch(() => []),
        ),
      )
      setState({
        status: "ready",
        sessions: rows
          .flatMap((list) => list)
          .filter((item) => item.time.archived !== undefined)
          .toSorted((a, b) => b.time.updated - a.time.updated),
      })
    }

    onMount(() => {
      load().catch(() => setState("status", "error"))
    })

    const remove = (sessionID: string) => setState("sessions", (list) => list.filter((item) => item.id !== sessionID))

    const open = (session: Session) => {
      dialog.close()
      navigateWithSidebarReset(`/${base64Encode(session.directory)}/session/${session.id}`)
    }

    const label = (session: Session) => {
      if (session.directory === props.project.worktree) return language.t("workspace.type.local")
      const [workspace] = globalSync.child(session.directory, { bootstrap: false })
      return workspaceLabel(session.directory, workspace.vcs?.branch, props.project.id)
    }

    const restore = async (session: Session) => {
      try {
        const restored = await globalSDK.client.session
          .update({
            directory: session.directory,
            sessionID: session.id,
            time: { archived: null },
          })
          .then((x) => x.data)
        if (!restored) throw new Error(language.t("common.requestFailed"))
        console.debug(
          `[session-tabs] archive restore confirmed directory=${restored.directory} id=${restored.id} parentID=${restored.parentID ?? "none"}`,
        )
        sessionTabs.restore({
          directory: restored.directory,
          id: restored.id,
          title: restored.title,
          parentID: restored.parentID,
        })
        const [, setChild] = globalSync.child(session.directory)
        setChild(
          produce((draft) => {
            const match = Binary.search(draft.session, restored.id, (s) => s.id)
            if (match.found) {
              draft.session[match.index] = restored
              return
            }
            draft.session.splice(match.index, 0, restored)
          }),
        )
        if (!restored.parentID) setChild("sessionTotal", (value) => value + 1)
        await globalSync.project.loadSessions(session.directory, { silent: true, force: true })
        remove(session.id)
      } catch (err) {
        showToast({
          title: language.t("session.restore.failed.title"),
          description: errorMessage(err, language.t("common.requestFailed")),
        })
      }
    }

    const removeArchived = async (session: Session) => {
      const ok = await globalSDK.client.session
        .delete({ sessionID: session.id, directory: session.directory })
        .then((x) => x.data)
        .catch((err) => {
          showToast({
            title: language.t("session.delete.failed.title"),
            description: errorMessage(err, language.t("common.requestFailed")),
          })
          return false
        })
      if (!ok) return false
      return true
    }

    return (
      <Dialog title={language.t("sidebar.project.archivedSessions")} fit>
        <div class="flex flex-col gap-3 pl-6 pr-2.5 pb-3 min-w-[32rem] max-w-[40rem]">
          <Show when={state.status === "loading"}>
            <div class="flex items-center gap-2 text-12-regular text-text-weak">
              <Spinner class="size-4" />
              {language.t("prompt.loading")}
            </div>
          </Show>
          <Show when={state.status === "error"}>
            <div class="text-12-regular text-text-weak">{language.t("common.requestFailed")}</div>
          </Show>
          <Show when={state.status === "ready" && state.sessions.length === 0}>
            <div class="text-12-regular text-text-weak">{language.t("sidebar.project.noArchivedSessions")}</div>
          </Show>
          <Show when={state.status === "ready" && state.sessions.length > 0}>
            <div class="max-h-80 overflow-y-auto flex flex-col gap-1 pr-1">
              <For each={state.sessions}>
                {(session) => {
                  const [confirm, setConfirm] = createStore({ on: false })
                  let timer: ReturnType<typeof setTimeout> | undefined

                  const start = () => {
                    setConfirm("on", true)
                    clearTimeout(timer)
                    timer = setTimeout(() => setConfirm("on", false), 3000)
                  }

                  const removeSession = async () => {
                    clearTimeout(timer)
                    const ok = await removeArchived(session)
                    if (!ok) {
                      setConfirm("on", false)
                      return
                    }
                    remove(session.id)
                  }

                  onCleanup(() => clearTimeout(timer))

                  return (
                    <div class="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface-raised-base-hover">
                      <button class="flex-1 min-w-0 text-left" onClick={() => open(session)}>
                        <div class="text-14-regular text-text-strong truncate">
                          {stripScheduledSessionTitle(session.title)}
                        </div>
                        <div class="text-12-regular text-text-weak truncate">{label(session)}</div>
                      </button>
                      <div class="flex items-center gap-1 shrink-0">
                        <Tooltip value={language.t("session.restore")} placement="top">
                          <IconButton
                            icon="arrow-left"
                            variant="ghost"
                            class="size-6 rounded-md cursor-pointer"
                            aria-label={language.t("session.restore")}
                            onClick={() => void restore(session)}
                          />
                        </Tooltip>
                        <Show
                          when={confirm.on}
                          fallback={
                            <Tooltip value={language.t("common.delete")} placement="top">
                              <IconButton
                                icon="trash"
                                variant="ghost"
                                class="size-6 rounded-md cursor-pointer"
                                style={{ "--icon-base": "var(--icon-critical-base)" }}
                                aria-label={language.t("common.delete")}
                                onClick={start}
                              />
                            </Tooltip>
                          }
                        >
                          <Button
                            variant="primary"
                            size="small"
                            class="shrink-0 cursor-pointer"
                            style={{
                              "background-color": "var(--surface-critical-base)",
                              "border-color": "var(--surface-critical-base)",
                              color: "var(--text-on-critical-base)",
                            }}
                            onClick={removeSession}
                          >
                            {language.t("session.delete.button")}
                          </Button>
                        </Show>
                      </div>
                    </div>
                  )
                }}
              </For>
            </div>
          </Show>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" size="large" onClick={() => dialog.close()}>
              {language.t("common.close")}
            </Button>
          </div>
        </div>
      </Dialog>
    )
  }

  createEffect(
    on(
      () => [pageReady(), routeDir(), params.id, currentProjectRoot(), switching(), onSessionRoute()] as const,
      ([ready, dir, id, root, pending, sessionRoute]) => {
        if (!sessionRoute) {
          if (pending) setSwitching(undefined)
          return
        }
        if (!ready || !dir || !root || !pending) return
        if (workspaceKey(root) !== workspaceKey(pending)) return
        if (id) {
          setSwitching(undefined)
          return
        }

        const dirs = currentProjectDirs()
        if (dirs.length === 0) {
          setSwitching(undefined)
          return
        }

        const recent = store.lastProjectSession[root]
        const known =
          recent && dirs.some((item) => workspaceKey(item) === workspaceKey(recent.directory)) ? recent : undefined
        const stores = dirs.map((item) => globalSync.child(item, { bootstrap: false })[0])
        const session = latestProjectSession(
          {
            root,
            dirs,
            recent: known,
            stores,
          },
          Date.now(),
        )
        const rootStore = stores.find((item) => workspaceKey(item.path.directory) === workspaceKey(root))

        console.debug(
          `[project-switch] activate root=${root} dir=${dir} recent=${known?.directory ?? ""}:${known?.id ?? ""} session=${session?.directory ?? ""}:${session?.id ?? ""}`,
        )
        if (!session && rootStore?.sessions === "loading") {
          return
        }

        setSwitching(undefined)
        if (!session) {
          server.projects.touch(root)
          return
        }
        navigateWithSidebarReset(`/${base64Encode(session.directory)}/session/${session.id}`)
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => {
        return [
          pageReady(),
          layoutReady(),
          routeSlug(),
          params.id,
          params.draftID,
          currentProjectRoot(),
          routeDir(),
          onSessionRoute(),
          location.pathname,
          location.search,
          location.hash,
        ] as const
      },
      ([ready, persistedReady, slug, id, draftID, root, dir, sessionRoute, pathname, search, hash]) => {
        const href = `${pathname}${search}${hash}`
        console.debug(
          `[session-tabs] route observed ready=${ready} persistedReady=${persistedReady} slug=${slug ?? "none"} id=${id ?? "none"} draftID=${draftID ?? "none"} root=${root ?? "none"} directory=${dir || "none"} sessionRoute=${sessionRoute}`,
        )
        if (!persistedReady) {
          if (sessionRoute && id) {
            console.debug(`[session-tabs] route waiting layout storage directory=${dir || "none"} id=${id}`)
          }
          return
        }
        if (!ready) return
        if (!sessionRoute || !slug || !dir) {
          // Non-session routes (home, config, …) still commit pending close
          // transactions so closed tabs leave the bar instead of timing out.
          console.debug(`[session-tabs] non-session route committed pathname=${pathname}`)
          sessionTabs.observeRoute({ directory: dir ?? "", session: false, pathname, href, state: location.state })
          return
        }
        if (root && server.projects.last() !== root) server.projects.touch(root)

        const quickAssistant = globalSync.data.path.config
          ? workspaceKey(joinPath(globalSync.data.path.config, QUICK_ASSISTANT_DIR))
          : ""
        if (!id) {
          const explicit = layout.sessionBar
            .drafts()
            .some((draft) => draft.id === draftID && sameWorkspacePath(draft.directory, dir))
          if (!explicit) {
            console.debug(
              `[session-tabs] reject implicit draft route draftID=${draftID ?? "none"} directory=${dir} target=project-root`,
            )
            sessionTabs.observeRoute({ directory: dir, session: false, pathname })
            navigateWithSidebarReset(`/${slug}`)
            return
          }
          sessionTabs.observeRoute(
            { directory: dir, draftID, session: true },
            { root, hidden: workspaceKey(dir) === quickAssistant },
          )
          return
        }

        const [child] = globalSync.child(dir, { bootstrap: false })
        const session = child.session.find((item) => item.id === id)
        sessionTabs.observeRoute(
          { directory: dir, id, session: true },
          {
            title: session?.title,
            parentID: session ? (session.parentID ?? null) : undefined,
            root,
            hidden: workspaceKey(dir) === quickAssistant,
          },
        )
        if (workspaceKey(dir) === quickAssistant) return
        if (session?.parentID) openAncestorSessionTabs(dir, session.parentID, child.session)
        else if (!session) {
          // Defer by one microtask so the child Session page's route effect can
          // kick off `/session/{id}/overview` first; ensureSessionBarMeta then
          // joins that in-flight overview instead of firing a duplicate session.get.
          queueMicrotask(() => {
            if (!globalSync.session.info.get(dir, id)) void ensureSessionBarMeta(dir, id)
          })
        }
      },
    ),
  )

  let observedSidebarRoute = ""
  // Automatic tab fallbacks (close/lifecycle/directory) should not yank the
  // sidebar's project domain while the session list is open. The session-tabs
  // navigate port records the fallback route here; the route observer consumes
  // it once and skips the sidebar route-sync for that commit only. Matched on
  // route params instead of the URL bar because the desktop app runs on a
  // memory router where location.pathname never changes.
  let sidebarRouteSuppressed: { directory: string; id?: string } | undefined
  const [sidebarRouteState, setSidebarRouteState] = createStore({
    pending: undefined as { marker: string; request: number } | undefined,
  })
  createEffect(
    on(
      () => [pageReady(), routeSlug(), routeDir(), params.id] as const,
      ([ready, slug, directory, sessionID]) => {
        if (!ready || !directory) {
          setSidebarRouteState("pending", undefined)
          return
        }
        // Observe the project index before its lazy session/draft page mounts.
        // That initialization is not a new user navigation to the same project.
        const marker = JSON.stringify([slug, directory, sessionID])
        if (marker === observedSidebarRoute) return
        observedSidebarRoute = marker
        if (sidebarRouteSuppressed) {
          const suppressed = sidebarRouteSuppressed
          sidebarRouteSuppressed = undefined
          if (workspaceKey(directory) === workspaceKey(suppressed.directory) && sessionID === suppressed.id) {
            setSidebarRouteState("pending", undefined)
            console.debug(`[sidebar-project] route-sync suppressed marker=${marker}`)
            return
          }
        }
        setSidebarRouteState("pending", { marker, request: sidebarDomainRequest })

        console.debug(`[sidebar-project] route-observed marker=${marker} request=${sidebarDomainRequest}`)
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [currentProjectRoot(), layout.projects.list(), sidebarRouteState.pending] as const,
      ([root, projects, pending]) => {
        if (!pending || !root) return
        if (pending.request !== sidebarDomainRequest) {
          console.debug(
            `[sidebar-project] route-sync discarded reason=newer-selection request=${pending.request} current=${sidebarDomainRequest}`,
          )
          setSidebarRouteState("pending", undefined)
          return
        }
        const extra = extraAgentByDirectory(root)
        const im = findImChannelByDirectory(
          root,
          globalSync.data.config.channels,
          globalSync.data.path.config || "",
          globalSync.data.path.home || "",
        )
        const project = projects.find((item) => workspaceKey(item.worktree) === workspaceKey(root))
        const next = extra?.directory ?? im?.directory ?? project?.worktree
        if (workspaceKey(sidebarProjectRoot() ?? "") !== workspaceKey(next ?? "")) {
          console.debug(
            `[sidebar-project] route-sync root=${next ?? "none"} route-directory=${routeDir() || "none"} navigated=true`,
          )
          setSidebarProjectRoot(next)
        }

        setSidebarRouteState("pending", undefined)
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [sidebarProjectRoot(), layout.projects.list(), currentProjectRoot()] as const,
      ([selected, projects, routeRoot]) => {
        if (!selected) return
        if (projects.some((item) => workspaceKey(item.worktree) === workspaceKey(selected))) return
        if (extraAgentByDirectory(selected)) return
        if (
          findImChannelByDirectory(
            selected,
            globalSync.data.config.channels,
            globalSync.data.path.config || "",
            globalSync.data.path.home || "",
          )
        )
          return

        const fallback = routeRoot
          ? projects.find((item) => workspaceKey(item.worktree) === workspaceKey(routeRoot))?.worktree
          : undefined
        console.debug(
          `[sidebar-project] fallback selected-root=${selected} fallback-root=${fallback ?? "none"} route-directory=${routeDir() || "none"} navigated=false`,
        )
        setSidebarProjectRoot(fallback)
      },
      { defer: true },
    ),
  )

  const side = createMemo(() => Math.max(state.previewSidebarWidth ?? layout.sidebar.width(), 244))
  const dragSide = createMemo(() => Math.max(state.previewSidebarWidth ?? layout.sidebar.width(), 244))
  const panel = createMemo(() => Math.max(side() - 64, 0))
  const dismissSidebarOnMainClick = (event: MouseEvent) => {
    if (!desktopSidebar() || !layout.sidebar.opened() || state.sizing) return
    if (state.nav?.contains(event.target as Node)) return
    if (event.clientX < side() + 8) return
    const target = event.target instanceof HTMLElement ? event.target : undefined
    console.debug(
      `[sidebar-dismiss] pass-through click x=${Math.round(event.clientX)} target=${target?.getAttribute("data-slot") ?? target?.tagName.toLowerCase() ?? "unknown"}`,
    )
    layout.sidebar.close()
  }
  // Keep the floating list above main while width collapses (300ms). Dropping
  // z-index immediately on close hides the transition under the main pane.
  const SIDEBAR_WIDTH_MS = 300
  const [sidebarElevated, setSidebarElevated] = createSignal(layout.sidebar.opened())
  createEffect(() => {
    if (layout.sidebar.opened()) {
      setSidebarElevated(true)
      return
    }
    const id = window.setTimeout(() => setSidebarElevated(false), SIDEBAR_WIDTH_MS)
    onCleanup(() => clearTimeout(id))
  })
  const drag = {
    click: false,
    frame: 0,
  }
  let projectOver = ""

  let started = false

  onCleanup(() => {
    if (!drag.frame) return
    cancelAnimationFrame(drag.frame)
  })

  createEffect(
    on(
      () => [visibleSessionDirs(), routeDir(), !autoselectDone()] as const,
      ([dirs, dir, selecting]) => {
        if (selecting) return
        if (dirs.length === 0) return

        if (!started) {
          started = true
          if (!dir) return
          const [child] = globalSync.child(dir, { bootstrap: false })
          if (child.sessions === "ready" || child.sessions === "loading") return
          globalSync.project.loadSessions(dir, { silent: true })
          return
        }

        const activeKey = dir ? workspaceKey(dir) : ""
        const deferred: string[] = []
        for (const directory of dirs) {
          const [child] = globalSync.child(directory, { bootstrap: false })
          if (child.sessions === "ready" || child.sessions === "loading") continue
          if (activeKey && workspaceKey(directory) === activeKey) {
            globalSync.project.loadSessions(directory, { silent: true })
          } else {
            deferred.push(directory)
          }
        }
        if (deferred.length === 0) return
        const loadDeferred = () => {
          for (const directory of deferred) {
            const [child] = globalSync.child(directory, { bootstrap: false })
            if (child.sessions === "ready" || child.sessions === "loading") continue
            globalSync.project.loadSessions(directory, { silent: true })
          }
        }
        const requestIdle = Reflect.get(window, "requestIdleCallback") as typeof window.requestIdleCallback | undefined
        if (requestIdle) {
          const idleID = requestIdle.call(window, loadDeferred, { timeout: 600 })
          onCleanup(() => {
            const cancelIdle = Reflect.get(window, "cancelIdleCallback") as typeof window.cancelIdleCallback | undefined
            cancelIdle?.call(window, idleID)
          })
          return
        }
        const timer = window.setTimeout(loadDeferred, 250)
        onCleanup(() => window.clearTimeout(timer))
      },
      { defer: true },
    ),
  )

  function handleDragStart(event: unknown) {
    const id = getDraggableId(event)
    if (!id) return
    projectOver = ""
    console.debug(`[project-dnd] start draggable=${id}`)
    setStore("activeProject", id)
  }

  function handleDragOver(event: DragEvent) {
    const { draggable, droppable } = event
    if (!draggable || !droppable) return
    const next = `${draggable.id.toString()}->${droppable.id.toString()}`
    if (next === projectOver) return
    projectOver = next

    const projects = layout.projects.list()
    const from = projects.findIndex((p) => p.worktree === draggable.id.toString())
    const to = projects.findIndex((p) => p.worktree === droppable.id.toString())
    console.debug(
      `[project-dnd] over draggable=${draggable.id.toString()} droppable=${droppable.id.toString()} from=${from} to=${to} order=${projects.map((project) => project.worktree).join(" | ")}`,
    )
  }

  function handleDragEnd(event: DragEvent) {
    if (store.activeProject) {
      drag.click = true
      if (drag.frame) cancelAnimationFrame(drag.frame)
      drag.frame = requestAnimationFrame(() => {
        drag.click = false
        drag.frame = 0
      })
    }
    const { draggable, droppable } = event
    setStore("activeProject", undefined)
    if (!draggable || !droppable) {
      console.debug("[project-dnd] end cancelled")
      projectOver = ""
      return
    }

    const projects = layout.projects.list()
    const from = projects.findIndex((p) => p.worktree === draggable.id.toString())
    const to = projects.findIndex((p) => p.worktree === droppable.id.toString())
    console.debug(
      `[project-dnd] end draggable=${draggable.id.toString()} droppable=${droppable.id.toString()} from=${from} to=${to} order=${projects.map((project) => project.worktree).join(" | ")}`,
    )
    projectOver = ""
    if (from === -1 || to === -1 || from === to) return

    // Pass the target project ID, not the filtered list index. The backing
    // store may contain hidden extra-agent entries, so only server-side code
    // can safely translate this visible drop target into a real insertion slot.
    layout.projects.move(draggable.id.toString(), droppable.id.toString())
  }

  function consumeProjectClick() {
    if (!drag.click) return false
    drag.click = false
    if (drag.frame) cancelAnimationFrame(drag.frame)
    drag.frame = 0
    return true
  }

  function workspaceIds(project: LocalProject | undefined) {
    if (!project) return []
    const local = project.worktree
    const dirs = [local, ...(project.sandboxes ?? [])]
    const active = currentProject()
    const directory = workspaceKey(active?.root ?? "") === workspaceKey(project.worktree) ? routeDir() : undefined
    const extra =
      directory &&
      workspaceKey(directory) !== workspaceKey(local) &&
      !dirs.some((item) => workspaceKey(item) === workspaceKey(directory))
        ? directory
        : undefined
    const pending = extra ? WorktreeState.get(extra)?.status === "pending" : false

    const ordered = effectiveWorkspaceOrder(local, dirs, store.workspaceOrder[project.worktree])
    if (pending && extra) return [local, extra, ...ordered.filter((item) => item !== local)]
    if (!extra) return ordered
    if (pending) return ordered
    return [...ordered, extra]
  }

  // Keep one shared source of truth so controls outside this page (for example
  // session tabs in the title bar) can select the domain shown in the sidebar.
  // Both OpenCode projects and IM channels store their directory here.
  const sidebarProjectRoot = layout.sidebar.project
  const setSidebarProjectRoot = layout.sidebar.setProject

  const sidebarProject = createMemo(() => {
    const selected = sidebarProjectRoot()
    if (selected) {
      const extra = extraAgentByDirectory(selected)
      if (extra) {
        const project = extraAgentProject(extra.id)
        return {
          ...project,
          root: project.worktree,
          entry: project.worktree,
        } satisfies CurrentProject
      }
      const im = findImChannelByDirectory(
        selected,
        globalSync.data.config.channels,
        globalSync.data.path.config || "",
        globalSync.data.path.home || "",
      )
      if (im) {
        const project = imChannelProject(im.name, im.directory)
        return {
          ...project,
          root: project.worktree,
          entry: project.worktree,
        } satisfies CurrentProject
      }
    }

    const project = selected
      ? layout.projects.list().find((item) => workspaceKey(item.worktree) === workspaceKey(selected))
      : undefined
    if (project) {
      return {
        ...project,
        root: project.worktree,
        entry: project.worktree,
      } satisfies CurrentProject
    }
    return currentProject()
  })

  const sidebarImChannel = createMemo(() =>
    findImChannelByDirectory(
      sidebarProject()?.root,
      globalSync.data.config.channels,
      globalSync.data.path.config || "",
      globalSync.data.path.home || "",
    ),
  )

  const sessionCurrentProject = createMemo(() => (onConfigRoute() ? undefined : currentProject()?.root))
  const [sessionSwitchEvent, setSessionSwitchEvent] = createSignal<SessionSwitchEvent | undefined>(undefined)
  let sessionSwitchTracker = createSessionSwitchTrackerState()
  let preview: string | undefined
  let cancelNavigation: (() => void) | undefined
  let resuming = false

  // Give the rail a paint before the router replaces the directory subtree.
  useBeforeLeave((event) => {
    if (resuming) return
    cancelNavigation?.()
    if (preview) setSessionSwitchEvent(undefined)
    preview = undefined
    if (event.defaultPrevented || typeof event.to !== "string" || event.options?.replace) return
    if (!onSessionRoute() || (!params.id && !params.draftID) || document.hidden || !sessionSwitchTracker.initialized) return
    const match = /^\/([^/]+)\/session\/(ses_[^/?#]+)\/?(?:[?#]|$)/.exec(event.to)
    if (!match || match[2] === params.id) return
    const directory = decode64(match[1])
    if (!directory) return
    const sessionID = match[2]
    const root = projectRoot(directory)
    if (!document.querySelector(`[data-action="project-switch"][data-project="${base64Encode(root)}"]`)) return
    preview = `session:${sessionID}`
    const seq = sessionSwitchTracker.seq + 1
    sessionSwitchTracker = { ...sessionSwitchTracker, seq }
    console.debug(`[sidebar-project-cue] preview seq=${seq}`)
    setSessionSwitchEvent({ seq, directory, projectRoot: root, sessionKey: preview, sessionID, draft: false })
    event.preventDefault()
    const resume = () => {
      cancelNavigation?.()
      console.debug(`[sidebar-project-cue] resume seq=${seq}`)
      resuming = true
      try {
        event.retry()
      } finally {
        resuming = false
      }
    }
    // A hidden or throttled window may stop delivering animation frames.
    let timer = window.setTimeout(resume, 50)
    const frame = requestAnimationFrame(() => {
      clearTimeout(timer)
      timer = window.setTimeout(resume, 0)
    })
    cancelNavigation = () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
      cancelNavigation = undefined
    }
  })
  onCleanup(() => cancelNavigation?.())
  const onProjectIndexRoute = createMemo(
    () =>
      !!params.dir &&
      !params.id &&
      !params.draftID &&
      !onConfigRoute() &&
      !/\/(?:scheduled|project-tasks)(?:\/|$)/.test(location.pathname),
  )

  createEffect(() => {
    const ready = pageReady() && layoutReady()
    const id = params.id
    const draftID = params.draftID
    const promotedFromDraftID = id ? promotedDraftBySession.get(id) : undefined
    const next = stepSessionSwitchTracker(sessionSwitchTracker, {
      ready,
      onSessionRoute: onSessionRoute(),
      onConfigRoute: onConfigRoute(),
      pendingProjectIndex: onProjectIndexRoute(),
      projectRoot: sessionCurrentProject(),
      directory: routeDir() || undefined,
      sessionID: id,
      draftID,
      promotedFromDraftID,
    })
    sessionSwitchTracker = next.state
    if (promotedFromDraftID && id) promotedDraftBySession.delete(id)
    if (!next.event) return
    if (preview === next.event.sessionKey) {
      console.debug(`[sidebar-project-cue] confirmed key=${preview}`)
      preview = undefined
      return
    }
    preview = undefined
    console.debug(
      `[sidebar-project-cue] switch seq=${next.event.seq} root=${next.event.projectRoot} dir=${next.event.directory} key=${next.event.sessionKey} draft=${next.event.draft ? 1 : 0}`,
    )
    setSessionSwitchEvent(next.event)
  })

  const sidebarProjectDirs = createMemo(() => {
    const project = sidebarProject()
    if (!project) return [] as string[]
    return workspaceIds(project)
  })

  const sidebarWorkspaceSetting = createMemo(() => {
    const project = sidebarProject()
    if (!project) return false
    if (project.vcs !== "git") return false
    return layout.sidebar.workspaces(project.worktree)()
  })

  const sidebarVisibleSessionDirs = createMemo(() => {
    const project = sidebarProject()
    if (!project) return [] as string[]
    if (!sidebarWorkspaceSetting()) return [project.worktree]

    return sidebarProjectDirs().filter((directory) => {
      return store.workspaceExpanded[directory] ?? directory === project.worktree
    })
  })

  const sidebarSessions = createMemo(() => {
    globalSync.version
    const now = Date.now()
    const project = sidebarProject()
    const dirs = !sidebarWorkspaceSetting() && project ? sidebarProjectDirs() : sidebarVisibleSessionDirs()
    if (dirs.length === 0) return [] as Session[]

    if (!sidebarWorkspaceSetting()) {
      return sortedProjectSessions(
        dirs.map((directory) => globalSync.child(directory, { bootstrap: false })[0]),
        now,
      )
    }
    const result: Session[] = []
    for (const directory of dirs) {
      const [store] = globalSync.child(directory, { bootstrap: false })
      result.push(...sortedRootSessions(store, now))
    }
    return result
  })

  /**
   * The one way to make another main-domain server active (rail projects and
   * session tabs both use it): connect an SSH host if needed, wait for its
   * connection, then switch. Resolves false when superseded by `isStale`.
   */
  async function activateServer(key: ServerConnection.Key, isStale: () => boolean = () => false) {
    if (server.key === key) return true
    const label = railGroups().find((group) => group.key === key)?.label ?? key
    console.debug(`[server-switch] request from=${server.key} to=${key}`)
    const ssh = platform.sshServers
    if (ssh && key.startsWith("ssh:")) {
      const item = (await ssh.getState()).servers.find((entry) => sshConnectionKey(entry.config.target) === key)
      if (!item) throw new Error(`SSH server ${label} is not configured`)
      if (item.runtime.kind !== "ready") {
        console.debug(`[server-switch] connecting id=${item.config.id} runtime=${item.runtime.kind}`)
        showToast({ title: language.t("home.quickAdd.connecting"), description: label })
        await waitForSshServerReady(ssh, item.config.id)
      }
    }
    // The server context repairs an active key that has no connection, so
    // wait for the connection to appear before activating it.
    const listed = await waitForMatch(
      () => server.list.some((conn) => ServerConnection.key(conn) === key),
      (value) => value,
      { tries: 100, delay: 50 },
    )
    if (!listed) throw new Error(`connection ${key} is not available`)
    if (isStale()) {
      console.debug(`[server-switch] stale to=${key}`)
      return false
    }
    server.setActive(key)
    if (!(await waitServer(key))) throw new Error(`could not activate ${key}`)
    console.debug(`[server-switch] active=${server.key}`)
    return true
  }

  const serverSwitchFailed = (key: string, error: unknown) => {
    const label = railGroups().find((group) => group.key === key)?.label ?? key
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[server-switch] failed server=${key} message=${message}`)
    showToast({ variant: "error", title: language.t("home.quickAdd.sshStartFailed", { name: label, error: message }) })
  }

  /** Rail click on a project of another server: switch servers, then open it. */
  async function openProjectOnServer(key: ServerConnection.Key, directory: string) {
    const request = ++sidebarDomainRequest
    console.debug(`[project-switch] other-server request=${request} to=${key} directory=${directory}`)
    try {
      if (!(await activateServer(key, () => request !== sidebarDomainRequest))) return
      await navigateToProject(directory, { sidebarDomainRequest: request })
    } catch (error) {
      serverSwitchFailed(key, error)
    }
  }

  function selectSidebarProject(directory: string, options?: { navigateWhenNoSession?: boolean }) {
    const request = ++sidebarDomainRequest
    sessionTabs.cancelNavigation("project-selected")
    const project = layout.projects.list().find((item) => workspaceKey(item.worktree) === workspaceKey(directory))
    if (!project) {
      console.debug(
        `[sidebar-project] select ignored root=${directory} route-directory=${routeDir() || "none"} navigated=false`,
      )
      return
    }

    const hasCurrentSession = onSessionRoute() && !!params.id
    // Extra agents use a different server. IM sessions share the project
    // server, so selecting a project while viewing IM only changes the list.
    const viewingExternalDomain = !!extraAgentByDirectory(routeDir())
    // Default false: rail click switches project context / opens sidebar without
    // forcing a new-session route when nothing is currently displayed.
    const navigateWhenNoSession = options?.navigateWhenNoSession ?? false
    console.debug(
      `[sidebar-project] select request=${request} root=${project.worktree} route-directory=${routeDir() || "none"} current-session=${hasCurrentSession} viewing-external=${viewingExternalDomain} navigated=${viewingExternalDomain || (!hasCurrentSession && navigateWhenNoSession)}`,
    )
    setSidebarProjectRoot(project.worktree)
    warmProjectSessions(project.worktree)
    if (viewingExternalDomain) {
      setSwitching(undefined)
      void navigateToProject(project.worktree, { sidebarDomainRequest: request })
      layout.sidebar.open()
      return
    }
    if (!hasCurrentSession && navigateWhenNoSession) {
      setSwitching(undefined)
      navigateWithSidebarReset(`/${base64Encode(project.worktree)}`)
    }
    layout.sidebar.open()
  }

  createEffect(
    on(layout.sidebar.reveal, (target) => {
      if (!target) return
      const project = resolveProject(target.directory)
      layout.sidebar.clearReveal()
      if (!project) {
        console.debug(
          `[sidebar-reveal] ignored session=${target.sessionID} directory=${target.directory} reason=no-project`,
        )
        return
      }
      const request = ++sidebarDomainRequest
      console.debug(
        `[sidebar-reveal] select request=${request} session=${target.sessionID} directory=${target.directory} root=${project.root} previous=${sidebarProjectRoot() ?? "none"} panel=${store.sidebarPanel} navigated=false`,
      )
      batch(() => {
        setSidebarRouteState("pending", undefined)
        setSidebarProjectRoot(project.root)
        setStore("sidebarPanel", "project")
        if (layout.sidebar.workspaces(project.root)()) {
          setStore("workspaceExpanded", target.directory, true)
        }
        layout.sidebar.open()
      })
      warmProjectSessions(project.root)
      if (workspaceKey(target.directory) !== workspaceKey(project.root)) warmProjectSessions(target.directory)
      console.debug(
        `[sidebar-reveal] selected request=${request} root=${sidebarProjectRoot() ?? "none"} panel=${store.sidebarPanel} opened=${layout.sidebar.opened()}`,
      )
    }),
  )

  function openNewSessionFromDialog(directory: string) {
    const project = layout.projects.list().find((item) => workspaceKey(item.worktree) === workspaceKey(directory))
    if (project) {
      console.debug(`[project-switch] dialog new-session root=${project.worktree} directory=${directory}`)
      setSidebarProjectRoot(project.worktree)
      warmProjectSessions(project.worktree)
    } else {
      console.debug(`[project-switch] dialog new-session directory=${directory} reason=non-project`)
    }
    openNewDraft(directory, "menu", () => {
      layout.sidebar.close()
      layout.mobileSidebar.hide()
    })
  }

  function switchProjectFromDialog(directory: string) {
    const project = layout.projects.list().find((item) => workspaceKey(item.worktree) === workspaceKey(directory))
    if (!project) {
      console.debug(
        `[project-switch] dialog explicit navigation directory=${directory} route-directory=${routeDir() || "none"} reason=non-project`,
      )
      void navigateToProject(directory)
      return
    }

    const hasCurrentSession = onSessionRoute() && !!params.id
    selectSidebarProject(project.worktree, { navigateWhenNoSession: false })

    const directories = new Set(workspaceIds(project).map((value) => workspaceKey(value)))
    const openTab = layout.sessionBar
      .all()
      .toReversed()
      .find((tab) => directories.has(workspaceKey(tab.directory)))
    if (openTab) {
      console.debug(
        `[project-switch] dialog open-tab root=${project.worktree} directory=${openTab.directory} id=${openTab.id} route-directory=${routeDir() || "none"}`,
      )
      setSwitching(undefined)
      navigateWithSidebarReset(`/${base64Encode(openTab.directory)}/session/${openTab.id}`)
      return
    }

    if (hasCurrentSession) {
      console.debug(
        `[project-switch] dialog keep-current root=${project.worktree} route-directory=${routeDir() || "none"} reason=no-open-tab`,
      )
      return
    }

    console.debug(
      `[project-switch] dialog project-root root=${project.worktree} route-directory=${routeDir() || "none"} reason=no-current-session`,
    )
    setSwitching(undefined)
    navigateWithSidebarReset(`/${base64Encode(project.worktree)}`)
  }

  function handleWorkspaceDragStart(event: unknown) {
    const id = getDraggableId(event)
    if (!id) return
    setStore("activeWorkspace", id)
  }

  function handleWorkspaceDragOver(event: DragEvent) {
    const { draggable, droppable } = event
    if (!draggable || !droppable) return

    const project = sidebarProject()
    if (!project) return

    const ids = workspaceIds(project)
    const fromIndex = ids.findIndex((dir) => dir === draggable.id.toString())
    const toIndex = ids.findIndex((dir) => dir === droppable.id.toString())
    if (fromIndex === -1 || toIndex === -1) return
    if (fromIndex === toIndex) return

    const result = ids.slice()
    const [item] = result.splice(fromIndex, 1)
    if (!item) return
    result.splice(toIndex, 0, item)
    setStore(
      "workspaceOrder",
      project.worktree,
      result.filter((directory) => workspaceKey(directory) !== workspaceKey(project.worktree)),
    )
  }

  function handleWorkspaceDragEnd() {
    setStore("activeWorkspace", undefined)
  }

  const createWorkspace = async (project: LocalProject) => {
    clearSidebarHoverState()
    const created = await globalSDK.client.worktree
      .create({ directory: project.worktree })
      .then((x) => x.data)
      .catch((err) => {
        showToast({
          title: language.t("workspace.create.failed.title"),
          description: errorMessage(err, language.t("common.requestFailed")),
        })
        return undefined
      })

    if (!created?.directory) return

    setWorkspaceName(created.directory, created.branch ?? "", project.id, created.branch)

    const local = project.worktree
    const key = workspaceKey(created.directory)
    const root = workspaceKey(local)

    setBusy(created.directory, true)
    WorktreeState.pending(created.directory)
    setStore("workspaceExpanded", key, true)
    if (key !== created.directory) {
      setStore("workspaceExpanded", created.directory, true)
    }
    setStore("workspaceOrder", project.worktree, (prev) => {
      const existing = prev ?? []
      const next = existing.filter((item) => {
        const id = workspaceKey(item)
        return id !== root && id !== key
      })
      return [created.directory, ...next]
    })

    globalSync.project.warm(created.directory)
    navigateWithSidebarReset(`/${base64Encode(created.directory)}`)
  }

  const sidebarNavSessions = createMemo(() =>
    groupSessionsWithForks(sidebarSessions(), sortNow()).map((group) => group.session),
  )

  const workspaceSidebarCtx: WorkspaceSidebarContext = {
    currentDir: routeDir,
    navList: sidebarNavSessions,
    pendingSessionSelection,
    sidebarExpanded,
    sidebarReduced,
    nav: () => state.nav,
    selectSession,
    prefetchSession,
    archiveSession,
    transferSession,
    workspaceName,
    renameWorkspace,
    editorOpen,
    openEditor,
    closeEditor,
    setEditor,
    InlineEditor,
    isBusy,
    workspaceExpanded: (directory, local) => store.workspaceExpanded[directory] ?? local,
    setWorkspaceExpanded: (directory, value) => setStore("workspaceExpanded", directory, value),
    showResetWorkspaceDialog: (root, directory) =>
      dialog.show(() => <DialogResetWorkspace root={root} directory={directory} />),
    showDeleteWorkspaceDialog: (root, directory) =>
      dialog.show(() => <DialogDeleteWorkspace root={root} directory={directory} />),
    setScrollContainerRef: (el, mobile) => {
      if (!mobile) scrollContainerRef = el
    },
  }

  const projectSidebarCtx: ProjectSidebarContext = {
    sessionCurrent: sessionCurrentProject,
    sessionSwitch: sessionSwitchEvent,
    sidebarExpanded: () => (layout.sidebar.opened() ? sidebarProject()?.root : undefined),
    sidebarReduced,
    consumeProjectClick,
    selectSidebarProject,
    openProjectOnServer: (key, directory) => void openProjectOnServer(key as ServerConnection.Key, directory),
    closeProjectOnServer: (key, directory) => {
      console.debug(`[project-close] other-server server=${key} directory=${directory}`)
      server.projects.closeFor(key as ServerConnection.Key, directory)
    },
    closeProject,
    showEditProjectDialog,
    toggleProjectWorkspaces,
    workspacesEnabled: (project) => project.vcs === "git" && layout.sidebar.workspaces(project.worktree)(),
    workspaceIds,
  }

  const SidebarPanel = (panelProps: {
    project: Accessor<LocalProject | undefined>
    mobile?: boolean
    merged?: boolean
    headerOnly?: boolean
  }) => {
    // Only defer the hidden desktop list. Route selection, commands and task
    // panels always use the live project, even while the list is collapsed.
    let version = globalSync.version
    const project = createMemo((last: LocalProject | undefined) => {
      const changed = version !== globalSync.version
      version = globalSync.version
      if (panelProps.mobile || panelProps.headerOnly || sidebarElevated() || layout.sidebar.opened()) {
        return panelProps.project()
      }
      return changed ? undefined : last
    })
    const merged = createMemo(() => panelProps.mobile || (panelProps.merged ?? layout.sidebar.opened()))
    const empty = createMemo(() => !params.dir && layout.projects.list().length === 0)
    const projectName = createMemo(() => {
      const item = project()
      if (!item) return ""
      return item.name || getFilename(item.worktree)
    })
    const projectId = createMemo(() => project()?.id ?? "")
    const worktree = createMemo(() => project()?.worktree ?? "")
    const slug = createMemo(() => {
      const dir = worktree()
      if (!dir) return ""
      return base64Encode(dir)
    })
    const workspaces = createMemo(() => {
      const item = project()
      if (!item) return [] as string[]
      return workspaceIds(item)
    })
    const unseenCount = createMemo(() =>
      workspaces().reduce((total, directory) => total + notification.project.unseenCount(directory), 0),
    )
    const clearNotifications = () =>
      workspaces()
        .filter((directory) => notification.project.unseenCount(directory) > 0)
        .forEach((directory) => notification.project.markViewed(directory))
    const workspacesEnabled = createMemo(() => {
      const item = project()
      if (!item) return false
      if (item.vcs !== "git") return false
      return layout.sidebar.workspaces(item.worktree)()
    })
    const canToggle = createMemo(() => {
      const item = project()
      if (!item) return false
      return item.vcs === "git" || layout.sidebar.workspaces(item.worktree)()
    })
    const homedir = createMemo(() => globalSync.data.path.home)
    createEffect(() => {
      if (!panelProps.headerOnly) return
      console.debug(`[sidebar-project] task-panel header name=${projectName()} directory=${worktree()}`)
    })
    const [copyState, setCopyState] = createStore({ copied: false })
    let copiedTimer: ReturnType<typeof setTimeout> | undefined
    const copyProjectPath = () => {
      const directory = worktree()
      if (!directory) return
      const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
      console.debug(`[sidebar-project] copy path dir=${directory}`)
      if (!clipboard?.writeText) {
        console.debug(`[sidebar-project] clipboard unavailable dir=${directory}`)
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: "Clipboard unavailable",
        })
        return
      }
      void clipboard.writeText(directory).then(
        () => {
          console.debug(`[sidebar-project] copied path dir=${directory}`)
          setCopyState("copied", true)
          if (copiedTimer) clearTimeout(copiedTimer)
          copiedTimer = setTimeout(() => setCopyState("copied", false), 1_200)
        },
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          console.debug(`[sidebar-project] copy path failed dir=${directory} err=${message}`)
          showToast({
            variant: "error",
            title: language.t("common.requestFailed"),
            description: message,
          })
        },
      )
    }

    onCleanup(() => {
      if (copiedTimer) clearTimeout(copiedTimer)
    })

    const openAgentsMd = () => {
      const dir = worktree()
      if (!dir) return
      dialog.show(() => (
        <AgentsMdDialog
          directory={dir}
          onSaved={() => {
            void globalSync.project.loadSessions(dir, { silent: true })
          }}
        />
      ))
    }

    return (
      <div
        data-component={panelProps.headerOnly ? "sidebar-project-header" : "sidebar-panel"}
        classList={
          panelProps.headerOnly
            ? { contents: true }
            : {
                // Scoop join (merged desktop): top-left radius reveals ScoopJoin
                // chrome, forming a continuous arc into the rail/titlebar. Right
                // radii float against the main pane.
                "relative z-[1] flex flex-col min-h-0 min-w-0 box-border overflow-hidden px-3": true,
                "rounded-tl-[12px]": !panelProps.mobile,
                "rounded-tr-[12px] rounded-br-[12px]": merged() && !panelProps.mobile,
                "border border-b-0 border-border-weak-base": !merged(),
                // Left/top stay weaker (flush to rail); right rim is stronger so the
                // floating face reads against main. Arc overrides border via CSS.
                "border-l border-t border-border-weaker-base border-r border-border-weak-base": merged(),
                "bg-background-base": merged(),
                "bg-background-stronger": !merged(),
                // Desktop: fill the shell slot; open/close is driven by the nav
                // width so we never paint a 0→N width underlayer behind content.
                "flex-1 min-w-0": true,
                "max-w-full": panelProps.mobile,
              }
        }
      >
        <Show
          when={!panelProps.headerOnly && sidebarImChannel()}
          fallback={
            <Show
              when={project()}
              fallback={
                <Show when={empty()}>
                  <div class="flex-1 min-h-0 -mt-4 flex items-center justify-center px-6 pb-64 text-center">
                    <div class="mt-8 flex max-w-60 flex-col items-center gap-6 text-center">
                      <div class="flex flex-col gap-3">
                        <div class="text-14-medium text-text-strong">{language.t("sidebar.empty.title")}</div>
                        <div
                          class="text-14-regular text-text-base"
                          style={{ "line-height": "var(--line-height-normal)" }}
                        >
                          {language.t("sidebar.empty.description")}
                        </div>
                      </div>
                      <Button size="large" icon="folder-add-left" onClick={chooseProject}>
                        {language.t("command.project.open")}
                      </Button>
                    </div>
                  </div>
                </Show>
              }
            >
              <>
                <div data-slot="sidebar-project-heading" class="shrink-0 pl-1 py-1">
                  <div class="group/project flex items-center justify-between gap-2 py-2 pl-2 pr-0">
                    <div class="flex min-w-0 flex-1 items-center gap-2">
                      <div data-slot="sidebar-project-name" class="min-w-0 max-w-[45%] shrink-0">
                        <InlineEditor
                          id={`project:${projectId()}`}
                          value={projectName}
                          onSave={(next) => {
                            const item = project()
                            if (!item) return
                            renameProject(item, next)
                          }}
                          class="min-w-0 w-full text-14-medium text-text-strong truncate"
                          displayClass="block text-14-medium text-text-strong truncate"
                          stopPropagation
                        />
                      </div>

                      <div data-slot="sidebar-project-path" class="flex min-w-0 flex-1 items-center gap-1">
                        <Tooltip
                          placement="bottom"
                          gutter={2}
                          value={worktree()}
                          class="min-w-0"
                          contentStyle={{
                            "max-width": "640px",
                            transform: "translate3d(52px, 0, 0)",
                          }}
                        >
                          <span class="block min-w-0 truncate select-text text-12-mono text-text-weaker">
                            {worktree().replace(homedir(), "~")}
                          </span>
                        </Tooltip>
                        <Tooltip placement="bottom" value={language.t("session.header.open.copyPath")} class="shrink-0">
                          <IconButton
                            icon={copyState.copied ? "check" : "copy"}
                            variant="ghost"
                            class="size-5 shrink-0 rounded-md text-icon-base"
                            aria-label={language.t("session.header.open.copyPath")}
                            onClick={(event) => {
                              event.preventDefault()
                              event.stopPropagation()
                              copyProjectPath()
                            }}
                          />
                        </Tooltip>
                      </div>
                    </div>

                    <DropdownMenu modal>
                      <DropdownMenu.Trigger
                        as={IconButton}
                        icon="dot-grid"
                        variant="ghost"
                        data-action="project-menu"
                        data-project={slug()}
                        class="shrink-0 size-6 rounded-md transition-opacity data-[expanded]:bg-surface-base-active"
                        classList={{
                          "opacity-100": panelProps.mobile || merged(),
                          "opacity-0 group-hover/project:opacity-100 group-focus-within/project:opacity-100 data-[expanded]:opacity-100":
                            !panelProps.mobile && !merged(),
                        }}
                        aria-label={language.t("common.moreOptions")}
                      />
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content class="mt-1">
                          <DropdownMenu.Item
                            onSelect={() => {
                              const item = project()
                              if (!item) return
                              showEditProjectDialog(item)
                            }}
                          >
                            <DropdownMenu.ItemLabel>{language.t("common.edit")}</DropdownMenu.ItemLabel>
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            data-action="project-workspaces-toggle"
                            data-project={slug()}
                            disabled={!canToggle()}
                            onSelect={() => {
                              const item = project()
                              if (!item) return
                              toggleProjectWorkspaces(item)
                            }}
                          >
                            <DropdownMenu.ItemLabel>
                              {workspacesEnabled()
                                ? language.t("sidebar.workspaces.disable")
                                : language.t("sidebar.workspaces.enable")}
                            </DropdownMenu.ItemLabel>
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            data-action="project-clear-notifications"
                            data-project={slug()}
                            disabled={unseenCount() === 0}
                            onSelect={clearNotifications}
                          >
                            <DropdownMenu.ItemLabel>
                              {language.t("sidebar.project.clearNotifications")}
                            </DropdownMenu.ItemLabel>
                          </DropdownMenu.Item>
                          <DropdownMenu.Separator />
                          <DropdownMenu.Item
                            data-action="project-close-menu"
                            data-project={slug()}
                            onSelect={() => {
                              const dir = worktree()
                              if (!dir) return
                              closeProject(dir)
                            }}
                          >
                            <DropdownMenu.ItemLabel>{language.t("common.close")}</DropdownMenu.ItemLabel>
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu>
                  </div>
                </div>

                <Show when={!panelProps.headerOnly}>
                  <div class="flex-1 min-h-0 flex flex-col">
                    <Show
                      when={workspacesEnabled()}
                      fallback={
                        <>
                          <div data-slot="sidebar-project-actions" class="shrink-0 py-4 px-3">
                            <SidebarQuickActions
                              primary={{
                                icon: "new-session",
                                label: language.t("command.session.new"),
                                onSelect: () => {
                                  const dir = worktree()
                                  if (!dir) return
                                  console.debug(`[sidebar-project] new-session root=${dir} source=sidebar-button`)
                                  openNewDraft(dir, "button", () => {
                                    layout.sidebar.close()
                                    layout.mobileSidebar.hide()
                                  })
                                },
                              }}
                              moreLabel={language.t("common.moreOptions")}
                              actions={[
                                { icon: "file", label: language.t("sidebar.project.agentsMd"), onSelect: openAgentsMd },
                                {
                                  icon: "checklist",
                                  label: language.t("projectTask.title"),
                                  onSelect: openProjectTasksPanel,
                                },
                                { icon: "clock", label: language.t("scheduled.title"), onSelect: openScheduledPanel },
                                {
                                  icon: "bell-off",
                                  label: language.t("sidebar.project.clearNotifications"),
                                  disabled: unseenCount() === 0,
                                  onSelect: clearNotifications,
                                },
                                {
                                  icon: "archive",
                                  label: language.t("sidebar.project.viewArchivedSessions"),
                                  onSelect: () => {
                                    const item = project()
                                    if (!item) return
                                    dialog.show(() => <DialogArchivedSessions project={item} />)
                                  },
                                },
                              ]}
                            />
                          </div>
                          <div class="flex-1 min-h-0">
                            <LocalWorkspace
                              ctx={workspaceSidebarCtx}
                              project={project()!}
                              directories={sidebarProjectDirs}
                              sessions={sidebarSessions}
                              sortNow={sortNow}
                              mobile={panelProps.mobile}
                            />
                          </div>
                        </>
                      }
                    >
                      <>
                        <div data-slot="sidebar-project-actions" class="shrink-0 py-4 px-3">
                          <SidebarQuickActions
                            primary={{
                              icon: "plus-small",
                              label: language.t("workspace.new"),
                              onSelect: () => {
                                const item = project()
                                if (!item) return
                                createWorkspace(item)
                              },
                            }}
                            moreLabel={language.t("common.moreOptions")}
                            actions={[
                              { icon: "file", label: language.t("sidebar.project.agentsMd"), onSelect: openAgentsMd },
                              {
                                icon: "checklist",
                                label: language.t("projectTask.title"),
                                onSelect: openProjectTasksPanel,
                              },
                              { icon: "clock", label: language.t("scheduled.title"), onSelect: openScheduledPanel },
                              {
                                icon: "bell-off",
                                label: language.t("sidebar.project.clearNotifications"),
                                disabled: unseenCount() === 0,
                                onSelect: clearNotifications,
                              },
                              {
                                icon: "archive",
                                label: language.t("sidebar.project.viewArchivedSessions"),
                                onSelect: () => {
                                  const item = project()
                                  if (!item) return
                                  dialog.show(() => <DialogArchivedSessions project={item} />)
                                },
                              },
                            ]}
                          />
                        </div>
                        <div class="relative flex-1 min-h-0">
                          <DragDropProvider
                            onDragStart={handleWorkspaceDragStart}
                            onDragEnd={handleWorkspaceDragEnd}
                            onDragOver={handleWorkspaceDragOver}
                            collisionDetector={closestCenter}
                          >
                            <DragDropSensors />
                            <ConstrainDragXAxis />
                            <div
                              ref={(el) => {
                                if (!panelProps.mobile) scrollContainerRef = el
                              }}
                              class="size-full flex flex-col py-2 gap-4 overflow-y-auto no-scrollbar [overflow-anchor:none]"
                            >
                              <SortableProvider ids={workspaces()}>
                                <For each={workspaces()}>
                                  {(directory) => (
                                    <SortableWorkspace
                                      ctx={workspaceSidebarCtx}
                                      directory={directory}
                                      project={project()!}
                                      sortNow={sortNow}
                                      mobile={panelProps.mobile}
                                    />
                                  )}
                                </For>
                              </SortableProvider>
                            </div>
                            <DragOverlay>
                              <WorkspaceDragOverlay
                                sidebarProject={sidebarProject}
                                activeWorkspace={() => store.activeWorkspace}
                                workspaceLabel={workspaceLabel}
                              />
                            </DragOverlay>
                          </DragDropProvider>
                        </div>
                      </>
                    </Show>
                  </div>
                </Show>
              </>
            </Show>
          }
        >
          {(match) => (
            <ImChannelSidebar
              ctx={workspaceSidebarCtx}
              // Use Show's keyed match accessor so all sidebar content reads
              // the same selected domain.
              // with `!`, which throws when the memo goes undefined mid-update.
              channel={() => match().name}
              channelType={() => match().type}
              channelMeta={() => imChannelMeta(match().type)}
              directory={() => match().directory}
              sortNow={sortNow}
              mobile={panelProps.mobile}
            />
          )}
        </Show>

        <div
          class="shrink-0 px-3 py-3"
          classList={{
            hidden:
              panelProps.headerOnly ||
              !!sidebarImChannel() ||
              store.gettingStartedDismissed ||
              !(providers.all().length > 0 && providers.paid().length === 0),
          }}
        >
          <div class="rounded-xl bg-background-base shadow-xs-border-base" data-component="getting-started">
            <div class="p-3 flex flex-col gap-6">
              <div class="flex flex-col gap-2">
                <div class="text-14-medium text-text-strong">{language.t("sidebar.gettingStarted.title")}</div>
                <div class="text-14-regular text-text-base" style={{ "line-height": "var(--line-height-normal)" }}>
                  {language.t("sidebar.gettingStarted.line1")}
                </div>
                <div class="text-14-regular text-text-base" style={{ "line-height": "var(--line-height-normal)" }}>
                  {language.t("sidebar.gettingStarted.line2")}
                </div>
              </div>
              <div data-component="getting-started-actions">
                <Button size="large" icon="plus-small" onClick={connectProvider}>
                  {language.t("command.provider.connect")}
                </Button>
                <Button size="large" variant="ghost" onClick={() => setStore("gettingStartedDismissed", true)}>
                  {language.t("toast.update.action.notYet")}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // Use the dedicated project rail source. This keeps the normal OpenCode
  // project rail decoupled from extra-agent entry rendering while still
  // preserving rail visibility when browsing extra-agent domains.
  // Projects of every known server (this computer plus each SSH server) share
  // the rail; tiles of inactive servers switch the active server on click.
  const sshServers = createSshServersState(platform.sshServers)
  const railGroups = createMemo<RailServerGroup[]>(() => {
    const items = sshServers()?.servers ?? []
    if (items.length === 0) return []
    return [
      { key: "sidecar", bucket: projectsKey("sidecar"), label: language.t("home.quickAdd.serverLocal"), ssh: false },
      ...items.map((item) => {
        const key = sshConnectionKey(item.config.target)
        return { key, bucket: projectsKey(key), label: sshServerLabel(item.config), ssh: true }
      }),
    ]
  })
  // IM channel folders are hidden using the active server's config; remember
  // them per server so they stay hidden while another server is active.
  const [railHidden, setRailHidden] = createStore<Record<string, string[]>>({})
  createEffect(() => {
    const channels = globalSync.data.config.channels
    const configDir = globalSync.data.path.config || ""
    const home = globalSync.data.path.home || ""
    const bucket = projectsKey(server.key)
    if (!bucket || server.domain !== mainDomain) return
    const hidden = layout.projects
      .rail()
      .filter((project) => findImChannelByDirectory(project.worktree, channels, configDir, home))
      .map((project) => workspaceKey(project.worktree))
    if (hidden.join("\n") === (railHidden[bucket] ?? []).join("\n")) return
    console.debug(`[project-rail] hidden bucket=${bucket} dirs=${hidden.join("|") || "none"}`)
    setRailHidden(bucket, hidden)
  })
  const projects = createMemo(() => {
    const channels = globalSync.data.config.channels
    const configDir = globalSync.data.path.config || ""
    const home = globalSync.data.path.home || ""
    const live = layout.projects
      .rail()
      .filter((project) => !findImChannelByDirectory(project.worktree, channels, configDir, home))
    const groups = railGroups()
    if (groups.length === 0 || server.domain !== mainDomain) return live
    return mergeRailProjects({
      activeBucket: projectsKey(server.key),
      groups,
      live,
      stored: (bucket) =>
        server.projects
          .listFor(groups.find((group) => group.bucket === bucket)!.key as ServerConnection.Key)
          .filter(
            (project) =>
              !isExtraAgentDirectory(project.worktree) &&
              !(railHidden[bucket] ?? []).includes(workspaceKey(project.worktree)),
          ),
      cached: (bucket) => layout.projects.railCache(bucket),
    })
  })
  createEffect(() => {
    const list = projects()
    console.debug(
      `[project-rail] merged active=${server.key} tiles=${list.map((p) => `${p.railServer?.key ?? "-"}${p.railServer?.active === false ? "*" : ""}:${p.worktree}`).join("|")}`,
    )
  })
  const projectOverlay = () => <ProjectDragOverlay projects={projects} activeProject={() => store.activeProject} />
  const sidebarContent = (mobile?: boolean) => (
    <SidebarContent
      mobile={mobile}
      opened={() => layout.sidebar.opened()}
      homeLabel={() => language.t("home.title")}
      homeActive={onHomeRoute}
      onOpenHome={() => {
        const started = performance.now()
        ;(window as Window & { __homeNavClickAt?: number }).__homeNavClickAt = started
        console.debug(`[home-perf] nav-click at=${started.toFixed(1)}ms pathname=${location.pathname}`)
        sidebarDomainRequest++
        setSidebarProjectRoot(undefined)
        setStore("sidebarPanel", "project")
        layout.sidebar.close()
        layout.mobileSidebar.hide()
        void sessionTabs.activate({ type: "home" }).then((result) => {
          console.debug(
            `[home-perf] nav-complete duration=${(performance.now() - started).toFixed(1)}ms result=${result}`,
          )
        })
      }}
      projectTasksLabel={() => language.t("projectTask.title")}
      onOpenProjectTasks={() => {
        console.debug(`[home-menu] open-project-tasks pathname=${location.pathname}`)
        sidebarDomainRequest++
        setSidebarProjectRoot(undefined)
        setStore("sidebarPanel", "project")
        layout.sidebar.close()
        layout.mobileSidebar.hide()
        void sessionTabs.activate({ type: "project-tasks" }).then((result) => {
          console.debug(`[home-menu] open-project-tasks result=${result}`)
        })
      }}
      scheduledLabel={() => language.t("scheduled.title")}
      onOpenScheduled={() => {
        console.debug(`[home-menu] open-scheduled pathname=${location.pathname}`)
        sidebarDomainRequest++
        setSidebarProjectRoot(undefined)
        setStore("sidebarPanel", "project")
        layout.sidebar.close()
        layout.mobileSidebar.hide()
        void sessionTabs.activate({ type: "scheduled" }).then((result) => {
          console.debug(`[home-menu] open-scheduled result=${result}`)
        })
      }}
      projects={projects}
      renderProject={(project) =>
        project().railServer?.active === false ? (
          <RemoteServerProject ctx={projectSidebarCtx} project={project()} mobile={mobile} />
        ) : (
          <SortableProject ctx={projectSidebarCtx} project={project()} mobile={mobile} />
        )
      }
      handleDragStart={handleDragStart}
      handleDragOver={handleDragOver}
      handleDragEnd={handleDragEnd}
      openProjectLabel={language.t("command.project.open")}
      openProjectKeybind={() => command.keybind("project.open")}
      onOpenProject={chooseProject}
      renderProjectOverlay={projectOverlay}
      extraAgents={() =>
        sidebarExtraAgents(server.list, { includeConfigurable: canConfigureExtraAgents() }).map((agent) => {
          const enabled = !!server.list.find((item) => item.integration === agent.id)
          return {
            id: agent.id,
            label: () => language.t(agent.labelKey),
            active: () => workspaceKey(sidebarProjectRoot() ?? "") === workspaceKey(agent.directory),
            available: () => enabled,
            healthy: enabled ? () => server.healthyFor(`extra-agent/${agent.id}`) : undefined,
            icon: agent.icon,
            onOpen: () => openExtraAgent(agent.id),
          }
        })
      }
      imChannels={() => {
        const cfg = globalSync.data.config.channels ?? {}
        const home = globalSync.data.path.home || ""
        const configDir = globalSync.data.path.config || ""
        return Object.entries(cfg)
          .filter(([, entry]) => entry.enabled !== false)
          .map(([name, entry]) => {
            const dir = resolveChannelDirectory(name, entry.directory, configDir, home)
            const platform = imChannelMeta(entry.type)
            return {
              id: name,
              // Platform first, then channel name: e.g. "飞书 | cc"
              label: () => `${platform} | ${name}`,
              // Highlight the selected list, independently of the current session.
              active: () => workspaceKey(sidebarProjectRoot() ?? "") === workspaceKey(dir),
              available: () => true,
              icon: "speech-bubble" as IconName,
              onOpen: () => openImChannel(name),
            }
          })
          .sort((a, b) => a.id.localeCompare(b.id))
      }}
      imChannelsLabel={() => language.t("sidebar.im.title")}
      onOpenImChannelsConfig={platform.remoteMode ? undefined : () => openConfig("channels")}
      configLabel={() => language.t("config.title")}
      configKeybind={() => command.keybind("config.open")}
      configActive={onConfigRoute}
      onOpenConfig={platform.remoteMode ? undefined : () => openConfig()}
      onPrefetchConfig={platform.remoteMode ? undefined : prefetchConfigPage}
      settingsLabel={() => language.t("sidebar.settings")}
      settingsKeybind={() => command.keybind("settings.open")}
      updateAvailable={updateAvailable}
      updateLabel={() => language.t("toast.update.title")}
      onOpenSettings={openSettings}
      helpLabel={() => language.t("sidebar.help")}
      onOpenHelp={() => platform.openLink("https://opencode.ai/desktop-feedback")}
      stashedEntries={() => stash.items}
      stashLabel={() => language.t("sidebar.panels.stashed")}
      onRestoreEntry={restoreStashEntry}
      onRemoveEntry={(entry) => removeStashEntry(entry.id)}
      panelWidth={!mobile ? panel : undefined}
      panelVisible={!mobile ? sidebarElevated : undefined}
      renderPanel={() =>
        scheduledPanelActive() && (!mobile || layout.mobileSidebar.opened()) ? (
          <ScheduledTasksPanel
            projectHeader={<SidebarPanel project={sidebarProject} mobile={mobile} merged headerOnly />}
            projectID={() => sidebarProject()?.id ?? ""}
            projectName={() => sidebarProject()?.name || getFilename(sidebarProject()?.root ?? routeDir())}
            directory={() => sidebarProject()?.root ?? routeDir()}
            width={panel}
            mobile={mobile}
            onBack={() => setStore("sidebarPanel", "project")}
            focusTaskID={() => (presentedTaskFocus()?.kind === "scheduled" ? presentedTaskFocus()!.taskID : undefined)}
            onFocusHandled={() => setPresentedTaskFocus(undefined)}
            editorMinimizeLabel={language.t("sidebar.panels.minimize")}
            onStashEditor={stashScheduledTaskEditor}
            onDismissEditorStash={(taskID) => {
              const scope = activePanelScope("scheduled")
              if (scope.directory) removeStashEntry(scheduledEditorStashId(taskID, scope.directory))
            }}
          />
        ) : projectTasksPanelActive() && (!mobile || layout.mobileSidebar.opened()) ? (
          <ProjectTasksPanel
            projectHeader={<SidebarPanel project={sidebarProject} mobile={mobile} merged headerOnly />}
            projectID={() => sidebarProject()?.id ?? ""}
            projectName={() => sidebarProject()?.name || getFilename(sidebarProject()?.root ?? routeDir())}
            directory={() => sidebarProject()?.root ?? routeDir()}
            worktrees={() => {
              const project = sidebarProject()
              return project ? workspaceIds(project) : []
            }}
            worktreeName={(directory) => {
              const project = sidebarProject()
              const [workspace] = globalSync.child(directory, { bootstrap: false })
              return workspaceLabel(directory, workspace.vcs?.branch, project?.id)
            }}
            width={panel}
            mobile={mobile}
            onBack={() => setStore("sidebarPanel", "project")}
            focusTaskID={() =>
              presentedTaskFocus()?.kind === "projectTasks" ? presentedTaskFocus()!.taskID : undefined
            }
            onFocusHandled={() => setPresentedTaskFocus(undefined)}
            editorMinimizeLabel={language.t("sidebar.panels.minimize")}
            onStashEditor={stashProjectTaskEditor}
            onDismissEditorStash={(taskID) => {
              const scope = activePanelScope("projectTasks")
              if (scope.directory) removeStashEntry(projectTaskEditorStashId(taskID, scope.directory))
            }}
          />
        ) : mobile ? (
          <SidebarPanel project={sidebarProject} mobile />
        ) : (
          <SidebarPanel project={sidebarProject} merged />
        )
      }
    />
  )

  return (
    <SessionTabsProvider value={sessionTabs}>
      <Show when={sessionSwitchEvent()} keyed>
        {(event) => (
          <ProjectSessionSwitchCue
            event={() => event}
            reduced={sidebarReduced}
            dismiss={() => setSessionSwitchEvent(undefined)}
          />
        )}
      </Show>
      {/* Captures a dialog handle from inside SessionTabsProvider: stashed editor
          dialogs must restore with the same context they were opened from. */}
      <DialogRestoreHost onReady={(dialog) => (stashDialog = dialog)} />
      <div
        data-component="app-root"
        class="relative bg-background-base flex-1 min-h-0 min-w-0 flex flex-col select-none [&_input]:select-text [&_textarea]:select-text [&_[contenteditable]]:select-text"
      >
        <Show when={folderDragging() || fileDragging()}>
          <div class="fixed inset-0 z-[100] flex items-center justify-center bg-background-base/80 pointer-events-none">
            <div class="flex flex-col items-center gap-3 text-text-weak">
              <Show when={folderDragging()} fallback={<Icon name="photo" class="size-12" />}>
                <Icon name="folder" class="size-12" />
              </Show>
              <span class="text-16-medium">
                {folderDragging() ? language.t("sidebar.dropFolder") : language.t("sidebar.dropFile")}
              </span>
            </div>
          </div>
        </Show>
        <Show when={reloadingBackend()}>
          <div
            class="fixed inset-0 z-[120] flex items-center justify-center bg-background-base/80 backdrop-blur-sm"
            role="status"
            aria-live="polite"
            aria-busy="true"
          >
            <div class="flex items-center gap-3 rounded-[24px] border border-border-weak-base bg-surface-raised-base/90 px-5 py-4 text-text-strong shadow-2xl">
              <Spinner class="size-5 text-text-strong" />
              <span class="text-15-medium">{language.t("config.reloadBackend.loading")}</span>
            </div>
          </div>
        </Show>
        <Titlebar workspaceDirectory={onSessionRoute() && (params.id || params.draftID) ? routeDir() : undefined} />
        <div class="flex-1 min-h-0 min-w-0 flex">
          <div class="flex-1 min-h-0 relative">
            <div
              ref={(el) => {
                el.addEventListener("click", dismissSidebarOnMainClick, true)
                onCleanup(() => el.removeEventListener("click", dismissSidebarOnMainClick, true))
              }}
              class="size-full relative overflow-x-hidden"
            >
              <Show when={desktopSidebar()}>
                <nav
                  aria-label={language.t("sidebar.nav.projectsAndSessions")}
                  data-component="sidebar-nav-desktop"
                  data-sidebar-surface="desktop"
                  classList={{
                    "absolute inset-y-0 left-0": true,
                    // Floating overlay: under main when fully collapsed so the panel
                    // hit area does not steal clicks; above main while open/closing
                    // so the width transition is visible.
                    "z-10": !sidebarElevated(),
                    "z-30": sidebarElevated(),
                    "pointer-events-none": state.sizing,
                  }}
                  style={{
                    // Collapse to the rail only when closed so no full-width
                    // chrome slab appears ahead of the session list.
                    width: layout.sidebar.opened() ? `${side()}px` : "4rem",
                    transition: state.sizing ? undefined : `width ${SIDEBAR_WIDTH_MS}ms cubic-bezier(0.16, 1, 0.3, 1)`,
                  }}
                  ref={(el) => {
                    setState("nav", el)
                  }}
                >
                  <ComponentMountProfile name="SidebarNav" surface="desktop" />
                  <div class="@container w-full h-full contain-strict">{sidebarContent()}</div>
                  {/* Cast shadow rides on the nav's right edge (left: 100%) so it
                  tracks the CSS width transition on open/close. A layout
                  sibling with an absolute `left` would jump to the final width
                  on mount while the panel is still expanding. Kept outside
                  contain-strict so paint containment cannot clip it. */}
                  <Show when={sidebarElevated()}>
                    <div
                      data-component="sidebar-float-shadow"
                      aria-hidden="true"
                      class="pointer-events-none absolute inset-y-0 left-full"
                      ref={(el) => {
                        if (!import.meta.env.DEV) return
                        requestAnimationFrame(() => {
                          const panelEl = el
                            .closest("nav")
                            ?.querySelector<HTMLElement>('[data-component="sidebar-panel"]')
                          const shadowStyle = getComputedStyle(el)
                          const panelStyle = panelEl ? getComputedStyle(panelEl) : undefined
                          const rect = el.getBoundingClientRect()
                          console.debug(
                            `[sidebar-float-shadow] x=${rect.x.toFixed(1)} y=${rect.y.toFixed(1)} width=${rect.width.toFixed(1)} height=${rect.height.toFixed(1)} radius=${shadowStyle.borderTopLeftRadius || "none"} panel-radius=${panelStyle?.borderTopRightRadius ?? "missing"} mask=${shadowStyle.maskImage}`,
                          )
                        })
                      }}
                    />
                  </Show>
                </nav>

                <Show when={layout.sidebar.opened()}>
                  {/* Click-outside dismiss: covers main (z-20) while the floating
                  session list (z-30) and resize handle (z-40) stay above. */}
                  <div
                    data-component="sidebar-dismiss-overlay"
                    aria-hidden="true"
                    class="pointer-events-none absolute inset-0 z-[25]"
                    style={{ left: `${side()}px` }}
                    onClick={() => layout.sidebar.close()}
                  />
                  <div
                    class="absolute inset-y-0 z-40 w-0 overflow-visible"
                    style={{ left: `${dragSide()}px` }}
                    onPointerDown={() => {
                      setState("sizing", true)
                      setState("previewSidebarWidth", layout.sidebar.width())
                    }}
                  >
                    <ResizeHandle
                      direction="horizontal"
                      size={state.previewSidebarWidth ?? layout.sidebar.width()}
                      min={244}
                      max={typeof window === "undefined" ? 1000 : window.innerWidth * 0.3 + 64}
                      onResize={(w) => {
                        setState("sizing", true)
                        if (sizet !== undefined) clearTimeout(sizet)
                        sizet = window.setTimeout(() => setState("sizing", false), 120)
                        setState("previewSidebarWidth", w)
                      }}
                      onResizeEnd={(w) => {
                        setState("previewSidebarWidth", undefined)
                        layout.sidebar.resize(w)
                      }}
                    />
                  </div>
                </Show>

                <div
                  data-component="layout-top-divider"
                  class="pointer-events-none absolute top-0 right-0 z-0 border-t border-border-weaker-base"
                  style={{ left: "calc(4rem + 12px)" }}
                />

                {/* Same ScoopJoin as the session panel: fills main's top-left
                radius when the list is collapsed (panel covers it when open). */}
                <ScoopJoin class="z-[15]" style={{ left: "4rem" }} />
              </Show>

              <Show when={!desktopSidebar()}>
                <div>
                  <div
                    data-component="sidebar-mobile-backdrop"
                    classList={{
                      "fixed inset-x-0 top-10 bottom-0 z-40 transition-opacity duration-200": true,
                      "opacity-100 pointer-events-auto": layout.mobileSidebar.opened(),
                      "opacity-0 pointer-events-none": !layout.mobileSidebar.opened(),
                    }}
                    onClick={(e) => {
                      if (e.target === e.currentTarget) layout.mobileSidebar.hide()
                    }}
                  />
                  <nav
                    aria-label={language.t("sidebar.nav.projectsAndSessions")}
                    data-component="sidebar-nav-mobile"
                    data-sidebar-surface="mobile"
                    classList={{
                      "@container fixed top-10 bottom-0 left-0 z-50 w-full max-w-[400px] overflow-hidden border-r border-border-weaker-base bg-background-base transition-transform duration-200 ease-out": true,
                      "translate-x-0": layout.mobileSidebar.opened(),
                      "-translate-x-full": !layout.mobileSidebar.opened(),
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <ComponentMountProfile name="SidebarNav" surface="mobile" />
                    {sidebarContent(true)}
                  </nav>
                </div>
              </Show>

              <Show when={findbar.open && platform.find}>
                <div class="pointer-events-none absolute top-3 right-3 z-30 w-[min(480px,calc(100%-24px))]">
                  <div
                    data-page-find-ignore
                    class="pointer-events-auto flex flex-row items-center gap-2 rounded-2xl border border-border-weak-base px-2 py-2 shadow-lg"
                    style={{
                      "background-color": "color-mix(in srgb, var(--background-stronger) 92%, transparent)",
                      "backdrop-filter": "blur(24px) saturate(150%)",
                      "-webkit-backdrop-filter": "blur(24px) saturate(150%)",
                    }}
                  >
                    <div class="flex flex-1 min-w-0 flex-row items-center gap-2 rounded-xl bg-surface-panel px-3 ring-1 ring-border-weaker-base/70">
                      <Icon name="magnifying-glass" size="small" class="shrink-0 text-text-weaker" />
                      <InlineInput
                        ref={findInput}
                        value={findbar.q}
                        autofocus
                        placeholder={language.t("common.search.placeholder")}
                        style={{ "--inline-input-shadow": "none" }}
                        class="h-10 flex-1 min-w-0 bg-transparent text-14-regular text-text-strong placeholder:text-text-weaker"
                        onInput={(event) => setFindbar("q", event.currentTarget.value)}
                        onKeyDown={findbarKeyDown}
                      />
                    </div>
                    <div class="flex flex-row items-center gap-1 rounded-xl bg-surface-panel px-1.5 py-1 ring-1 ring-border-weaker-base/70">
                      <IconButton
                        icon="arrow-left"
                        variant="ghost"
                        size="large"
                        class="rounded-lg text-text-weak hover:text-text-strong"
                        aria-label={language.t("command.page.find.previous")}
                        onClick={() => runFindbar(-1)}
                      />
                      <IconButton
                        icon="arrow-right"
                        variant="ghost"
                        size="large"
                        class="rounded-lg text-text-weak hover:text-text-strong"
                        aria-label={language.t("command.page.find.next")}
                        onClick={() => runFindbar(1)}
                      />
                      <div class="mx-0.5 h-5 w-px bg-border-weaker-base" />
                      <IconButton
                        icon="close"
                        variant="ghost"
                        size="large"
                        class="rounded-lg text-text-weak hover:text-text-strong"
                        aria-label={language.t("common.close")}
                        onClick={closeFindbar}
                      />
                    </div>
                  </div>
                </div>
              </Show>

              <div
                classList={{
                  "absolute inset-0": true,
                  // Always dock to the project rail (4rem). The session list
                  // floats over this pane instead of pushing it sideways.
                  "xl:inset-y-0 xl:right-0 xl:left-16": true,
                  "z-20": true,
                }}
              >
                <main
                  ref={setMainEl}
                  classList={{
                    "size-full overflow-x-hidden flex flex-col items-start contain-strict border-t border-border-weak-base xl:border-l xl:rounded-tl-[12px]": true,
                    "bg-background-base": !onSessionRoute(),
                    "bg-background-stronger": onSessionRoute(),
                    "overflow-y-hidden": onConfigRoute(),
                  }}
                >
                  <views.Provider>
                    <Show when={autoselectDone()} fallback={<div class="size-full" />}>
                      <Show
                        when={!projectContentLoading()}
                        fallback={
                          <div
                            data-component="project-content-loading"
                            class="size-full flex items-center justify-center bg-background-stronger text-14-regular text-text-weak"
                          >
                            <div class="flex items-center gap-2 rounded-lg border border-border-weak-base bg-surface-raised-base/40 px-3 py-2">
                              <Spinner class="size-4" />
                              <span>
                                {language.t("common.loading")}
                                {language.t("common.loading.ellipsis")}
                              </span>
                            </div>
                          </div>
                        }
                      >
                        {props.children}
                      </Show>
                    </Show>
                  </views.Provider>
                </main>
                <Show when={!platform.remoteMode}>
                  <BrowserDock
                    opened={onSessionRoute() && layout.rightPanel.active() === "browser" && sessionDockVisible()}
                  />
                </Show>
              </div>
            </div>
          </div>
          {import.meta.env.DEV && platform.platform !== "desktop" && <DebugBar />}
        </div>
        <div
          ref={(el) => {
            floatingActions = el
            const width = el.getBoundingClientRect().width
            if (width) setFloatingWidth(width)
            floatingSizer.observe(el)
            floatingObserver.observe(el, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ["hidden"],
            })
          }}
          data-component="floating-actions"
          data-hidden={floatingHidden() ? "true" : "false"}
          class="absolute right-5 bottom-5 flex items-center gap-2 pointer-events-none"
          style={{ display: onConfigRoute() || floatingHidden() ? "none" : undefined }}
        >
          <NotificationBell />
          <QuickAssistant />
        </div>
        <Toast.Region />
      </div>
    </SessionTabsProvider>
  )
}
