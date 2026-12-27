import { createStore } from "solid-js/store"
import type { ContextItem, Prompt } from "./prompt"
import type { LineComment } from "./comment-session"

export type RecoveredPrompt = {
  id: string
  parts: Prompt
  items: ContextItem[]
  comments?: LineComment[]
  uncertain?: boolean
}

type Composer = {
  ready(): boolean
  revision(): number
  dirty(): boolean
  context: { items(): readonly unknown[] }
  recovery(): RecoveredPrompt[]
  saveRecovery(items: RecoveredPrompt[]): Promise<void>
  restoreQueued(item: RecoveredPrompt): void
  checkpoint(): Promise<void>
}

// One journal per session, stored in the same snapshot as its composer. A crash
// between checkpoint and acknowledgement leaves a manual, never auto-sent copy.
export function createSessionQueue(composer: Composer, retain: () => VoidFunction) {
  const [busy, setBusy] = createStore<Record<string, boolean | undefined>>({})
  const empty = () => composer.ready() && !composer.dirty() && !composer.context.items().length
  const next = () => composer.recovery().find((item) => !busy[item.id])
  const save = (item: RecoveredPrompt) =>
    composer.saveRecovery([...composer.recovery().filter((value) => value.id !== item.id), item])

  async function remove(id: string, request: () => Promise<void>, edit?: { parts: Prompt; connected(): boolean }) {
    if (busy[id] || (edit && !edit.connected())) return
    if (edit && !composer.ready()) throw new Error("Draft is still loading")
    const release = retain()
    setBusy(id, true)
    const revision = composer.revision()
    const restore = empty()
    const item = edit && { id, parts: edit.parts, items: [] }
    try {
      if (item && edit) {
        const previous = composer.recovery().find((entry) => entry.id === id)
        const rollback = () => composer.saveRecovery([
          ...composer.recovery().filter((entry) => entry.id !== id),
          ...(previous ? [previous] : []),
        ])
        try {
          await save({ ...item, uncertain: true })
        } catch (error) {
          await rollback().catch(() => {})
          throw error
        }
        if (!edit.connected()) return rollback()
      }
      console.debug("[session-queue] remove start", { edit: !!edit })
      await request()
      if (!item || !edit) return
      if (edit.connected() && restore && empty() && composer.revision() === revision) {
        composer.restoreQueued(item)
        await composer.checkpoint()
        console.debug("[session-queue] restored")
      } else {
        await save(item)
        console.debug("[session-queue] recovery pending")
      }
    } finally {
      setBusy(id, undefined)
      release()
    }
  }

  return {
    remove,
    next,
    save,
    empty,
    restore() {
      const item = next()
      if (item && empty()) composer.restoreQueued(item)
    },
  }
}
