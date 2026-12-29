import type { Session, SessionListItem } from "@opencode-ai/sdk/v2/client"
import { Avatar } from "@opencode-ai/ui/avatar"
import { Button } from "@opencode-ai/ui/button"
import { ContextMenu } from "@opencode-ai/ui/context-menu"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { SessionShareDialog } from "@/components/session/session-share-dialog"
import { SessionInfoCard } from "@/components/session/session-info-card"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Keybind } from "@opencode-ai/ui/keybind"
import { Popover } from "@opencode-ai/ui/popover"
import { Spinner } from "@opencode-ai/ui/spinner"
import { showToast } from "@opencode-ai/ui/toast"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { getFilename } from "@opencode-ai/core/util/path"
import { A, useNavigate, useParams } from "@solidjs/router"
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useCommand } from "@/context/command"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { displaySessionTitle, firstUserMessageText } from "@/utils/session-display-title"
import { useLanguage } from "@/context/language"
import { getAvatarColors, type LocalProject, useLayout } from "@/context/layout"
import { useNotification } from "@/context/notification"
import { usePermission } from "@/context/permission"
import { sessionTabsTargetHref, useSessionTabs } from "@/context/session-tabs"
import { useNewSessionWithReference } from "@/components/session/use-new-session-with-reference"
import { CHANNEL_LABELS, ChannelIcon } from "@/components/session-channel-picker"
import { messageAgentColor } from "@/utils/agent"
import { decode64 } from "@/utils/base64"
import { ensureSessionProfile, startSessionProfile } from "@/utils/session-profile"
import { sessionPermissionRequest } from "../session/composer/session-request-tree"
import { working } from "@opencode-ai/ui/session-activity"
import {
  hasProjectPermissions,
  isScheduledSessionTitle,
  projectOwner,
  stripScheduledSessionTitle,
  workingSessionTreeIDs,
  workspaceKey,
} from "./helpers"
import { projectColorKey } from "./sidebar-project-helpers"

const OPENCODE_PROJECT_ID = "4b0ea68d7af9a6031a7ffda7ad66e0cb83315750"
const projectActivityPulseInterval = 6_000
function SessionShareMenuItem(props: { directory: string; sessionID: string; title: string }) {
  const dialog = useDialog()
  const language = useLanguage()
  return (
    <ContextMenu.Item onSelect={() => dialog.show(() => <SessionShareDialog {...props} />)}>
      <ContextMenu.Icon>
        <span class="flex shrink-0 text-icon-base">
          <Icon name="share" size="small" />
        </span>
      </ContextMenu.Icon>
      <ContextMenu.ItemLabel>{language.t("share.open")}</ContextMenu.ItemLabel>
    </ContextMenu.Item>
  )
}
const projectActivityPulseDuration = 1_000

/** Module-level so title shimmer survives SessionItem remount after title update. */
const titleShimmerTimers = new Map<string, ReturnType<typeof setTimeout>>()
const [titleShimmerById, setTitleShimmerById] = createSignal<Record<string, boolean>>({})
const [userMessageCountByKey, setUserMessageCountByKey] = createSignal<Record<string, number>>({})
const userMessageCountInflight = new Set<string>()
let activeSidebarSessionHoverClose: (() => void) | undefined
let activeSidebarArchiveConfirmClose: (() => void) | undefined

const SessionArchiveCapsule = (props: {
  sessionID: string
  forkCount: number
  closing: boolean
  pending: boolean
  anchor: () => HTMLElement | undefined
  onConfirm: () => void
  onCancel: () => void
}): JSX.Element => {
  const language = useLanguage()
  const [pos, setPos] = createStore({
    left: 8,
    top: 8,
    positioned: false,
  })
  let capsuleEl: HTMLDivElement | undefined
  let lastPosition = ""

  const promptText = createMemo(() =>
    language.t(
      props.forkCount === 1
        ? "sidebar.session.archiveGroup.prompt.one"
        : "sidebar.session.archiveGroup.prompt.other",
      { count: props.forkCount },
    ),
  )

  const position = () => {
    const anchor = props.anchor()
    if (!anchor || !capsuleEl) return
    const rect = anchor.getBoundingClientRect()
    const width = capsuleEl.offsetWidth
    const height = capsuleEl.offsetHeight
    const preferredLeft = rect.right - width
    const left = Math.min(Math.max(8, preferredLeft), Math.max(8, window.innerWidth - width - 8))
    const belowTop = rect.bottom + 6
    const top =
      belowTop + height <= window.innerHeight - 8 ? belowTop : Math.max(8, rect.top - height - 6)
    const next = `${Math.round(left)}:${Math.round(top)}`
    if (next === lastPosition) return
    lastPosition = next
    setPos({ left, top, positioned: true })
    console.debug(
      `[sidebar-archive-capsule] position session=${props.sessionID} left=${Math.round(left)} top=${Math.round(top)} width=${width}`,
    )
  }

  createEffect(() => {
    const frame = window.requestAnimationFrame(position)
    const anchor = props.anchor()
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position)
    if (anchor) observer?.observe(anchor)
    if (capsuleEl) observer?.observe(capsuleEl)

    const onPointerDown = (event: PointerEvent) => {
      if (props.pending) return
      const target = event.target as Node | null
      if (!target) return
      if (capsuleEl?.contains(target)) return
      if (props.anchor()?.contains(target)) return
      console.debug(`[sidebar-archive-capsule] dismiss outside session=${props.sessionID}`)
      props.onCancel()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || props.pending) return
      event.preventDefault()
      event.stopPropagation()
      console.debug(`[sidebar-archive-capsule] dismiss escape session=${props.sessionID}`)
      props.onCancel()
    }

    window.addEventListener("resize", position)
    window.addEventListener("scroll", position, true)
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown, true)
    onCleanup(() => {
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener("resize", position)
      window.removeEventListener("scroll", position, true)
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown, true)
    })
  })

  return (
    <Portal>
      <div
        ref={capsuleEl}
        data-component="sidebar-archive-capsule"
        data-session-id={props.sessionID}
        data-fork-count={String(props.forkCount)}
        data-state={props.closing ? "closing" : "open"}
        data-positioned={pos.positioned ? "true" : "false"}
        role="alertdialog"
        aria-label={promptText()}
        class="fixed z-[60] flex items-center gap-1.5 rounded-full border px-2 py-1 text-text-strong"
        style={{
          left: `${pos.left}px`,
          top: `${pos.top}px`,
          visibility: pos.positioned ? "visible" : "hidden",
        }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <span class="flex shrink-0 text-text-warning-base" aria-hidden="true">
          <Icon name="archive" size="small" />
        </span>
        <span class="whitespace-nowrap px-0.5 text-12-medium">{promptText()}</span>
        <Button
          data-action="sidebar-archive-confirm"
          size="small"
          variant="primary"
          class="rounded-full"
          disabled={props.pending}
          onClick={props.onConfirm}
        >
          {language.t("sidebar.session.archiveGroup.confirm")}
        </Button>
        <Button
          data-action="sidebar-archive-cancel"
          size="small"
          variant="ghost"
          class="rounded-full"
          disabled={props.pending}
          onClick={props.onCancel}
        >
          {language.t("common.cancel")}
        </Button>
      </div>
    </Portal>
  )
}

const userMessageCountKey = (directory: string, sessionID: string) => `${directory}\n${sessionID}`

const isTitleShimmering = (sessionID: string) => !!titleShimmerById()[sessionID]

const SHIMMER_STYLE_ID = "opencode-session-title-shimmer-style"
const ensureSessionTitleShimmerKeyframes = () => {
  if (typeof document === "undefined") return
  if (document.getElementById(SHIMMER_STYLE_ID)) return
  const style = document.createElement("style")
  style.id = SHIMMER_STYLE_ID
  style.textContent = `
@keyframes session-title-text-shimmer {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}
`
  document.head.appendChild(style)
}

const setTitleShimmering = (sessionID: string, active: boolean) => {
  setTitleShimmerById((prev) => {
    if (!!prev[sessionID] === active) return prev
    if (active) return { ...prev, [sessionID]: true }
    const next = { ...prev }
    delete next[sessionID]
    return next
  })
}

const clearTitleShimmer = (sessionID: string) => {
  const timer = titleShimmerTimers.get(sessionID)
  if (timer !== undefined) {
    clearTimeout(timer)
    titleShimmerTimers.delete(sessionID)
  }
  setTitleShimmering(sessionID, false)
}

const pulseTitleShimmer = (sessionID: string, ms = 3600) => {
  const existing = titleShimmerTimers.get(sessionID)
  if (existing !== undefined) clearTimeout(existing)
  setTitleShimmering(sessionID, true)
  titleShimmerTimers.set(
    sessionID,
    setTimeout(() => {
      titleShimmerTimers.delete(sessionID)
      setTitleShimmering(sessionID, false)
    }, ms),
  )
}

export const ProjectIcon = (props: {
  project: LocalProject
  class?: string
  notify?: boolean
  expanded?: boolean
}): JSX.Element | null => {
  if (!props.project?.worktree) return null
  const globalSync = useGlobalSync()
  const notification = useNotification()
  const permission = usePermission()
  const dirs = createMemo(() => [props.project.worktree, ...(props.project.sandboxes ?? [])])
  const loaded = createMemo(() => dirs().some((directory) => globalSync.loaded(directory)))
  const colorKey = createMemo(() => projectColorKey(props.project.icon?.color))
  const src = createMemo(() =>
    loaded() && props.project.id === OPENCODE_PROJECT_ID
      ? "https://opencode.ai/favicon.svg"
      : loaded()
        ? props.project.icon?.override
        : undefined,
  )
  const hasActiveSession = createMemo(() =>
    dirs().some((directory) => {
      const [store] = globalSync.child(directory, { bootstrap: false })
      return store.session.some((session) =>
        working(globalSync.session.status.get(directory, session.id), store.message[session.id]),
      )
    }),
  )
  const [activityPulse, setActivityPulse] = createSignal(false)
  createEffect(() => {
    if (!hasActiveSession()) {
      setActivityPulse(false)
      return
    }

    let frame: number | undefined
    let stop: number | undefined
    const pulse = () => {
      setActivityPulse(false)
      frame = window.requestAnimationFrame(() => {
        setActivityPulse(true)
        stop = window.setTimeout(() => setActivityPulse(false), projectActivityPulseDuration)
      })
    }
    pulse()
    const timer = window.setInterval(pulse, projectActivityPulseInterval)
    onCleanup(() => {
      window.clearInterval(timer)
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      if (stop !== undefined) window.clearTimeout(stop)
    })
  })
  // Session-status full-table refresh is boundary-only (bootstrap / reconnect / long
  // visibility restore) in global-sync — not polled while the project has active work.
  const count = createMemo(() =>
    dirs().reduce((total, directory) => total + notification.project.unseenCount(directory), 0),
  )
  const unseenSummary = createMemo(
    () =>
      dirs()
        .flatMap((directory) =>
          notification.project.unseen(directory).map((item) => {
            return `${directory}:${item.type}:${item.session ?? "none"}:viewed=${item.viewed ? 1 : 0}`
          }),
        )
        .join("|") || "none",
  )
  const error = createMemo(() => dirs().some((directory) => notification.project.unseenHasError(directory)))
  const perms = createMemo(() =>
    dirs().some((directory) => {
      const [store] = globalSync.child(directory, { bootstrap: false })
      return hasProjectPermissions(store.session, store.permission, directory, (item) => {
        return !permission.autoResponds(item, directory)
      })
    }),
  )
  const notify = createMemo(() => props.notify && (perms() || count() > 0))
  const badge = createMemo(() => {
    if (perms()) return { kind: "permission", label: "!" }
    if (error()) return { kind: "error", label: "!" }
    const value = count()
    return { kind: "message", label: value > 99 ? "99+" : `${value}` }
  })
  const name = createMemo(() => props.project.name || getFilename(props.project.worktree))
  let last = ""
  createEffect(() => {
    if (!props.notify) return
    const next = `${loaded()}:${count()}:${error()}:${perms()}:${unseenSummary()}`
    if (next === last) return
    last = next
    console.debug(
      `[project-icon] inspect root=${props.project.worktree} key=${workspaceKey(props.project.worktree)} dirs=${dirs().join(",") || "none"} loaded=${loaded() ? 1 : 0} count=${count()} error=${error() ? 1 : 0} permission=${perms() ? 1 : 0} unseen=${unseenSummary()}`,
    )
  })
  return (
    <div
      data-slot="project-icon"
      data-loaded={loaded() ? "true" : "false"}
      data-expanded={props.expanded ? "true" : "false"}
      data-has-image={src() ? "true" : "false"}
      data-project-color={colorKey()}
      class={`relative z-[1] size-8 shrink-0 ${props.class ?? ""}`}
    >
      <div data-slot="project-avatar-clip" class="size-full rounded-full overflow-clip">
        <Avatar
          fallback={name()}
          src={src()}
          {...(loaded()
            ? getAvatarColors(props.project.icon?.color)
            : {
                background: "var(--color-surface-base-hover)",
                foreground: "var(--color-text-base)",
              })}
          class="size-full rounded-full"
        />
      </div>
      <Show when={hasActiveSession()}>
        <div
          data-component="project-activity-badge"
          aria-hidden="true"
          class="pointer-events-none absolute -bottom-0.5 -right-0.5 z-10 flex size-3"
        >
          <Show when={activityPulse()}>
            <span data-slot="project-activity-ripple" class="absolute inline-flex h-full w-full rounded-full" />
          </Show>
          <span data-slot="project-activity-dot" class="relative inline-flex size-3 rounded-full" />
        </div>
      </Show>
      <Show when={notify()}>
        <div
          data-component="project-notification-badge"
          data-kind={badge().kind}
          aria-hidden="true"
          class="absolute -top-1 -right-1 z-10 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold leading-none"
          classList={{
            "bg-surface-warning-base text-text-warning-base": badge().kind === "permission",
            "bg-icon-critical-base text-text-on-critical-strong": badge().kind === "error",
            "bg-surface-success-base text-text-on-success-base": badge().kind === "message",
          }}
        >
          {badge().label}
        </div>
      </Show>
    </div>
  )
}

type SessionInlineEditorComponent = (props: {
  id: string
  value: Accessor<string>
  onSave: (next: string) => void
  class?: string
  displayClass?: string
  editing?: boolean
  stopPropagation?: boolean
  openOnDblClick?: boolean
}) => JSX.Element

export type SessionItemProps = {
  session: Session
  list: Session[]
  navList?: Accessor<Session[]>
  slug: string
  root?: string
  mobile?: boolean
  dense?: boolean
  isFork?: boolean
  forkCount?: number
  forkSessions?: Session[]
  forksExpanded?: boolean
  onToggleForks?: () => void
  reduced?: boolean
  sidebarExpanded: Accessor<boolean>
  pendingSelection: Accessor<{ directory: string; id: string } | undefined>
  selectSession: (session: Session) => void
  prefetchSession: (session: Session, priority?: "high" | "low") => void
  archiveSession: (session: Session, extraSessions?: readonly Session[]) => Promise<void>
  transferSession: (session: Session) => void
  editorOpen: (id: string) => boolean
  openEditor: (id: string, value: string) => void
  InlineEditor: SessionInlineEditorComponent
}

const isPlainPrimaryMouse = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

const isPlainPrimaryPointer = (event: PointerEvent) => event.isPrimary && isPlainPrimaryMouse(event)

const SessionRow = (props: {
  session: Session
  mobile?: boolean
  dense?: boolean
  isFork?: boolean
  active?: boolean
  tint: Accessor<string | undefined>
  isWorking: Accessor<boolean>
  hasPermissions: Accessor<boolean>
  hasError: Accessor<boolean>
  unseenCount: Accessor<number>
  sidebarOpened: Accessor<boolean>
  select: () => void
  warmHover: () => void
  warmPress: () => void
  warmFocus: () => void
  cancelHoverPrefetch: () => void
  detail?: Accessor<boolean | undefined>
  reduced?: boolean
  shimmer: Accessor<boolean>
  editingTitle: Accessor<boolean>
  InlineEditor: SessionInlineEditorComponent
  renameSession: (next: string) => void
}): JSX.Element => {
  const scheduled = createMemo(() => isScheduledSessionTitle(props.session.title))
  const titleSync = useGlobalSync()
  const displayTitle = createMemo(() =>
    stripScheduledSessionTitle(
      displaySessionTitle(props.session.title, () => {
        const [store] = titleSync.child(props.session.directory, { bootstrap: false })
        return firstUserMessageText(store.message[props.session.id], store.part)
      }) ?? props.session.title,
    ),
  )
  const shimmering = createMemo(() => props.shimmer())
  const language = useLanguage()
  const channelID = createMemo(() => props.session.channel?.advisor ?? "opencode")
  const channelLabel = createMemo(() =>
    channelID() === "opencode" ? language.t("prompt.channel.native") : (CHANNEL_LABELS[channelID()] ?? channelID()),
  )
  let titleEl: HTMLSpanElement | undefined

  const applyTitleShimmerStyle = (el: HTMLSpanElement | undefined, active: boolean, selected: boolean) => {
    if (!el) return
    ensureSessionTitleShimmerKeyframes()
    if (!active) {
      el.style.color = selected ? "var(--sidebar-session-accent)" : ""
      el.style.removeProperty("animation")
      el.style.removeProperty("will-change")
      return
    }
    el.style.color = selected ? "var(--sidebar-session-accent)" : "var(--text-strong)"
    el.style.setProperty("will-change", "opacity")
    el.style.animation = "session-title-text-shimmer 2.4s ease-in-out infinite"
  }

  createEffect(() => {
    applyTitleShimmerStyle(titleEl, shimmering(), !!props.active)
  })

  return (
    <A
      href={`/${base64Encode(props.session.directory)}/session/${props.session.id}`}
      draggable={props.editingTitle() ? "false" : undefined}
      class={`flex items-center gap-1 min-w-0 w-full text-left focus:outline-none ${props.dense ? "py-0.5" : "py-1"}`}
      onPointerDown={(event) => {
        if (isPlainPrimaryPointer(event)) {
          startSessionProfile(props.session.id, "pointerdown")
          props.select()
        }
        props.warmPress()
      }}
      onFocus={props.warmFocus}
      onClick={(event) => {
        if (isPlainPrimaryMouse(event)) {
          ensureSessionProfile(props.session.id, "click")
          props.select()
        }
        if (props.sidebarOpened()) return
      }}
    >
      <div class="flex items-center gap-1 w-full">
        <Show when={props.isWorking() || props.hasPermissions() || props.hasError() || props.unseenCount() > 0}>
          <div
            class="shrink-0 size-6 flex items-center justify-center"
            style={{
              color: props.active ? "var(--sidebar-session-accent)" : (props.tint() ?? "var(--icon-interactive-base)"),
            }}
          >
            <Switch>
              <Match when={props.isWorking()}>
                <Spinner class="size-[15px]" />
              </Match>
              <Match when={props.hasPermissions()}>
                <div class="size-1.5 rounded-full bg-icon-warning-base" />
              </Match>
              <Match when={props.hasError()}>
                <div class="size-1.5 rounded-full bg-icon-critical-base" />
              </Match>
              <Match when={props.unseenCount() > 0}>
                <div class="size-1.5 rounded-full bg-text-interactive-base" />
              </Match>
            </Switch>
          </div>
        </Show>
        <Show when={props.isFork}>
          <Icon
            name="fork"
            size="small"
            class="size-3.5 shrink-0 text-icon-weak"
            style={props.active ? { color: "var(--sidebar-session-accent)" } : undefined}
          />
        </Show>
        <span
          data-slot="session-channel"
          title={channelLabel()}
          class="shrink-0 flex items-center text-icon-weak"
          style={props.active ? { color: "var(--sidebar-session-accent)" } : undefined}
        >
          <ChannelIcon id={channelID()} class="size-4" />
        </span>
        <Show when={scheduled()}>
          <Icon
            name="clock"
            size="small"
            class="shrink-0 text-icon-weak"
            style={props.active ? { color: "var(--sidebar-session-accent)" } : undefined}
          />
        </Show>
        <Show
          when={props.editingTitle()}
          fallback={
            <span
              ref={(el) => {
                titleEl = el
                applyTitleShimmerStyle(el, shimmering(), !!props.active)
              }}
              data-slot="session-title"
              data-shimmer={shimmering() ? "true" : "false"}
              classList={{
                "text-14-medium grow-1 min-w-0 overflow-hidden text-ellipsis truncate": !!props.isFork,
                "text-16-medium grow-1 min-w-0 overflow-hidden text-ellipsis truncate": !props.isFork,
                "transition-colors": !props.reduced && !shimmering(),
                "text-text-base": !props.active && !shimmering(),
              }}
            >
              {displayTitle()}
            </span>
          }
        >
          <props.InlineEditor
            id={`session:${props.session.id}`}
            value={displayTitle}
            onSave={props.renameSession}
            class="text-16-medium grow-1 min-w-0 w-full bg-transparent outline-none border-none p-0"
            displayClass="text-16-medium grow-1 min-w-0 overflow-hidden text-ellipsis truncate"
            editing
            stopPropagation
            openOnDblClick={false}
          />
        </Show>
      </div>
    </A>
  )
}

export const SessionItem = (props: SessionItemProps): JSX.Element => {
  const params = useParams()
  const layout = useLayout()
  const language = useLanguage()
  const command = useCommand()
  const notification = useNotification()
  const permission = usePermission()
  const globalSDK = useGlobalSDK()
  const globalSync = useGlobalSync()
  const [menu, setMenu] = createStore({
    pendingRename: false,
    copied: false,
    favoritePending: false,
  })
  const reference = useNewSessionWithReference()
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  // Keep module shimmer signal subscribed at SessionItem level so remounts still animate.
  const titleShimmer = createMemo(() => isTitleShimmering(props.session.id))
  const editingTitle = createMemo(() => props.editorOpen(`session:${props.session.id}`))
  const unseenCount = createMemo(() => notification.session.unseenCount(props.session.id))
  const hasError = createMemo(() => notification.session.unseenHasError(props.session.id))
  const [sessionStore] = globalSync.child(props.session.directory, { bootstrap: false })
  const countKey = createMemo(() => userMessageCountKey(props.session.directory, props.session.id))
  const indexedUserMessageCount = createMemo(() => userMessageCountByKey()[countKey()])
  const loadedUserMessageCount = createMemo(
    () => sessionStore.message[props.session.id]?.filter((message) => message.role === "user").length ?? 0,
  )
  const messageCount = createMemo(() => {
    const indexed = indexedUserMessageCount()
    const loaded = loadedUserMessageCount()
    if (indexed === undefined && loaded === 0) return undefined
    return Math.max(indexed ?? 0, loaded)
  })
  const messageCountLabel = createMemo(() => {
    const count = messageCount()
    if (count === undefined) return ""
    return language.t(count === 1 ? "sidebar.session.messageCount.one" : "sidebar.session.messageCount.other", {
      count,
    })
  })
  createEffect(() => {
    const directory = props.session.directory
    const sessionID = props.session.id
    const key = userMessageCountKey(directory, sessionID)
    if (userMessageCountByKey()[key] !== undefined || userMessageCountInflight.has(key)) return

    const listed = (props.session as SessionListItem).userMessageCount
    if (listed !== undefined) {
      setUserMessageCountByKey((current) => ({ ...current, [key]: listed }))
      return
    }

    console.debug(`[sidebar-session] user-message-count load-start directory=${directory} sid=${sessionID}`)
    userMessageCountInflight.add(key)
    const overview = globalSync.session.overview.current(directory, sessionID)
    const request = overview
      ? overview.then((data) => ({ data: data.userMessageIndex }))
      : globalSDK.client.session.userMessageIndex({ sessionID, directory })
    void request
      .then((response) => {
        const count = (response.data ?? []).length
        setUserMessageCountByKey((current) => ({ ...current, [key]: count }))
        console.debug(
          `[sidebar-session] user-message-count load-end directory=${directory} sid=${sessionID} count=${count}`,
        )
      })
      .catch((error: unknown) => {
        console.debug(
          `[sidebar-session] user-message-count load-error directory=${directory} sid=${sessionID} error=${error instanceof Error ? error.message : String(error)}`,
        )
      })
      .finally(() => userMessageCountInflight.delete(key))
  })
  const hasPermissions = createMemo(() => {
    return !!sessionPermissionRequest(sessionStore.session, sessionStore.permission, props.session.id, (item) => {
      return !permission.autoResponds(item, props.session.directory)
    })
  })
  const activeSessionIDs = createMemo(() =>
    workingSessionTreeIDs({
      sessionID: props.session.id,
      sessions: sessionStore.session,
      statuses: sessionStore.session_status,
      messages: sessionStore.message,
    }),
  )
  const isWorking = createMemo(() => {
    if (hasPermissions()) return false
    return activeSessionIDs().length > 0
  })
  let loggedActivity = ""
  createEffect(() => {
    const ids = activeSessionIDs()
    const next = ids.join(",")
    if (next === loggedActivity) return
    loggedActivity = next
    console.debug(
      `[sidebar-session] activity id=${props.session.id} active=${ids.length > 0 ? "true" : "false"} sessions=${next || "none"}`,
    )
  })
  let loggedNotification = ""
  createEffect(() => {
    const unseen = notification.session.unseen(props.session.id)
    const next = unseen
      .map((item) => `${item.type}:${item.directory ?? "none"}:viewed=${item.viewed ? 1 : 0}`)
      .join("|")
    if (next === loggedNotification) return
    loggedNotification = next
    console.debug(
      `[sidebar-session] notifications id=${props.session.id} directory=${props.session.directory} unseen=${unseen.length} entries=${next || "none"}`,
    )
  })
  const isActive = createMemo(() => props.session.id === params.id)
  const isSelected = createMemo(() => {
    if (isActive()) return true
    const pending = props.pendingSelection()
    if (!pending) return false
    return pending.id === props.session.id && workspaceKey(pending.directory) === workspaceKey(props.session.directory)
  })
  const detail = createMemo(() => {
    if (!props.root) return
    return workspaceKey(props.session.directory) !== workspaceKey(props.root)
  })

  const tint = createMemo(() => {
    return messageAgentColor(sessionStore.message[props.session.id], sessionStore.agent)
  })

  const hoverAllowed = createMemo(() => !props.mobile && props.sidebarExpanded())
  const hoverCardEnabled = createMemo(() => !props.mobile && !props.reduced && props.sidebarExpanded())
  const tooltip = createMemo(() => !props.reduced && props.mobile)
  const projectName = createMemo(() => {
    const owner = projectOwner(props.session.directory, layout.projects.list())
    return owner?.project.name || getFilename(owner?.project.worktree ?? props.session.directory) || props.session.directory
  })

  const hoverOpenDelay = 200
  const hoverCloseDelay = 150
  const [hoverCard, setHoverCard] = createStore({ open: false })
  let hoverOpenTimer: ReturnType<typeof setTimeout> | undefined
  let hoverCloseTimer: ReturnType<typeof setTimeout> | undefined
  let contextMenuOpen = false

  const cancelHoverOpen = () => {
    if (hoverOpenTimer === undefined) return
    clearTimeout(hoverOpenTimer)
    hoverOpenTimer = undefined
  }
  const cancelHoverClose = () => {
    if (hoverCloseTimer === undefined) return
    clearTimeout(hoverCloseTimer)
    hoverCloseTimer = undefined
  }
  const closeHoverNow = () => {
    cancelHoverOpen()
    cancelHoverClose()
    if (activeSidebarSessionHoverClose === closeHoverNow) {
      activeSidebarSessionHoverClose = undefined
    }
    if (!hoverCard.open) return
    console.debug(`[sidebar-session] hover card close id=${props.session.id}`)
    setHoverCard("open", false)
  }
  const openHoverNow = () => {
    if (!hoverCardEnabled() || contextMenuOpen || editingTitle() || archiveConfirm.open) return
    cancelHoverOpen()
    cancelHoverClose()
    if (activeSidebarSessionHoverClose && activeSidebarSessionHoverClose !== closeHoverNow) {
      activeSidebarSessionHoverClose()
    }
    activeSidebarSessionHoverClose = closeHoverNow
    if (hoverCard.open) return
    console.debug(`[sidebar-session] hover card open id=${props.session.id} dir=${props.session.directory}`)
    setHoverCard("open", true)
  }
  const scheduleHoverOpen = () => {
    if (!hoverCardEnabled() || contextMenuOpen || editingTitle() || archiveConfirm.open) return
    if (hoverCard.open) {
      cancelHoverClose()
      return
    }
    cancelHoverOpen()
    hoverOpenTimer = setTimeout(() => {
      hoverOpenTimer = undefined
      openHoverNow()
    }, hoverOpenDelay)
  }
  const scheduleHoverClose = () => {
    cancelHoverOpen()
    cancelHoverClose()
    if (!hoverCard.open) return
    hoverCloseTimer = setTimeout(() => {
      hoverCloseTimer = undefined
      closeHoverNow()
    }, hoverCloseDelay)
  }

  createEffect(() => {
    if (!hoverCardEnabled() || editingTitle()) {
      closeHoverNow()
    }
  })
  const jumpIndex = createMemo(() => {
    const nav = props.navList?.()
    const list = nav?.some((item) => item.id === props.session.id && item.directory === props.session.directory)
      ? nav
      : props.list
    const index = list.findIndex((item) => item.id === props.session.id && item.directory === props.session.directory)
    if (index < 0 || index > 4) return
    return index + 1
  })
  const jumpKeybind = createMemo(() => {
    const index = jumpIndex()
    if (!index) return
    return command.keybind(`session.jump.${index}`)
  })
  const isFavorited = createMemo(
    () => typeof props.session.time.favorited === "number" && props.session.time.favorited > 0,
  )
  const favoriteLabel = createMemo(() => language.t(isFavorited() ? "home.favorite.remove" : "home.favorite.add"))
  const toggleFavorite = () => {
    if (menu.favoritePending) {
      console.debug(`[sidebar-session] favorite skipped id=${props.session.id} reason=pending`)
      return
    }

    const previous = props.session.time.favorited
    const next = isFavorited() ? null : Date.now()
    const [, setSessionStore] = globalSync.child(props.session.directory, { bootstrap: false })
    const updateLocal = (favorited: number | undefined) => {
      setSessionStore("session", (list) =>
        list.map((item) => (item.id === props.session.id ? { ...item, time: { ...item.time, favorited } } : item)),
      )
    }

    console.debug(
      `[sidebar-session] favorite start id=${props.session.id} dir=${props.session.directory} from=${String(previous ?? null)} to=${String(next)}`,
    )
    setMenu("favoritePending", true)
    updateLocal(next ?? undefined)
    void globalSDK.client.session
      .update(
        {
          sessionID: props.session.id,
          directory: props.session.directory,
          time: { favorited: next },
        },
        { throwOnError: true },
      )
      .then(
        () => {
          console.debug(
            `[sidebar-session] favorite success id=${props.session.id} dir=${props.session.directory} value=${String(next)}`,
          )
        },
        (error: unknown) => {
          updateLocal(previous)
          const message = error instanceof Error ? error.message : String(error)
          console.error(
            `[sidebar-session] favorite failed id=${props.session.id} dir=${props.session.directory} value=${String(next)} error=${message}`,
            error,
          )
          showToast({ variant: "error", title: language.t("common.requestFailed"), description: message })
        },
      )
      .finally(() => {
        setMenu("favoritePending", false)
        console.debug(`[sidebar-session] favorite settled id=${props.session.id}`)
      })
  }
  const copy = () => {
    const text = `Session ID: ${props.session.id}\nProject path: ${props.session.directory}`
    const clip = typeof navigator === "undefined" ? undefined : navigator.clipboard
    console.debug(`[sidebar-session] copy info id=${props.session.id} dir=${props.session.directory}`)
    if (!clip?.writeText) {
      console.debug(`[sidebar-session] clipboard unavailable id=${props.session.id}`)
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: "Clipboard unavailable",
      })
      return
    }
    void clip.writeText(text).then(
      () => {
        console.debug(`[sidebar-session] copied info id=${props.session.id} dir=${props.session.directory}`)
        setMenu("copied", true)
        if (copiedTimer) clearTimeout(copiedTimer)
        copiedTimer = setTimeout(() => setMenu("copied", false), 1_200)
      },
      (err: unknown) => {
        console.debug(
          `[sidebar-session] copy failed id=${props.session.id} err=${err instanceof Error ? err.message : String(err)}`,
        )
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: err instanceof Error ? err.message : String(err),
        })
      },
    )
  }

  const generateTitle = () => {
    pulseTitleShimmer(props.session.id, 60_000)
    const [, setSessionStore] = globalSync.child(props.session.directory, { bootstrap: false })
    void globalSDK.client.session
      .generateTitle(
        {
          sessionID: props.session.id,
          directory: props.session.directory,
        },
        { throwOnError: true },
      )
      .then(
        (result) => {
          const data =
            result && typeof result === "object" && "data" in result
              ? (result as { data?: Session }).data
              : (result as Session | undefined)
          if (data?.title) {
            setSessionStore("session", (list) =>
              list.map((item) => (item.id === props.session.id ? { ...item, title: data.title } : item)),
            )
          }
          pulseTitleShimmer(props.session.id, 3600)
          showToast({
            variant: "success",
            icon: "circle-check",
            title: language.t("toast.session.generateTitle.success.title"),
            description: data?.title,
          })
        },
        (err: unknown) => {
          clearTitleShimmer(props.session.id)
          const message =
            err instanceof Error
              ? err.message
              : typeof err === "object" && err && "message" in err
                ? String((err as { message: unknown }).message)
                : String(err)
          showToast({
            variant: "error",
            title: language.t("toast.session.generateTitle.failed.title"),
            description: message,
          })
        },
      )
  }

  const renameSession = (next: string) => {
    const trimmed = next.trim()
    if (!trimmed) return
    const current = stripScheduledSessionTitle(props.session.title)
    if (trimmed === current) return
    const [, setSessionStore] = globalSync.child(props.session.directory, { bootstrap: false })
    console.debug(`[sidebar-session] rename start id=${props.session.id} dir=${props.session.directory}`)
    void globalSDK.client.session
      .update(
        {
          sessionID: props.session.id,
          directory: props.session.directory,
          title: trimmed,
        },
        { throwOnError: true },
      )
      .then(
        () => {
          setSessionStore("session", (list) =>
            list.map((item) => (item.id === props.session.id ? { ...item, title: trimmed } : item)),
          )
          console.debug(`[sidebar-session] renamed id=${props.session.id}`)
          showToast({
            variant: "success",
            icon: "circle-check",
            title: language.t("common.rename"),
            description: trimmed,
          })
        },
        (err: unknown) => {
          const message =
            err instanceof Error
              ? err.message
              : typeof err === "object" && err && "message" in err
                ? String((err as { message: unknown }).message)
                : String(err)
          console.debug(`[sidebar-session] rename failed id=${props.session.id} err=${message}`)
          showToast({
            variant: "error",
            title: language.t("common.requestFailed"),
            description: message,
          })
        },
      )
  }

  const warm = (priority: "high" | "low") => {
    const nav = props.navList?.()
    const list = nav?.some((item) => item.id === props.session.id && item.directory === props.session.directory)
      ? nav
      : props.list

    props.prefetchSession(props.session, priority)

    const idx = list.findIndex((item) => item.id === props.session.id && item.directory === props.session.directory)
    if (idx === -1) return

    const next = list[idx + 1]
    if (next) props.prefetchSession(next, priority)
    const prev = list[idx - 1]
    if (prev) props.prefetchSession(prev, priority)
  }

  const hoverPrefetch = {
    current: undefined as ReturnType<typeof setTimeout> | undefined,
  }
  const cancelHoverPrefetch = () => {
    if (hoverPrefetch.current === undefined) return
    clearTimeout(hoverPrefetch.current)
    hoverPrefetch.current = undefined
  }
  const scheduleHoverPrefetch = () => {
    warm("high")
    if (hoverPrefetch.current !== undefined) return
    hoverPrefetch.current = setTimeout(() => {
      hoverPrefetch.current = undefined
      warm("low")
    }, 80)
  }

  const archiveTargets = createMemo(() => (props.isFork ? [] : (props.forkSessions ?? [])))
  const needsArchiveConfirm = createMemo(() => archiveTargets().length > 0)
  const [archiveConfirm, setArchiveConfirm] = createStore({
    open: false,
    closing: false,
    pending: false,
  })
  let archiveButtonEl: HTMLSpanElement | undefined
  let rowEl: HTMLElement | undefined
  let archiveCloseTimer: ReturnType<typeof setTimeout> | undefined

  const closeArchiveConfirmImmediate = () => {
    if (archiveCloseTimer) {
      clearTimeout(archiveCloseTimer)
      archiveCloseTimer = undefined
    }
    if (activeSidebarArchiveConfirmClose === closeArchiveConfirmImmediate) {
      activeSidebarArchiveConfirmClose = undefined
    }
    if (!archiveConfirm.open && !archiveConfirm.closing) return
    console.debug(`[sidebar-archive-capsule] close immediate session=${props.session.id}`)
    setArchiveConfirm({ open: false, closing: false })
  }

  const closeArchiveConfirm = () => {
    if (!archiveConfirm.open || archiveConfirm.closing) return
    if (activeSidebarArchiveConfirmClose === closeArchiveConfirmImmediate) {
      activeSidebarArchiveConfirmClose = undefined
    }
    console.debug(`[sidebar-archive-capsule] close start session=${props.session.id}`)
    setArchiveConfirm("closing", true)
    if (archiveCloseTimer) clearTimeout(archiveCloseTimer)
    archiveCloseTimer = setTimeout(() => {
      archiveCloseTimer = undefined
      setArchiveConfirm({ open: false, closing: false })
    }, 160)
  }

  const openArchiveConfirm = () => {
    closeHoverNow()
    if (activeSidebarArchiveConfirmClose && activeSidebarArchiveConfirmClose !== closeArchiveConfirmImmediate) {
      activeSidebarArchiveConfirmClose()
    }
    activeSidebarArchiveConfirmClose = closeArchiveConfirmImmediate
    if (archiveCloseTimer) {
      clearTimeout(archiveCloseTimer)
      archiveCloseTimer = undefined
    }
    console.debug(
      `[sidebar-archive-capsule] open session=${props.session.id} forks=${archiveTargets().length}`,
    )
    setArchiveConfirm({ open: true, closing: false })
  }

  const requestArchive = () => {
    if (!needsArchiveConfirm()) {
      void props.archiveSession(props.session)
      return
    }
    if (archiveConfirm.open && !archiveConfirm.closing) {
      closeArchiveConfirm()
      return
    }
    openArchiveConfirm()
  }

  const confirmArchive = () => {
    if (archiveConfirm.pending) return
    const forks = archiveTargets()
    console.info(
      `[sidebar-archive-capsule] confirm session=${props.session.id} forks=${forks.length}`,
    )
    setArchiveConfirm("pending", true)
    void props.archiveSession(props.session, forks).finally(() => {
      setArchiveConfirm("pending", false)
      closeArchiveConfirmImmediate()
    })
  }

  const archiveAnchor = () => {
    if (archiveButtonEl) {
      const rect = archiveButtonEl.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) return archiveButtonEl
    }
    return rowEl
  }

  onCleanup(() => {
    cancelHoverPrefetch()
    closeHoverNow()
    closeArchiveConfirmImmediate()
    if (copiedTimer) clearTimeout(copiedTimer)
  })
  const item = (
    <SessionRow
      session={props.session}
      mobile={props.mobile}
      dense={props.dense}
      isFork={props.isFork}
      active={isSelected()}
      tint={tint}
      isWorking={isWorking}
      hasPermissions={hasPermissions}
      hasError={hasError}
      unseenCount={unseenCount}
      sidebarOpened={layout.sidebar.opened}
      select={() => {
        closeHoverNow()
        props.selectSession(props.session)
      }}
      warmHover={() => undefined}
      warmPress={() => warm("high")}
      warmFocus={() => warm("high")}
      cancelHoverPrefetch={cancelHoverPrefetch}
      detail={detail}
      reduced={props.reduced}
      shimmer={titleShimmer}
      editingTitle={editingTitle}
      InlineEditor={props.InlineEditor}
      renameSession={renameSession}
    />
  )

  const hasForks = createMemo(() => (props.forkCount ?? 0) > 0)
  const forkToggleLabel = createMemo(() =>
    language.t(props.forksExpanded ? "sidebar.session.forks.collapse" : "sidebar.session.forks.expand", {
      count: props.forkCount ?? 0,
    }),
  )

  return (
    <ContextMenu
      modal
      onOpenChange={(open) => {
        contextMenuOpen = open
        if (open) closeHoverNow()
      }}
    >
      <Popover
        open={hoverCard.open}
        onOpenChange={(open) => {
          if (!open) closeHoverNow()
        }}
        placement="right-start"
        gutter={20}
        class="session-tab-children-popover"
        triggerProps={{ role: "presentation", tabIndex: -1, class: "w-full min-w-0" }}
        trigger={
          <ContextMenu.Trigger
            as="div"
            ref={(el: HTMLElement) => {
              rowEl = el
            }}
            data-session-id={props.session.id}
            data-component="sidebar-session"
            data-active={isSelected() ? "true" : "false"}
            data-fork={props.isFork ? "true" : undefined}
            data-fork-count={hasForks() ? String(props.forkCount) : undefined}
            data-forks-expanded={hasForks() ? (props.forksExpanded ? "true" : "false") : undefined}
            onMouseEnter={scheduleHoverOpen}
            onMouseLeave={scheduleHoverClose}
            classList={{
              "group/session relative flex items-center w-full min-w-0 rounded-[22px] cursor-default border border-transparent": true,
              "pl-4 pr-3": !hasForks() && !props.isFork,
              "pl-1.5 pr-3": hasForks() && !props.isFork,
              "pl-2.5 pr-2.5": !!props.isFork,
              "transition-[background-color,border-color,box-shadow]": !props.reduced,
            }}
          >
        <Show when={hasForks()}>
          <Tooltip value={forkToggleLabel()} placement="top">
            <button
              type="button"
              data-action="session-forks-toggle"
              data-session-id={props.session.id}
              aria-expanded={props.forksExpanded ? "true" : "false"}
              aria-label={forkToggleLabel()}
              class="mr-1 flex size-5 shrink-0 items-center justify-center rounded-md text-icon-weak transition-colors hover:bg-surface-base-hover hover:text-icon-base cursor-pointer"
              onPointerDown={(event) => {
                event.stopPropagation()
              }}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                props.onToggleForks?.()
              }}
            >
              <Icon name={props.forksExpanded ? "chevron-down" : "chevron-right"} size="small" />
            </button>
          </Tooltip>
        </Show>
        <div class="min-w-0 grow">
          <Show
            when={!tooltip()}
            fallback={
              <Tooltip
                placement={props.mobile ? "bottom" : "right"}
                value={stripScheduledSessionTitle(props.session.title)}
                gutter={10}
              >
                {item}
              </Tooltip>
            }
          >
            {item}
          </Show>
        </div>
        <Show when={hasForks() && !props.reduced}>
          <Tooltip value={forkToggleLabel()} placement="top">
            <button
              type="button"
              data-action="session-forks-badge"
              data-session-id={props.session.id}
              aria-expanded={props.forksExpanded ? "true" : "false"}
              aria-label={forkToggleLabel()}
              class="ml-1 inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full border border-border-weak-base/70 bg-surface-base/60 px-1.5 text-[11px] font-medium tabular-nums text-text-weak transition-colors hover:border-border-base hover:bg-surface-base-hover hover:text-text-strong cursor-pointer"
              onPointerDown={(event) => {
                event.stopPropagation()
              }}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                props.onToggleForks?.()
              }}
            >
              <Icon name="fork" size="small" class="size-3 shrink-0" />
              <span>{props.forkCount}</span>
            </button>
          </Tooltip>
        </Show>

        <Show when={!props.reduced}>
          <div data-slot="session-trailing" class="relative ml-2 h-6 w-28 shrink-0">
            <div
              data-slot="session-meta"
              class="absolute inset-0 flex items-center justify-end gap-2 transition-opacity duration-150"
              classList={{
                "opacity-0": !!props.mobile || archiveConfirm.open,
                "opacity-100 group-hover/session:opacity-0": !props.mobile && !archiveConfirm.open,
              }}
            >
              <Show when={messageCount() !== undefined}>
                <span class="pointer-events-none whitespace-nowrap text-12-regular text-text-weak tabular-nums">
                  {messageCountLabel()}
                </span>
              </Show>
              <Show when={!props.mobile && !props.isFork && jumpKeybind()}>
                {(keybind) => (
                  <Keybind class="pointer-events-none h-5 shrink-0 rounded-md border border-border-base/60 bg-surface-base/70 px-1.5 text-[11px] text-text-weak shadow-none">
                    {keybind()}
                  </Keybind>
                )}
              </Show>
            </div>

            <div
              data-slot="session-actions"
              class="absolute inset-0 flex items-center justify-end gap-1 bg-transparent transition-opacity duration-150"
              classList={{
                "opacity-100 pointer-events-auto": !!props.mobile || archiveConfirm.open,
                "opacity-0 pointer-events-none group-hover/session:opacity-100 group-hover/session:pointer-events-auto":
                  !props.mobile && !archiveConfirm.open,
              }}
            >
              <Tooltip value={favoriteLabel()} placement="top">
                <IconButton
                  data-action="session-favorite"
                  data-session={base64Encode(props.session.id)}
                  icon={isFavorited() ? "star-active" : "star"}
                  variant="ghost"
                  class="size-6 shrink-0 rounded-md"
                  classList={{ "text-icon-warning-base": isFavorited() }}
                  aria-label={favoriteLabel()}
                  aria-pressed={isFavorited()}
                  disabled={menu.favoritePending}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    toggleFavorite()
                  }}
                />
              </Tooltip>
              <Tooltip value={language.t("session.generateTitle")} placement="top">
                <IconButton
                  icon="refresh"
                  variant="ghost"
                  class="size-6 shrink-0 rounded-md"
                  aria-label={language.t("session.generateTitle")}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    generateTitle()
                  }}
                />
              </Tooltip>
              <Tooltip value={language.t("session.copyInfo")} placement="top">
                <IconButton
                  icon={menu.copied ? "check" : "copy"}
                  variant="ghost"
                  class="size-6 shrink-0 rounded-md"
                  aria-label={language.t("session.copyInfo")}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    copy()
                  }}
                />
              </Tooltip>
              <Tooltip value={language.t("common.archive")} placement="top">
                <span ref={archiveButtonEl} class="inline-flex">
                  <IconButton
                    data-action="session-archive"
                    data-session-id={props.session.id}
                    icon="archive"
                    variant="ghost"
                    class="size-6 shrink-0 rounded-md"
                    classList={{ "bg-surface-base-hover text-icon-strong-base": archiveConfirm.open }}
                    aria-label={language.t("common.archive")}
                    aria-expanded={needsArchiveConfirm() ? (archiveConfirm.open ? "true" : "false") : undefined}
                    onClick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      requestArchive()
                    }}
                  />
                </span>
              </Tooltip>
            </div>
          </div>
        </Show>
        <Show when={detail()}>
          <div class="flex size-6 shrink-0 items-center justify-center">
            <Icon name="branch" size="normal" class="text-icon-success-base" />
          </div>
        </Show>
          </ContextMenu.Trigger>
        }
      >
        <div
          data-component="sidebar-session-hover-card"
          data-session-id={props.session.id}
          class="flex w-full flex-col gap-2 outline-none"
          onMouseEnter={cancelHoverClose}
          onMouseLeave={scheduleHoverClose}
        >
          <SessionInfoCard
            sessionID={props.session.id}
            directory={props.session.directory}
            title={props.session.title}
            summary={props.session.summary}
            projectName={projectName()}
          />
        </div>
      </Popover>
      <ContextMenu.Portal>
        <ContextMenu.Content
          onCloseAutoFocus={(event) => {
            if (!menu.pendingRename) return
            event.preventDefault()
            setMenu("pendingRename", false)
            props.openEditor(`session:${props.session.id}`, stripScheduledSessionTitle(props.session.title))
          }}
        >
          <ContextMenu.Item
            data-action="session-reference-new"
            data-session={base64Encode(props.session.id)}
            disabled={reference.pending()}
            onSelect={() => void reference.create(props.session)}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="quote-open" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("session.referenceNew")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Item
            data-action="session-copy-reference"
            data-session={base64Encode(props.session.id)}
            disabled={reference.pending()}
            onSelect={() => void reference.copy(props.session)}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="copy" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("session.copyReference")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Item
            data-action="session-copy-info"
            data-session={base64Encode(props.session.id)}
            onSelect={copy}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name={menu.copied ? "check" : "copy"} size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("session.copyInfo")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <SessionShareMenuItem
            directory={props.session.directory}
            sessionID={props.session.id}
            title={props.session.title}
          />
          <ContextMenu.Item
            data-action="session-generate-title"
            data-session={base64Encode(props.session.id)}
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
            data-action="session-rename"
            data-session={base64Encode(props.session.id)}
            onSelect={() => setMenu("pendingRename", true)}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="edit" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("common.rename")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
          <ContextMenu.Separator />
          <Show when={!props.session.external && !props.session.channel}>
            <ContextMenu.Item
              data-action="session-transfer"
              onSelect={() => {
                const session = props.session
                // Wait out the context menu's exit animation so focus returns before the dialog opens.
                setTimeout(() => props.transferSession(session), 180)
              }}
            >
              <ContextMenu.Icon>
                <Icon name="folder" size="small" />
              </ContextMenu.Icon>
              <ContextMenu.ItemLabel>{language.t("session.transfer.title")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
          </Show>
          <ContextMenu.Item
            data-action="session-archive"
            data-session={base64Encode(props.session.id)}
            onSelect={() => {
              if (needsArchiveConfirm()) {
                setTimeout(() => openArchiveConfirm(), 180)
                return
              }
              void props.archiveSession(props.session)
            }}
          >
            <ContextMenu.Icon>
              <span class="flex shrink-0 text-icon-base">
                <Icon name="archive" size="small" />
              </span>
            </ContextMenu.Icon>
            <ContextMenu.ItemLabel>{language.t("common.archive")}</ContextMenu.ItemLabel>
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
      <Show when={archiveConfirm.open}>
        <SessionArchiveCapsule
          sessionID={props.session.id}
          forkCount={archiveTargets().length}
          closing={archiveConfirm.closing}
          pending={archiveConfirm.pending}
          anchor={archiveAnchor}
          onConfirm={confirmArchive}
          onCancel={closeArchiveConfirm}
        />
      </Show>
    </ContextMenu>
  )
}

export const NewSessionItem = (props: {
  slug: string
  mobile?: boolean
  dense?: boolean
  reduced?: boolean
  sidebarExpanded: Accessor<boolean>
}): JSX.Element => {
  const layout = useLayout()
  const sessionTabs = useSessionTabs()
  const navigate = useNavigate()
  const language = useLanguage()
  const label = language.t("command.session.new")
  const tooltip = () => props.mobile
  const item = (
    <A
      href={`/${props.slug}`}
      end
      class={`flex items-center gap-1 min-w-0 w-full text-left focus:outline-none ${props.dense ? "py-0.5" : "py-1"}`}
      onClick={(event) => {
        event.preventDefault()
        const directory = decode64(props.slug)
        if (directory) {
          const draft = sessionTabs.createDraft(directory, "button")
          navigate(sessionTabsTargetHref({ type: "draft", ...draft }))
        }
        layout.sidebar.close()
      }}
    >
      <div class="flex items-center gap-1 w-full">
        <div class="shrink-0 size-6 flex items-center justify-center">
          <Icon
            name="plus"
            size="small"
            classList={{ "text-icon-weak": true, "group-hover/session:text-icon-base": !props.reduced }}
          />
        </div>
        <span
          classList={{
            "text-14-regular text-text-weak grow-1 min-w-0 overflow-hidden text-ellipsis truncate": true,
            "group-hover/session:text-text-strong transition-colors": !props.reduced,
          }}
        >
          {label}
        </span>
      </div>
    </A>
  )

  return (
    <div
      classList={{
        "group/session relative w-full min-w-0 rounded-lg cursor-default pl-2 pr-3": true,
        "transition-colors hover:bg-surface-raised-base-hover [&:has(:focus-visible)]:bg-surface-raised-base-hover":
          !props.reduced,
      }}
    >
      <Show
        when={!tooltip()}
        fallback={
          <Tooltip placement={props.mobile ? "bottom" : "right"} value={label} gutter={10} class="min-w-0 w-full">
            {item}
          </Tooltip>
        }
      >
        {item}
      </Show>
    </div>
  )
}

export const SessionGroupHeader = (props: { label: string }): JSX.Element => (
  <div data-slot="sidebar-session-group" class="px-4 pt-3 pb-1 first:pt-1 flex justify-end">
    <span class="text-[11px] font-medium uppercase tracking-wider text-text-weak">{props.label}</span>
  </div>
)

export const SessionSearchBar = (props: {
  value: Accessor<string>
  onInput: (value: string) => void
  placeholder: string
  reduced?: boolean
}): JSX.Element => (
  <div data-slot="sidebar-session-search" class="px-3 py-2">
    <div
      classList={{
        "flex items-center gap-2 px-2.5 h-8 rounded-lg border border-transparent": true,
        "transition-colors focus-within:bg-surface-base focus-within:border-border-weak-base": !props.reduced,
      }}
    >
      <Icon name="magnifying-glass" size="small" class="text-icon-weak shrink-0" />
      <input
        type="text"
        value={props.value()}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        placeholder={props.placeholder}
        class="flex-1 bg-transparent outline-none text-text-base placeholder:text-text-weak"
        style={{ "font-size": "13px" }}
      />
      <Show when={props.value()}>
        <IconButton icon="close-small" variant="ghost" class="size-5 rounded" onClick={() => props.onInput("")} />
      </Show>
    </div>
  </div>
)
