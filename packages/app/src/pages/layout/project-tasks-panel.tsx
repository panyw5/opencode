import type { ProjectTask, ProjectTaskDetail, ProjectTaskStatus } from "@opencode-ai/sdk/v2/client"
import { base64Encode, checksum } from "@opencode-ai/core/util/encode"
import { Dialog, type DialogProps } from "@opencode-ai/ui/dialog"
import { Button } from "@opencode-ai/ui/button"
import { Collapsible } from "@opencode-ai/ui/collapsible"
import { SegmentedControl } from "@opencode-ai/ui/segmented-control"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { showToast } from "@opencode-ai/ui/toast"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useNavigate } from "@solidjs/router"
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  on,
  Show,
  type Accessor,
  type JSX,
} from "solid-js"
import { createStore } from "solid-js/store"
import { DialogPromptEditor } from "@/components/dialog-prompt-editor"
import { MarkdownEditorField } from "@/components/markdown-editor-field"
import "../task-editor.css"
import { OpenInApp } from "@/components/open-in-app"
import { getFilename } from "@opencode-ai/core/util/path"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLanguage } from "@/context/language"
import { sessionTabsTargetHref, useSessionTabs } from "@/context/session-tabs"
import { setPendingProjectTaskMount } from "@/components/session/pending-project-task-mount"
import { errorMessage } from "./helpers"
import { directoriesFromSessions, groupProjectTasksByWorktree, taskNeedsDirectoryHydrate } from "./project-task-groups"
import { projectTaskEventMatchesScope, sameProjectTaskPanelScope } from "./project-tasks-panel-scope"
import { canLeaveProjectTaskDetail, mergeProjectTaskDetailLoad } from "../project-tasks-utils"
import { filterTasks } from "./task-search"
import { TaskSearchField } from "./task-search-field"
import { sortProjectTasks, type TaskSort } from "./task-sort"
import {
  Empty,
  ErrorCard,
  TaskCardActionButton,
  TaskCardShell,
  TaskPanelShell,
  labelStatus,
  progressKindForStatus,
} from "./task-panel-shared"

const progressText = (task: Pick<ProjectTask, "progress">) => {
  const { completed, total, inProgress } = task.progress
  if (total === 0) return "0 todos"
  return `${completed}/${total}${inProgress ? ` · ${inProgress} active` : ""}`
}

export function newProjectTaskSession(
  taskID: string,
  directory: string,
  sessionTabs: ReturnType<typeof useSessionTabs>,
  navigate: ReturnType<typeof useNavigate>,
) {
  if (!directory) return
  setPendingProjectTaskMount(directory, { taskID, inject: true })
  const draft = sessionTabs.createDraft(directory, "button")
  console.debug(`[project-task] new-session taskID=${taskID} directory=${directory} draftID=${draft.id}`)
  navigate(sessionTabsTargetHref({ type: "draft", ...draft }))
}

type NewProjectTaskDraft = {
  name: string
  content: string
}

const newProjectTaskDraftKey = (directory: string) =>
  `opencode.project-task.new-draft:${checksum(directory) ?? "default"}`

function readNewProjectTaskDraft(directory: string): NewProjectTaskDraft {
  if (typeof localStorage === "undefined") return { name: "", content: "" }
  try {
    const raw = localStorage.getItem(newProjectTaskDraftKey(directory))
    if (!raw) return { name: "", content: "" }
    const parsed = JSON.parse(raw) as Partial<NewProjectTaskDraft>
    return {
      name: typeof parsed.name === "string" ? parsed.name : "",
      content: typeof parsed.content === "string" ? parsed.content : "",
    }
  } catch {
    return { name: "", content: "" }
  }
}

function writeNewProjectTaskDraft(directory: string, draft: NewProjectTaskDraft) {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.setItem(newProjectTaskDraftKey(directory), JSON.stringify(draft))
  } catch {
    /* ignore */
  }
}

function removeNewProjectTaskDraft(directory: string) {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.removeItem(newProjectTaskDraftKey(directory))
  } catch {
    /* ignore */
  }
}

export function NewProjectTaskDialog(props: {
  directory: string
  projectPicker?: JSX.Element
  onCreate: (name: string, content: string) => Promise<void>
  searchFilesAndDirectories: (query: string) => Promise<string[]>
}): JSX.Element {
  const language = useLanguage()
  const initialDraft = readNewProjectTaskDraft(props.directory)
  const [name, setName] = createSignal(initialDraft.name)
  const [content, setContent] = createSignal(initialDraft.content)
  const [nameError, setNameError] = createSignal<string | undefined>()

  const persistDraft = (next: Partial<NewProjectTaskDraft>) => {
    writeNewProjectTaskDraft(props.directory, {
      name: next.name ?? name(),
      content: next.content ?? content(),
    })
  }

  const save = async (body: string) => {
    const title = name().trim()
    if (!title) {
      const message = language.t("projectTask.error.titleRequired")
      setNameError(message)
      throw new Error(message)
    }
    setNameError(undefined)
    await props.onCreate(title, body)
    removeNewProjectTaskDraft(props.directory)
  }

  return (
    <DialogPromptEditor
      text={initialDraft.content}
      placeholder={language.t("projectTask.field.descriptionPlaceholder")}
      title={language.t("projectTask.create")}
      description={language.t("projectTask.subtitle")}
      saveOnClose={false}
      saveLabel={language.t("projectTask.create")}
      searchFilesAndDirectories={props.searchFilesAndDirectories}
      onTextChange={(value) => {
        setContent(value)
        persistDraft({ content: value })
      }}
      onDiscard={() => removeNewProjectTaskDraft(props.directory)}
      save={save}
      before={
        <>
          {props.projectPicker}
          <label class="flex shrink-0 flex-col gap-2">
            <span class="text-12-medium text-text-base">{language.t("projectTask.field.title")}</span>
            <input
              value={name()}
              autofocus
              spellcheck={false}
              class="h-10 rounded-lg border border-border-weak-base bg-background-base px-3 text-14-regular text-text-strong outline-none transition-colors placeholder:text-text-weak focus:border-border-focus disabled:cursor-not-allowed disabled:opacity-60"
              classList={{ "border-border-critical-base": !!nameError() }}
              placeholder={language.t("projectTask.field.titlePlaceholder")}
              onInput={(event) => {
                const value = event.currentTarget.value
                setName(value)
                persistDraft({ name: value })
                if (nameError()) setNameError(undefined)
              }}
            />
            <Show when={nameError()}>
              {(message) => <span class="text-12-regular text-text-danger-base">{message()}</span>}
            </Show>
          </label>
        </>
      }
    />
  )
}

export function ProjectTaskCard(props: {
  task: ProjectTask
  directory: string
  active?: boolean
  disabled?: boolean
  badges?: string[]
  projectName?: string
  onOpen: (task: ProjectTask) => void
  onArchive: (task: ProjectTask) => void | Promise<void>
  onNewSession: (task: ProjectTask, directory: string) => void
}): JSX.Element {
  const language = useLanguage()
  const [pending, setPending] = createSignal<"archive" | undefined>()
  const canAct = createMemo(() => pending() === undefined)
  const progressKind = createMemo(() =>
    progressKindForStatus(props.task.status, {
      completedAt: props.task.time.archived != null ? String(props.task.time.archived) : null,
    }),
  )
  const subtitle = createMemo(() => {
    const desc = props.task.description.trim()
    const project = props.projectName?.trim()
    if (project && desc) return `${project} · ${desc}`
    return desc || project || undefined
  })
  const meta = createMemo(() => {
    return [language.t("projectTask.sessions.count", { count: props.task.sessionCount })]
  })
  return (
    <TaskCardShell
      data-component="project-task-item"
      data-task-id={props.task.id}
      aria-pressed={props.active}
      title={props.task.title}
      subtitle={subtitle()}
      active={props.active}
      disabled={props.disabled}
      badges={props.badges}
      progressKind={progressKind()}
      meta={meta()}
      onOpen={() => props.onOpen(props.task)}
      actions={
        <>
          <TaskCardActionButton icon="new-session" onClick={() => props.onNewSession(props.task, props.directory)}>
            {language.t("projectTask.sessions.new")}
          </TaskCardActionButton>
          <TaskCardActionButton
            danger
            icon="archive"
            disabled={!canAct() || props.task.status === "archived"}
            onClick={() => {
              setPending("archive")
              Promise.resolve(props.onArchive(props.task)).finally(() => setPending(undefined))
            }}
          >
            {pending() === "archive" ? language.t("common.loading") : language.t("projectTask.archive.action")}
          </TaskCardActionButton>
        </>
      }
    />
  )
}

/** Editing state worth carrying across a minimize/restore round-trip. */
export type ProjectTaskDetailSnapshot = {
  draft: string
  mode: "preview" | "edit"
  dirty: boolean
  document?: "description" | "progress"
}

/** Everything needed to reopen a minimized project task detail dialog. */
export type ProjectTaskEditorStash = {
  task: ProjectTask
  directory: string
  projectName?: string
  snapshot: ProjectTaskDetailSnapshot
}

function ProjectTaskDetailFrame(props: DialogProps & { embedded?: boolean }) {
  if (!props.embedded) return <Dialog {...props} />
  return (
    <section data-component="project-task-embedded" class="flex size-full min-h-0 min-w-0 flex-col overflow-hidden">
      <header class="flex shrink-0 flex-wrap items-start justify-between gap-3 px-4 pt-4 pb-2">
        <div class="min-w-0 flex-1 text-18-medium text-text-strong">{props.title}</div>
        {props.action}
      </header>
      <div class="flex min-h-0 flex-1 flex-col overflow-hidden">{props.children}</div>
    </section>
  )
}

export function ProjectTaskDetailDialog(props: {
  task: ProjectTask
  directory: string
  projectName?: string
  client: ReturnType<ReturnType<typeof useGlobalSDK>["createClient"]>
  onChanged: () => void | Promise<void>
  onDetailLoaded?: (detail: ProjectTaskDetail) => void
  embedded?: boolean
  onClose?: () => void
  onBeforeLeave?: (guard: (() => Promise<boolean>) | undefined) => void
  refreshToken?: number
  /** Restored editing state from a previous minimize; wins over fresh load. */
  initialState?: ProjectTaskDetailSnapshot
  minimizeLabel?: string
  onMinimize?: (snapshot: ProjectTaskDetailSnapshot, source: HTMLElement) => void | Promise<void>
}): JSX.Element {
  const language = useLanguage()
  const dialog = useDialog()
  const navigate = useNavigate()
  const sessionTabs = useSessionTabs()
  const dialogKey = createMemo(() => props.task.id)
  const [maximized, setMaximized] = createSignal(false)
  const [idCopied, setIdCopied] = createSignal(false)
  let idCopiedTimer: ReturnType<typeof setTimeout> | undefined
  let loadRequest = 0
  let disposed = false
  let pendingRestore = props.initialState
  const [state, setState] = createStore({
    titleDraft: props.task.title,
    detail: undefined as ProjectTaskDetail | undefined,
    loading: true,
    refreshing: false,
    pending: false,
    error: "",
    mode: pendingRestore?.mode ?? ("preview" as "preview" | "edit"),
    document: pendingRestore?.document ?? ("description" as "description" | "progress"),
    draft: pendingRestore?.draft ?? props.task.description,
    dirty: pendingRestore?.dirty ?? false,
    saved: props.task.description,
  })

  const detail = createMemo(() => state.detail)
  const mainSessions = createMemo(() => (detail()?.sessions ?? []).filter((session) => !session.parentID))
  createEffect(() => {
    const value = detail()
    if (!value) return
    const sessions = mainSessions()
    const children = value.sessions.length - sessions.length
    console.debug(
      `[project-task] linked-sessions task=${props.task.id} reported=${value.sessionCount} visible=${sessions.length} children-hidden=${children}`,
    )
    if (value.sessionCount !== sessions.length) {
      console.warn(
        `[project-task] linked-sessions mismatch task=${props.task.id} reported=${value.sessionCount} visible=${sessions.length}`,
      )
    }
  })
  const title = createMemo(() => detail()?.title ?? props.task.title)
  const status = createMemo(() => detail()?.status ?? props.task.status)
  // Prefer the hydrated anchor + descriptionPath (worktree-anchored, handles legacy/custom
  // locations); before detail loads fall back to the panel directory + canonical prd.md path.
  const documentPath = createMemo(() => {
    const rel =
      state.document === "progress"
        ? detail()?.progressPath?.trim() || `.project-tasks/${props.task.id}/progress.md`
        : detail()?.descriptionPath?.trim() || `.project-tasks/${props.task.id}/prd.md`
    const anchor = (detail()?.workspaceDirectory?.trim() || props.directory).replace(/[\\/]+$/, "")
    return `${anchor}/${rel.replace(/^\//, "")}`
  })
  // Prefer flex fill over fixed vh math: dialog-content only had max-height, so
  // calc(90vh - Npx) children either overflowed or collapsed to the textarea default (2 rows).
  const dialogContainerStyle = createMemo(() =>
    maximized()
      ? {
          width: "90vw",
          "max-width": "90vw",
          height: "95vh",
          "max-height": "95vh",
        }
      : {
          width: "min(calc(100vw - 32px), 960px)",
          height: "min(calc(100vh - 32px), 85vh)",
          "max-height": "min(calc(100vh - 32px), 85vh)",
        },
  )

  async function load(options?: { background?: boolean }) {
    if (state.pending) {
      console.debug(`[project-task] editor load-skipped task=${props.task.id} reason=pending`)
      return
    }
    const background = Boolean(options?.background && state.detail)
    const requestID = ++loadRequest
    console.debug(
      `[project-task] editor load-start task=${props.task.id} document=${state.document} background=${background} request=${requestID}`,
    )
    if (background) {
      setState("refreshing", true)
    } else {
      setState({ loading: true, refreshing: false, error: "" })
    }
    try {
      const result = await props.client.projectTask.detail({ taskID: props.task.id })
      if (disposed || requestID !== loadRequest || state.pending) {
        console.debug(
          `[project-task] editor load-stale task=${props.task.id} request=${requestID} current=${loadRequest} disposed=${disposed} pending=${state.pending}`,
        )
        return
      }
      if (result.data) {
        const merged = mergeProjectTaskDetailLoad(
          {
            detail: state.detail,
            fallbackTitle: props.task.title,
            document: state.document,
            titleDraft: state.titleDraft,
            draft: state.draft,
            saved: state.saved,
            dirty: state.dirty,
            restoredDraft: pendingRestore?.draft,
          },
          result.data,
        )
        pendingRestore = undefined
        setState({
          detail: merged.detail,
          titleDraft: merged.titleDraft,
          draft: merged.draft,
          saved: merged.saved,
          dirty: merged.dirty,
          error: "",
        })
        props.onDetailLoaded?.(result.data)
        console.debug(
          `[project-task] editor load-success task=${props.task.id} document=${state.document} background=${background} request=${requestID} length=${merged.saved.length} preservedDraft=${merged.preservedDraft} preservedTitle=${merged.preservedTitle}`,
        )
      } else {
        throw new Error(language.t("common.requestFailed"))
      }
    } catch (error) {
      if (disposed || requestID !== loadRequest || state.pending) {
        console.debug(
          `[project-task] editor load-error-stale task=${props.task.id} request=${requestID} current=${loadRequest} disposed=${disposed} pending=${state.pending}`,
        )
        return
      }
      console.error(
        `[project-task] editor load-failed task=${props.task.id} background=${background} request=${requestID} error=${error instanceof Error ? error.message : String(error)}`,
      )
      setState("error", error instanceof Error ? error.message : String(error))
    } finally {
      if (!disposed && requestID === loadRequest) {
        setState({ loading: false, refreshing: false })
      }
    }
  }

  /** Park the dialog on the rail stash: snapshot the draft, then close without saving. */
  async function minimize(event: MouseEvent & { currentTarget: HTMLElement }) {
    if (!props.onMinimize || state.pending || state.loading) return
    const snapshot: ProjectTaskDetailSnapshot = {
      draft: state.draft,
      mode: state.mode,
      dirty: state.dirty,
      document: state.document,
    }
    console.debug(`[project-task] detail minimize task=${props.task.id} dirty=${String(snapshot.dirty)}`)
    const source = event.currentTarget.closest<HTMLElement>('[data-component="dialog"]')
    if (!source) {
      console.debug(`[project-task] detail minimize missing-source task=${props.task.id}`)
      return
    }
    await props.onMinimize(snapshot, source)
    dialog.close()
  }

  async function archive() {
    if (!window.confirm(language.t("projectTask.archive.confirm", { title: props.task.title }))) return
    loadRequest++
    setState({ pending: true, refreshing: false, error: "" })
    try {
      console.debug(`[project-task] archive-start task=${props.task.id} embedded=${!!props.embedded}`)
      const result = await props.client.projectTask.archive({ taskID: props.task.id })
      if (result.data && state.detail) {
        const nextDetail = { ...state.detail, ...result.data, sessions: [] }
        setState("detail", nextDetail)
        props.onDetailLoaded?.(nextDetail)
      }
      await props.onChanged()
      if (!props.embedded) dialog.close()
      setState("pending", false)
      console.debug(`[project-task] archive-success task=${props.task.id}`)
    } catch (error) {
      setState("error", error instanceof Error ? error.message : String(error))
      setState("pending", false)
    }
  }

  async function saveDocument(options?: { preview?: boolean }) {
    if (state.pending || state.loading) return false
    const document = state.document
    const draft = state.draft
    const titleDraft = state.titleDraft.trim()
    const titleChanged = props.embedded && titleDraft !== title()
    if (titleChanged && !titleDraft) {
      setState("error", language.t("projectTask.error.titleRequired"))
      return false
    }
    if (!titleChanged && !state.dirty && state.draft === state.saved) {
      console.debug(
        `[project-task] document-save skipped task=${props.task.id} document=${document} preview=${String(!!options?.preview)}`,
      )
      if (options?.preview) setState("mode", "preview")
      return true
    }
    console.debug(
      `[project-task] document-save start task=${props.task.id} document=${document} preview=${String(!!options?.preview)} length=${draft.length}`,
    )
    // Invalidate any in-flight background load so a late response cannot overwrite saved state.
    loadRequest++
    setState({ pending: true, refreshing: false, error: "" })
    try {
      const result = await props.client.projectTask.update({
        taskID: props.task.id,
        projectTaskUpdateInput: {
          ...(titleChanged ? { title: titleDraft } : {}),
          ...(document === "progress" ? { progressContent: draft } : { description: draft }),
        },
      })
      if (!result.data) throw new Error(language.t("common.requestFailed"))
      if (document === "progress") {
        const verified = await props.client.projectTask.detail({ taskID: props.task.id })
        if (!verified.data || verified.data.progressContent !== draft) {
          throw new Error(language.t("projectTask.progress.saveFailed"))
        }
        setState("detail", verified.data)
        props.onDetailLoaded?.(verified.data)
        console.debug(
          `[project-task] document-save verified task=${props.task.id} document=progress length=${draft.length}`,
        )
      }
      if (result.data) {
        setState("detail", {
          ...(state.detail ?? result.data),
          ...result.data,
          sessions: state.detail?.sessions ?? [],
        })
      }
      setState({
        dirty: false,
        saved: draft,
        ...(titleChanged ? { titleDraft: result.data.title } : {}),
        mode: options?.preview ? "preview" : state.mode,
      })
      await props.onChanged()
      console.debug(
        `[project-task] document-save success task=${props.task.id} document=${document} preview=${String(!!options?.preview)}`,
      )
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[project-task] document-save failed task=${props.task.id} document=${document} error=${message}`)
      setState("error", message)
      return false
    } finally {
      setState("pending", false)
    }
  }

  async function switchDocument(next: "description" | "progress") {
    if (next === state.document || state.pending || state.loading) return
    console.debug(
      `[project-task] document-switch start task=${props.task.id} from=${state.document} to=${next} dirty=${state.dirty}`,
    )
    if (state.dirty && !(await saveDocument())) return
    const content =
      next === "progress" ? (detail()?.progressContent ?? "") : (detail()?.description ?? props.task.description)
    setState({ document: next, draft: content, saved: content, dirty: false, error: "" })
    console.debug(
      `[project-task] document-switch success task=${props.task.id} document=${next} length=${content.length}`,
    )
  }

  async function setStatus(next: ProjectTaskStatus) {
    if (state.pending || state.loading) return
    console.debug(`[project-task] status-start task=${props.task.id} status=${next}`)
    loadRequest++
    setState({ pending: true, refreshing: false, error: "" })
    try {
      const result = await props.client.projectTask.update({
        taskID: props.task.id,
        projectTaskUpdateInput: { status: next },
      })
      if (result.data && state.detail) {
        setState("detail", { ...state.detail, ...result.data, sessions: state.detail.sessions })
      } else if (result.data) {
        setState("detail", { ...result.data, sessions: [] })
      }
      await props.onChanged()
      console.debug(`[project-task] status-success task=${props.task.id} status=${next}`)
    } catch (error) {
      console.error(`[project-task] status-failed task=${props.task.id} status=${next}`, error)
      setState("error", error instanceof Error ? error.message : String(error))
    } finally {
      setState("pending", false)
    }
  }

  function openSession(sessionID: string, directory: string) {
    console.debug(
      `[project-task] linked-session open task=${props.task.id} session=${sessionID} directory=${directory}`,
    )
    if (!props.embedded) dialog.close()
    navigate(`/${base64Encode(directory)}/session/${sessionID}`)
  }

  function newSession() {
    console.debug(`[project-task] detail new-session taskID=${props.task.id} directory=${props.directory}`)
    newProjectTaskSession(props.task.id, props.directory, sessionTabs, navigate)
    if (!props.embedded) dialog.close()
  }

  const copyTaskID = () => {
    const value = props.task.id
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    console.debug(`[project-task] copy-id-start id=${props.task.id}`)
    if (!clipboard?.writeText) {
      console.debug(`[project-task] copy-id-unavailable id=${props.task.id}`)
      showToast({ variant: "error", title: language.t("common.requestFailed") })
      return
    }
    void clipboard.writeText(value).then(
      () => {
        console.debug(`[project-task] copy-id-success id=${props.task.id}`)
        setIdCopied(true)
        if (idCopiedTimer) clearTimeout(idCopiedTimer)
        idCopiedTimer = setTimeout(() => setIdCopied(false), 1200)
      },
      (err: unknown) => {
        console.debug(
          `[project-task] copy-id-failed id=${props.task.id} err=${err instanceof Error ? err.message : String(err)}`,
        )
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: err instanceof Error ? err.message : String(err),
        })
      },
    )
  }

  const enterEdit = () => {
    if (state.pending || state.loading) return
    console.debug(`[project-task] editor-mode task=${props.task.id} mode=edit`)
    setState({
      mode: "edit",
    })
  }

  const saveAndPreview = async () => {
    console.debug(`[project-task] editor-mode-request task=${props.task.id} mode=preview dirty=${String(state.dirty)}`)
    const ok = await saveDocument({ preview: true })
    if (ok) {
      setState("mode", "preview")
      console.debug(`[project-task] editor-mode task=${props.task.id} mode=preview`)
    }
  }

  const closeDialog = async () => {
    if (state.pending) return
    if (state.dirty || (props.embedded && state.titleDraft.trim() !== title())) {
      const ok = await saveDocument()
      if (!ok) return
    }
    if (props.embedded) props.onClose?.()
    else dialog.close()
  }

  onMount(() => {
    void load()
    props.onBeforeLeave?.(async () => {
      const decision = canLeaveProjectTaskDetail({
        pending: state.pending,
        loading: state.loading,
        dirty: state.dirty,
        embedded: !!props.embedded,
        titleDraft: state.titleDraft,
        currentTitle: title(),
      })
      if (decision === "allow") return true
      if (decision === "block") return false
      return saveDocument()
    })
  })
  createEffect(
    on(
      () => props.refreshToken,
      () => {
        if (!props.embedded) return
        if (state.pending) {
          console.debug(`[project-task] editor refresh-skipped task=${props.task.id} reason=pending`)
          return
        }
        void load({ background: Boolean(state.detail) })
      },
      { defer: true },
    ),
  )
  onCleanup(() => {
    disposed = true
    loadRequest++
    props.onBeforeLeave?.(undefined)
    if (idCopiedTimer) clearTimeout(idCopiedTimer)
  })

  return (
    <>
      {/* Attribute-only selector: task IDs can contain CSS-special chars that break value matchers. */}
      <style
        // eslint-disable-next-line solid/no-innerhtml
        innerHTML={`
          [data-component="dialog"][data-project-task-dialog] [data-slot="dialog-container"] {
            display: flex;
            flex-direction: column;
          }
          [data-component="dialog"][data-project-task-dialog] [data-slot="dialog-content"] {
            height: 100% !important;
            max-height: 100% !important;
            overflow: hidden !important;
          }
          [data-component="dialog"][data-project-task-dialog] [data-slot="dialog-header"] {
            align-items: flex-start;
            gap: 12px;
          }
          [data-component="dialog"][data-project-task-dialog] [data-slot="dialog-title-group"] {
            flex: 1;
          }
          [data-component="dialog"][data-project-task-dialog] [data-slot="dialog-title"] {
            min-width: 0;
            width: 100%;
          }
          [data-component="dialog"][data-project-task-dialog] [data-slot="dialog-body"] {
            min-height: 0;
            flex: 1 1 auto;
            display: flex;
            flex-direction: column;
          }
        `}
      />
      <ProjectTaskDetailFrame
        embedded={props.embedded}
        title={
          <div class="flex w-full min-w-0 flex-col">
            <div
              data-slot="project-task-title-row"
              class="flex min-h-8 w-full min-w-0 flex-wrap items-center gap-3 sm:flex-nowrap"
              ref={(element) => {
                const frame = requestAnimationFrame(() => {
                  const title = element.querySelector<HTMLElement>('[data-slot="project-task-title"]')
                  const project = element.querySelector<HTMLElement>('[data-slot="project-task-project-name"]')
                  const actions = element
                    .closest('[data-slot="dialog-header"]')
                    ?.querySelector<HTMLElement>('[data-slot="project-task-actions"]')
                  console.debug(
                    `[project-task] title-layout task=${props.task.id} embedded=${!!props.embedded} rowWidth=${element.clientWidth} titleWidth=${title?.clientWidth} projectWidth=${project?.clientWidth} projectGap=${title && project ? project.getBoundingClientRect().left - title.getBoundingClientRect().right : "none"} actionsTop=${actions?.getBoundingClientRect().top} rowTop=${element.getBoundingClientRect().top}`,
                  )
                })
                onCleanup(() => cancelAnimationFrame(frame))
              }}
            >
              <Show
                when={props.embedded}
                fallback={
                  <div data-slot="project-task-title" class="min-w-0 max-w-full truncate" title={title()}>
                    {title()}
                  </div>
                }
              >
                <input
                  data-slot="project-task-title"
                  class="min-w-0 w-full rounded-md border border-border-weak-base bg-transparent px-3 py-1 text-16-medium outline-none focus:border-border-focus sm:w-0 sm:flex-1"
                  aria-label={language.t("projectTask.field.title")}
                  title={state.titleDraft}
                  value={state.titleDraft}
                  disabled={state.pending || state.loading}
                  onInput={(event) => setState("titleDraft", event.currentTarget.value)}
                />
              </Show>
              <span
                data-slot="project-task-project-name"
                class="max-w-full shrink-0 truncate rounded-full bg-surface-base px-2.5 py-0.5 text-16-medium leading-6 text-text-weak sm:max-w-[45%]"
                title={props.projectName || getFilename(props.directory) || props.directory}
              >
                {props.projectName || getFilename(props.directory) || props.directory}
              </span>
            </div>
            <div class="mt-0.5 flex min-w-0 items-center gap-1 text-12-regular text-text-weak">
              <span class="shrink-0">{language.t("trellis.tasks.taskId")}:</span>
              <span class="min-w-0 truncate">{props.task.id}</span>
              <Tooltip
                placement="bottom"
                value={idCopied() ? language.t("session.share.copy.copied") : language.t("trellis.tasks.copyId")}
              >
                <IconButton
                  data-action="project-task-copy-id"
                  icon={idCopied() ? "check" : "copy"}
                  variant="ghost"
                  size="small"
                  class="shrink-0"
                  aria-label={idCopied() ? language.t("session.share.copy.copied") : language.t("trellis.tasks.copyId")}
                  onClick={copyTaskID}
                />
              </Tooltip>
            </div>
          </div>
        }
        size="x-large"
        transition
        containerStyle={dialogContainerStyle()}
        data-project-task-dialog={dialogKey()}
        data-maximized={maximized() ? "" : undefined}
        action={
          <div data-slot="project-task-actions" class="flex min-h-8 shrink-0 items-center gap-2">
            <Show when={props.embedded && state.mode === "preview" && state.titleDraft.trim() !== title()}>
              <Button size="small" disabled={state.pending || state.loading} onClick={() => void saveDocument()}>
                {language.t("trellis.tasks.save")}
              </Button>
            </Show>
            <Show when={props.onMinimize}>
              <Tooltip placement="bottom" value={props.minimizeLabel ?? ""}>
                <IconButton
                  icon="panel-minimize"
                  variant="ghost"
                  size="large"
                  aria-label={props.minimizeLabel}
                  data-action="dialog-minimize"
                  onClick={minimize}
                />
              </Tooltip>
            </Show>
            <Tooltip placement="bottom" value={language.t("projectTask.archive")}>
              <IconButton
                icon="archive"
                variant="ghost"
                size="large"
                disabled={state.pending || state.loading || status() === "archived"}
                aria-label={language.t("projectTask.archive")}
                onClick={() => void archive()}
              />
            </Tooltip>
            <Show when={!props.embedded}>
              <Tooltip
                placement="bottom"
                value={maximized() ? language.t("trellis.tasks.restore") : language.t("trellis.tasks.maximize")}
              >
                <IconButton
                  icon={maximized() ? "collapse" : "expand"}
                  variant="ghost"
                  size="large"
                  aria-label={maximized() ? language.t("trellis.tasks.restore") : language.t("trellis.tasks.maximize")}
                  onClick={() => setMaximized((v) => !v)}
                />
              </Tooltip>
            </Show>
            <Tooltip placement="bottom" value={language.t("trellis.tasks.close")}>
              <IconButton
                icon="close"
                variant="ghost"
                size="large"
                aria-label={language.t("trellis.tasks.close")}
                onClick={() => void closeDialog()}
              />
            </Tooltip>
          </div>
        }
      >
        <div data-component="project-task-detail" class="flex h-full min-h-0 flex-1 flex-col gap-3 p-4">
          <Show when={state.error}>{(err) => <ErrorCard err={err()} />}</Show>

          <div class="flex shrink-0 flex-wrap items-center gap-2">
            <SegmentedControl
              aria-label={language.t("projectTask.document.label")}
              optionDataKey="project-task-document"
              options={
                [
                  { value: "description", label: language.t("projectTask.field.description") },
                  { value: "progress", label: "progress.md" },
                ] as const
              }
              current={state.document}
              onSelect={(value) => void switchDocument(value)}
              disabled={state.loading || state.pending}
            />
            <SegmentedControl
              aria-label={language.t("projectTask.field.status")}
              optionDataKey="project-task-status"
              options={
                [
                  { value: "open", label: language.t("projectTask.status.open") },
                  { value: "in_progress", label: language.t("projectTask.status.inProgress") },
                  { value: "done", label: language.t("projectTask.status.done") },
                ] as const
              }
              current={status()}
              onSelect={(value) => void setStatus(value)}
              disabled={state.pending || state.loading}
            />
            <div data-component="project-task-editor-toolbar" class="ml-auto flex items-center gap-2">
              <Show when={props.embedded && state.mode === "edit"}>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={state.pending || state.loading}
                  onClick={() => void saveAndPreview()}
                >
                  {language.t("trellis.tasks.preview")}
                </Button>
                <Button
                  size="small"
                  data-action="project-task-save-document"
                  disabled={state.pending || state.loading || (!state.dirty && state.titleDraft.trim() === title())}
                  onClick={() => void saveDocument()}
                >
                  {state.pending ? language.t("trellis.tasks.saving") : language.t("trellis.tasks.save")}
                </Button>
              </Show>
              <OpenInApp
                path={documentPath()}
                logPrefix={`project-task-editor taskID=${props.task.id} document=${state.document}`}
              />
            </div>
          </div>

          <div
            data-slot="project-task-markdown-shell"
            data-document={state.document}
            class="task-editor-group flex min-h-0 flex-1 flex-col overflow-hidden border border-border-weak-base"
            classList={{ "border-border-focus": state.mode === "edit" }}
          >
            <Show when={state.loading}>
              <div class="flex flex-1 items-center justify-center gap-2 text-12-regular text-text-weak">
                <Spinner />
                {language.t("projectTask.loading")}
              </div>
            </Show>
            <Show when={!state.loading}>
              <MarkdownEditorField
                text={state.draft}
                editable={!state.pending}
                chrome={false}
                autofocus
                preview
                mode={state.mode === "edit" ? "source" : "preview"}
                placeholder={language.t(
                  state.document === "progress"
                    ? "projectTask.progress.placeholder"
                    : "projectTask.field.descriptionPlaceholder",
                )}
                previewPlaceholder={language.t(
                  state.document === "progress" ? "projectTask.progress.empty" : "projectTask.noDescription",
                )}
                class="min-h-0 flex-1 bg-transparent"
                onModeChange={(next) => (next === "preview" ? saveAndPreview() : enterEdit())}
                onInput={(next) => {
                  if (state.pending || state.loading) return
                  const dirty = next !== state.saved
                  setState({ draft: next, dirty })
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault()
                    void saveDocument()
                    return
                  }
                  if (event.key === "Escape") {
                    event.preventDefault()
                    void saveAndPreview()
                  }
                }}
              />
            </Show>
          </div>

          <Show when={state.mode === "edit" && !props.embedded}>
            <div class="flex shrink-0 items-center justify-between gap-3">
              <div class="flex items-center gap-2 text-11-regular text-text-weak">
                <span class="rounded-md border border-border-weak-base bg-background-base px-1.5 py-0.5">⌘</span>
                <span>+</span>
                <span class="rounded-md border border-border-weak-base bg-background-base px-1.5 py-0.5">
                  {language.t("common.key.enter")}
                </span>
                <span>{language.t("trellis.tasks.save")}</span>
                <span class="mx-1 text-text-subtle">·</span>
                <span class="rounded-md border border-border-weak-base bg-background-base px-1.5 py-0.5">Esc</span>
                <span>{language.t("trellis.tasks.saveAndPreview")}</span>
              </div>
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  class="inset-control rounded-md border border-border-weak-base bg-background-base px-3 py-1.5 text-12-medium text-text-base transition-colors hover:bg-surface-base-hover disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={state.pending}
                  onClick={() => void saveAndPreview()}
                >
                  {language.t("trellis.tasks.preview")}
                </button>
                <button
                  type="button"
                  class="rounded-md bg-surface-interactive-base px-4 py-1.5 text-12-medium text-text-on-interactive transition-colors hover:bg-surface-interactive-base-hover disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={state.pending || !state.dirty}
                  data-action="project-task-save-document"
                  onClick={() => void saveDocument()}
                >
                  {state.pending ? language.t("trellis.tasks.saving") : language.t("trellis.tasks.save")}
                </button>
              </div>
            </div>
          </Show>

          <Show when={state.mode === "preview" ? detail() : undefined}>
            <section
              data-slot="project-task-linked-sessions"
              class="task-editor-group flex max-h-[28vh] min-h-0 shrink-0 flex-col gap-2 overflow-hidden border border-border-weak-base p-4"
            >
              <div class="flex shrink-0 flex-wrap items-center justify-between gap-2">
                <span class="text-12-medium text-text-base">
                  {language.t("projectTask.sessions.title")} ({mainSessions().length})
                </span>
                <button
                  type="button"
                  data-action="project-task-new-session"
                  class="inset-control inline-flex shrink-0 items-center gap-1 rounded-md border border-border-weak-base bg-background-base px-2 py-1 text-12-medium text-text-base transition-colors hover:bg-surface-base-hover disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={state.pending || !props.directory || status() === "archived"}
                  onClick={newSession}
                >
                  <Icon name="new-session" size="small" />
                  {language.t("projectTask.sessions.new")}
                </button>
              </div>
              <Show
                when={mainSessions().length > 0}
                fallback={
                  <div class="text-12-regular text-text-weaker">{language.t("projectTask.sessions.empty")}</div>
                }
              >
                <div class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
                  <For each={mainSessions()}>
                    {(session) => (
                      <div
                        data-slot="project-task-linked-session"
                        data-session-id={session.sessionID}
                        class="rounded-xl border border-border-weak-base bg-background-stronger px-3 py-2"
                      >
                        <button
                          type="button"
                          class="flex w-full items-center justify-between gap-2 text-left"
                          onClick={() => openSession(session.sessionID, session.directory)}
                        >
                          <div class="min-w-0">
                            <div class="truncate text-13-medium text-text-strong">{session.title}</div>
                            <div class="text-11-regular text-text-weak">
                              {progressText(session)} · {session.todos.length} todos
                            </div>
                          </div>
                          <Icon name="arrow-right" size="small" class="text-icon-weak" />
                        </button>
                        <Show when={session.todos.length > 0}>
                          <ul class="mt-2 flex flex-col gap-1 border-t border-border-weaker-base pt-2">
                            <For each={session.todos}>
                              {(todo) => (
                                <li class="flex items-start gap-2 text-12-regular text-text-base">
                                  <span
                                    class="mt-1 size-1.5 shrink-0 rounded-full"
                                    classList={{
                                      "bg-icon-success-base": todo.status === "completed",
                                      "bg-icon-brand-base": todo.status === "in_progress",
                                      "bg-icon-weak": todo.status === "pending",
                                      "bg-icon-critical-base": todo.status === "cancelled",
                                    }}
                                  />
                                  <span class="min-w-0 flex-1">{todo.content}</span>
                                  <span class="shrink-0 text-11-regular text-text-weaker">
                                    {labelStatus(todo.status)}
                                  </span>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </section>
          </Show>
        </div>
      </ProjectTaskDetailFrame>
    </>
  )
}

function ProjectTaskCards(props: {
  tasks: ProjectTask[]
  sort: TaskSort
  directory: string
  onOpen: (task: ProjectTask) => void
  onArchive: (task: ProjectTask) => void | Promise<void>
  onNewSession: (task: ProjectTask, directory: string) => void
}): JSX.Element {
  const language = useLanguage()
  const tasks = createMemo(() => sortProjectTasks(props.tasks, props.sort))
  const activeTasks = createMemo(() =>
    tasks().filter((task) => task.status === "open" || task.status === "in_progress"),
  )
  const doneTasks = createMemo(() => tasks().filter((task) => task.status === "done"))
  const archivedTasks = createMemo(() => tasks().filter((task) => task.status === "archived"))
  const [doneOpen, setDoneOpen] = createSignal(false)
  const [archivedOpen, setArchivedOpen] = createSignal(false)

  return (
    <div class="flex flex-col gap-2">
      <Show when={activeTasks().length > 0}>
        <For each={activeTasks()}>
          {(task) => (
            <ProjectTaskCard
              task={task}
              directory={props.directory}
              onOpen={props.onOpen}
              onArchive={props.onArchive}
              onNewSession={props.onNewSession}
            />
          )}
        </For>
      </Show>
      <Show when={doneTasks().length > 0}>
        <Collapsible variant="ghost" open={doneOpen()} onOpenChange={setDoneOpen}>
          <Collapsible.Trigger class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-12-medium text-text-base hover:bg-surface-raised-base-hover transition-colors">
            <Collapsible.Arrow />
            <span>{language.t("projectTask.done.title", { count: doneTasks().length })}</span>
          </Collapsible.Trigger>
          <Collapsible.Content>
            <div class="flex flex-col gap-2 pt-2">
              <For each={doneTasks()}>
                {(task) => (
                  <ProjectTaskCard
                    task={task}
                    directory={props.directory}
                    onOpen={props.onOpen}
                    onArchive={props.onArchive}
                    onNewSession={props.onNewSession}
                  />
                )}
              </For>
            </div>
          </Collapsible.Content>
        </Collapsible>
      </Show>
      <Show when={archivedTasks().length > 0}>
        <Collapsible variant="ghost" open={archivedOpen()} onOpenChange={setArchivedOpen}>
          <Collapsible.Trigger
            class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-12-medium text-text-base hover:bg-surface-raised-base-hover transition-colors"
            data-component="project-task-archived"
          >
            <Collapsible.Arrow />
            <span>{language.t("projectTask.archived.title", { count: archivedTasks().length })}</span>
          </Collapsible.Trigger>
          <Collapsible.Content>
            <div class="flex flex-col gap-2 pt-2">
              <For each={archivedTasks()}>
                {(task) => (
                  <ProjectTaskCard
                    task={task}
                    directory={props.directory}
                    onOpen={props.onOpen}
                    onArchive={props.onArchive}
                    onNewSession={props.onNewSession}
                  />
                )}
              </For>
            </div>
          </Collapsible.Content>
        </Collapsible>
      </Show>
    </div>
  )
}

export function ProjectTasksPanel(props: {
  projectHeader?: JSX.Element
  projectID: Accessor<string>
  projectName: Accessor<string>
  directory: Accessor<string>
  worktrees?: Accessor<string[]>
  worktreeName?: (directory: string) => string
  width: Accessor<number>
  mobile?: boolean
  onBack: () => void
  /** Optional: let the task detail dialog park itself on the rail stash. */
  editorMinimizeLabel?: string
  onStashEditor?: (payload: ProjectTaskEditorStash, source: HTMLElement) => void | Promise<void>
  onDismissEditorStash?: (taskID: string) => void
  /** One-shot jump requested by a chat task card: open this task's detail dialog. */
  focusTaskID?: Accessor<string | undefined>
  onFocusHandled?: () => void
}): JSX.Element {
  const globalSDK = useGlobalSDK()
  const language = useLanguage()
  const dialog = useDialog()
  const navigate = useNavigate()
  const sessionTabs = useSessionTabs()
  const scope = createMemo(
    () => ({ projectID: props.projectID(), directory: props.directory().replaceAll("\\", "/").replace(/\/+$/, "") }),
    { projectID: "", directory: "" },
    { equals: sameProjectTaskPanelScope },
  )
  const dir = createMemo(() => scope().directory)
  const client = createMemo(() => globalSDK.createClient({ directory: dir().replace(/\\/g, "/"), throwOnError: true }))
  const [state, setState] = createStore({
    tasks: [] as ProjectTask[],
    loading: true,
    error: "",
    query: "",
    sort: "created" as TaskSort,
  })
  let request = 0

  async function hydrateSessionDirectories(listed: ProjectTask[], requestId: number): Promise<ProjectTask[]> {
    const sdk = client()
    return Promise.all(
      listed.map(async (task) => {
        if (task.sessionCount <= 0) return { ...task, sessionDirectories: task.sessionDirectories ?? [] }
        try {
          const detail = await sdk.projectTask.detail({ taskID: task.id })
          if (requestId !== request) return { ...task, sessionDirectories: task.sessionDirectories ?? [] }
          const dirs = directoriesFromSessions(detail.data?.sessions ?? [])
          console.debug(
            `[project-task] hydrate-dirs taskID=${task.id} title=${task.title} sessionCount=${String(task.sessionCount)} dirs=${dirs.join("|") || "-"}`,
          )
          return { ...task, sessionDirectories: dirs }
        } catch (error) {
          console.debug(
            `[project-task] hydrate-dirs-failed taskID=${task.id} err=${error instanceof Error ? error.message : String(error)}`,
          )
          return { ...task, sessionDirectories: task.sessionDirectories ?? [] }
        }
      }),
    )
  }

  async function load(options?: { silent?: boolean }) {
    const current = ++request
    if (!dir()) {
      setState({ tasks: [], loading: false, error: "" })
      return
    }
    if (!options?.silent) setState({ loading: true, error: "" })
    try {
      const result = await client().projectTask.list({ includeArchived: "true" })
      if (current !== request) return
      const listed = result.data ?? []
      const needsHydrate = listed.some(taskNeedsDirectoryHydrate)
      console.debug(
        `[project-task] load directory=${dir()} listed=${listed.length} archived=${String(listed.filter((task) => task.status === "archived").length)} needsHydrate=${String(needsHydrate)} worktrees=${(props.worktrees?.() ?? []).length} silent=${String(!!options?.silent)}`,
      )
      const tasks = needsHydrate ? await hydrateSessionDirectories(listed, current) : listed
      if (current !== request) return
      setState({ tasks, error: "" })
    } catch (error) {
      if (current !== request) return
      setState("error", errorMessage(error, language.t("common.requestFailed")))
    } finally {
      if (current !== request) return
      setState("loading", false)
    }
  }

  function upsertTask(task: ProjectTask) {
    const index = state.tasks.findIndex((item) => item.id === task.id)
    if (index === -1) setState("tasks", (items) => [...items, task])
    else setState("tasks", index, (current) => ({ ...current, ...task }))
  }

  function open(task: ProjectTask) {
    dialog.show(() => (
      <ProjectTaskDetailDialog
        task={task}
        directory={dir()}
        projectName={props.projectName()}
        client={client()}
        onChanged={() => {
          // The stashed editing session (if any) is superseded by this save/archive.
          props.onDismissEditorStash?.(task.id)
          return Promise.resolve()
        }}
        minimizeLabel={props.editorMinimizeLabel}
        onMinimize={
          props.onStashEditor
            ? (snapshot, source) =>
                props.onStashEditor!({ task, directory: dir(), projectName: props.projectName(), snapshot }, source)
            : undefined
        }
      />
    ))
  }

  // A chat task card asked for this task: wait until the list carries it, then
  // open its detail dialog exactly once (the list may still be loading).
  let focusOpened: string | undefined
  createEffect(() => {
    const taskID = props.focusTaskID?.()
    if (!taskID) {
      focusOpened = undefined
      return
    }
    if (focusOpened === taskID) return
    const task = state.tasks.find((item) => item.id === taskID)
    if (!task) return
    focusOpened = taskID
    console.debug(`[project-task] focus-open taskID=${taskID} title=${task.title}`)
    open(task)
    props.onFocusHandled?.()
  })

  async function archive(task: ProjectTask) {
    if (!window.confirm(language.t("projectTask.archive.confirm", { title: task.title }))) return
    try {
      const result = await client().projectTask.archive({ taskID: task.id })
      if (result.data) upsertTask(result.data)
    } catch (error) {
      setState("error", errorMessage(error, language.t("common.requestFailed")))
    }
  }

  function newSession(task: ProjectTask, directory: string) {
    newProjectTaskSession(task.id, directory, sessionTabs, navigate)
  }

  const createTask = async (name: string, content: string) => {
    const result = await client().projectTask.create({
      projectTaskCreateInput: {
        title: name,
        description: content,
        status: "open",
      },
    })
    if (result.data) upsertTask(result.data)
  }

  const newTask = () => {
    const root = dir()
    if (!root) return
    const searchFilesAndDirectories = async (query: string) => {
      const result = await client().find.files({ query, dirs: "true" })
      return result.data ?? []
    }
    dialog.show(() => (
      <NewProjectTaskDialog
        directory={root}
        onCreate={createTask}
        searchFilesAndDirectories={searchFilesAndDirectories}
      />
    ))
  }

  createEffect(() => {
    scope()
    setState("query", "")
    void load()
  })

  const stop = globalSDK.listenAll((event) => {
    if (!event.details.type.startsWith("project-task.")) return
    const properties =
      "properties" in event.details ? (event.details.properties as { projectID?: string } | undefined) : undefined
    if (!projectTaskEventMatchesScope({ directory: event.name, projectID: properties?.projectID }, scope())) return
    void load({ silent: true })
  })
  onCleanup(stop)

  const worktrees = createMemo(() => {
    const listed = props.worktrees?.() ?? []
    if (listed.length > 0) return listed
    const root = dir()
    return root ? [root] : []
  })
  const tasks = createMemo(() => filterTasks(state.tasks, state.query, ["title", "description"]))
  const groups = createMemo(() =>
    groupProjectTasksByWorktree({
      tasks: tasks(),
      worktrees: worktrees(),
    }).filter((group) => group.tasks.length > 0),
  )
  const showWorktreeGroups = createMemo(() => worktrees().length > 1)
  createEffect(() => {
    const grouped = groups()
    const summary = grouped.map((group) => `${group.directory}:${group.tasks.length}`).join(",")
    console.debug(
      `[project-task] list-group directory=${dir() || "none"} worktrees=${worktrees().length} show=${String(showWorktreeGroups())} groups=${summary || "none"} dirs=${state.tasks.map((task) => `${task.id}:${(task.sessionDirectories ?? []).join("|") || "-"}`).join(",") || "none"}`,
    )
  })
  const [worktreeOpen, setWorktreeOpen] = createStore({} as Record<string, boolean>)
  const worktreeExpanded = (directory: string, taskCount: number) => worktreeOpen[directory] ?? taskCount > 0

  const worktreeLabel = (directory: string) => props.worktreeName?.(directory) || getFilename(directory)

  return (
    <TaskPanelShell
      projectHeader={props.projectHeader}
      data-panel="project-tasks"
      mobile={props.mobile}
      width={props.width}
      title={language.t("projectTask.title")}
      backLabel={language.t("projectTask.back")}
      onBack={props.onBack}
      newLabel={language.t("projectTask.create")}
      onNew={newTask}
      newDisabled={!dir()}
      refreshLabel={language.t("projectTask.refresh")}
      onRefresh={() => void load()}
      refreshDisabled={!dir() || state.loading}
      toolbar={
        <TaskSearchField
          value={state.query}
          onChange={(value) => setState("query", value)}
          sort={state.sort}
          recentLabel={language.t("task.sort.recentSession")}
          onSortChange={(sort) => setState("sort", sort)}
        />
      }
    >
      <Show when={dir()} fallback={<Empty text={language.t("projectTask.empty")} />}>
        <Show when={!state.loading} fallback={<Empty text={language.t("projectTask.loading")} />}>
          <Show when={!state.error} fallback={<ErrorCard err={state.error} />}>
            <Show
              when={tasks().length > 0}
              fallback={<Empty text={language.t(state.query.trim() ? "task.search.empty" : "projectTask.empty")} />}
            >
              <Show
                when={showWorktreeGroups()}
                fallback={
                  <ProjectTaskCards
                    tasks={tasks()}
                    sort={state.sort}
                    directory={dir()}
                    onOpen={open}
                    onArchive={archive}
                    onNewSession={newSession}
                  />
                }
              >
                <div class="flex flex-col gap-3">
                  <For each={groups()}>
                    {(group) => (
                      <Collapsible
                        variant="ghost"
                        open={worktreeExpanded(group.directory, group.tasks.length)}
                        onOpenChange={(open) => setWorktreeOpen(group.directory, open)}
                      >
                        <Collapsible.Trigger
                          class="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-16-medium text-text-strong hover:bg-surface-raised-base-hover transition-colors"
                          data-component="project-task-worktree"
                          data-worktree={group.directory}
                        >
                          <Collapsible.Arrow />
                          <Icon name="branch" class="shrink-0 text-icon-strong-base" />
                          <span class="min-w-0 truncate">
                            {language.t("projectTask.worktree.title", { name: worktreeLabel(group.directory) })}
                          </span>
                          <span class="ml-auto shrink-0 text-13-medium text-text-base">{group.tasks.length}</span>
                        </Collapsible.Trigger>
                        <Collapsible.Content>
                          <div data-slot="project-task-group-list" class="flex flex-col gap-2 pt-2 pl-2">
                            <ProjectTaskCards
                              tasks={group.tasks}
                              sort={state.sort}
                              directory={group.directory}
                              onOpen={open}
                              onArchive={archive}
                              onNewSession={newSession}
                            />
                          </div>
                        </Collapsible.Content>
                      </Collapsible>
                    )}
                  </For>
                </div>
              </Show>
            </Show>
          </Show>
        </Show>
      </Show>
    </TaskPanelShell>
  )
}
