import {
  children,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  Show,
  mergeProps,
  on,
  onCleanup,
  onMount,
  splitProps,
  untrack,
  useContext,
  type ComponentProps,
  type JSX,
  type ParentProps,
} from "solid-js"
import { useGlobalSync } from "@/context/global-sync"
import { SessionHeader } from "@/components/session/session-header"
import { PromptSurfaceProvider } from "@/components/prompt-input/surface"
import { focusCommandScope } from "@/context/command-focus"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { SDKProvider } from "@/context/sdk"
import { SyncProvider } from "@/context/sync"
import { ProjectMessageData } from "@/pages/directory-layout"
import { emptyTimelineSlots, updateTimelineSlots, type TimelineSlot, type TimelineSlots } from "./keepalive-slots"
import type { TabReadingPosition } from "./measure"
import type { MessageTimeline } from "./message-timeline"
import { createSessionContentGap } from "../session-content-gap"
import type { SessionViewStatus } from "../session-render-state"

type TimelinePage = Omit<
  ComponentProps<typeof MessageTimeline>,
  "sessionID" | "sessionKey" | "active" | "revisited" | "onFirstLayout" | "anchor"
> & {
  component: typeof MessageTimeline
  target?: TimelineSlot
  suspended: boolean
}

type TabView = { mounted?: TimelineSlot; position?: TabReadingPosition }

type FrameProps = {
  sessionID?: string
  mobileTab: string
  historyPhase: string
  renderPhase: string
  panelWidth: string
  resizing: boolean
  left: number
  right: number
  onClick: (event: MouseEvent) => void
  onHover: (event: MouseEvent) => void
  onContextMenu: (event: MouseEvent) => void
  header: JSX.Element
  activeTerminal: () => string | undefined
  mobile: JSX.Element
  overlay: JSX.Element
  floats: JSX.Element
  composer: JSX.Element
  side: JSX.Element
  footer: JSX.Element
}

// One owner per application window. Tabs own small bookmarks until close,
// whereas only the five most recently selected views own mounted renderers.
export function createSessionViews() {
  const layout = useLayout()
  const sync = useGlobalSync()
  const desktop = usePlatform().platform === "desktop"
  const open = createMemo(() => new Set(layout.sessionBar.all().map((tab) => tab.id)))
  const [page, setPage] = createSignal<TimelinePage>()
  const [frame, setFrame] = createSignal<FrameProps>()
  const tabs = new Map<string, TabView>()
  // Keep only the badge count for the lifetime of its retained timeline.
  // Commands, output and credentials always come from a fresh scoped request.
  const counts = new WeakMap<TimelineSlot, number>()
  const shellCount = (directory: string, id: string, count?: number) => {
    const slot = tabs.get(id)?.mounted
    if (!slot || slot.directory !== directory) return 0
    if (count !== undefined) counts.set(slot, count)
    return counts.get(slot) ?? 0
  }
  const active = createMemo(() => page()?.target)
  let version = sync.version
  const state = createMemo<TimelineSlots>((previous) => {
    if (version !== sync.version) {
      version = sync.version
      tabs.clear()
      previous = emptyTimelineSlots
    }
    const next = updateTimelineSlots(previous, { active: active(), enabled: desktop, open: open() })
    if (next.activeKey !== previous.activeKey) {
      const hit = previous.entries.some(({ slot }) => slot.key === next.activeKey)
      console.debug(
        `[timeline-keepalive] switch key=${next.activeKey ?? "none"} hit=${hit} size=${next.entries.length}`,
      )
    }
    return next
  }, emptyTimelineSlots)

  createEffect(
    on(open, (ids) => {
      for (const id of tabs.keys()) if (!ids.has(id)) tabs.delete(id)
    }),
  )

  function MountedView(props: { slot: TimelineSlot; current: () => TimelinePage | undefined }) {
    const slot = props.slot
    const current = props.current
    const initial = untrack(current)!
    const Timeline = initial.component
    // Changes covers the current timeline without navigating away from it.
    const interactive = () => current()?.suspended === false
    // Background views retain immutable display inputs, never the old page's
    // handlers or its reactive route. Rebinding supplies the new page actions.
    function snapshot<T>(read: (input: TimelinePage) => T) {
      return createMemo<T>(
        (last) => {
          const input = current()
          return input ? read(input) : last
        },
        untrack(() => read(initial)),
      )
    }
    const users = snapshot((input) => input.userMessages)
    const navigation = snapshot((input) => input.navigationState())
    const centered = snapshot((input) => input.centered)
    // Retain button nodes without retaining a disposed route's callbacks.
    function action<Args extends unknown[]>(
      read: (page: TimelinePage) => ((...args: Args) => void | Promise<void>) | undefined,
    ) {
      const enabled = snapshot((page) => !!read(page))
      const run = (...args: Args) => {
        const page = current()
        if (!page || page.suspended) return
        return read(page)?.(...args)
      }
      return () => (enabled() ? run : undefined)
    }
    const fork = action((page) => page.actions?.fork)
    const revert = action((page) => page.actions?.revert)
    const sendQueued = action((page) => page.onSendQueued)
    const editQueued = action((page) => page.onEditQueued)
    const cancelQueued = action((page) => page.onCancelQueued)
    createEffect(() => {
      if (!interactive()) return
      console.debug(
        `[timeline-keepalive] actions key=${slot.key} fork=${!!fork()} revert=${!!revert()} queued=${!!sendQueued()}`,
      )
    })
    const revisited = tabs.has(slot.sessionID)
    if (desktop) onCleanup(sync.session.retainMessages(slot.directory, slot.sessionID))
    console.debug(`[timeline-keepalive] create key=${slot.key}`)
    onCleanup(() => {
      const tab = tabs.get(slot.sessionID)
      if (tab?.mounted === slot) tab.mounted = undefined
      console.debug(`[timeline-keepalive] dispose key=${slot.key}`)
    })
    const ready = () => {
      if (!open().has(slot.sessionID)) return
      const tab = tabs.get(slot.sessionID)
      if (tab) tab.mounted = slot
      else tabs.set(slot.sessionID, { mounted: slot })
    }
    // Chromium skips focus and hit testing inside content-visibility:hidden.
    // Clip the slot itself too. Inherited pointer-events and inert would force
    // a style update throughout the KaTeX tree on every activation. Use a
    // dedicated slot attribute to avoid global [data-active] descendant rules.
    const skipHidden = typeof CSS !== "undefined" && CSS.supports("content-visibility", "hidden")
    return (
      <div
        class="absolute inset-0 pointer-events-auto"
        style={{
          "content-visibility": interactive() ? undefined : "hidden",
          "clip-path": interactive() ? undefined : "inset(50%)",
        }}
        data-slot="timeline-keepalive-slot"
        data-slot-active={interactive() ? "true" : "false"}
        data-session-key={slot.key}
        inert={!skipHidden && !interactive()}
        aria-hidden={interactive() ? undefined : "true"}
      >
        <Timeline
          {...current()!}
          sessionID={slot.sessionID}
          sessionKey={slot.key}
          active={interactive()}
          actions={{ fork: fork(), revert: revert() }}
          onSendQueued={sendQueued()}
          onEditQueued={editQueued()}
          onCancelQueued={cancelQueued()}
          userMessages={users()}
          navigationState={navigation}
          centered={centered()}
          anchor={(id) => `message-${id}`}
          revisited={revisited}
          onFirstLayout={ready}
        />
      </div>
    )
  }

  function View(props: { slot: TimelineSlot }) {
    const slot = props.slot
    const current = createMemo(() => (active()?.key === slot.key ? page() : undefined))
    // A background slot may mount while another route is active (e.g. provider
    // remount or HMR). Wait until its own route attaches before mounting Timeline,
    // without retaining the TimelinePage object once backgrounded.
    const mounted = createMemo((wasMounted) => wasMounted || current() !== undefined, false)
    return (
      <Show when={mounted()}>
        <MountedView slot={slot} current={current} />
      </Show>
    )
  }

  function Provider(props: ParentProps) {
    // The frame and every retained timeline stay connected across directory
    // changes. The route owns the controls inserted around the timeline.
    const slots = createMemo(() => state().entries.map((entry) => entry.slot))
    const directories = createMemo(() => [...new Set(slots().map((slot) => slot.directory))])
    const host = (
      // The host spans the whole panel so retained timelines can be hosted
      // without a layout jump. It is positioned and therefore paints above the
      // in-flow route overlay (for example the new-session workspace picker),
      // so the host itself must stay transparent to pointer input. Each mounted
      // slot re-enables pointer events for its own timeline.
      <div class="absolute inset-0 pointer-events-none" data-slot="session-views">
        <For each={directories()}>
          {(directory) => (
            <SDKProvider directory={() => directory}>
              <SyncProvider>
                <ProjectMessageData>
                  <For each={slots().filter((slot) => slot.directory === directory)}>
                    {(slot) => <View slot={slot} />}
                  </For>
                </ProjectMessageData>
              </SyncProvider>
            </SDKProvider>
          )}
        </For>
      </div>
    )
    let root!: HTMLDivElement
    let panel!: HTMLDivElement
    const shell = (
      <div
        ref={root}
        data-component={frame() ? "session-page" : undefined}
        data-mobile-tab={frame()?.mobileTab}
        data-session-id={frame()?.sessionID}
        data-history-phase={frame()?.historyPhase}
        data-render-phase={frame()?.renderPhase}
        onClick={(e) => frame()?.onClick(e)}
        onMouseOver={(e) => frame()?.onHover(e)}
        onContextMenu={(e) => frame()?.onContextMenu(e)}
        class="relative bg-background-stronger size-full overflow-hidden flex-col"
        style={{ display: frame() ? "flex" : "none" }}
      >
        <Show when={frame()}>
          <SessionHeader status={frame()?.header} activeTerminal={() => frame()?.activeTerminal()} />
        </Show>
        <div data-slot="session-workspace" class="flex-1 min-h-0 flex flex-col md:flex-row">
          {frame()?.mobile}
          <div
            ref={panel}
            data-slot="session-main-panel"
            data-command-scope="session"
            tabIndex={-1}
            onPointerDown={(e) => {
              if (e.button === 0 && !e.defaultPrevented) focusCommandScope(e.currentTarget, e.target)
            }}
            class="@container relative shrink-0 flex flex-col min-h-0 h-full bg-background-stronger flex-1 md:flex-none outline-none"
            classList={{ "will-change-[width]": !frame()?.resizing }}
            style={{
              width: frame()?.panelWidth,
              transition: frame()?.resizing ? undefined : "width 300ms cubic-bezier(0.16, 1, 0.3, 1)",
              "--session-inset-left": `${frame()?.left ?? 0}px`,
              "--session-inset-right": `${frame()?.right ?? 0}px`,
            }}
          >
            <div class="relative flex-1 min-h-0">
              <div class="absolute inset-0 overflow-hidden">
                {host}
                {frame()?.overlay}
              </div>
              {frame()?.floats}
            </div>
            {frame()?.composer}
          </div>
          {frame()?.side}
        </div>
        {frame()?.footer}
      </div>
    )
    // The panel survives project switches. Its measured margins should too.
    const contentGap = createSessionContentGap(() => panel)
    return (
      <Context.Provider value={{ root, panel, contentGap, setFrame, attach, status, remember, position, shellCount }}>
        {shell}
        <PromptSurfaceProvider>{props.children}</PromptSurfaceProvider>
      </Context.Provider>
    )
  }
  function attach(input: TimelinePage) {
    setPage(input)
    onCleanup(() => setPage((current) => (current === input ? undefined : current)))
  }
  function status(directory: string, id: string): SessionViewStatus {
    const tab = tabs.get(id)
    if (!tab || sync.peek(directory, { bootstrap: false })[0].message[id] === undefined) return "cold"
    return tab.mounted?.directory === directory ? "mounted" : "cached"
  }
  function remember(id: string, value: TabReadingPosition | undefined) {
    const tab = tabs.get(id)
    if (tab) tab.position = value
  }
  const position = (id: string) => tabs.get(id)?.position
  return { Provider, status }
}

const Context = createContext<{
  root: HTMLDivElement
  panel: HTMLDivElement
  contentGap: ReturnType<typeof createSessionContentGap>
  setFrame: import("solid-js").Setter<FrameProps | undefined>
  attach: (input: TimelinePage) => void
  status: ReturnType<typeof createSessionViews>["status"]
  remember: (id: string, value: TabReadingPosition | undefined) => void
  position: (id: string) => TabReadingPosition | undefined
  shellCount: (directory: string, id: string, count?: number) => number
}>()

export function useSessionViews() {
  const views = useContext(Context)
  if (!views) throw new Error("Session views require an application layout")
  return views
}

export function TimelineOutlet(props: TimelinePage) {
  const views = useSessionViews()
  onMount(() => views.attach(props))
  return null
}

export function SessionFrame(props: FrameProps) {
  const views = useSessionViews()
  // Resolve under the routed owner so effects, event listeners and project
  // contexts are disposed with that route, even though the DOM frame survives.
  // A hidden Show resolves to undefined. Keep the original JSX getters out of
  // mergeProps so it cannot recreate a hidden component under the outer shell.
  const [slots, rest] = splitProps(props, ["header", "mobile", "overlay", "floats", "composer", "side", "footer"])
  const header = children(() => slots.header)
  const mobile = children(() => slots.mobile)
  const overlay = children(() => slots.overlay)
  const floats = children(() => slots.floats)
  const composer = children(() => slots.composer)
  const side = children(() => slots.side)
  const footer = children(() => slots.footer)
  const frame = mergeProps(rest, {
    get header() {
      return header()
    },
    get mobile() {
      return mobile()
    },
    get overlay() {
      return overlay()
    },
    get floats() {
      return floats()
    },
    get composer() {
      return composer()
    },
    get side() {
      return side()
    },
    get footer() {
      return footer()
    },
  })
  createEffect(() => console.debug(`[timeline-keepalive] routed side panel mounted=${side() != null}`))
  views.setFrame(frame)
  onCleanup(() => views.setFrame((current) => (current === frame ? undefined : current)))
  return null
}
