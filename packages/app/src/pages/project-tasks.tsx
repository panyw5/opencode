import type { RecentProjectTask } from "@opencode-ai/sdk/v2/client"
import { getFilename } from "@opencode-ai/core/util/path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { Button } from "@opencode-ai/ui/button"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Select } from "@opencode-ai/ui/select"
import { Spinner } from "@opencode-ai/ui/spinner"
import { TextField } from "@opencode-ai/ui/text-field"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useBeforeLeave, useLocation, useNavigate, useParams } from "@solidjs/router"
import { createEffect, createMemo, For, on, onCleanup, Show, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { GlobalNewSessionPill } from "@/components/new-session-project-pill"
import { TitlebarActionsPlaceholder } from "@/components/titlebar-actions-placeholder"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useServer } from "@/context/server"
import { useSessionTabs } from "@/context/session-tabs"
import { decode64 } from "@/utils/base64"
import { projectOwner } from "./layout/helpers"
import {
  NewProjectTaskDialog,
  newProjectTaskSession,
  ProjectTaskCard,
  ProjectTaskDetailDialog,
} from "./layout/project-tasks-panel"
import {
  buildProjectTasksCacheKey,
  createProjectTaskEventTracker,
  createProjectTaskRefreshQueue,
  filterManagedProjectTasks,
  projectTasksCache,
  type ProjectTaskFilter,
} from "./project-tasks-utils"
import { filterActiveProjects, filterTasksForActiveProjects } from "./scheduled-utils"
import "./task-editor.css"

const TASK_LIST_PAGE_SIZE = 30

type TaskProject = { id: string; directory: string; label: string }

function CreateProjectTask(props: {
  projects: TaskProject[]
  initialID: string
  onCreated: (id: string, projectID: string) => void
}) {
  const sdk = useGlobalSDK()
  const language = useLanguage()
  const [state, setState] = createStore({ projectID: props.initialID })
  const project = createMemo(
    () => props.projects.find((project) => project.id === state.projectID) ?? props.projects[0],
  )
  return (
    <Show when={project()} keyed>
      {(project) => {
        const client = sdk.createClient({ directory: project.directory, throwOnError: true })
        return (
          <NewProjectTaskDialog
            directory={project.directory}
            projectPicker={
              <label class="flex flex-col gap-2">
                <span class="text-12-medium text-text-base">{language.t("scheduled.project")}</span>
                <Select
                  triggerVariant="field"
                  options={props.projects}
                  current={project}
                  value={(item) => item.id}
                  label={(item) => item.label}
                  onSelect={(item) => {
                    if (item) setState("projectID", item.id)
                  }}
                />
              </label>
            }
            searchFilesAndDirectories={async (query) => (await client.find.files({ query, dirs: "true" })).data ?? []}
            onCreate={async (title, description) => {
              console.debug(`[project-task-manager] create-start project=${project.id}`)
              const result = await client.projectTask.create({ projectTaskCreateInput: { title, description } })
              if (result.data) props.onCreated(result.data.id, project.id)
              console.debug(`[project-task-manager] create-end task=${result.data?.id}`)
            }}
          />
        )
      }}
    </Show>
  )
}

export default function ProjectTasks() {
  const sdk = useGlobalSDK()
  const sync = useGlobalSync()
  const layout = useLayout()
  const server = useServer()
  const language = useLanguage()
  const dialog = useDialog()
  const sessionTabs = useSessionTabs()
  const navigate = useNavigate()
  const location = useLocation()
  const params = useParams()
  const cacheKey = createMemo(() =>
    buildProjectTasksCacheKey({
      domain: server.domain,
      serverKey: server.key,
      url: sdk.url,
      sdkVersion: sdk.version,
      client: sdk.client,
    }),
  )
  const initialCached = projectTasksCache.get(untrack(cacheKey))
  const [state, setState] = createStore({
    tasks: initialCached ?? ([] as RecentProjectTask[]),
    loading: initialCached === undefined,
    refreshing: false,
    error: "",
    selectedID: new URLSearchParams(location.search).get("task") ?? "",
    projectID: "all",
    status: "active" as ProjectTaskFilter,
    query: "",
    sort: "recent" as "recent" | "created",
    limit: TASK_LIST_PAGE_SIZE,
    switching: false,
    detailRevisions: {} as Record<string, number>,
  })
  const routeDirectory = createMemo(() => decode64(params.dir) ?? "")
  const projects = createMemo((): TaskProject[] =>
    filterActiveProjects(
      sync.data.project.filter((project) => project.worktree),
      layout.projects.list(),
    )
      .map((project) => ({
        id: project.id,
        directory: project.worktree,
        label: project.name || getFilename(project.worktree) || project.worktree,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  )
  const activeProjectIDs = createMemo(() => new Set(projects().map((project) => project.id)))
  createEffect(() => {
    if (state.projectID === "all" || activeProjectIDs().has(state.projectID)) return
    setState("projectID", "all")
  })
  const projectID = createMemo(() => projectOwner(routeDirectory(), sync.data.project)?.project.id ?? state.projectID)
  const projectOptions = createMemo(() => [{ id: "all", label: language.t("scheduled.filter.all") }, ...projects()])
  const statusOptions = createMemo<Array<{ id: ProjectTaskFilter; label: string }>>(() => [
    { id: "active", label: language.t("projectTask.filter.unarchived") },
    { id: "all", label: language.t("projectTask.filter.allStatuses") },
    { id: "open", label: language.t("projectTask.status.open") },
    { id: "in_progress", label: language.t("projectTask.status.inProgress") },
    { id: "done", label: language.t("projectTask.status.done") },
    { id: "archived", label: language.t("projectTask.status.archived") },
  ])
  const filtered = createMemo(() => {
    const scoped = routeDirectory() ? state.tasks : filterTasksForActiveProjects(state.tasks, projects())
    return filterManagedProjectTasks(scoped, {
      projectID: projectID(),
      status: state.status,
      query: state.query,
      sort: state.sort,
    })
  })
  createEffect(
    on(
      () => [projectID(), state.status, state.query, state.sort] as const,
      () => setState("limit", TASK_LIST_PAGE_SIZE),
      { defer: true },
    ),
  )
  const visible = createMemo(() => filtered().slice(0, state.limit))
  const hasMore = createMemo(() => filtered().length > state.limit)
  const selected = createMemo(() => state.tasks.find((task) => task.id === state.selectedID))
  let request = 0
  let disposed = false
  let selectedDetailLoadedID = ""
  let guard: (() => Promise<boolean>) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const tracker = createProjectTaskEventTracker()
  const refreshQueue = createProjectTaskRefreshQueue()

  function bumpDetailRefresh(taskID: string, reason: string) {
    if (!taskID) return
    const next = (state.detailRevisions[taskID] ?? 0) + 1
    setState("detailRevisions", taskID, next)
    console.debug(`[project-task-manager] detail-refresh task=${taskID} reason=${reason} token=${next}`)
  }

  async function load(options?: { background?: boolean; refreshSelectedDetail?: boolean }) {
    const key = untrack(cacheKey)
    const generation = ++request
    const cacheSeq = projectTasksCache.beginRequest(key)
    const background = Boolean(options?.background && !state.loading)
    if (background) {
      setState("refreshing", true)
    } else {
      setState({ loading: true, refreshing: false, error: "" })
    }
    console.debug(
      `[project-task-manager] list-start request=${generation} seq=${cacheSeq} background=${background} refreshDetail=${Boolean(options?.refreshSelectedDetail)}`,
    )
    if (options?.refreshSelectedDetail && state.selectedID) {
      bumpDetailRefresh(state.selectedID, "manual-refresh")
    }
    try {
      const result = await sdk.client.experimental.projectTasks({ includeArchived: "true" })
      if (disposed || generation !== request || key !== untrack(cacheKey)) {
        console.debug(
          `[project-task-manager] list-stale request=${generation} seq=${cacheSeq} disposed=${disposed} current=${request} keyChanged=${key !== untrack(cacheKey)}`,
        )
        return
      }
      const nextTasks = result.data ?? []
      const cached = projectTasksCache.commit(key, cacheSeq, nextTasks)
      setState("tasks", reconcile(nextTasks, { key: "id" }))
      setState("error", "")
      if (state.selectedID && !nextTasks.some((task) => task.id === state.selectedID)) {
        console.debug(`[project-task-manager] selected-removed task=${state.selectedID}`)
        setState("selectedID", "")
        selectedDetailLoadedID = ""
      }
      console.debug(
        `[project-task-manager] list-end request=${generation} seq=${cacheSeq} count=${nextTasks.length} cached=${cached}`,
      )
    } catch (error) {
      if (disposed || generation !== request || key !== untrack(cacheKey)) return
      console.error(`[project-task-manager] list-failed request=${generation} seq=${cacheSeq}`, error)
      setState("error", error instanceof Error ? error.message : String(error))
    } finally {
      if (!disposed && generation === request) {
        setState({ loading: false, refreshing: false })
      }
    }
  }

  async function select(id: string) {
    if (state.switching || id === state.selectedID) return
    setState("switching", true)
    try {
      if (guard && !(await guard())) return
      console.debug(`[project-task-manager] select task=${id}`)
      selectedDetailLoadedID = ""
      setState("selectedID", id)
    } finally {
      setState("switching", false)
    }
  }

  async function archiveTask(task: RecentProjectTask) {
    if (!window.confirm(language.t("projectTask.archive.confirm", { title: task.title }))) return
    console.debug(`[project-task-manager] archive-start task=${task.id} directory=${task.directory}`)
    try {
      const client = sdk.createClient({ directory: task.directory, throwOnError: true })
      await client.projectTask.archive({ taskID: task.id })
      console.debug(`[project-task-manager] archive-end task=${task.id}`)
      await load({ background: true })
      if (state.selectedID === task.id) bumpDetailRefresh(task.id, "archive-action")
    } catch (error) {
      console.error(`[project-task-manager] archive-failed task=${task.id}`, error)
      setState("error", error instanceof Error ? error.message : String(error))
    }
  }

  async function createTask() {
    if (guard && !(await guard())) return
    dialog.show(() => (
      <CreateProjectTask
        projects={routeDirectory() ? projects().filter((project) => project.id === projectID()) : projects()}
        initialID={projectID() === "all" ? (selected()?.projectID ?? "") : projectID()}
        onCreated={(id, projectID) => {
          selectedDetailLoadedID = ""
          setState({ selectedID: id, projectID, status: "active", query: "" })
          void load({ background: true })
        }}
      />
    ))
  }

  useBeforeLeave((event) => {
    if (event.defaultPrevented || !guard) return
    event.preventDefault()
    void guard().then((saved) => {
      if (saved) event.retry(true)
    })
  })
  createEffect(
    on(cacheKey, (key, previous) => {
      if (previous !== undefined) {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        refreshQueue.clear()
        tracker.reset()
        selectedDetailLoadedID = ""
        const cached = projectTasksCache.get(key)
        if (cached !== undefined) {
          console.debug(`[project-task-manager] cache-hit switched=true count=${cached.length}`)
          setState({
            selectedID: "",
            loading: false,
            refreshing: false,
            error: "",
            detailRevisions: {},
          })
          setState("tasks", reconcile(cached, { key: "id" }))
          void load({ background: true })
          return
        }
        console.debug(`[project-task-manager] cache-miss switched=true`)
        setState({
          tasks: [],
          selectedID: "",
          loading: true,
          refreshing: false,
          error: "",
          detailRevisions: {},
        })
        void load({ background: false })
        return
      }
      if (initialCached !== undefined) {
        console.debug(`[project-task-manager] cache-hit switched=false count=${initialCached.length}`)
        void load({ background: true })
      } else {
        console.debug(`[project-task-manager] cache-miss switched=false`)
        void load({ background: false })
      }
    }),
  )
  const stop = sdk.listenAll((event) => {
    if (event.domain !== server.domain) return
    const properties = "properties" in event.details ? event.details.properties : undefined
    const classification = tracker.classify({
      eventType: event.details.type,
      directory: event.name,
      properties,
      tasks: state.tasks,
      selectedID: state.selectedID,
      selectedDetailLoaded: Boolean(state.selectedID && selectedDetailLoadedID === state.selectedID),
      lookupSessionMountedTask: (directory, sessionID) => {
        if (!directory || directory === "global" || !sync.loaded(directory)) return { found: false }
        const found = sync.peek(directory, { bootstrap: false })[0].session.find((item) => item.id === sessionID)
        if (!found) return { found: false }
        return { found: true, mountedTaskID: found.mountedTaskID }
      },
    })
    if (!classification.relevant) {
      if (["session.updated", "session.deleted", "todo.updated"].includes(event.details.type)) {
        console.debug(
          `[project-task-manager] event-skip type=${event.details.type} reason=${classification.reason}`,
        )
      }
      return
    }
    refreshQueue.enqueue(classification)
    console.debug(
      `[project-task-manager] event-queue type=${event.details.type} reason=${classification.reason} refreshList=${classification.refreshList} detailTasks=${classification.detailTaskIDs.join(",") || "none"} deleted=${classification.deletedTaskID ?? "none"}`,
    )
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      const batch = refreshQueue.drain(state.selectedID)
      console.debug(
        `[project-task-manager] event-flush refreshList=${batch.refreshList} refreshSelectedDetail=${batch.refreshSelectedDetail} selected=${state.selectedID || "none"}`,
      )
      if (batch.refreshList) void load({ background: true })
      if (batch.refreshSelectedDetail && state.selectedID) {
        bumpDetailRefresh(state.selectedID, "event")
      }
    }, 250)
  })
  onCleanup(() => {
    disposed = true
    request++
    if (timer) clearTimeout(timer)
    refreshQueue.clear()
    stop()
  })

  return (
    <div
      data-component="project-task-manager"
      class="flex size-full min-h-0 flex-col overflow-hidden bg-background-base"
    >
      <TitlebarActionsPlaceholder surface="project-tasks" />
      <Show when={!params.dir}>
        <GlobalNewSessionPill surface="project-tasks" />
      </Show>
      <header class="task-manager-header flex h-14 shrink-0 items-center justify-between gap-2 px-4 sm:px-5">
        <div class="flex min-w-0 items-center gap-3">
          <Button
            icon="arrow-left"
            variant="ghost"
            onClick={() => navigate(routeDirectory() ? `/${base64Encode(routeDirectory())}` : "/")}
          >
            {language.t("command.session.back")}
          </Button>
          <h1 class="truncate text-18-medium text-text-strong">{language.t("projectTask.title")}</h1>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <IconButton
            icon="refresh"
            aria-label={language.t("projectTask.refresh")}
            onClick={() => void load({ background: !state.loading, refreshSelectedDetail: true })}
            disabled={state.loading}
          />
          <Button icon="plus" variant="primary" onClick={() => void createTask()} disabled={!projects().length}>
            {language.t("projectTask.create")}
          </Button>
        </div>
      </header>
      <Show when={state.error}>
        <div
          role="alert"
          class="flex shrink-0 items-center justify-between gap-3 bg-surface-critical-base/40 px-4 py-2 text-12-regular text-text-danger"
        >
          <span>{state.error}</span>
          <Button size="small" variant="ghost" onClick={() => void load({ background: !state.loading })}>
            {language.t("common.refresh")}
          </Button>
        </div>
      </Show>
      <div class="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(180px,38%)_minmax(0,1fr)] lg:grid-cols-[400px_minmax(0,1fr)] lg:grid-rows-1">
        <aside class="task-manager-sidebar flex min-h-0 flex-col">
          <div class="flex shrink-0 flex-col gap-2 px-3 pt-3 pb-1">
            <Show when={!routeDirectory()}>
              <Select
                triggerVariant="field"
                options={projectOptions()}
                current={projectOptions().find((item) => item.id === state.projectID)}
                value={(item) => item.id}
                label={(item) => item.label}
                triggerProps={{ "aria-label": language.t("scheduled.project") }}
                onSelect={(item) => setState("projectID", item?.id ?? "all")}
              />
            </Show>
            <div class="flex min-w-0 items-center gap-2">
              <div class="min-w-0 flex-1">
                <Select
                  triggerVariant="field"
                  options={statusOptions()}
                  current={statusOptions().find((item) => item.id === state.status)}
                  value={(item) => item.id}
                  label={(item) => item.label}
                  triggerProps={{ "aria-label": language.t("projectTask.field.status") }}
                  onSelect={(item) => setState("status", item?.id ?? "active")}
                />
              </div>
              <Button
                variant="secondary"
                data-select-trigger="field"
                data-action="project-task-sort-toggle"
                class="!w-auto shrink-0 gap-1.5 !px-2.5"
                title={`${language.t(state.sort === "recent" ? "projectTask.sort.recent" : "task.sort.created")} · ${language.t("task.sort.toggle")}`}
                aria-label={`${language.t("task.sort.toggle")}: ${language.t(state.sort === "recent" ? "projectTask.sort.recent" : "task.sort.created")}`}
                aria-pressed={state.sort === "recent"}
                onClick={() => setState("sort", state.sort === "recent" ? "created" : "recent")}
              >
                <svg aria-hidden="true" viewBox="0 0 20 20" width="16" height="16" fill="none" class="shrink-0">
                  <path
                    d="M4 3v14m-2.5-3L4 17l2.5-3M9 4h8M9 9h6M9 14h3"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
                <span class="truncate">
                  {language.t(state.sort === "recent" ? "projectTask.sort.recent" : "task.sort.created")}
                </span>
              </Button>
            </div>
            <TextField
              value={state.query}
              onChange={(query) => setState("query", query)}
              placeholder={language.t("projectTask.search.placeholder")}
              aria-label={language.t("projectTask.search.placeholder")}
            />
          </div>
          <div data-component="project-task-manager-list" class="no-scrollbar min-h-0 flex-1 overflow-y-auto p-3">
            <Show
              when={!state.loading}
              fallback={
                <div class="flex justify-center p-8">
                  <Spinner />
                </div>
              }
            >
              <Show
                when={filtered().length}
                fallback={
                  <div class="p-6 text-center text-13-regular text-text-weak">{language.t("task.search.empty")}</div>
                }
              >
                <div class="flex flex-col gap-2">
                  <For each={visible()}>
                    {(task) => (
                      <ProjectTaskCard
                        task={task}
                        directory={task.directory}
                        active={task.id === state.selectedID}
                        disabled={state.switching}
                        projectName={
                          !routeDirectory() && state.projectID === "all"
                            ? task.projectName || getFilename(task.directory)
                            : undefined
                        }
                        onOpen={(item) => void select(item.id)}
                        onArchive={() => archiveTask(task)}
                        onNewSession={(item, directory) => newProjectTaskSession(item.id, directory, sessionTabs, navigate)}
                      />
                    )}
                  </For>
                  <Show when={hasMore()}>
                    <div class="pt-1">
                      <Button
                        variant="ghost"
                        size="small"
                        class="w-full"
                        data-action="load-more-tasks"
                        onClick={() => setState("limit", (value) => value + TASK_LIST_PAGE_SIZE)}
                      >
                        {language.t("common.loadMore")} ({visible().length}/{filtered().length})
                      </Button>
                    </div>
                  </Show>
                </div>
              </Show>
            </Show>
          </div>
        </aside>
        <main class="flex min-h-0 min-w-0 flex-col overflow-hidden">
          <Show
            when={selected()?.id}
            keyed
            fallback={
              <div class="flex h-full items-center justify-center p-8 text-13-regular text-text-weak">
                {language.t("projectTask.select")}
              </div>
            }
          >
            {(id) => {
              const task = untrack(() => state.tasks.find((task) => task.id === id))!
              return (
                <ProjectTaskDetailDialog
                  embedded
                  task={task}
                  directory={task.directory}
                  projectName={task.projectName || getFilename(task.directory)}
                  client={sdk.createClient({ directory: task.directory, throwOnError: true })}
                  refreshToken={state.detailRevisions[id] ?? 0}
                  onDetailLoaded={(detail) => {
                    tracker.recordDetailSessions(
                      detail.id,
                      detail.sessions.map((session) => session.sessionID),
                    )
                    if (state.selectedID === detail.id) {
                      selectedDetailLoadedID = detail.id
                    }
                  }}
                  onBeforeLeave={(next) => {
                    guard = next
                  }}
                  onClose={() => {
                    selectedDetailLoadedID = ""
                    setState("selectedID", "")
                  }}
                  onChanged={() => load({ background: true })}
                />
              )
            }}
          </Show>
        </main>
      </div>
    </div>
  )
}
