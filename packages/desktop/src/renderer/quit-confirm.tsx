import { Avatar } from "@opencode-ai/ui/avatar"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Icon, type IconProps } from "@opencode-ai/ui/icon"
import { For, Show, onCleanup, onMount } from "solid-js"
import type { QuitActivityKind, QuitConfirmView } from "../preload/types"
import { desktopApi } from "./api"

const KIND_ICON: Record<QuitActivityKind, IconProps["name"]> = {
  session: "speech-bubble",
  shell: "console",
  task: "task",
  consultation: "brain",
}

function DialogQuitConfirm(props: { view: QuitConfirmView; onAnswer: (confirmed: boolean) => void }) {
  return (
    <Dialog
      fit
      transition
      containerStyle={{ width: "min(calc(100vw - 32px), 540px)" }}
      class="!max-h-[min(640px,calc(100dvh-32px))]"
      title={
        <span class="flex items-center gap-2">
          <span class="flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface-warning-base">
            <Icon name="warning" size="small" class="text-icon-warning-base" />
          </span>
          {props.view.title}
        </span>
      }
      description={props.view.message}
    >
      <div data-component="quit-confirm" class="flex min-h-0 flex-auto flex-col gap-3 px-4 pb-4">
        <div class="flex flex-wrap gap-1.5">
          <For each={props.view.summary}>
            {(item) => (
              <span class="inline-flex items-center gap-1 rounded-full border border-border-weak-base bg-surface-raised-base px-2.5 py-0.5 text-12-medium text-text-base">
                <Icon name={KIND_ICON[item.kind]} size="small" class="text-icon-weak" />
                {item.label}
              </span>
            )}
          </For>
        </div>
        <div class="flex min-h-0 flex-col gap-2 overflow-y-auto">
          <For each={props.view.groups}>
            {(group) => (
              <section
                data-slot="quit-confirm-project"
                class="shrink-0 overflow-hidden rounded-xl border border-border-weak-base bg-surface-raised-base"
              >
                <header class="flex min-w-0 items-center gap-2 border-b border-border-weaker-base px-3 py-2">
                  <Avatar fallback={group.project} size="small" class="size-5 shrink-0 rounded" />
                  <span class="shrink-0 text-13-medium text-text-strong">{group.project}</span>
                  <Show when={group.directory}>
                    <span class="min-w-0 truncate text-11-regular text-text-weaker" title={group.directory}>
                      {group.directory}
                    </span>
                  </Show>
                </header>
                <ul class="flex flex-col py-1">
                  <For each={group.items}>
                    {(item) => (
                      <li class="flex min-w-0 items-start gap-2.5 px-3 py-1.5">
                        <Icon name={KIND_ICON[item.kind]} size="small" class="mt-0.5 shrink-0 text-icon-base" />
                        <div class="flex min-w-0 flex-1 flex-col">
                          <div class="flex min-w-0 items-center gap-2">
                            <span class="min-w-0 truncate text-13-medium text-text-base" title={item.title}>
                              {item.title}
                            </span>
                            <span class="shrink-0 rounded bg-surface-base px-1.5 text-11-regular text-text-weak">
                              {item.kindLabel}
                            </span>
                          </div>
                          <Show when={item.detail}>
                            <span
                              class="min-w-0 truncate text-12-regular text-text-weak"
                              classList={{ "font-mono": item.kind === "shell" }}
                              title={item.detail}
                            >
                              {item.detail}
                            </span>
                          </Show>
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            )}
          </For>
          <Show when={props.view.moreLabel}>
            <span class="px-1 text-12-regular text-text-weak">{props.view.moreLabel}</span>
          </Show>
        </div>
        <div class="flex shrink-0 items-center gap-3 pt-1">
          <span class="min-w-0 flex-1 text-12-regular text-text-weak">{props.view.warning}</span>
          <Button type="button" variant="secondary" size="large" data-autofocus onClick={() => props.onAnswer(false)}>
            {props.view.cancelLabel}
          </Button>
          <Button type="button" variant="primary" size="large" onClick={() => props.onAnswer(true)}>
            {props.view.confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

/** Hosts the main-process quit confirmation inside the app's dialog stack. */
export function QuitConfirmHost() {
  const dialog = useDialog()
  onMount(() => {
    const api = desktopApi
    if (!api.onQuitConfirmRequest || !api.onQuitConfirmDismiss || !api.ackQuitConfirm || !api.answerQuitConfirm) {
      console.warn("[quit-confirm] preload bridge unavailable; main process will use the native dialog")
      return
    }
    const answerQuitConfirm = api.answerQuitConfirm
    let current: string | undefined
    const answer = (id: string, confirmed: boolean, reason: string) => {
      if (current !== id) return
      current = undefined
      console.info(`[quit-confirm] answer id=${id} confirmed=${confirmed} reason=${reason}`)
      void answerQuitConfirm(id, confirmed)
    }
    onCleanup(
      api.onQuitConfirmRequest((request) => {
        const items = request.view.groups.reduce((sum, group) => sum + group.items.length, 0)
        console.info(`[quit-confirm] request id=${request.id} groups=${request.view.groups.length} items=${items}`)
        void api.ackQuitConfirm?.(request.id)
        if (current) answer(current, false, "superseded")
        current = request.id
        dialog.show(
          () => (
            <DialogQuitConfirm
              view={request.view}
              onAnswer={(confirmed) => {
                answer(request.id, confirmed, "button")
                dialog.close()
              }}
            />
          ),
          () => answer(request.id, false, "dismissed"),
        )
      }),
    )
    onCleanup(
      api.onQuitConfirmDismiss((id) => {
        console.info(`[quit-confirm] dismiss id=${id} active=${current === id}`)
        if (current !== id) return
        current = undefined
        dialog.close()
      }),
    )
  })
  return null
}
