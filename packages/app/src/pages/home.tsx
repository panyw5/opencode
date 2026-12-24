import type { GlobalSession, RecentProjectTask, ScheduledTask, SessionStatus } from "@opencode-ai/sdk/v2/client"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { getFilename } from "@opencode-ai/core/util/path"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { Logo } from "@opencode-ai/ui/logo"
import { Spinner } from "@opencode-ai/ui/spinner"
import { showToast } from "@opencode-ai/ui/toast"
import { useNavigate } from "@solidjs/router"
import { DateTime } from "luxon"
import { batch, createEffect, createMemo, createRenderEffect, For, onCleanup, on, Show, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Portal } from "solid-js/web"
import { DialogFavoriteSessions } from "@/components/dialog-favorite-sessions"
import { DialogRecentSessions } from "@/components/dialog-recent-sessions"
import {
  latestUserMessageText,
  mergeRecentSessions,
  RECENT_SESSION_LIMIT,
} from "@/components/dialog-recent-sessions-utils"
import { DialogSelectDirectory } from "@/components/dialog-select-directory"
import { DialogSelectServer } from "@/components/dialog-select-server"
import { NewSessionProjectPill } from "@/components/new-session-project-pill"
import { TitlebarActionsPlaceholder } from "@/components/titlebar-actions-placeholder"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useNotification } from "@/context/notification"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { sessionTabsTargetHref, useSessionTabs } from "@/context/session-tabs"
import { HomePathInput } from "@/pages/home-path-input"
import HomeAgentQuota from "@/pages/home-agent-quota"
import HomeResourceUsage from "@/pages/home-resource-usage"
import { ProjectTaskDetailDialog } from "@/pages/layout/project-tasks-panel"
import { newSessionProjectLabel } from "@/pages/layout/helpers"
import "./home.css"

const HOME_SESSION_LIMIT = 6
const HOME_FAVORITE_LIMIT = 6
const HOME_TASK_LIMIT = 10
const HOME_PROJECT_TASK_LIMIT = 6

function SectionHeader(props: { id: string; title: string; action?: string; onAction?: () => void }) {
  return (
    <div class="home-section-header flex min-h-8 items-center justify-between gap-3 pb-2">
      <h2 id={props.id} class="text-13-medium text-text-strong">
        {props.title}
      </h2>
      <Show when={props.action && props.onAction}>
        <Button size="small" variant="ghost" class="-mr-2 px-2 text-12-regular text-text-weak" onClick={props.onAction}>
          {props.action}
          <Icon name="arrow-right" size="small" />
        </Button>
      </Show>
    </div>
  )
}

export default function Home() {
  const mountedAt = performance.now()
  const navClickAt = (window as Window & { __homeNavClickAt?: number }).__homeNavClickAt
  const sinceClick = typeof navClickAt === "number" ? `${(mountedAt - navClickAt).toFixed(1)}ms` : "n/a"
  console.debug(`[home-perf] component-start at=${mountedAt.toFixed(1)}ms sinceClick=${sinceClick}`)
  const sdk = useGlobalSDK()
  const sync = useGlobalSync()
  const layout = useLayout()
  const platform = usePlatform()
  const dialog = useDialog()
  const navigate = useNavigate()
  const server = useServer()
  const language = useLanguage()
  const sessionTabs = useSessionTabs()
  const notification = useNotification()
  const homedir = createMemo(() => sync.data.path.home)
  const latestProject = createMemo(
    () =>
      sync.data.project
        .slice()
        .sort((a, b) => (b.time.updated ?? b.time.created) - (a.time.updated ?? a.time.created))
        .at(0)?.worktree,
  )
  const warmed = createMemo(() => {
    const last = server.projects.last()
    if (last) return [last]
    const latest = latestProject()
    return latest ? [latest] : []
  })
  const newSessionDirectory = createMemo(() => warmed()[0])
  const newSessionLabel = createMemo(() => newSessionProjectLabel(newSessionDirectory(), layout.projects.list()))
  const centerProjectMount = createMemo(() => document.getElementById("opencode-titlebar-center-project"))
  function newSessionIn(directory: string) {
    console.debug(`[home] new-session directory=${directory}`)
    layout.projects.open(directory)
    server.projects.touch(directory)
    const draft = sessionTabs.createDraft(directory, "button")
    navigate(sessionTabsTargetHref({ type: "draft", ...draft }))
  }
  // Fire-and-forget warmup: an effect instead of a createResource, whose value
  // was never read and would only add resource lifecycle overhead.
  createEffect(
    on(
      () => (sync.ready ? warmed() : undefined),
      (dirs) => {
        if (!dirs) return
        const started = performance.now()
        console.debug(
          `[home-perf] warm-start sinceClick=${typeof navClickAt === "number" ? `${(started - navClickAt).toFixed(1)}ms` : "n/a"} dirs=${dirs.length}`,
        )
        void Promise.allSettled(
          dirs.map(async (dir) => {
            sync.child(dir, { bootstrap: true })
            await Promise.race([
              sync.project.loadSessions(dir, { silent: true }),
              new Promise((resolve) => setTimeout(resolve, 1500)),
            ])
          }),
        ).then(() => {
          console.debug(
            `[home-perf] warm-end duration=${(performance.now() - started).toFixed(1)}ms dirs=${dirs.length}`,
          )
        })
      },
    ),
  )

  const loadRecentSessions = async () => {
    const result = await sdk.client.experimental.session.list({ roots: true, limit: RECENT_SESSION_LIMIT })
    return mergeRecentSessions([result.data ?? []])
  }
  const loadFavoriteSessions = async () => {
    const result = await sdk.client.experimental.session.list({
      roots: true,
      limit: HOME_FAVORITE_LIMIT,
      favorited: true,
    })
    return mergeRecentSessions([result.data ?? []])
  }
  const loadAllFavoriteSessions = async () => {
    const result = await sdk.client.experimental.session.list({ roots: true, favorited: true })
    return (result.data ?? [])
      .filter((session) => !session.parentID && !session.time.archived)
      .sort(
        (a, b) =>
          (b.time.favorited ?? b.time.updated ?? b.time.created) -
          (a.time.favorited ?? a.time.updated ?? a.time.created),
      )
  }
  const [dashboard, setDashboard] = createStore({
    sessions: [] as GlobalSession[],
    sessionsLoaded: false,
    sessionsLoading: true,
    sessionsError: false,
    favorites: [] as GlobalSession[],
    favoritesLoaded: false,
    favoritesLoading: true,
    favoritesError: false,
    tasks: [] as ScheduledTask[],
    tasksLoaded: false,
    tasksLoading: true,
    tasksError: false,
    projectTasks: [] as RecentProjectTask[],
    projectTasksLoaded: false,
    projectTasksLoading: true,
    projectTasksError: false,
  })
  const homeSessions = createMemo(() => dashboard.sessions.slice(0, HOME_SESSION_LIMIT))
  const homeFavorites = createMemo(() => dashboard.favorites.slice(0, HOME_FAVORITE_LIMIT))

  let sessionsGeneration = 0
  async function refreshSessions(reset = false) {
    const generation = ++sessionsGeneration
    if (reset) {
      setDashboard("sessions", [])
      setDashboard("sessionsLoaded", false)
    }
    setDashboard("sessionsLoading", !dashboard.sessionsLoaded)
    setDashboard("sessionsError", false)
    console.debug(`[home-refresh] sessions-start generation=${String(generation)} reset=${String(reset)}`)
    try {
      const result = await loadRecentSessions()
      if (generation !== sessionsGeneration) return
      setDashboard("sessions", reconcile(result, { key: "id" }))
      setDashboard("sessionsLoaded", true)
      console.debug(`[home-refresh] sessions-end generation=${String(generation)} count=${String(result.length)}`)
    } catch (error) {
      if (generation !== sessionsGeneration) return
      setDashboard("sessionsError", true)
      console.error(`[home-refresh] sessions-failed generation=${String(generation)}`, error)
    } finally {
      if (generation === sessionsGeneration) setDashboard("sessionsLoading", false)
    }
  }

  let favoritesGeneration = 0
  async function refreshFavorites(reset = false) {
    const generation = ++favoritesGeneration
    if (reset) {
      setDashboard("favorites", [])
      setDashboard("favoritesLoaded", false)
    }
    setDashboard("favoritesLoading", !dashboard.favoritesLoaded)
    setDashboard("favoritesError", false)
    console.debug(`[home-refresh] favorites-start generation=${String(generation)} reset=${String(reset)}`)
    try {
      const result = await loadFavoriteSessions()
      if (generation !== favoritesGeneration) return
      setDashboard("favorites", reconcile(result, { key: "id" }))
      setDashboard("favoritesLoaded", true)
      console.debug(`[home-refresh] favorites-end generation=${String(generation)} count=${String(result.length)}`)
    } catch (error) {
      if (generation !== favoritesGeneration) return
      setDashboard("favoritesError", true)
      console.error(`[home-refresh] favorites-failed generation=${String(generation)}`, error)
    } finally {
      if (generation === favoritesGeneration) setDashboard("favoritesLoading", false)
    }
  }

  async function toggleFavorite(session: GlobalSession, event: MouseEvent) {
    event.stopPropagation()
    event.preventDefault()
    const isFavorited = typeof session.time.favorited === "number" && session.time.favorited > 0
    const nextTime = isFavorited ? null : Date.now()
    const directory = session.directory
    console.debug(
      `[home-favorite] toggle session=${session.id} directory=${directory} from=${String(isFavorited)} to=${String(nextTime)}`,
    )
    try {
      await sdk.client.session.update(
        {
          sessionID: session.id,
          directory,
          time: { favorited: nextTime },
        },
        { throwOnError: true },
      )
    } catch (error) {
      console.error(`[home-favorite] toggle-failed session=${session.id} directory=${directory}`, error)
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : String(error),
      })
      return
    }
    void refreshFavorites()
    void refreshSessions()
  }

  let tasksGeneration = 0
  async function refreshTasks(reset = false) {
    const generation = ++tasksGeneration
    if (reset) {
      setDashboard("tasks", [])
      setDashboard("tasksLoaded", false)
    }
    setDashboard("tasksLoading", !dashboard.tasksLoaded)
    setDashboard("tasksError", false)
    console.debug(`[home-refresh] tasks-start generation=${String(generation)} reset=${String(reset)}`)
    try {
      const result = await sdk.client.scheduledTask.list()
      const items = (result.data ?? [])
        .filter((task) => task.enabled && task.nextRunAt)
        .sort((a, b) => (a.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (b.nextRunAt ?? Number.MAX_SAFE_INTEGER))
        .slice(0, HOME_TASK_LIMIT)
      if (generation !== tasksGeneration) return
      setDashboard("tasks", reconcile(items, { key: "id" }))
      setDashboard("tasksLoaded", true)
      console.debug(`[home-refresh] tasks-end generation=${String(generation)} count=${String(items.length)}`)
    } catch (error) {
      if (generation !== tasksGeneration) return
      setDashboard("tasksError", true)
      console.error(`[home-refresh] tasks-failed generation=${String(generation)}`, error)
    } finally {
      if (generation === tasksGeneration) setDashboard("tasksLoading", false)
    }
  }

  let dashboardDomain: string | undefined

  let projectTasksGeneration = 0
  async function refreshProjectTasks(reset = false) {
    const generation = ++projectTasksGeneration
    if (reset) {
      setDashboard("projectTasks", [])
      setDashboard("projectTasksLoaded", false)
    }
    setDashboard("projectTasksLoading", !dashboard.projectTasksLoaded)
    setDashboard("projectTasksError", false)
    console.debug(`[home-project-tasks] load-start generation=${generation} reset=${reset}`)
    try {
      const result = await sdk.client.experimental.recentProjectTasks({ limit: String(HOME_PROJECT_TASK_LIMIT) })
      if (generation !== projectTasksGeneration) return
      setDashboard("projectTasks", reconcile(result.data ?? [], { key: "id" }))
      setDashboard("projectTasksLoaded", true)
      console.debug(`[home-project-tasks] load-end generation=${generation} count=${result.data?.length ?? 0}`)
    } catch (error) {
      if (generation !== projectTasksGeneration) return
      setDashboard("projectTasksError", true)
      console.error(`[home-project-tasks] load-failed generation=${generation}`, error)
    } finally {
      if (generation === projectTasksGeneration) setDashboard("projectTasksLoading", false)
    }
  }

  let projectTasksTimer: ReturnType<typeof setTimeout> | undefined
  function queueProjectTasksRefresh() {
    if (projectTasksTimer) return
    projectTasksTimer = setTimeout(() => {
      projectTasksTimer = undefined
      void refreshProjectTasks()
    }, 250)
  }

  createEffect(() => {
    if (!sync.ready) return
    const domain = server.domain
    sdk.version
    const reset = dashboardDomain !== undefined && dashboardDomain !== domain
    dashboardDomain = domain
    console.debug(`[home-refresh] source domain=${domain} sdkVersion=${String(sdk.version)} reset=${String(reset)}`)
    untrack(() => {
      void refreshSessions(reset)
      void refreshFavorites(reset)
      void refreshTasks(reset)
      void refreshProjectTasks(reset)
    })
  })

  const [latestUserMessages, setLatestUserMessages] = createStore<Record<string, string | undefined>>({})
  let previewGeneration = 0
  createEffect(() => {
    const items = homeSessions().map((session) => ({ id: session.id, directory: session.directory }))
    const generation = ++previewGeneration
    const started = performance.now()
    console.debug(`[home-perf] previews-start at=${started.toFixed(1)}ms sessions=${items.length}`)
    void Promise.all(
      items.map(async (session) => {
        console.debug(`[home-recent] loading latest user message session=${session.id} directory=${session.directory}`)
        try {
          let before: string | undefined
          for (let page = 1; page <= 5; page++) {
            const result = await sdk.client.session.messages({
              sessionID: session.id,
              directory: session.directory,
              limit: 20,
              before,
            })
            const text = latestUserMessageText(result.data ?? [])
            console.debug(
              `[home-recent] loaded message page session=${session.id} page=${String(page)} count=${String(result.data?.length ?? 0)} preview=${text ? "yes" : "no"}`,
            )
            if (text) return [session.id, text] as const
            before = result.response.headers.get("x-next-cursor") ?? undefined
            if (!before) break
          }
          return [session.id, undefined] as const
        } catch (error) {
          console.error(
            `[home-recent] failed latest user message session=${session.id} directory=${session.directory}`,
            error,
          )
          return [session.id, undefined] as const
        }
      }),
    ).then((previews) => {
      if (generation !== previewGeneration) return
      console.debug(
        `[home-perf] previews-end duration=${(performance.now() - started).toFixed(1)}ms sessions=${items.length}`,
      )
      setLatestUserMessages(reconcile(Object.fromEntries(previews) as Record<string, string | undefined>))
    })
  })
  onCleanup(() => previewGeneration++)

  const [sessionState, setSessionState] = createStore<{
    status: Record<string, SessionStatus | undefined>
    permission: Record<string, number>
    question: Record<string, number>
  }>({ status: {}, permission: {}, question: {} })

  let statusGeneration = 0
  async function refreshStatuses(dirs?: string[]) {
    const sessions = homeSessions()
    const targets = [...new Set(dirs ?? sessions.map((session) => session.directory))]
    if (targets.length === 0) return
    const generation = ++statusGeneration
    console.debug(`[home-status] refresh-start generation=${String(generation)} dirs=${String(targets.length)}`)
    const results = await Promise.all(
      targets.map(async (directory) => {
        const [permissions, questions, statuses] = await Promise.all([
          sdk.client.permission
            .list({ directory })
            .then((x) => x.data ?? [])
            .catch(() => []),
          sdk.client.question
            .list({ directory })
            .then((x) => x.data ?? [])
            .catch(() => []),
          sdk.client.session
            .status({ directory })
            .then((x) => x.data ?? {})
            .catch(() => ({}) as Record<string, SessionStatus | undefined>),
        ])
        return { directory, permissions, questions, statuses }
      }),
    )
    if (generation !== statusGeneration) return
    batch(() => {
      for (const result of results) {
        const permissionBySession: Record<string, number> = {}
        for (const item of result.permissions) {
          if (!item?.sessionID) continue
          permissionBySession[item.sessionID] = (permissionBySession[item.sessionID] ?? 0) + 1
        }
        const questionBySession: Record<string, number> = {}
        for (const item of result.questions) {
          if (!item?.sessionID) continue
          questionBySession[item.sessionID] = (questionBySession[item.sessionID] ?? 0) + 1
        }
        for (const session of sessions) {
          if (session.directory !== result.directory) continue
          setSessionState("permission", session.id, permissionBySession[session.id] ?? 0)
          setSessionState("question", session.id, questionBySession[session.id] ?? 0)
          setSessionState("status", session.id, result.statuses[session.id])
        }
      }
    })
    console.debug(`[home-status] refresh-end generation=${String(generation)} dirs=${String(results.length)}`)
  }

  let statusTimer: ReturnType<typeof setTimeout> | undefined
  function queueStatusRefresh() {
    if (statusTimer) clearTimeout(statusTimer)
    statusTimer = setTimeout(() => {
      statusTimer = undefined
      void refreshStatuses()
    }, 200)
  }

  createEffect(() => {
    const items = homeSessions()
    if (items.length === 0) return
    queueStatusRefresh()
  })

  const stop = sdk.listenAll((event) => {
    if (
      event.details.type.startsWith("project-task.") ||
      ["session.created", "session.updated", "session.deleted", "todo.updated"].includes(event.details.type)
    ) {
      console.debug(`[home-project-tasks] event=${event.details.type} action=queue-refresh`)
      queueProjectTasksRefresh()
    }
    if (event.details.type.startsWith("scheduled-task.")) {
      console.debug(`[home-refresh] event=${event.details.type} action=refresh-tasks`)
      void refreshTasks()
    }
    if (["session.created", "session.updated", "session.deleted"].includes(event.details.type)) {
      console.debug(`[home-refresh] event=${event.details.type} action=refresh-sessions`)
      void refreshSessions()
      void refreshFavorites()
    }
    if (
      [
        "permission.asked",
        "permission.replied",
        "question.asked",
        "question.replied",
        "question.rejected",
        "session.status",
      ].includes(event.details.type)
    ) {
      console.debug(`[home-status] event=${event.details.type} action=refresh-status`)
      queueStatusRefresh()
    }
  })
  onCleanup(() => {
    sessionsGeneration++
    favoritesGeneration++
    tasksGeneration++
    projectTasksGeneration++
    if (projectTasksTimer) clearTimeout(projectTasksTimer)
    if (statusTimer) clearTimeout(statusTimer)
    stop()
  })

  let sent = false
  createRenderEffect(() => {
    if (sent || !sync.ready) return
    sent = true
    console.debug(`[home-perf] sync-ready duration=${(performance.now() - mountedAt).toFixed(1)}ms`)
    queueMicrotask(() => window.dispatchEvent(new CustomEvent("opencode:startup-interactive")))
  })

  const firstFrame = requestAnimationFrame(() => {
    console.debug(`[home-perf] first-frame duration=${(performance.now() - mountedAt).toFixed(1)}ms`)
  })
  onCleanup(() => cancelAnimationFrame(firstFrame))

  const serverDotClass = createMemo(() => {
    const healthy = server.healthy()
    if (healthy === true) return "bg-icon-success-base"
    if (healthy === false) return "bg-icon-critical-base"
    return "bg-border-weak-base"
  })

  const displayPath = (directory: string) => directory.replace(homedir(), "~")
  const relativeTime = (value: number) =>
    DateTime.fromMillis(value).setLocale(language.intl()).toRelative() ??
    new Date(value).toLocaleString(language.intl())

  function openProject(directory: string) {
    sessionTabs.restoreDirectory(directory)
    layout.projects.open(directory)
    server.projects.touch(directory)
    navigate(`/${base64Encode(directory)}`)
  }

  function openSession(session: GlobalSession) {
    const root = session.project?.worktree ?? session.directory
    layout.projects.open(root)
    server.projects.touch(root)
    sessionTabs.ensureOpen({
      directory: session.directory,
      id: session.id,
      title: session.title,
      parentID: session.parentID,
    })
    navigate(`/${base64Encode(session.directory)}/session/${session.id}`)
  }

  function showRecentSessions() {
    dialog.show(
      () => <DialogRecentSessions load={loadRecentSessions} onSelect={openSession} />,
      undefined,
      { modal: false, preventScroll: false },
    )
  }

  function openProjectTask(task: RecentProjectTask) {
    console.debug(`[home-project-tasks] open taskID=${task.id} directory=${task.directory}`)
    dialog.show(() => (
      <ProjectTaskDetailDialog
        task={task}
        directory={task.directory}
        projectName={task.projectName || getFilename(task.directory)}
        client={sdk.createClient({ directory: task.directory, throwOnError: true })}
        onChanged={() => refreshProjectTasks()}
      />
    ))
  }

  const projectTaskStatus = (task: RecentProjectTask) => {
    if (task.status === "in_progress") return language.t("projectTask.status.inProgress")
    if (task.status === "done") return language.t("projectTask.status.done")
    return language.t("projectTask.status.open")
  }

  function showFavoriteSessions() {
    dialog.show(() => <DialogFavoriteSessions load={loadAllFavoriteSessions} onSelect={openSession} />, undefined, {
      modal: false,
      preventScroll: false,
    })
  }

  async function chooseProject() {
    function resolve(result: string | string[] | null) {
      if (Array.isArray(result)) {
        for (const directory of result) openProject(directory)
        return
      }
      if (result) openProject(result)
    }

    if (platform.openDirectoryPickerDialog && server.isLocal()) {
      const result = await platform.openDirectoryPickerDialog({
        title: language.t("command.project.open"),
        multiple: true,
      })
      resolve(result)
      return
    }
    dialog.show(
      () => <DialogSelectDirectory multiple={true} onSelect={resolve} />,
      () => resolve(null),
    )
  }

  function taskTone(task: ScheduledTask) {
    if (task.lastStatus === "error") return "bg-icon-critical-base"
    if (task.lastStatus === "running" || task.lastStatus === "retrying") return "bg-icon-warning-base"
    if (task.lastStatus === "ok") return "bg-icon-success-base"
    return "bg-border-strong-base"
  }

  function taskStatus(task: ScheduledTask) {
    if (task.lastStatus === "error") return language.t("home.upcomingTasks.status.error")
    if (task.lastStatus === "running" || task.lastStatus === "retrying")
      return language.t("home.upcomingTasks.status.running")
    if (task.lastStatus === "ok") return language.t("home.upcomingTasks.status.ready")
    return language.t("home.upcomingTasks.status.scheduled")
  }

  function sessionBadge(session: GlobalSession) {
    if ((sessionState.permission[session.id] ?? 0) > 0)
      return {
        tone: "bg-icon-critical-base",
        textTone: "text-icon-critical-base",
        label: language.t("home.recentSessions.status.permission"),
      }
    if ((sessionState.question[session.id] ?? 0) > 0)
      return {
        tone: "bg-icon-warning-base",
        textTone: "text-icon-warning-base",
        label: language.t("home.recentSessions.status.question"),
      }
    if ((sessionState.status[session.id]?.type ?? "idle") !== "idle") return undefined
    if (notification.session.unseenCount(session.id) > 0 && !notification.session.unseenHasError(session.id))
      return {
        tone: "bg-icon-info-base",
        textTone: "text-icon-info-base",
        label: language.t("home.recentSessions.status.unread"),
      }
    return undefined
  }

  return (
    <div
      ref={() => {
        const visibleAt = performance.now()
        console.debug(
          `[home-perf] dom-created sinceClick=${typeof navClickAt === "number" ? `${(visibleAt - navClickAt).toFixed(1)}ms` : "n/a"}`,
        )
      }}
      data-component="home-shell"
      class="size-full overflow-y-auto bg-background-base"
    >
      <TitlebarActionsPlaceholder surface="home" />
      <Show when={centerProjectMount()}>
        {(node) => (
          <Portal mount={node()}>
            <NewSessionProjectPill
              projectLabel={newSessionLabel()}
              projects={layout.projects.rail()}
              activeDirectory={newSessionDirectory()}
              onPrimary={() => {
                const directory = newSessionDirectory()
                if (directory) {
                  newSessionIn(directory)
                  return
                }
                void chooseProject()
              }}
              onSelect={newSessionIn}
            />
          </Portal>
        )}
      </Show>
      <main data-component="home-dashboard" class="mx-auto w-full px-4 py-7 sm:px-6 md:py-10 lg:px-8">
        <header class="home-masthead flex items-start justify-between gap-6">
          <div class="min-w-0">
            <Logo class="h-auto w-36 opacity-80" />
            <h1 class="sr-only">{language.t("home.title")}</h1>
          </div>
          <Show when={!platform.remoteMode}>
            <Button
              size="normal"
              variant="ghost"
              class="home-server shrink-0 text-12-regular text-text-weak"
              onClick={() => dialog.show(() => <DialogSelectServer />)}
            >
              <span class={`size-2 rounded-full ${serverDotClass()}`} aria-hidden="true" />
              {server.name}
            </Button>
          </Show>
        </header>

        <section class="home-command-deck relative z-10 mt-6">
          <div class="mb-4">
            <h2 class="text-15-medium text-text-strong">{language.t("home.quickAdd.title")}</h2>
          </div>
          <HomePathInput home={homedir()} onOpen={openProject} onBrowse={() => void chooseProject()} />
        </section>

        <div class="home-dashboard-columns mt-6">
          <HomeAgentQuota />
          <div class="home-dashboard-column">
            <div class="home-session-stack">
              <Show when={dashboard.favoritesLoading || dashboard.favoritesError || dashboard.favorites.length > 0}>
                <section class="home-section min-w-0" aria-labelledby="home-favorite-sessions">
                  <SectionHeader
                    id="home-favorite-sessions"
                    title={language.t("home.favoriteSessions")}
                    action={language.t("home.favoriteSessions.viewAll")}
                    onAction={showFavoriteSessions}
                  />
                  <Show
                    when={!dashboard.favoritesLoading}
                    fallback={
                      <div class="flex min-h-28 items-center justify-center">
                        <Spinner />
                      </div>
                    }
                  >
                    <Show
                      when={!dashboard.favoritesError}
                      fallback={
                        <button
                          type="button"
                          class="mt-3 w-full rounded-lg px-3 py-7 text-center text-12-regular text-text-danger outline-none transition-colors hover:bg-surface-base-hover active:bg-surface-base-active focus-visible:bg-surface-base-hover"
                          onClick={() => void refreshFavorites()}
                        >
                          {language.t("home.section.loadError")}
                        </button>
                      }
                    >
                      <ul class="home-work-list flex flex-col gap-2">
                        <For each={homeFavorites()}>
                          {(session) => (
                            <li>
                              <div
                                role="button"
                                tabIndex={0}
                                data-kind="favorite"
                                class="home-work-row group w-full cursor-pointer text-left outline-none"
                                onClick={() => openSession(session)}
                                onKeyDown={(event) => {
                                  if (event.key !== "Enter" && event.key !== " ") return
                                  event.preventDefault()
                                  openSession(session)
                                }}
                              >
                                <span class="home-work-icon flex shrink-0 items-center justify-center">
                                  <Icon name="star-active" size="small" />
                                </span>
                                <span class="home-card-content">
                                  <span class="home-card-title text-13-medium text-text-strong">
                                    {session.title?.trim() || session.id.slice(0, 8)}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  class="home-favorite-toggle -mr-1 flex size-7 shrink-0 items-center justify-center rounded-md text-icon-warning-base outline-none transition-colors hover:bg-surface-base-hover active:bg-surface-base-active focus-visible:bg-surface-base-hover"
                                  aria-label={language.t("home.favorite.remove")}
                                  aria-pressed="true"
                                  title={language.t("home.favorite.remove")}
                                  onClick={(event) => void toggleFavorite(session, event)}
                                >
                                  <Icon name="star-active" size="small" />
                                </button>
                                <span class="home-card-footer">
                                  <span class="home-card-project" title={displayPath(session.directory)}>
                                    <Icon name="folder" size="small" class="shrink-0" />
                                    <span class="truncate">
                                      {session.project?.name ||
                                        getFilename(session.project?.worktree ?? session.directory) ||
                                        displayPath(session.directory)}
                                    </span>
                                  </span>
                                  <span class="home-card-time">
                                    {relativeTime(
                                      session.time.favorited ?? session.time.updated ?? session.time.created,
                                    )}
                                  </span>
                                </span>
                              </div>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </Show>
                </section>
              </Show>

              <section class="home-section min-w-0" aria-labelledby="home-recent-sessions">
                <SectionHeader
                  id="home-recent-sessions"
                  title={language.t("home.recentSessions")}
                  action={language.t("home.recentSessions.viewAll")}
                  onAction={showRecentSessions}
                />
                <Show
                  when={!dashboard.sessionsLoading}
                  fallback={
                    <div class="flex min-h-36 items-center justify-center">
                      <Spinner />
                    </div>
                  }
                >
                  <Show
                    when={!dashboard.sessionsError}
                    fallback={
                      <button
                        type="button"
                        class="mt-3 w-full rounded-lg px-3 py-8 text-center text-12-regular text-text-danger outline-none transition-colors hover:bg-surface-base-hover active:bg-surface-base-active focus-visible:bg-surface-base-hover"
                        onClick={() => void refreshSessions()}
                      >
                        {language.t("home.section.loadError")}
                      </button>
                    }
                  >
                    <Show
                      when={dashboard.sessions.length > 0}
                      fallback={
                        <div class="px-3 py-10 text-center text-12-regular text-text-weak">
                          {language.t("home.recentSessions.empty")}
                        </div>
                      }
                    >
                      <ul class="home-work-list flex flex-col gap-2">
                        <For each={homeSessions()}>
                          {(session) => (
                            <li>
                              <div
                                role="button"
                                tabIndex={0}
                                class="home-work-row group w-full cursor-pointer text-left outline-none"
                                onClick={() => openSession(session)}
                                onKeyDown={(event) => {
                                  if (event.key !== "Enter" && event.key !== " ") return
                                  event.preventDefault()
                                  openSession(session)
                                }}
                              >
                                <span class="home-work-icon flex size-8 shrink-0 items-center justify-center rounded-lg">
                                  <Icon name="speech-bubble" size="small" />
                                </span>
                                <span class="home-card-content">
                                  <span class="home-card-title text-13-medium text-text-strong">
                                    {session.title?.trim() || session.id.slice(0, 8)}
                                  </span>
                                  <span class="home-card-description block truncate text-12-regular">
                                    {latestUserMessages[session.id] ?? language.t("home.recentSessions.noUserMessage")}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  class={`home-favorite-toggle -mr-1 flex size-7 shrink-0 items-center justify-center rounded-md outline-none transition-colors hover:bg-surface-base-hover active:bg-surface-base-active focus-visible:bg-surface-base-hover ${
                                    typeof session.time.favorited === "number" && session.time.favorited > 0
                                      ? "text-icon-warning-base"
                                      : "text-icon-weak opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                                  }`}
                                  aria-label={
                                    typeof session.time.favorited === "number" && session.time.favorited > 0
                                      ? language.t("home.favorite.remove")
                                      : language.t("home.favorite.add")
                                  }
                                  aria-pressed={
                                    typeof session.time.favorited === "number" && session.time.favorited > 0
                                  }
                                  title={
                                    typeof session.time.favorited === "number" && session.time.favorited > 0
                                      ? language.t("home.favorite.remove")
                                      : language.t("home.favorite.add")
                                  }
                                  onClick={(event) => void toggleFavorite(session, event)}
                                >
                                  <Icon
                                    name={
                                      typeof session.time.favorited === "number" && session.time.favorited > 0
                                        ? "star-active"
                                        : "star"
                                    }
                                    size="small"
                                  />
                                </button>
                                <span class="home-card-footer">
                                  <span class="home-card-project" title={displayPath(session.directory)}>
                                    <Icon name="folder" size="small" class="shrink-0" />
                                    <span class="truncate">
                                      {session.project?.name ||
                                        getFilename(session.project?.worktree ?? session.directory) ||
                                        displayPath(session.directory)}
                                    </span>
                                  </span>
                                  <Show when={sessionBadge(session)}>
                                    {(badge) => (
                                      <span
                                        class={`flex shrink-0 items-center gap-1 text-11-regular ${badge().textTone}`}
                                      >
                                        <span class={`size-1.5 rounded-full ${badge().tone}`} aria-hidden="true" />
                                        {badge().label}
                                      </span>
                                    )}
                                  </Show>
                                  <span class="home-card-time">
                                    {relativeTime(session.time.updated ?? session.time.created)}
                                  </span>
                                  <Icon name="arrow-right" size="small" class="home-card-arrow shrink-0" />
                                </span>
                              </div>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </Show>
                </Show>
              </section>
            </div>
            <Show when={platform.platform === "desktop" && !!platform.resourceUsage}>
              <HomeResourceUsage />
            </Show>
          </div>

          <div class="home-dashboard-column">
            <section class="home-section min-w-0" aria-labelledby="home-recent-project-tasks">
              <SectionHeader
                id="home-recent-project-tasks"
                title={language.t("home.recentProjectTasks")}
                action={language.t("home.recentProjectTasks.manage")}
                onAction={() => void sessionTabs.activate({ type: "project-tasks" })}
              />
              <Show
                when={!dashboard.projectTasksLoading}
                fallback={
                  <div class="flex min-h-28 items-center justify-center">
                    <Spinner />
                  </div>
                }
              >
                <Show
                  when={!dashboard.projectTasksError}
                  fallback={
                    <button
                      type="button"
                      class="mt-3 w-full rounded-lg px-3 py-7 text-center text-12-regular text-text-danger outline-none hover:bg-surface-base-hover focus-visible:bg-surface-base-hover"
                      onClick={() => void refreshProjectTasks()}
                    >
                      {language.t("home.section.loadError")}
                    </button>
                  }
                >
                  <Show
                    when={dashboard.projectTasks.length > 0}
                    fallback={
                      <div class="px-3 py-8 text-center text-12-regular text-text-weak">
                        {language.t("home.recentProjectTasks.empty")}
                      </div>
                    }
                  >
                    <ul class="home-work-list flex flex-col gap-2" data-component="home-recent-project-tasks">
                      <For each={dashboard.projectTasks}>
                        {(task) => (
                          <li>
                            <button
                              type="button"
                              data-task-id={task.id}
                              data-kind="project-task"
                              class="home-work-row group w-full text-left outline-none"
                              onClick={() => openProjectTask(task)}
                            >
                              <span class="home-work-icon flex size-8 shrink-0 items-center justify-center rounded-lg">
                                <Icon name="checklist" size="small" />
                              </span>
                              <span class="home-card-content">
                                <span class="home-card-title text-13-medium text-text-strong">{task.title}</span>
                                <span
                                  class="home-card-description block truncate text-11-regular"
                                  title={displayPath(task.directory)}
                                >
                                  {task.projectName || getFilename(task.directory) || displayPath(task.directory)}
                                </span>
                              </span>
                              <Icon name="arrow-right" size="small" class="home-card-arrow shrink-0" />
                              <span class="home-card-footer">
                                <span class="home-card-status" data-status={task.status}>
                                  {projectTaskStatus(task)}
                                </span>
                                <span class="shrink-0">
                                  {language.t("projectTask.sessions.count", { count: task.sessionCount })}
                                </span>
                                <Show when={task.progress.total > 0}>
                                  <span class="home-card-progress" aria-hidden="true">
                                    <span
                                      style={{
                                        width: `${Math.min(100, Math.max(0, (task.progress.completed / task.progress.total) * 100))}%`,
                                      }}
                                    />
                                  </span>
                                  <span class="shrink-0 tabular-nums">
                                    {task.progress.completed}/{task.progress.total}
                                  </span>
                                </Show>
                                <span
                                  class="home-card-time"
                                  title={new Date(task.recentAt).toLocaleString(language.intl())}
                                >
                                  {relativeTime(task.recentAt)}
                                </span>
                              </span>
                            </button>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </Show>
              </Show>
            </section>

            <section class="home-section min-w-0" aria-labelledby="home-upcoming-tasks">
              <SectionHeader
                id="home-upcoming-tasks"
                title={language.t("home.upcomingTasks")}
                action={language.t("home.upcomingTasks.manage")}
                onAction={() => void sessionTabs.activate({ type: "scheduled" })}
              />
              <Show
                when={!dashboard.tasksLoading}
                fallback={
                  <div class="flex min-h-28 items-center justify-center">
                    <Spinner />
                  </div>
                }
              >
                <Show
                  when={!dashboard.tasksError}
                  fallback={
                    <button
                      type="button"
                      class="mt-3 w-full rounded-lg px-3 py-7 text-center text-12-regular text-text-danger outline-none transition-colors hover:bg-surface-base-hover active:bg-surface-base-active focus-visible:bg-surface-base-hover"
                      onClick={() => void refreshTasks()}
                    >
                      {language.t("home.section.loadError")}
                    </button>
                  }
                >
                  <Show
                    when={dashboard.tasks.length > 0}
                    fallback={
                      <div class="px-3 py-8 text-center text-12-regular text-text-weak">
                        {language.t("home.upcomingTasks.empty")}
                      </div>
                    }
                  >
                    <ul class="home-work-list flex flex-col gap-2">
                      <For each={dashboard.tasks}>
                        {(task) => (
                          <li>
                            <button
                              type="button"
                              data-kind="scheduled"
                              class="home-work-row group w-full text-left outline-none"
                              onClick={() =>
                                void sessionTabs.activate({
                                  type: "scheduled",
                                  href: `/scheduled?task=${encodeURIComponent(task.id)}`,
                                })
                              }
                            >
                              <span class="home-work-icon flex size-8 shrink-0 items-center justify-center rounded-lg">
                                <Icon name="clock" size="small" />
                              </span>
                              <span class="home-card-content">
                                <span class="home-card-title text-13-medium text-text-strong">{task.name}</span>
                                <span class="home-card-description block truncate text-11-regular">
                                  {task.projectName || displayPath(task.directory)}
                                </span>
                              </span>
                              <Icon name="arrow-right" size="small" class="home-card-arrow shrink-0" />
                              <span class="home-card-footer">
                                <span class="home-card-status">
                                  <span class={`size-1.5 shrink-0 rounded-full ${taskTone(task)}`} aria-hidden="true" />
                                  <span>{taskStatus(task)}</span>
                                </span>
                                <span
                                  class="home-card-time"
                                  title={new Date(task.nextRunAt!).toLocaleString(language.intl())}
                                >
                                  {relativeTime(task.nextRunAt!)}
                                </span>
                              </span>
                            </button>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </Show>
              </Show>
            </section>
          </div>
        </div>
      </main>
    </div>
  )
}
