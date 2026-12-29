import { Icon, type IconName } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { For, Show, type Accessor, type JSX } from "solid-js"

/** Humanize a snake/kebab status string (shared by Trellis + project tasks). */
export const labelStatus = (status: string) =>
  status
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ") || "Unknown"

export type TaskProgressKind = "empty" | "quarter" | "half" | "three-quarter" | "complete"

export function progressKindForStatus(
  status: string,
  opts?: { current?: boolean; completedAt?: string | null },
): TaskProgressKind {
  if (opts?.completedAt || status === "done" || status === "completed" || status === "archived") return "complete"
  if (status === "review") return "three-quarter"
  if (status === "in_progress" || status === "implementing") return "half"
  if (status === "planning" || status === "open") return "quarter"
  return "empty"
}

export function progressIconName(kind: TaskProgressKind): IconName {
  if (kind === "complete") return "progress-complete"
  if (kind === "three-quarter") return "progress-three-quarter"
  if (kind === "half") return "progress-half"
  if (kind === "quarter") return "progress-quarter"
  return "progress-empty"
}

export function progressColorClass(kind: TaskProgressKind, opts?: { active?: boolean }): string {
  if (opts?.active) return "text-icon-brand-base"
  if (kind === "complete") return "text-icon-success-base"
  if (kind === "three-quarter") return "text-icon-warning-base"
  if (kind === "half") return "text-icon-brand-base"
  if (kind === "quarter") return "text-icon-info-base"
  return "text-icon-base"
}

export function Empty(props: { text: string }): JSX.Element {
  return <div class="px-4 py-10 text-center text-14-regular text-text-base">{props.text}</div>
}

export function ErrorCard(props: { err: string }): JSX.Element {
  return (
    <div class="rounded-xl border border-border-critical-base bg-surface-critical-base px-3 py-3 text-13-regular text-text-strong">
      {props.err}
    </div>
  )
}

/** Shared sidebar panel chrome used by Trellis + project task managers. */
export function TaskPanelShell(props: {
  projectHeader?: JSX.Element
  mobile?: boolean
  width: Accessor<number>
  title: string
  backLabel: string
  onBack: () => void
  newLabel?: string
  onNew?: () => void
  newDisabled?: boolean
  refreshLabel: string
  onRefresh: () => void
  refreshDisabled?: boolean
  toolbar?: JSX.Element
  children: JSX.Element
  "data-panel"?: string
}): JSX.Element {
  return (
    <div
      data-component="sidebar-panel"
      data-panel={props["data-panel"]}
      class="flex h-full min-h-0 min-w-0 flex-col rounded-tl-[12px] border-l border-t border-border-weaker-base bg-background-base px-3"
      style={{ width: props.mobile ? undefined : `${props.width()}px` }}
    >
      {props.projectHeader}
      <div data-slot="task-panel-toolbar" class="shrink-0 px-1 py-3">
        <div class="flex items-start justify-between gap-2 py-1 pl-2">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <Tooltip placement="bottom" value={props.backLabel}>
                <IconButton
                  icon="arrow-left"
                  variant="ghost"
                  size="large"
                  class="-ml-1 rounded-lg"
                  aria-label={props.backLabel}
                  onClick={props.onBack}
                />
              </Tooltip>
              <div class="text-14-medium text-text-strong">{props.title}</div>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <Show when={props.onNew}>
              <Tooltip placement="bottom" value={props.newLabel ?? ""}>
                <IconButton
                  icon="plus"
                  variant="ghost"
                  size="large"
                  class="rounded-lg"
                  disabled={props.newDisabled}
                  aria-label={props.newLabel}
                  onClick={props.onNew}
                />
              </Tooltip>
            </Show>
            <Tooltip placement="bottom" value={props.refreshLabel}>
              <IconButton
                icon="refresh"
                variant="ghost"
                size="large"
                class="rounded-lg"
                disabled={props.refreshDisabled}
                aria-label={props.refreshLabel}
                onClick={props.onRefresh}
              />
            </Tooltip>
          </div>
        </div>
        {props.toolbar}
      </div>
      <div data-slot="task-panel-list" class="flex-1 min-h-0 overflow-y-auto no-scrollbar px-1 pb-4">
        {props.children}
      </div>
    </div>
  )
}

/**
 * Actions fade in on hover / keyboard focus / active / touch (no hover). They sit in the
 * fixed-height meta row and only toggle opacity, so revealing them never changes card height.
 */
const TASK_CARD_ACTIONS_CLASS =
  "pointer-events-none flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 motion-reduce:transition-none group-hover/task:pointer-events-auto group-hover/task:opacity-100 group-focus-within/task:pointer-events-auto group-focus-within/task:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"

export function TaskCardShell(props: {
  title: string
  /** Single truncated line under the title. */
  subtitle?: JSX.Element
  active?: boolean
  activeBadge?: string
  disabled?: boolean
  progressKind: TaskProgressKind
  /** Overrides the progress icon (e.g. scheduled tasks). */
  icon?: IconName
  iconClass?: string
  badges?: string[]
  /** Right-aligned compact status on the title row. */
  status?: JSX.Element
  /** Quiet always-visible meta line (session count, schedule, …). */
  meta?: JSX.Element
  /** Always-visible single-line danger text. */
  error?: string
  /** Icon action buttons, revealed at the end of the meta row on hover / focus / active. */
  actions?: JSX.Element
  onOpen: () => void
  ref?: HTMLDivElement | ((el: HTMLDivElement) => void)
  "data-component"?: string
  "data-task-id"?: string
  "aria-pressed"?: boolean
}): JSX.Element {
  const iconColor = () =>
    props.active ? "text-icon-brand-base" : (props.iconClass ?? progressColorClass(props.progressKind))

  const onKeyDown: JSX.EventHandlerUnion<HTMLDivElement, KeyboardEvent> = (event) => {
    if (props.disabled) return
    if (event.target !== event.currentTarget) return
    if (event.key !== "Enter" && event.key !== " ") return
    event.preventDefault()
    props.onOpen()
  }

  return (
    <div
      ref={props.ref}
      data-component={props["data-component"] ?? "task-list-item"}
      data-task-id={props["data-task-id"]}
      role="button"
      tabIndex={props.disabled ? -1 : 0}
      aria-pressed={props["aria-pressed"]}
      aria-disabled={props.disabled ? "true" : undefined}
      class="group/task w-full rounded-[var(--task-surface-radius)] border border-border-weak-base bg-background-stronger px-3 py-3 text-left transition-colors hover:bg-surface-base-hover"
      classList={{
        "border-border-strong-base bg-surface-base-active": !!props.active,
        "pointer-events-none opacity-60": !!props.disabled,
      }}
      onClick={() => {
        if (!props.disabled) props.onOpen()
      }}
      onKeyDown={onKeyDown}
    >
      <div class="flex items-start gap-3">
        <div
          data-slot="task-card-icon"
          class={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border-weak-base bg-background-base ${iconColor()}`}
        >
          <Icon name={props.icon ?? progressIconName(props.progressKind)} size="small" />
        </div>
        <div data-slot="task-card-content" class="min-w-0 flex-1">
          <div data-slot="task-card-header" class="flex items-center gap-2">
            <div class="min-w-0 truncate text-14-medium text-text-strong">{props.title}</div>
            <For each={props.badges ?? []}>
              {(badge) => (
                <span
                  class="max-w-[40%] shrink-0 truncate rounded-full bg-surface-base/20 px-2 py-0.5 text-11-medium text-text-base"
                  title={badge}
                >
                  {badge}
                </span>
              )}
            </For>
            <Show when={props.activeBadge}>
              {(label) => (
                <span class="shrink-0 rounded-full bg-surface-info-base px-2 py-0.5 text-11-medium text-text-strong">
                  {label()}
                </span>
              )}
            </Show>
            <Show when={props.status}>
              <div class="ml-auto flex shrink-0 items-center">{props.status}</div>
            </Show>
          </div>
          <Show when={props.subtitle}>
            <div data-slot="task-card-subtitle" class="mt-1 truncate text-12-regular text-text-base">
              {props.subtitle}
            </div>
          </Show>
          <Show when={props.meta || props.actions}>
            <div data-slot="task-card-meta" class="mt-1 flex h-6 min-w-0 items-center gap-2 -mb-1">
              <div class="flex min-w-0 flex-1 items-center gap-1.5 text-11-regular text-text-weaker">{props.meta}</div>
              <Show when={props.actions}>
                <div
                  data-slot="task-card-actions"
                  class={TASK_CARD_ACTIONS_CLASS}
                  classList={{ "!pointer-events-auto !opacity-100": !!props.active }}
                >
                  {props.actions}
                </div>
              </Show>
            </div>
          </Show>
          <Show when={props.error}>
            {(error) => (
              <div data-slot="task-card-error" class="mt-1 truncate text-11-regular text-text-danger" title={error()}>
                {error()}
              </div>
            )}
          </Show>
        </div>
      </div>
    </div>
  )
}

/** Icon-only card action; the label shows as tooltip and accessible name. */
export function TaskCardActionButton(props: {
  label: string
  icon: IconName
  onClick: (event: MouseEvent) => void
  disabled?: boolean
  danger?: boolean
}): JSX.Element {
  return (
    <Tooltip placement="top" value={props.label}>
      <button
        type="button"
        aria-label={props.label}
        class="flex size-6 cursor-pointer items-center justify-center rounded-md text-icon-weak transition-colors disabled:cursor-not-allowed disabled:opacity-50 [&_[data-component=icon]]:!text-current"
        classList={{
          "hover:bg-surface-base-hover hover:text-icon-strong-base active:bg-surface-base-active": !props.danger,
          // Mix critical hue into the theme's strong text so the red stays muted and tracks themes.
          "hover:!text-[color-mix(in_oklch,var(--text-critical-base)_62%,var(--text-strong))] hover:!bg-[color-mix(in_oklch,var(--surface-critical-base)_58%,var(--background-base))] active:!bg-[color-mix(in_oklch,var(--surface-critical-base)_72%,var(--background-base))]":
            !!props.danger,
        }}
        disabled={props.disabled}
        onClick={(event) => {
          event.stopPropagation()
          props.onClick(event)
        }}
      >
        <Icon name={props.icon} size="small" />
      </button>
    </Tooltip>
  )
}
