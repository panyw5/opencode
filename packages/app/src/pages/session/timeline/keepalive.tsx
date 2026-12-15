import {
  children,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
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
import { focusCommandScope } from "@/context/command-focus"
import { useLayout } from "@/context/layout"
import type { SessionTabsTarget } from "@/context/session-tabs"
import { usePlatform } from "@/context/platform"
import { SDKProvider } from "@/context/sdk"
import { SyncProvider } from "@/context/sync"
import { ProjectMessageData } from "@/pages/directory-layout"
import {
  emptyTimelineSlots,
  previewTimeline,
  updateTimelineSlots,
  type TimelineSlot,
  type TimelineSlots,
} from "./keepalive-slots"
import type { TabReadingPosition } from "./measure"
import type { MessageTimeline } from "./message-timeline"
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
  mobile: JSX.Element
  overlay: JSX.Element
  floats: JSX.Element
  composer: JSX.Element
  side: JSX.Element
  footer: JSX.Element
}

// One owner per application window. Tabs own small bookmarks until close,
// whereas only the five most recently selected views own mounted renderers.
export function createSessionViews(pending: () => SessionTabsTarget | undefined) {
  const layout = useLayout()
  const sync = useGlobalSync()
  const desktop = usePlatform().platform === "desktop"
  const open = createMemo(() => new Set(layout.sessionBar.all().map((tab) => tab.id)))
  const [page, setPage] = createSignal<TimelinePage>()
  const [frame, setFrame] = createSignal<FrameProps>()
  const tabs = new Map<string, TabView>()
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

  const preview = createMemo(() => {
    const target = pending()
    if (target?.type !== "session" || status(target.directory, target.id) !== "mounted") return
    return previewTimeline(state(), target, tabs.get(target.id)?.mounted)
  })

  createEffect(
    on(open, (ids) => {
      for (const id of tabs.keys()) if (!ids.has(id)) tabs.delete(id)
    }),
  )

  function View(props: { slot: TimelineSlot }) {
    const slot = props.slot
    const { component: Timeline } = untrack(page)!
    const current = createMemo(() => (active()?.key === slot.key ? page() : undefined))
    // Changes covers the current timeline without navigating away from it.
    const interactive = () => current()?.suspended === false
    const visible = () => (preview() ? preview() === slot : interactive())
    // Background views retain immutable display inputs, never the old page's
    // handlers or its reactive route. Rebinding supplies the new page actions.
    function snapshot<T>(read: (input: TimelinePage) => T) {
      return createMemo<T>(
        (last) => {
          const input = current()
          return input ? read(input) : last
        },
        untrack(() => read(current()!)),
      )
    }
    const users = snapshot((input) => input.userMessages)
    const navigation = snapshot((input) => input.navigationState())
    const centered = snapshot((input) => input.centered)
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
    return (
      <div
        class="absolute inset-0 data-[active=false]:pointer-events-none data-[active=false]:[content-visibility:hidden]"
        data-slot="timeline-keepalive-slot"
        data-active={visible() ? "true" : "false"}
        data-session-key={slot.key}
        inert={!visible()}
        aria-hidden={visible() ? undefined : "true"}
      >
        <Timeline
          {...current()!}
          sessionID={slot.sessionID}
          sessionKey={slot.key}
          active={interactive()}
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

  function Provider(props: ParentProps) {
    // The frame and every retained timeline stay connected across directory
    // changes. The route owns the controls inserted around the timeline.
    const slots = createMemo(() => state().entries.map((entry) => entry.slot))
    const directories = createMemo(() => [...new Set(slots().map((slot) => slot.directory))])
    const host = (
      <div class="absolute inset-0" data-slot="session-views">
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
        inert={!!preview()}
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
        {frame()?.header}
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
    return (
      <Context.Provider value={{ root, panel, setFrame, attach, status, remember, position }}>
        {shell}
        {props.children}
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
  return { Provider, status, preview }
}

const Context = createContext<{
  root: HTMLDivElement
  panel: HTMLDivElement
  setFrame: import("solid-js").Setter<FrameProps | undefined>
  attach: (input: TimelinePage) => void
  status: ReturnType<typeof createSessionViews>["status"]
  remember: (id: string, value: TabReadingPosition | undefined) => void
  position: (id: string) => TabReadingPosition | undefined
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
