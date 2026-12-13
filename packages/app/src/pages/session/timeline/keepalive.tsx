import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  untrack,
  useContext,
  type ComponentProps,
  type JSX,
  type ParentProps,
} from "solid-js"
import { useGlobalSync } from "@/context/global-sync"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { SDKProvider } from "@/context/sdk"
import { SyncProvider } from "@/context/sync"
import { ProjectMessageData } from "@/pages/directory-layout"
import { emptyTimelineSlots, updateTimelineSlots, type TimelineSlot, type TimelineSlots } from "./keepalive-slots"
import type { TabReadingPosition } from "./measure"
import type { MessageTimeline } from "./message-timeline"
import type { SessionViewStatus } from "../session-render-state"

type TimelinePage = Omit<
  ComponentProps<typeof MessageTimeline>,
  "sessionID" | "sessionKey" | "active" | "revisited" | "onFirstLayout" | "anchor"
> & {
  component: typeof MessageTimeline
  target?: TimelineSlot
}

type TabView = { mounted?: TimelineSlot; position?: TabReadingPosition }

// One owner per application window. Tabs own small bookmarks until close,
// whereas only the five most recently selected views own mounted renderers.
export function createSessionViews() {
  const layout = useLayout()
  const sync = useGlobalSync()
  const desktop = usePlatform().platform === "desktop"
  const open = createMemo(() => new Set(layout.sessionBar.all().map((tab) => tab.id)))
  const [page, setPage] = createSignal<TimelinePage>()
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
      console.debug(`[timeline-keepalive] switch key=${next.activeKey ?? "none"} hit=${hit} size=${next.entries.length}`)
    }
    return next
  }, emptyTimelineSlots)

  createEffect(
    on(open, (ids) => {
      for (const id of tabs.keys()) if (!ids.has(id)) tabs.delete(id)
    }),
  )

  function View(props: { slot: TimelineSlot }) {
    const slot = props.slot
    const { component: Timeline } = untrack(page)!
    const current = createMemo(() => (active()?.key === slot.key ? page() : undefined))
    const visible = () => !!current()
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
          active={visible()}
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
    // Solid owns this subtree above the keyed directory route. The outlet only
    // moves the existing element into the current session panel.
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
    return <Context.Provider value={{ host, attach, status, remember, position }}>{props.children}</Context.Provider>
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
  host: JSX.Element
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
  return views.host
}
