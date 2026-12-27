import { createStore } from "solid-js/store"
import type { FollowupDraft } from "@/components/prompt-input/submit"

type Item = FollowupDraft & { id: string }

// Local, not yet dispatched. Distinct from editing a server-queued message.
export function createSessionOutbox(retain: () => VoidFunction) {
  const [state, set] = createStore<{
    items: Item[]
    paused: boolean
    editing?: Item
    sending?: string
  }>({ items: [], paused: false })
  let release: VoidFunction | undefined
  const drop = (id: string) => {
    set("items", (items) => items.filter((item) => item.id !== id))
    if (state.items.length) return
    release?.()
    release = undefined
  }
  return {
    state,
    add(draft: FollowupDraft, paused = false) {
      release ??= retain()
      set({ items: [...state.items, { ...draft, id: crypto.randomUUID() }], paused: state.paused || paused })
    },
    pause: () => set("paused", true),
    edit(id: string) {
      if (state.sending) return
      const item = state.items.find((entry) => entry.id === id)
      if (!item) return
      set("editing", item)
      drop(id)
    },
    edited: () => set("editing", undefined),
    async send(id: string, manual: boolean, send: (item: Item) => Promise<boolean>) {
      if (state.sending || (!manual && state.paused)) return false
      const item = state.items.find((entry) => entry.id === id)
      if (!item) return false
      set({ sending: id, paused: false })
      try {
        if (!(await send(item))) {
          set("paused", true)
          return false
        }
        drop(id)
        return true
      } catch (error) {
        set("paused", true)
        throw error
      } finally {
        set("sending", undefined)
      }
    },
  }
}
