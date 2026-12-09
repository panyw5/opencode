import { createEffect, on, type Accessor } from "solid-js"

export function createEditorSync<T>(input: {
  editor: Accessor<HTMLElement | undefined>
  current: Accessor<T>
  // Persisted hydration reconciles the prompt array in place, so `current()`
  // keeps its reference. Tracking readiness re-syncs the DOM once disk data lands.
  ready?: Accessor<boolean>
  sync: (current: T) => void
}) {
  createEffect(
    on(
      () => [input.editor(), input.current(), input.ready?.() ?? true] as const,
      ([editor, current, ready], previous) => {
        if (!editor) {
          console.debug("[prompt-editor-sync] deferred reason=editor-unmounted")
          return
        }
        const hydrated = !!previous && previous[2] === false && ready
        console.debug(`[prompt-editor-sync] syncing mounted=true ready=${String(ready)} hydrated=${String(hydrated)}`)
        input.sync(current)
      },
    ),
  )
}

export function shouldRender(input: { composing: boolean; mirror: boolean; normalized: boolean; equal: boolean }) {
  if (input.composing) return false
  if (input.mirror) return !input.normalized
  if (input.normalized && input.equal) return false
  return true
}
