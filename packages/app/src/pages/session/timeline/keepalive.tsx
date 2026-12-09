import { createEffect, createMemo, For, on, onCleanup, untrack, type Accessor, type JSX } from "solid-js"
import { emptyTimelineSlots, updateTimelineSlots, type TimelineSlot, type TimelineSlots } from "./keepalive-slots"

// Read the live accessor only while this slot owns the page inputs. Pass a
// value snapshot here, not a reactive store proxy shared between sessions.
export function freezeTimelineInput<T>(active: Accessor<boolean>, live: Accessor<T>) {
  return createMemo<T>((previous) => (active() ? live() : previous), untrack(live))
}

export function TimelineKeepAlive(props: {
  activeKey?: string
  sessionID?: string
  enabled: boolean
  open: ReadonlySet<string>
  busy: (id: string) => boolean
  onRetain: (id: string, key: string) => () => void
  children: (slot: TimelineSlot, active: Accessor<boolean>) => JSX.Element
}) {
  const state = createMemo<TimelineSlots>((previous) => {
    const key = props.activeKey
    const id = props.sessionID
    const enabled = props.enabled
    return updateTimelineSlots(previous, {
      active: key && id ? { key, sessionID: id } : undefined,
      enabled,
      open: props.open,
      busy: (id) => untrack(() => props.busy(id)),
    })
  }, emptyTimelineSlots)

  createEffect(
    on(state, (next, previous) => {
      if (!props.enabled) return
      const from = previous?.activeKey
      const to = next.activeKey
      if (from !== to && from) console.debug(`[timeline-keepalive] deactivate key=${from}`)
      for (const { slot } of previous?.entries ?? []) {
        if (next.entries.some((entry) => entry.slot === slot)) continue
        const reason = props.open.has(slot.sessionID) ? "lru" : "tab-closed"
        console.debug(
          `[timeline-keepalive] evict key=${slot.key} reason=${reason} busy=${props.busy(slot.sessionID)} size=${next.entries.length}`,
        )
      }
      if (from === to || !to) return
      const hit = previous?.entries.some(({ slot }) => slot.key === to) ?? false
      if (!hit) console.debug(`[timeline-keepalive] create key=${to} size=${next.entries.length}`)
      console.debug(`[timeline-keepalive] activate key=${to} hit=${hit}`)
    }),
  )

  const slots = () => state().entries.map(({ slot }) => slot)
  return (
    <For each={slots()}>
      {(slot) => {
        const active = createMemo(() => props.activeKey === slot.key)
        if (untrack(() => props.enabled)) onCleanup(props.onRetain(slot.sessionID, slot.key))
        return (
          <div
            class="absolute inset-0 data-[active=false]:pointer-events-none data-[active=false]:[content-visibility:hidden]"
            data-slot="timeline-keepalive-slot"
            data-active={active() ? "true" : "false"}
            data-session-key={slot.key}
            inert={!active()}
            aria-hidden={active() ? undefined : "true"}
          >
            {props.children(slot, active)}
          </div>
        )
      }}
    </For>
  )
}
