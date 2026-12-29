import type {
  ScheduledTask,
  ScheduledTaskCreateInput,
  ScheduledTaskRun,
  ScheduledTaskSchedule,
} from "@opencode-ai/sdk/v2/client"
import { getFilename } from "@opencode-ai/core/util/path"
import { Button } from "@opencode-ai/ui/button"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { Select } from "@opencode-ai/ui/select"
import { TextField } from "@opencode-ai/ui/text-field"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  untrack,
  type Accessor,
  type JSX,
} from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { CronExpressionField } from "@/components/cron-expression-field"
import { boundFields, parseBounds, ScheduleBounds, scheduleLabel } from "@/components/schedule-bounds"
import { ScheduleDateTime } from "@/components/schedule-date-time"
import { TimezoneSelectField } from "@/components/timezone-select-field"
import { MarkdownEditorField } from "@/components/markdown-editor-field"
import { ScheduledExecutionSelect } from "@/components/scheduled-execution-select"
import { ScheduledPermissionField } from "@/components/scheduled-permission-field"
import "../task-editor.css"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import type { ApprovalMode } from "@/context/permission-auto-respond"
import { useSessionTabs } from "@/context/session-tabs"
import { scheduledPermissionMode } from "@/utils/scheduled-permission"
import { formatDateTimeLocal, parseDateTimeLocal } from "@/utils/time"
import {
  scheduledExecutionChange,
  scheduledExecutionFields,
  scheduledExecutionInput,
  type ScheduledExecutionFields,
} from "@/utils/scheduled-execution"
import { filterTasks } from "./task-search"
import { TaskSearchField } from "./task-search-field"
import { sortScheduledTasks, type TaskSort } from "./task-sort"
import { mergeScheduledTaskRuns } from "./scheduled-task-runs"
import { TaskCardActionButton, TaskCardShell } from "./task-panel-shared"
import {
  sameScheduledTaskPanelScope,
  scheduledTaskEventMatchesScope,
  type ScheduledTaskPanelScope,
} from "./scheduled-tasks-panel-scope"

const formatDate = (value?: number) => (value ? new Date(value).toLocaleString() : "-")

function statusTone(status?: ScheduledTask["lastStatus"] | ScheduledTaskRun["status"]) {
  if (status === "ok") return "text-text-success"
  if (status === "error") return "text-text-danger"
  if (status === "running" || status === "retrying") return "text-text-interactive-base"
  return "text-text-weak"
}

/** Compact local date: "today 23:00" / "tomorrow 09:00", else short month/day (+ year if not current). */
function formatCompactDate(value: number, locale: string) {
  const date = new Date(value)
  const now = new Date()
  const days = Math.round((new Date(value).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000)
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date)
  if (Math.abs(days) <= 1)
    return `${new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day")} ${time}`
  return new Intl.DateTimeFormat(locale, {
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date)
}

export function ScheduledTaskCard(props: {
  task: ScheduledTask
  active?: boolean
  projectName?: string
  enabledLabel: string
  disabledLabel: string
  lastRunLabel: string
  nextRunLabel: string
  t: (key: string, vars?: Record<string, string | number>) => string
  onOpen: () => void
  onRunNow?: (task: ScheduledTask) => Promise<unknown>
  onToggle?: (task: ScheduledTask) => Promise<unknown>
}): JSX.Element {
  const language = useLanguage()
  const [pending, setPending] = createSignal<"run" | "toggle">()
  let card!: HTMLDivElement
  const act = (kind: "run" | "toggle", fn: (task: ScheduledTask) => Promise<unknown>) => {
    console.debug(`[scheduled-panel] card action start task=${props.task.id} action=${kind}`)
    setPending(kind)
    fn(props.task)
      .then(() => console.debug(`[scheduled-panel] card action done task=${props.task.id} action=${kind}`))
      .catch((error) =>
        console.error(
          `[scheduled-panel] card action failed task=${props.task.id} action=${kind} error=${String(error)}`,
        ),
      )
      .finally(() => setPending(undefined))
  }
  const lastRun = () =>
    props.task.lastRunAt
      ? `${props.lastRunLabel} ${formatDate(props.task.lastRunAt)}${props.task.lastStatus ? ` · ${props.task.lastStatus}` : ""}`
      : undefined
  const compact = (value: number) => formatCompactDate(value, language.intl())
  const schedule = createMemo(() => scheduleLabel(props.task.schedule, props.t))
  const frequency = createMemo(() => {
    const value = props.task.schedule
    if (value.kind === "at") return compact(value.at)
    if (value.kind === "every")
      return props.t("scheduled.schedule.every.interval", { count: Math.round(value.interval / 60_000) })
    return value.expression
  })
  const next = () => (props.task.enabled ? props.task.nextRunAt : undefined)
  onMount(() => {
    const frame = requestAnimationFrame(() => {
      const style = getComputedStyle(card)
      const prompt = card.querySelector('[data-slot="scheduled-task-prompt"]')
      const actions = card.querySelector('[data-slot="task-card-actions"]')
      console.debug(
        `[scheduled-panel] card mounted task=${props.task.id} active=${String(!!props.active)} border=${style.borderTopWidth} radius=${style.borderTopLeftRadius} promptFont=${prompt ? getComputedStyle(prompt).fontFamily.split(",")[0] : "missing"} scheduleInFooter=${Boolean(card.querySelector('[data-slot="scheduled-task-footer"] [data-slot="scheduled-task-schedule"]'))} statusInHeader=${Boolean(card.querySelector('[data-slot="task-card-header"] [data-slot="scheduled-task-status"]'))} actionsOpacity=${actions ? getComputedStyle(actions).opacity : "none"} height=${card.offsetHeight}`,
      )
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })
  return (
    <TaskCardShell
      ref={card}
      data-component="scheduled-task-card"
      data-task-id={props.task.id}
      aria-pressed={props.active}
      title={props.task.name}
      active={props.active}
      progressKind="empty"
      icon="clock"
      iconClass={props.task.enabled ? "text-icon-base" : "text-icon-weak"}
      badges={props.projectName ? [props.projectName] : undefined}
      status={
        <span
          data-slot="scheduled-task-status"
          class="flex items-center gap-1 text-11-regular"
          classList={{ "text-text-weak": props.task.enabled, "text-text-weaker": !props.task.enabled }}
        >
          <span
            class="size-1.5 rounded-full"
            classList={{ "bg-icon-success-base": props.task.enabled, "bg-border-strong-base": !props.task.enabled }}
          />
          {props.task.enabled ? props.enabledLabel : props.disabledLabel}
        </span>
      }
      subtitle={<span data-slot="scheduled-task-prompt">{props.task.prompt.replace(/\s+/g, " ").trim()}</span>}
      meta={
        <div
          data-slot="scheduled-task-footer"
          class="flex min-w-0 items-center gap-1.5"
          title={[schedule(), lastRun()].filter(Boolean).join("\n")}
        >
          <span data-slot="scheduled-task-schedule" class="flex min-w-0 items-center gap-1">
            <Icon name="alarm-clock-check" size="small" class="shrink-0" />
            <span class="truncate">{frequency()}</span>
          </span>
          <Show when={next()}>
            {(at) => (
              <span class="shrink-0 truncate">
                · {props.nextRunLabel} {compact(at())}
              </span>
            )}
          </Show>
        </div>
      }
      error={props.task.lastError}
      actions={
        props.onRunNow &&
        props.onToggle && (
          <>
            <TaskCardActionButton
              icon="arrow-right"
              label={language.t("scheduled.runNow")}
              disabled={!!pending()}
              onClick={() => act("run", props.onRunNow!)}
            />
            <TaskCardActionButton
              icon={props.task.enabled ? "stop" : "play"}
              label={language.t(props.task.enabled ? "scheduled.disable" : "scheduled.enable")}
              disabled={!!pending()}
              onClick={() => act("toggle", props.onToggle!)}
            />
          </>
        )
      }
      onOpen={props.onOpen}
    />
  )
}

type ScheduleKind = ScheduledTaskSchedule["kind"]
/** Form fields worth carrying across a minimize/restore round-trip. */
export type ScheduledTaskFormSnapshot = ScheduledExecutionFields & {
  name: string
  prompt: string
  scheduleKind: ScheduleKind
  at: string
  startAt: string
  endAt: string
  intervalMinutes: string
  cron: string
  timezone: string
  permissionMode: ApprovalMode
  enabled: boolean
}

/** Everything needed to reopen a minimized scheduled task editor. */
export type ScheduledTaskEditorStash = {
  task?: ScheduledTask
  projectID?: string
  projectName?: string
  directory?: string
  snapshot: ScheduledTaskFormSnapshot
}

function formSnapshot(state: ScheduledTaskFormSnapshot): ScheduledTaskFormSnapshot {
  return {
    name: state.name,
    prompt: state.prompt,
    agent: state.agent,
    providerID: state.providerID,
    modelID: state.modelID,
    variant: state.variant,
    acpAdvisor: state.acpAdvisor,
    acpModelID: state.acpModelID,
    executionMode: state.executionMode,
    sessionID: state.sessionID,
    scheduleKind: state.scheduleKind,
    at: state.at,
    startAt: state.startAt,
    endAt: state.endAt,
    intervalMinutes: state.intervalMinutes,
    cron: state.cron,
    timezone: state.timezone,
    permissionMode: state.permissionMode,
    enabled: state.enabled,
  }
}

export function ScheduledTaskFormDialog(props: {
  task?: ScheduledTask
  projectID?: string
  projectName?: string
  directory?: string
  onSaved: () => void | Promise<void>
  /** Restored editing state from a previous minimize; wins over `task` defaults. */
  initialState?: ScheduledTaskFormSnapshot
  minimizeLabel?: string
  onMinimize?: (snapshot: ScheduledTaskFormSnapshot, source: HTMLElement) => void | Promise<void>
}): JSX.Element {
  const sdk = useGlobalSDK()
  const globalSync = useGlobalSync()
  const language = useLanguage()
  const dialog = useDialog()
  const sessionTabs = useSessionTabs()
  const task = props.task
  const restored = props.initialState
  const [maximized, setMaximized] = createSignal(false)
  const [state, setState] = createStore({
    name: restored?.name ?? task?.name ?? "",
    prompt: restored?.prompt ?? task?.prompt ?? "",
    ...scheduledExecutionFields(task),
    scheduleKind: restored?.scheduleKind ?? task?.schedule.kind ?? ("every" as ScheduleKind),
    ...(restored ? { startAt: restored.startAt, endAt: restored.endAt } : boundFields(task?.schedule)),
    at:
      restored?.at ??
      (task?.schedule.kind === "at"
        ? formatDateTimeLocal(
            task.schedule.at,
            task.schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          )
        : ""),
    intervalMinutes:
      restored?.intervalMinutes ?? (task?.schedule.kind === "every" ? String(task.schedule.interval / 60_000) : "60"),
    cron: restored?.cron ?? (task?.schedule.kind === "cron" ? task.schedule.expression : "0 9 * * 1-5"),
    timezone:
      restored?.timezone ??
      (task?.schedule.kind === "cron"
        ? (task.schedule.timezone ?? "")
        : task?.schedule.kind === "at"
          ? (task.schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
          : Intl.DateTimeFormat().resolvedOptions().timeZone),
    enabled: restored?.enabled ?? task?.enabled ?? true,
    ...restored,
    permissionMode: scheduledPermissionMode(task, restored?.permissionMode),
    runs: [] as ScheduledTaskRun[],
    loadingRuns: !!task,
    pendingAction: false,
    saving: false,
    error: "",
  })

  const directory = () => task?.directory ?? props.directory ?? ""
  const dialogContainerStyle = createMemo(() =>
    task && maximized()
      ? {
          width: "calc(100vw - 16px)",
          height: "calc(100vh - 16px)",
        }
      : {
          width: task ? "min(calc(100vw - 32px), 1600px)" : "min(calc(100vw - 32px), 1320px)",
          height: "min(calc(100vh - 32px), 980px)",
        },
  )

  function toggleMaximized() {
    const next = !maximized()
    console.debug(`[scheduled-panel] edit maximize task=${task?.id ?? "new"} maximized=${String(next)}`)
    setMaximized(next)
  }

  /** Park the dialog on the rail stash: snapshot the form, then close without saving. */
  async function minimize(event: MouseEvent & { currentTarget: HTMLElement }) {
    if (!props.onMinimize) return
    const snapshot = formSnapshot(state)
    console.debug(`[scheduled-panel] edit minimize task=${task?.id ?? "new"} name=${snapshot.name || "none"}`)
    const source = event.currentTarget.closest<HTMLElement>('[data-component="dialog"]')
    if (!source) {
      console.debug(`[scheduled-panel] edit minimize missing-source task=${task?.id ?? "new"}`)
      return
    }
    await props.onMinimize(snapshot, source)
    dialog.close()
  }

  const agentOptions = createMemo(() => {
    const dir = directory()
    const names = (dir ? globalSync.child(dir)[0].agent : [])
      .filter((item) => item.mode !== "subagent" && !item.hidden)
      .map((item) => item.name)
    if (state.agent && !names.includes(state.agent)) names.unshift(state.agent)
    return names.length > 0 ? names : state.agent ? [state.agent] : ["build"]
  })

  createEffect(() => {
    if (state.acpAdvisor) return
    const agents = agentOptions()
    if (!agents.includes(state.agent) && agents[0]) setState("agent", agents[0])
  })

  async function loadInitialRuns() {
    if (!task) return
    console.debug(`[scheduled-panel] edit runs load-start task=${task.id} source=open`)
    try {
      const result = await sdk.client.scheduledTask.runs({ taskID: task.id, limit: "20" })
      console.debug(`[scheduled-panel] edit runs load-success task=${task.id} count=${result.data?.length ?? 0}`)
      // Events received during the initial request are newer than its snapshot.
      setState("runs", reconcile(mergeScheduledTaskRuns(result.data ?? [], state.runs)))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[scheduled-panel] edit runs load-failed task=${task.id} error=${message}`)
      setState("error", message)
    } finally {
      setState("loadingRuns", false)
    }
  }

  const stopRuns = sdk.listenAll((event) => {
    if (!task || event.details.type !== "scheduled-task.run-updated") return
    if (!scheduledTaskEventMatchesScope(event.name, { projectID: task.projectID, directory: task.directory })) return
    const run = event.details.properties
    if (run.taskID !== task.id) return
    console.debug(
      `[scheduled-panel] edit runs event task=${task.id} run=${run.id} status=${run.status} session=${run.sessionID ?? "none"}`,
    )
    setState("runs", reconcile(mergeScheduledTaskRuns(state.runs, [run])))
  })
  onCleanup(stopRuns)

  async function runNow() {
    if (!task || state.pendingAction) return
    console.debug(`[scheduled-panel] edit run-now start task=${task.id}`)
    setState({ pendingAction: true, error: "" })
    try {
      const result = await sdk.client.scheduledTask.runNow({ taskID: task.id })
      const run = result.data
      console.debug(`[scheduled-panel] edit run-now success task=${task.id} run=${run?.id ?? "none"} refresh=local`)
      // A live event may already contain the bound session or completed status.
      if (run && !state.runs.some((item) => item.id === run.id)) {
        setState("runs", reconcile(mergeScheduledTaskRuns(state.runs, [run])))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[scheduled-panel] edit run-now failed task=${task.id} error=${message}`)
      setState("error", message)
    } finally {
      setState("pendingAction", false)
    }
  }

  async function toggleEnabled() {
    if (!task || state.pendingAction) return
    const enabled = !state.enabled
    console.debug(`[scheduled-panel] edit toggle start task=${task.id} enabled=${enabled}`)
    setState({ pendingAction: true, error: "" })
    try {
      await sdk.client.scheduledTask.update({ taskID: task.id, scheduledTaskUpdateInput: { enabled } })
      console.debug(`[scheduled-panel] edit toggle success task=${task.id} enabled=${enabled}`)
      setState("enabled", enabled)
      await props.onSaved()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[scheduled-panel] edit toggle failed task=${task.id} error=${message}`)
      setState("error", message)
    } finally {
      setState("pendingAction", false)
    }
  }

  async function remove() {
    if (!task || !window.confirm(language.t("scheduled.delete.confirm", { name: task.name }))) return
    console.debug(`[scheduled-panel] edit delete start task=${task.id}`)
    setState({ pendingAction: true, error: "" })
    try {
      await sdk.client.scheduledTask.remove({ taskID: task.id })
      console.debug(`[scheduled-panel] edit delete success task=${task.id}`)
      await props.onSaved()
      dialog.close()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[scheduled-panel] edit delete failed task=${task.id} error=${message}`)
      setState({ pendingAction: false, error: message })
    }
  }

  let openingSessionID: string | undefined
  async function openSession(sessionID?: string) {
    if (!task || !sessionID || openingSessionID) {
      console.debug(
        `[scheduled-panel] edit open-session ignored task=${task?.id ?? "new"} id=${sessionID ?? "none"} pending=${openingSessionID ?? "none"}`,
      )
      return
    }
    openingSessionID = sessionID
    console.debug(`[scheduled-panel] edit open-session probe-start task=${task.id} id=${sessionID}`)
    setState("error", "")
    try {
      const session = await sdk.client.session
        .get({ directory: task.directory, sessionID })
        .then((result) => result.data)
      if (!session) throw new Error(`Session not found: ${sessionID}`)
      console.debug(
        `[scheduled-panel] edit open-session probe-success task=${task.id} id=${sessionID} archived=${String(!!session.time.archived)}`,
      )
      const restored = session.time.archived
        ? await sdk.client.session
            .update({ directory: session.directory, sessionID, time: { archived: null } })
            .then((result) => result.data)
        : session
      if (!restored) throw new Error(`Failed to restore session: ${sessionID}`)
      console.debug(`[scheduled-panel] edit open-session activate-start task=${task.id} id=${sessionID}`)
      sessionTabs.restore({
        directory: restored.directory,
        id: restored.id,
        title: restored.title,
        parentID: restored.parentID,
      })
      const result = await sessionTabs.activate({ type: "session", directory: restored.directory, id: sessionID })
      console.debug(
        `[scheduled-panel] edit open-session activate-finish task=${task.id} id=${sessionID} result=${result}`,
      )
      if (result !== "navigated") throw new Error(`Failed to open session: ${result}`)
      dialog.close()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[scheduled-panel] edit open-session failed task=${task.id} id=${sessionID} error=${message}`)
      setState("error", message)
    } finally {
      openingSessionID = undefined
    }
  }

  onMount(() => void loadInitialRuns())

  function schedule(): ScheduledTaskSchedule | undefined {
    if (state.scheduleKind === "at") {
      const timezone = state.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone
      const at = parseDateTimeLocal(state.at, timezone)
      return Number.isFinite(at) ? { kind: "at", at, timezone } : undefined
    }
    const bounds = parseBounds(state)
    if (!bounds) return
    if (state.scheduleKind === "every") {
      const interval = Number(state.intervalMinutes) * 60_000
      return Number.isSafeInteger(interval) && interval > 0 ? { kind: "every", interval, ...bounds } : undefined
    }
    if (!state.cron.trim()) return
    return { kind: "cron", expression: state.cron.trim(), timezone: state.timezone.trim() || undefined, ...bounds }
  }

  async function save(event: SubmitEvent) {
    event.preventDefault()
    const nextSchedule = schedule()
    const projectID = task?.projectID ?? props.projectID
    const directory = task?.directory ?? props.directory
    if (!nextSchedule || !projectID || !directory || !state.name.trim() || !state.prompt.trim()) {
      setState("error", language.t("scheduled.error.required"))
      return
    }
    const execution = scheduledExecutionInput(state)
    if (!execution) {
      setState("error", language.t("scheduled.error.required"))
      return
    }
    const fields = {
      name: state.name.trim(),
      prompt: state.prompt.trim(),
      schedule: nextSchedule,
      permissionMode: state.permissionMode,
      ...execution,
    }
    setState({ saving: true, error: "" })
    console.debug(`[scheduled-panel] edit save start task=${task?.id ?? "new"}`)
    try {
      if (task) {
        await sdk.client.scheduledTask.update({
          taskID: task.id,
          scheduledTaskUpdateInput: fields,
        })
      } else {
        const input: ScheduledTaskCreateInput = {
          projectID,
          directory,
          ...fields,
          sessionID: execution.sessionID ?? undefined,
          enabled: true,
          unattended: true,
        }
        await sdk.client.scheduledTask.create({ scheduledTaskCreateInput: input })
      }
      console.debug(`[scheduled-panel] edit save success task=${task?.id ?? "new"}`)
      await props.onSaved()
      dialog.close()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[scheduled-panel] edit save failed task=${task?.id ?? "new"} error=${message}`)
      setState("error", message)
    } finally {
      setState("saving", false)
    }
  }

  return (
    <>
      <style
        // eslint-disable-next-line solid/no-innerhtml
        innerHTML={`
          [data-scheduled-task-dialog] [data-slot="dialog-title"] {
            min-width: 0;
          }
          [data-component="dialog"][data-scheduled-task-dialog][data-maximized] [data-slot="dialog-container"] {
            display: flex;
            flex-direction: column;
          }
          [data-component="dialog"][data-scheduled-task-dialog][data-maximized] [data-slot="dialog-content"] {
            height: 100% !important;
            max-height: 100% !important;
            overflow: hidden !important;
          }
          [data-component="dialog"][data-scheduled-task-dialog][data-maximized] [data-slot="dialog-body"] {
            min-height: 0;
            flex: 1 1 auto;
            display: flex;
            flex-direction: column;
          }
        `}
      />
      <Dialog
        title={
          <div class="flex min-w-0 flex-col pl-1">
            <div class="flex min-w-0 items-center gap-3">
              <span class="min-w-0 truncate leading-6">{task?.name ?? language.t("scheduled.create")}</span>
              <Show when={props.projectName || props.directory}>
                <span class="min-w-0 truncate rounded-full bg-surface-base px-2.5 py-0.5 text-16-medium leading-6 text-text-weak">
                  {props.projectName || getFilename(props.directory ?? "") || props.directory}
                </span>
              </Show>
            </div>
            <span class="mt-0.5 truncate text-12-regular leading-4 text-text-weak">
              {task?.id ?? props.directory ?? language.t("scheduled.subtitle")}
            </span>
          </div>
        }
        size="x-large"
        transition
        containerStyle={dialogContainerStyle()}
        data-scheduled-task-dialog={task?.id ?? "new"}
        data-maximized={task && maximized() ? "" : undefined}
        action={
          task || props.onMinimize ? (
            <div class="flex items-center gap-2">
              <Show when={props.onMinimize}>
                <Tooltip placement="bottom" value={props.minimizeLabel ?? ""}>
                  <IconButton
                    icon="panel-minimize"
                    size="large"
                    variant="ghost"
                    onClick={minimize}
                    aria-label={props.minimizeLabel}
                    data-action="dialog-minimize"
                  />
                </Tooltip>
              </Show>
              <Show when={task}>
                <Tooltip
                  placement="bottom"
                  value={maximized() ? language.t("trellis.tasks.restore") : language.t("trellis.tasks.maximize")}
                >
                  <IconButton
                    icon={maximized() ? "collapse" : "expand"}
                    size="large"
                    variant="ghost"
                    onClick={toggleMaximized}
                    aria-label={
                      maximized() ? language.t("trellis.tasks.restore") : language.t("trellis.tasks.maximize")
                    }
                  />
                </Tooltip>
              </Show>
              <IconButton
                icon="close"
                size="large"
                variant="ghost"
                onClick={() => dialog.close()}
                aria-label={language.t("common.close")}
              />
            </div>
          ) : undefined
        }
      >
        <form onSubmit={save} class="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pb-4">
          <div
            class="grid min-h-0 flex-1 gap-4 overflow-hidden"
            classList={{
              "lg:grid-cols-[minmax(0,1.3fr)_minmax(300px,0.7fr)]": !task,
              "lg:grid-cols-[minmax(0,1.35fr)_minmax(280px,0.8fr)_minmax(220px,0.65fr)]": !!task,
            }}
          >
            <MarkdownEditorField
              text={state.prompt}
              preview
              placeholder={language.t("scheduled.prompt.placeholder")}
              onInput={(value) => setState("prompt", value)}
              class="task-editor-markdown min-h-[320px] h-full min-w-0 lg:min-h-0"
            />

            <div class="scheduled-task-settings config-scrollbar flex min-h-0 min-w-0 flex-col gap-4 overflow-y-auto px-1">
              <section class="task-editor-group border border-border-weak-base p-4">
                <div class="grid gap-4">
                  <div>
                    <TextField
                      label={language.t("scheduled.name")}
                      value={state.name}
                      onChange={(value) => setState("name", value)}
                    />
                  </div>
                  <ScheduledExecutionSelect
                    field={FieldLabel}
                    directory={directory()}
                    value={state}
                    nativeAgents={agentOptions()}
                    onChange={(next) => setState(scheduledExecutionChange(state, next))}
                  />
                </div>
              </section>

              <section class="task-editor-group border border-border-weak-base p-4">
                <div class="grid gap-4">
                  <FieldLabel label={language.t("scheduled.schedule")}>
                    <Select
                      triggerVariant="field"
                      options={["at", "every", "cron"] as const}
                      current={state.scheduleKind}
                      label={(item) => language.t(`scheduled.schedule.${item}`)}
                      onSelect={(item) => {
                        if (!item) return
                        setState({
                          scheduleKind: item,
                          ...(item === "at" && !state.timezone
                            ? { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
                            : {}),
                        })
                      }}
                    />
                  </FieldLabel>
                  <Show when={state.scheduleKind === "at"}>
                    <ScheduleDateTime
                      label={language.t("scheduled.schedule.at.time")}
                      value={state.at}
                      onChange={(value) => setState("at", value)}
                    />
                    <TimezoneSelectField
                      label={language.t("scheduled.timezone")}
                      value={state.timezone}
                      onChange={(value) => setState("timezone", value)}
                    />
                  </Show>
                  <Show when={state.scheduleKind === "every"}>
                    <TextField
                      type="number"
                      min="1"
                      label={language.t("scheduled.intervalMinutes")}
                      value={state.intervalMinutes}
                      onChange={(value) => setState("intervalMinutes", value)}
                    />
                  </Show>
                  <Show when={state.scheduleKind === "cron"}>
                    <CronExpressionField
                      label={language.t("scheduled.cron")}
                      meaningLabel={language.t("scheduled.cron.meaning")}
                      value={state.cron}
                      timezone={state.timezone}
                      locale={language.locale()}
                      onChange={(value) => setState("cron", value)}
                    />
                    <TimezoneSelectField
                      label={language.t("scheduled.timezone")}
                      value={state.timezone}
                      onChange={(value) => setState("timezone", value)}
                    />
                  </Show>
                  <Show when={state.scheduleKind !== "at"}>
                    <ScheduleBounds fields={state} onChange={(key, value) => setState(key, value)} />
                  </Show>
                </div>
              </section>

              <section class="task-editor-group border border-border-weak-base p-4">
                <ScheduledPermissionField
                  value={state.permissionMode}
                  onChange={(mode) => setState("permissionMode", mode)}
                />
              </section>

              <Show when={state.error}>
                <div class="rounded-lg border border-border-critical-base bg-surface-critical-base px-3 py-2 text-12-regular text-text-strong">
                  {state.error}
                </div>
              </Show>
            </div>

            <Show when={task}>
              <aside class="config-scrollbar min-h-0 min-w-0 overflow-y-auto px-1">
                <section data-slot="scheduled-task-runs" class="task-editor-group border border-border-weak-base p-4">
                  <div class="mb-3 flex items-center justify-between gap-2">
                    <div class="text-12-medium text-text-weak">{language.t("scheduled.history")}</div>
                    <span class="text-11-regular text-text-weaker">{state.runs.length}</span>
                  </div>
                  <Show
                    when={state.runs.length > 0}
                    fallback={
                      <Show when={!state.loadingRuns}>
                        <div class="py-3 text-center text-12-regular text-text-weak">
                          {language.t("scheduled.history.empty")}
                        </div>
                      </Show>
                    }
                  >
                    <div class="grid gap-2">
                      <For each={state.runs}>
                        {(run) => {
                          const sessionID = () => run.sessionID ?? task?.sessionID
                          return (
                            <button
                              type="button"
                              data-run-id={run.id}
                              class="min-w-0 rounded-lg border border-border-weak-base bg-background-base px-3 py-2 text-left transition-colors enabled:hover:bg-surface-raised-base-hover disabled:cursor-default"
                              disabled={!sessionID()}
                              title={run.error ?? (sessionID() ? language.t("scheduled.openSession") : undefined)}
                              onClick={() => void openSession(sessionID())}
                            >
                              <div class={`truncate text-11-medium ${statusTone(run.status)}`}>{run.status}</div>
                              <div class="mt-1 text-11-regular leading-4 text-text-weak">
                                {formatDate(run.scheduledAt)}
                              </div>
                            </button>
                          )
                        }}
                      </For>
                    </div>
                  </Show>
                </section>
              </aside>
            </Show>
          </div>
          <div class="mt-4 flex shrink-0 flex-wrap items-center gap-2 border-t border-border-weak-base pt-4">
            <Show when={task}>
              <Button
                type="button"
                icon="arrow-right"
                variant="ghost"
                disabled={state.pendingAction}
                onClick={() => void runNow()}
              >
                {language.t("scheduled.runNow")}
              </Button>
              <Button
                type="button"
                icon={state.enabled ? "stop" : "play"}
                variant="ghost"
                disabled={state.pendingAction}
                onClick={() => void toggleEnabled()}
              >
                {state.enabled ? language.t("scheduled.disable") : language.t("scheduled.enable")}
              </Button>
            </Show>
            <div class="ml-auto flex items-center gap-2">
              <Show when={task}>
                <Tooltip value={language.t("scheduled.delete")}>
                  <Button
                    type="button"
                    icon="trash"
                    variant="ghost"
                    disabled={state.pendingAction}
                    onClick={() => void remove()}
                    aria-label={language.t("scheduled.delete")}
                  >
                    {language.t("common.delete")}
                  </Button>
                </Tooltip>
              </Show>
              <Button type="button" variant="ghost" onClick={() => dialog.close()}>
                {language.t("common.cancel")}
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={state.saving || state.pendingAction || (state.scheduleKind !== "at" && !parseBounds(state))}
              >
                {state.saving ? language.t("common.saving") : language.t("common.save")}
              </Button>
            </div>
          </div>
        </form>
      </Dialog>
    </>
  )
}

function FieldLabel(props: { label: string; children: JSX.Element }): JSX.Element {
  return (
    <label class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <span class="shrink-0 text-12-medium text-text-weak">{props.label}</span>
      <div class="ml-auto max-w-full">{props.children}</div>
    </label>
  )
}

export function ScheduledTasksPanel(props: {
  projectHeader?: JSX.Element
  projectID: Accessor<string>
  projectName: Accessor<string>
  directory: Accessor<string>
  width: Accessor<number>
  mobile?: boolean
  onBack: () => void
  /** Optional: let the task editor dialog park itself on the rail stash. */
  editorMinimizeLabel?: string
  onStashEditor?: (payload: ScheduledTaskEditorStash, source: HTMLElement) => void | Promise<void>
  onDismissEditorStash?: (taskID: string | undefined) => void
  /** One-shot jump requested by a chat task card: open this task's editor dialog. */
  focusTaskID?: Accessor<string | undefined>
  onFocusHandled?: () => void
}): JSX.Element {
  const sdk = useGlobalSDK()
  const language = useLanguage()
  const dialog = useDialog()
  const [state, setState] = createStore({
    tasks: [] as ScheduledTask[],
    loading: true,
    error: "",
    query: "",
    sort: "created" as TaskSort,
  })
  let request = 0
  const activeScope = createMemo<ScheduledTaskPanelScope>(
    () => ({ projectID: props.projectID(), directory: props.directory().replaceAll("\\", "/").replace(/\/+$/, "") }),
    { projectID: "", directory: "" },
    { equals: sameScheduledTaskPanelScope },
  )

  async function load(options?: { silent?: boolean; source?: string; scope?: ScheduledTaskPanelScope }) {
    const current = ++request
    const scope = options?.scope ?? untrack(activeScope)
    const { projectID, directory } = scope
    const started = performance.now()
    console.debug(
      `[scheduled-panel] load start request=${current} source=${options?.source ?? "unknown"} silent=${Boolean(options?.silent)} projectID=${projectID} directory=${directory}`,
    )
    if (!projectID || !directory) {
      console.debug(`[scheduled-panel] load empty-scope request=${current}`)
      setState({ tasks: [], loading: false, error: "" })
      return
    }
    if (!options?.silent) setState({ loading: true, error: "" })
    try {
      const result = await sdk.client.scheduledTask.list({ directory })
      if (current !== request) {
        console.debug(`[scheduled-panel] load stale request=${current} latest=${request}`)
        return
      }
      console.debug(
        `[scheduled-panel] load success request=${current} durationMs=${Math.round(performance.now() - started)} count=${result.data?.length ?? 0}`,
      )
      setState({ tasks: result.data ?? [], error: "" })
    } catch (error) {
      if (current !== request) return
      console.debug(
        `[scheduled-panel] load error request=${current} durationMs=${Math.round(performance.now() - started)} error=${error instanceof Error ? error.message : String(error)}`,
      )
      setState("error", error instanceof Error ? error.message : String(error))
    } finally {
      if (current !== request) return
      setState("loading", false)
    }
  }

  const taskRequests = new Map<string, number>()
  onCleanup(() => taskRequests.clear())
  async function refreshTask(taskID: string, scope: ScheduledTaskPanelScope) {
    const listRequest = request
    const current = (taskRequests.get(taskID) ?? 0) + 1
    taskRequests.set(taskID, current)
    console.debug(`[scheduled-panel] task refresh-start task=${taskID} request=${current}`)
    try {
      const result = await sdk.client.scheduledTask.get({ taskID })
      if (
        request !== listRequest ||
        taskRequests.get(taskID) !== current ||
        !sameScheduledTaskPanelScope(scope, untrack(activeScope))
      ) {
        console.debug(`[scheduled-panel] task refresh-stale task=${taskID} request=${current}`)
        return
      }
      const index = state.tasks.findIndex((task) => task.id === taskID)
      if (index === -1 || !result.data) return
      setState("tasks", index, reconcile(result.data))
      console.debug(`[scheduled-panel] task refresh-success task=${taskID} request=${current}`)
    } catch (error) {
      console.error(
        `[scheduled-panel] task refresh-failed task=${taskID} error=${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  function open(task: ScheduledTask) {
    dialog.show(() => (
      <ScheduledTaskFormDialog
        task={task}
        projectName={props.projectName() || task.projectName}
        onSaved={() => {
          // The stashed editing session (if any) is superseded by this save.
          props.onDismissEditorStash?.(task.id)
          return load({ silent: true })
        }}
        minimizeLabel={props.editorMinimizeLabel}
        onMinimize={
          props.onStashEditor
            ? (snapshot, source) =>
                props.onStashEditor!(
                  {
                    task,
                    projectID: props.projectID() || undefined,
                    projectName: props.projectName() || task.projectName,
                    directory: props.directory() || task.directory || undefined,
                    snapshot,
                  },
                  source,
                )
            : undefined
        }
      />
    ))
  }

  // A chat task card asked for this task: wait until the list carries it, then
  // open its editor dialog exactly once (the list may still be loading).
  let focusOpened: string | undefined
  createEffect(() => {
    const taskID = props.focusTaskID?.()
    if (!taskID || focusOpened === taskID) return
    const task = state.tasks.find((item) => item.id === taskID)
    if (!task) return
    focusOpened = taskID
    console.debug(`[scheduled-panel] focus-open taskID=${taskID} name=${task.name}`)
    open(task)
    props.onFocusHandled?.()
  })

  function create() {
    const projectID = props.projectID()
    const directory = props.directory()
    if (!projectID || !directory) return
    dialog.show(() => (
      <ScheduledTaskFormDialog
        projectID={projectID}
        projectName={props.projectName()}
        directory={directory}
        onSaved={() => {
          props.onDismissEditorStash?.(undefined)
          return load({ silent: true })
        }}
        minimizeLabel={props.editorMinimizeLabel}
        onMinimize={
          props.onStashEditor
            ? (snapshot, source) =>
                props.onStashEditor!({ projectID, projectName: props.projectName(), directory, snapshot }, source)
            : undefined
        }
      />
    ))
  }

  createEffect(() => {
    const scope = activeScope()
    setState("query", "")
    void load({ source: "scope-effect", scope })
  })
  // listenAll: name=directory, details.type=event type (e.g. scheduled-task.created)
  const stop = sdk.listenAll((event) => {
    if (!event.details.type.startsWith("scheduled-task.")) return
    const scope = activeScope()
    if (!scheduledTaskEventMatchesScope(event.name, scope)) return
    console.debug(
      `[scheduled-panel] event type=${event.details.type} directory=${event.name} activeDirectory=${scope.directory}`,
    )
    if (event.details.type === "scheduled-task.run-updated") {
      void refreshTask(event.details.properties.taskID, scope)
      return
    }
    void load({ silent: true, source: `event:${event.details.type}`, scope })
  })
  onCleanup(stop)

  const tasks = createMemo(() =>
    sortScheduledTasks(filterTasks(state.tasks, state.query, ["name", "prompt"]), state.sort),
  )

  return (
    <div
      data-component="sidebar-panel"
      data-panel="scheduled-tasks"
      class="flex h-full min-h-0 min-w-0 flex-col rounded-tl-[12px] border-l border-t border-border-weaker-base bg-background-base px-3"
      style={{ width: props.mobile ? undefined : `${props.width()}px` }}
    >
      {props.projectHeader}
      <div data-slot="task-panel-toolbar" class="shrink-0 px-1 py-3">
        <div class="flex items-center justify-between gap-2 py-1 pl-2">
          <div class="flex min-w-0 items-center gap-2">
            <Tooltip placement="bottom" value={language.t("scheduled.back")}>
              <IconButton
                icon="arrow-left"
                variant="ghost"
                size="large"
                class="-ml-1 rounded-lg"
                onClick={props.onBack}
                aria-label={language.t("scheduled.back")}
              />
            </Tooltip>
            <div class="truncate text-14-medium text-text-strong">{language.t("scheduled.title")}</div>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <Tooltip placement="bottom" value={language.t("scheduled.create")}>
              <IconButton
                icon="plus"
                variant="ghost"
                size="large"
                class="rounded-lg"
                onClick={create}
                aria-label={language.t("scheduled.create")}
              />
            </Tooltip>
            <Tooltip placement="bottom" value={language.t("scheduled.refresh")}>
              <IconButton
                icon="refresh"
                variant="ghost"
                size="large"
                class="rounded-lg"
                disabled={state.loading}
                onClick={() => void load({ source: "manual" })}
                aria-label={language.t("scheduled.refresh")}
              />
            </Tooltip>
          </div>
        </div>
      </div>

      <div class="shrink-0 px-1 pb-3">
        <TaskSearchField
          value={state.query}
          onChange={(value) => setState("query", value)}
          sort={state.sort}
          recentLabel={language.t("task.sort.recentRun")}
          onSortChange={(sort) => setState("sort", sort)}
        />
      </div>
      <div data-slot="scheduled-task-list" class="min-h-0 flex-1 overflow-y-auto no-scrollbar px-1 pt-1 pb-4">
        <Show
          when={!state.loading}
          fallback={
            <div class="flex justify-center py-10">
              <Spinner />
            </div>
          }
        >
          <Show
            when={!state.error}
            fallback={
              <div class="rounded-lg border border-border-critical-base bg-surface-critical-base px-3 py-2 text-12-regular text-text-strong">
                {state.error}
              </div>
            }
          >
            <Show
              when={tasks().length > 0}
              fallback={
                <div class="px-4 py-10 text-center text-14-regular text-text-base">
                  {language.t(state.query.trim() ? "task.search.empty" : "scheduled.empty")}
                </div>
              }
            >
              <div class="flex flex-col gap-2">
                <For each={tasks()}>
                  {(task) => (
                    <ScheduledTaskCard
                      task={task}
                      enabledLabel={language.t("scheduled.enabled")}
                      disabledLabel={language.t("scheduled.disabled")}
                      lastRunLabel={language.t("scheduled.lastRun")}
                      nextRunLabel={language.t("scheduled.nextRun")}
                      t={language.t}
                      onOpen={() => open(task)}
                      onRunNow={(item) => sdk.client.scheduledTask.runNow({ taskID: item.id })}
                      onToggle={(item) =>
                        sdk.client.scheduledTask
                          .update({ taskID: item.id, scheduledTaskUpdateInput: { enabled: !item.enabled } })
                          .then(() => load({ silent: true, source: "card-toggle" }))
                      }
                    />
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </Show>
      </div>
    </div>
  )
}
