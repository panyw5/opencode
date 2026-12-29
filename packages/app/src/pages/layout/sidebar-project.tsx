import { createEffect, createMemo, createSignal, onCleanup, Show, type Accessor, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useNavigate } from "@solidjs/router"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { ContextMenu } from "@opencode-ai/ui/context-menu"
import { Icon } from "@opencode-ai/ui/icon"
import { showToast } from "@opencode-ai/ui/toast"
import { createSortable } from "@thisbeyond/solid-dnd"
import { useGlobalSync } from "@/context/global-sync"
import { useLayout, type LocalProject } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { useNotification } from "@/context/notification"
import { usePlatform } from "@/context/platform"
import { sessionTabsTargetHref, useSessionTabs } from "@/context/session-tabs"
import { displaySessionTitle, firstUserMessageText } from "@/utils/session-display-title"
import { ProjectIcon } from "./sidebar-items"
import { displayName, stripScheduledSessionTitle } from "./helpers"
import {
  computeProjectCuePosition,
  projectColorKey,
  projectSelected,
  type SessionSwitchEvent,
} from "./sidebar-project-helpers"
import { RailTooltip } from "./rail-tooltip"
import { railProjectId } from "./rail-servers"

const SESSION_CUE_HOLD_MS = 1_650
const SESSION_CUE_EXIT_MS = 220
const SESSION_PULSE_MS = 560

// Stable 1..6 hash from project path; consumed by Arc theme via [data-rail-hue].
// Inert on other themes (no selector reads the attribute).
function railHue(input: string): number {
  let h = 0
  for (let i = 0; i < input.length; i++) h = (h * 31 + input.charCodeAt(i)) | 0
  return (Math.abs(h) % 6) + 1
}

export type ProjectSidebarContext = {
  sessionCurrent: Accessor<string | undefined>
  sessionSwitch?: Accessor<SessionSwitchEvent | undefined>
  sidebarExpanded: Accessor<string | undefined>
  sidebarReduced: Accessor<boolean>
  consumeProjectClick: () => boolean
  selectSidebarProject: (directory: string) => void
  /** Switch to another server, then open the project there */
  openProjectOnServer: (serverKey: string, directory: string) => void
  /** Remove a project from an inactive server's list */
  closeProjectOnServer: (serverKey: string, directory: string) => void
  closeProject: (directory: string) => void
  showEditProjectDialog: (project: LocalProject) => void
  toggleProjectWorkspaces: (project: LocalProject) => void
  workspacesEnabled: (project: LocalProject) => boolean
  workspaceIds: (project: LocalProject) => string[]
}

export const ProjectDragOverlay = (props: {
  projects: Accessor<LocalProject[]>
  activeProject: Accessor<string | undefined>
}): JSX.Element => {
  const project = createMemo(() => props.projects().find((p) => p.worktree === props.activeProject()))
  return (
    <Show when={project()}>
      {(p) => (
        <div class="bg-background-base rounded-xl p-1" style={{ cursor: "grabbing" }}>
          <ProjectIcon project={p()} />
        </div>
      )}
    </Show>
  )
}

// The layout owns the portal: loading a directory can replace every project tile.
export const ProjectSessionSwitchCue = (props: {
  event: Accessor<SessionSwitchEvent>
  dismiss: () => void
  reduced: Accessor<boolean>
}): JSX.Element => {
  const event = props.event()
  const selector = `[data-action="project-switch"][data-project="${base64Encode(event.projectRoot)}"]`
  const anchor = () => document.querySelector<HTMLElement>(selector)
  const initial = anchor()
  const projectName = initial?.getAttribute("aria-label")
  const color = initial?.dataset.projectColor
  const [closing, setClosing] = createSignal(false)
  console.debug(`[sidebar-project-cue] mount seq=${event.seq}`)
  const hold = setTimeout(() => {
    console.debug(`[sidebar-project-cue] closing seq=${event.seq}`)
    setClosing(true)
  }, SESSION_CUE_HOLD_MS)
  const exit = setTimeout(props.dismiss, SESSION_CUE_HOLD_MS + SESSION_CUE_EXIT_MS)
  const menu = (e: MouseEvent) => {
    if (e.target instanceof Node && anchor()?.contains(e.target)) props.dismiss()
  }
  document.addEventListener("contextmenu", menu, true)
  onCleanup(() => {
    console.debug(`[sidebar-project-cue] unmount seq=${event.seq}`)
    clearTimeout(hold)
    clearTimeout(exit)
    document.removeEventListener("contextmenu", menu, true)
  })
  const globalSync = useGlobalSync()
  const layout = useLayout()
  const language = useLanguage()
  const [pos, setPos] = createStore({
    left: 10,
    top: 10,
    maxWidth: 288,
    visible: false,
    positioned: false,
  })
  let capsuleEl: HTMLDivElement | undefined

  const sessionTitle = createMemo(() => {
    const ev = props.event()
    if (ev.draft) return language.t("command.session.new")
    const sessionID = ev.sessionID
    if (!sessionID) return ""
    const [store] = globalSync.child(ev.directory, { bootstrap: false })
    const session = store.session.find((item) => item.id === sessionID)
    const tabTitle = layout.sessionBar.all().find((item) => item.id === sessionID)?.title
    const raw = session?.title ?? tabTitle
    const resolved =
      displaySessionTitle(raw, () => firstUserMessageText(store.message[sessionID], store.part, 48)) ?? raw
    return resolved ? stripScheduledSessionTitle(resolved).trim() : ""
  })

  const measure = () => {
    const button = anchor()
    if (!button) return
    const scrollEl = button.closest('[data-slot="sidebar-rail-projects"]')
    const next = computeProjectCuePosition({
      anchor: button.getBoundingClientRect(),
      scrollContainer: scrollEl ? scrollEl.getBoundingClientRect() : undefined,
      capsuleWidth: capsuleEl?.offsetWidth ?? 0,
      capsuleHeight: capsuleEl?.offsetHeight ?? 30,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    })
    setPos({
      left: next.left,
      top: next.top,
      maxWidth: next.maxWidth,
      visible: next.visible,
      positioned: next.visible,
    })
  }

  createEffect(() => {
    sessionTitle()
    measure()
    const button = anchor()
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure)
    if (button) observer?.observe(button)
    if (capsuleEl) observer?.observe(capsuleEl)

    window.addEventListener("resize", measure, { passive: true })
    window.addEventListener("scroll", measure, { capture: true, passive: true })
    onCleanup(() => {
      observer?.disconnect()
      window.removeEventListener("resize", measure)
      window.removeEventListener("scroll", measure, true)
    })
  })

  return (
    <Portal>
      <div
        ref={(el) => {
          capsuleEl = el
        }}
        role="status"
        aria-live="polite"
        data-component="project-session-cue"
        data-project-color={color}
        data-session-key={props.event().sessionKey}
        data-cue-seq={String(props.event().seq)}
        data-positioned={pos.positioned ? "true" : "false"}
        data-state={closing() ? "closing" : "open"}
        data-reduced={props.reduced() ? "true" : "false"}
        class="pointer-events-none fixed z-[95] select-none"
        style={{
          left: `${pos.left}px`,
          top: `${pos.top}px`,
          "max-width": `${pos.maxWidth}px`,
          transform: "translateY(-50%)",
          visibility: pos.visible ? "visible" : "hidden",
        }}
      >
        <Show when={props.event().seq} keyed>
          {(_seq) => (
            <div
              data-slot="project-session-cue-pill"
              data-state={closing() ? "closing" : "open"}
              class="flex items-center gap-1.5 rounded-full border px-2.5 py-1 leading-none"
            >
              <span data-slot="project-session-cue-dot" aria-hidden="true" class="size-[7px] shrink-0 rounded-full" />
              <span
                data-slot="project-session-cue-project"
                class="max-w-[92px] shrink-0 truncate text-11-medium text-text-weak"
              >
                {projectName}
              </span>
              <Show when={sessionTitle()}>
                {(title) => (
                  <>
                    <span aria-hidden="true" class="shrink-0 text-11-regular text-text-weaker">
                      ·
                    </span>
                    <span data-slot="project-session-cue-title" class="min-w-0 truncate text-12-medium text-text-strong">
                      {title()}
                    </span>
                  </>
                )}
              </Show>
            </div>
          )}
        </Show>
      </div>
    </Portal>
  )
}

const ProjectTile = (props: {
  project: LocalProject
  mobile?: boolean
  sidebarReduced: Accessor<boolean>
  sessionCurrent: Accessor<boolean>
  sessionSwitch?: Accessor<SessionSwitchEvent | undefined>
  sidebarExpanded: Accessor<boolean>
  active: Accessor<boolean>
  dirs: Accessor<string[]>
  consumeProjectClick: () => boolean
  selectSidebarProject: (directory: string) => void
  showEditProjectDialog: (project: LocalProject) => void
  toggleProjectWorkspaces: (project: LocalProject) => void
  workspacesEnabled: (project: LocalProject) => boolean
  closeProject: (directory: string) => void
  setMenu: (value: boolean) => void
  language: ReturnType<typeof useLanguage>
}): JSX.Element => {
  const notification = useNotification()
  const layout = useLayout()
  const platform = usePlatform()
  const sessionTabs = useSessionTabs()
  const navigate = useNavigate()
  const [copyState, setCopyState] = createStore({ copied: false })
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  let triggerEl: HTMLButtonElement | undefined
  const cue = () => projectSelected(props.sessionSwitch?.()?.projectRoot, props.project.worktree, props.project.sandboxes)
  const [pulseSeq, setPulseSeq] = createSignal<number | undefined>(undefined)
  let handledSeq = props.sessionSwitch?.()?.seq ?? 0
  let pulseTimer: ReturnType<typeof setTimeout> | undefined

  const clearCueTimers = () => {
    if (pulseTimer !== undefined) {
      clearTimeout(pulseTimer)
      pulseTimer = undefined
    }
  }

  const dismissCueNow = () => {
    clearCueTimers()
    setPulseSeq(undefined)
  }

  const colorKey = createMemo(() => projectColorKey(props.project.icon?.color))
  const unseenCount = createMemo(() =>
    props.dirs().reduce((total, directory) => total + notification.project.unseenCount(directory), 0),
  )

  const clear = () =>
    props
      .dirs()
      .filter((directory) => notification.project.unseenCount(directory) > 0)
      .forEach((directory) => notification.project.markViewed(directory))

  const name = () => displayName(props.project)

  const openInFileManager = () => {
    const directory = props.project.worktree
    if (!directory) return
    console.debug(`[sidebar-project] open in file manager dir=${directory} os=${platform.os}`)
    if (platform.os === "windows" && platform.openPath) {
      void platform.openPath(directory)
      return
    }
    if (platform.openInFinder) {
      void platform.openInFinder(directory).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        console.debug(`[sidebar-project] open in file manager failed dir=${directory} err=${message}`)
        showToast({
          variant: "error",
          title: props.language.t("common.requestFailed"),
          description: message,
        })
      })
    }
  }

  const copyProjectPath = () => {
    const directory = props.project.worktree
    if (!directory) return
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    console.debug(`[sidebar-project] copy path dir=${directory}`)
    if (!clipboard?.writeText) {
      console.debug(`[sidebar-project] clipboard unavailable dir=${directory}`)
      showToast({
        variant: "error",
        title: props.language.t("common.requestFailed"),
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
          title: props.language.t("common.requestFailed"),
          description: message,
        })
      },
    )
  }

  createEffect(() => {
    if (props.active()) dismissCueNow()
  })

  createEffect(() => {
    const event = props.sessionSwitch?.()
    if (!event) {
      dismissCueNow()
      return
    }
    const matches = projectSelected(event.projectRoot, props.project.worktree, props.project.sandboxes)
    if (!matches) {
      dismissCueNow()
      handledSeq = Math.max(handledSeq, event.seq)
      return
    }
    if (event.seq <= handledSeq) return
    handledSeq = event.seq

    if (props.active()) return
    const rect = triggerEl?.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      console.debug(
        `[sidebar-project-cue] skip hidden root=${props.project.worktree} seq=${event.seq} key=${event.sessionKey}`,
      )
      return
    }

    clearCueTimers()
    console.debug(
      `[sidebar-project-cue] show root=${props.project.worktree} seq=${event.seq} key=${event.sessionKey} draft=${event.draft ? 1 : 0}`,
    )
    if (!props.sidebarReduced()) {
      setPulseSeq(event.seq)
      pulseTimer = setTimeout(() => {
        pulseTimer = undefined
        setPulseSeq((curr) => (curr === event.seq ? undefined : curr))
      }, SESSION_PULSE_MS)
    }
  })

  onCleanup(() => {
    if (copiedTimer) clearTimeout(copiedTimer)
    clearCueTimers()
  })

  const openNewSession = () => {
    const directory = props.project.worktree
    if (!directory) return
    console.debug(`[sidebar-project] new session dir=${directory}`)
    const draft = sessionTabs.createDraft(directory, "button")
    navigate(sessionTabsTargetHref({ type: "draft", ...draft }))
    layout.sidebar.close()
  }

  const openInFileManagerLabel = () =>
    platform.os === "macos"
      ? props.language.t("command.project.openInFinder")
      : platform.os === "windows"
        ? props.language.t("command.project.openInFileExplorer")
        : props.language.t("command.project.openInFileManager")

  const openInFileManagerDisabled = () => (platform.os === "windows" ? !platform.openPath : !platform.openInFinder)

  return (
    <>
      <RailTooltip mobile={props.mobile} title={name()} inactive={props.active() || !!cue()}>
        <ContextMenu
          modal
          onOpenChange={(value) => {
            props.setMenu(value)
          }}
        >
          <ContextMenu.Trigger
            as="button"
            type="button"
            ref={(el: HTMLButtonElement) => {
              triggerEl = el
            }}
            aria-label={name()}
            aria-current={props.sessionCurrent() ? "true" : undefined}
            data-action="project-switch"
            data-project={base64Encode(props.project.worktree)}
            data-project-color={colorKey()}
            data-rail-hue={railHue(props.project.worktree)}
            data-session-current={props.sessionCurrent() ? "true" : "false"}
            data-sidebar-expanded={props.sidebarExpanded() ? "true" : "false"}
            data-sidebar-floating={props.sidebarExpanded() ? "true" : "false"}
            style={{ transform: props.sidebarExpanded() ? "translateY(-3px) scale(1.16)" : undefined }}
            classList={{
              "relative flex items-center justify-center size-10 p-1 rounded-full overflow-hidden cursor-pointer": true,
              "transition-all duration-150": !props.sidebarReduced(),
              "bg-transparent border border-transparent hover:bg-surface-base-hover hover:border-border-base":
                !props.sidebarReduced() && !props.sidebarExpanded() && !props.active(),
              "bg-surface-base-hover border border-border-base": !props.sidebarExpanded() && props.active(),
              "border border-transparent": props.sidebarExpanded(),
              "z-10": !props.sidebarReduced() && props.sidebarExpanded(),
            }}
            onPointerDown={(event) => {
              if (event.button !== 2 && !(event.button === 0 && event.ctrlKey)) return
              event.preventDefault()
            }}
            onClick={() => {
              if (props.consumeProjectClick()) return
              if (props.sidebarExpanded()) {
                layout.sidebar.toggle()
                return
              }
              props.selectSidebarProject(props.project.worktree)
            }}
          >
            <Show when={pulseSeq()} keyed>
              {(_seq) => (
                <span
                  data-slot="project-switch-ripple"
                  aria-hidden="true"
                  class="pointer-events-none absolute inset-0 z-0 rounded-full"
                />
              )}
            </Show>
            <ProjectIcon project={props.project} notify expanded={props.sidebarExpanded()} />
          </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content>
            <ContextMenu.Item
              data-action="project-new-session"
              data-project={base64Encode(props.project.worktree)}
              onSelect={openNewSession}
            >
              <ContextMenu.Icon>
                <span class="flex shrink-0 text-icon-base">
                  <Icon name="new-session" size="small" />
                </span>
              </ContextMenu.Icon>
              <ContextMenu.ItemLabel>{props.language.t("command.session.new")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Item
              data-action="project-copy-path"
              data-project={base64Encode(props.project.worktree)}
              onSelect={copyProjectPath}
            >
              <ContextMenu.Icon>
                <span class="flex shrink-0 text-icon-base">
                  <Icon name={copyState.copied ? "check" : "copy"} size="small" />
                </span>
              </ContextMenu.Icon>
              <ContextMenu.ItemLabel>{props.language.t("command.project.copyPath")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Item
              data-action="project-open-in-finder"
              data-project={base64Encode(props.project.worktree)}
              disabled={openInFileManagerDisabled()}
              onSelect={openInFileManager}
            >
              <ContextMenu.Icon>
                <span class="flex shrink-0 text-icon-base">
                  <Icon name="folder" size="small" />
                </span>
              </ContextMenu.Icon>
              <ContextMenu.ItemLabel>{openInFileManagerLabel()}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Separator />
            <ContextMenu.Item onSelect={() => props.showEditProjectDialog(props.project)}>
              <ContextMenu.Icon>
                <span class="flex shrink-0 text-icon-base">
                  <Icon name="edit" size="small" />
                </span>
              </ContextMenu.Icon>
              <ContextMenu.ItemLabel>{props.language.t("common.edit")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Item
              data-action="project-workspaces-toggle"
              data-project={base64Encode(props.project.worktree)}
              disabled={props.project.vcs !== "git" && !props.workspacesEnabled(props.project)}
              onSelect={() => props.toggleProjectWorkspaces(props.project)}
            >
              <ContextMenu.Icon>
                <span class="flex shrink-0 text-icon-base">
                  <Icon name="play" size="small" />
                </span>
              </ContextMenu.Icon>
              <ContextMenu.ItemLabel>
                {props.workspacesEnabled(props.project)
                  ? props.language.t("sidebar.workspaces.disable")
                  : props.language.t("sidebar.workspaces.enable")}
              </ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Item
              data-action="project-clear-notifications"
              data-project={base64Encode(props.project.worktree)}
              disabled={unseenCount() === 0}
              onSelect={clear}
            >
              <ContextMenu.Icon>
                <span class="flex shrink-0 text-icon-base">
                  <Icon name="bell-off" size="small" />
                </span>
              </ContextMenu.Icon>
              <ContextMenu.ItemLabel>{props.language.t("sidebar.project.clearNotifications")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
            <ContextMenu.Separator />
            <ContextMenu.Item
              data-action="project-close-menu"
              data-project={base64Encode(props.project.worktree)}
              onSelect={() => props.closeProject(props.project.worktree)}
            >
              <ContextMenu.Icon>
                <span class="flex shrink-0 text-icon-base">
                  <Icon name="close-small" size="small" />
                </span>
              </ContextMenu.Icon>
              <ContextMenu.ItemLabel>{props.language.t("common.close")}</ContextMenu.ItemLabel>
            </ContextMenu.Item>
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu>
    </RailTooltip>
    </>
  )
}

export const SortableProject = (props: {
  project: LocalProject
  mobile?: boolean
  ctx: ProjectSidebarContext
}): JSX.Element | null => {
  if (!props.project?.worktree) return null
  const sortable = createSortable(props.project.worktree)
  const sessionCurrent = createMemo(() =>
    projectSelected(props.ctx.sessionCurrent(), props.project.worktree, props.project.sandboxes),
  )
  const sidebarExpanded = createMemo(() =>
    projectSelected(props.ctx.sidebarExpanded(), props.project.worktree, props.project.sandboxes),
  )
  let lastIndicator = ""
  createEffect(() => {
    const next = `session=${sessionCurrent() ? "true" : "false"} sidebar=${sidebarExpanded() ? "true" : "false"}`
    if (next === lastIndicator) return
    lastIndicator = next
    console.debug(
      `[sidebar-project] indicator root=${props.project.worktree} session-root=${props.ctx.sessionCurrent() ?? "none"} sidebar-root=${props.ctx.sidebarExpanded() ?? "none"} ${next}`,
    )
  })
  const language = useLanguage()
  const dirs = createMemo(() => props.ctx.workspaceIds(props.project))
  const [state, setState] = createStore({ menu: false })
  const tile = () => (
    <ProjectTile
      project={props.project}
      mobile={props.mobile}
      sidebarReduced={props.ctx.sidebarReduced}
      sessionCurrent={sessionCurrent}
      sessionSwitch={props.ctx.sessionSwitch}
      sidebarExpanded={sidebarExpanded}
      active={() => state.menu}
      dirs={dirs}
      consumeProjectClick={props.ctx.consumeProjectClick}
      selectSidebarProject={props.ctx.selectSidebarProject}
      showEditProjectDialog={props.ctx.showEditProjectDialog}
      toggleProjectWorkspaces={props.ctx.toggleProjectWorkspaces}
      workspacesEnabled={props.ctx.workspacesEnabled}
      closeProject={props.ctx.closeProject}
      setMenu={(value) => setState("menu", value)}
      language={language}
    />
  )

  return (
    <div
      use:sortable
      class="flex w-full justify-center py-1.5"
      style={{
        transition: sortable.isActiveDraggable ? undefined : "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)",
        "will-change": "transform",
      }}
      classList={{ "opacity-30": sortable.isActiveDraggable }}
    >
      <div class="relative">
        {tile()}
        <RailServerBadge project={props.project} />
      </div>
    </div>
  )
}

/** Small corner mark naming the SSH server a tile belongs to. */
const RailServerBadge = (props: { project: LocalProject }): JSX.Element => (
  <Show when={props.project.railServer?.ssh ? props.project.railServer : undefined}>
    {(server) => (
      <span
        aria-hidden="true"
        data-slot="rail-server-badge"
        data-server={server().key}
        class="pointer-events-none absolute -bottom-0.5 -right-0.5 z-20 flex size-4 items-center justify-center rounded-full border border-background-base bg-surface-raised-base text-[9px] font-semibold uppercase leading-none text-text-strong"
      >
        {Array.from(server().label.trim())[0] ?? "S"}
      </span>
    )}
  </Show>
)

/**
 * Tile for a project on a server that is not active. Clicking switches the
 * active server first; only server-independent actions are offered.
 */
export const RemoteServerProject = (props: {
  project: LocalProject
  mobile?: boolean
  ctx: ProjectSidebarContext
}): JSX.Element | null => {
  const server = () => props.project.railServer
  if (!props.project?.worktree || !server()) return null
  const language = useLanguage()
  const name = () => displayName(props.project)
  const open = () => {
    const key = server()!.key
    console.debug(`[sidebar-project] open-on-server server=${key} root=${props.project.worktree}`)
    props.ctx.openProjectOnServer(key, props.project.worktree)
  }
  const copyPath = () => {
    void navigator.clipboard?.writeText(props.project.worktree).catch((err: unknown) => {
      console.debug(`[sidebar-project] copy path failed dir=${props.project.worktree} err=${String(err)}`)
    })
  }
  return (
    <div class="flex w-full justify-center py-1.5" data-rail-id={railProjectId(props.project)}>
      <div class="relative">
        <RailTooltip mobile={props.mobile} title={`${name()} · ${server()!.label}`}>
          <ContextMenu modal>
            <ContextMenu.Trigger
              as="button"
              type="button"
              aria-label={`${name()} · ${server()!.label}`}
              data-action="project-switch-server"
              data-server={server()!.key}
              data-project={base64Encode(props.project.worktree)}
              data-rail-hue={railHue(props.project.worktree)}
              class="flex items-center justify-center size-10 p-1 rounded-full overflow-hidden cursor-pointer bg-transparent border border-transparent opacity-70 transition-all duration-150 hover:opacity-100 hover:bg-surface-base-hover hover:border-border-base"
              onPointerDown={(event) => {
                if (event.button !== 2 && !(event.button === 0 && event.ctrlKey)) return
                event.preventDefault()
              }}
              onClick={open}
            >
              <ProjectIcon project={props.project} />
            </ContextMenu.Trigger>
            <ContextMenu.Portal>
              <ContextMenu.Content>
                <ContextMenu.Item onSelect={open}>
                  <ContextMenu.Icon>
                    <span class="flex shrink-0 text-icon-base">
                      <Icon name="server" size="small" />
                    </span>
                  </ContextMenu.Icon>
                  <ContextMenu.ItemLabel>{language.t("sidebar.project.openOnServer", { server: server()!.label })}</ContextMenu.ItemLabel>
                </ContextMenu.Item>
                <ContextMenu.Item onSelect={copyPath}>
                  <ContextMenu.Icon>
                    <span class="flex shrink-0 text-icon-base">
                      <Icon name="copy" size="small" />
                    </span>
                  </ContextMenu.Icon>
                  <ContextMenu.ItemLabel>{language.t("command.project.copyPath")}</ContextMenu.ItemLabel>
                </ContextMenu.Item>
                <ContextMenu.Separator />
                <ContextMenu.Item
                  data-action="project-close-menu"
                  onSelect={() => props.ctx.closeProjectOnServer(server()!.key, props.project.worktree)}
                >
                  <ContextMenu.Icon>
                    <span class="flex shrink-0 text-icon-base">
                      <Icon name="close-small" size="small" />
                    </span>
                  </ContextMenu.Icon>
                  <ContextMenu.ItemLabel>{language.t("common.close")}</ContextMenu.ItemLabel>
                </ContextMenu.Item>
              </ContextMenu.Content>
            </ContextMenu.Portal>
          </ContextMenu>
        </RailTooltip>
        <RailServerBadge project={props.project} />
      </div>
    </div>
  )
}
