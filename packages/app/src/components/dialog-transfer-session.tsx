import { Show, createMemo, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Avatar } from "@opencode-ai/ui/avatar"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Dialog } from "@opencode-ai/ui/dialog"
import { List } from "@opencode-ai/ui/list"
import { getFilename } from "@opencode-ai/core/util/path"
import { useLanguage } from "@/context/language"
import { getAvatarColors, type LocalProject } from "@/context/layout"
import { errorMessage } from "@/pages/layout/helpers"

type SessionTransferMode = "move" | "copy"

export function DialogTransferSession(props: {
  title: string
  projects: LocalProject[]
  onTransfer: (directory: string, mode: SessionTransferMode) => Promise<void>
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const [state, setState] = createStore({
    directory: "",
    pending: undefined as SessionTransferMode | undefined,
    error: "",
  })
  const projects = createMemo(() => {
    const items = props.projects.map((project) => ({
      directory: project.worktree,
      name: project.name || getFilename(project.worktree) || project.worktree,
      icon: project.icon,
    }))
    const count = new Map<string, number>()
    for (const item of items) count.set(item.name, (count.get(item.name) ?? 0) + 1)
    return items.map((item) => ({ ...item, duplicate: (count.get(item.name) ?? 0) > 1 }))
  })
  const selected = () => projects().find((project) => project.directory === state.directory)
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  async function submit(mode: SessionTransferMode) {
    if (state.pending || !selected()) return
    setState({ pending: mode, error: "" })
    try {
      await props.onTransfer(state.directory, mode)
      if (!disposed) dialog.close()
    } catch (error) {
      if (!disposed) setState({ pending: undefined, error: errorMessage(error, language.t("common.requestFailed")) })
    }
  }

  return (
    <Dialog title={language.t("session.transfer.title")} fit class="!max-h-[min(720px,calc(100dvh-32px))]">
      <div class="flex min-h-0 min-w-0 flex-auto flex-col gap-3 px-3 pb-3">
        <div class="shrink-0 truncate px-2 text-14-medium text-text-base" title={props.title}>
          {props.title}
        </div>
        <div
          class="flex min-h-0 min-w-0 flex-col"
          role="group"
          aria-label={language.t("session.transfer.target")}
          inert={!!state.pending}
        >
          <List
            class="min-h-0"
            style={{ padding: 0 }}
            search={{ autofocus: true, placeholder: language.t("session.transfer.search") }}
            items={projects()}
            key={(project) => project.directory}
            filterKeys={["name", "directory"]}
            current={selected()}
            emptyMessage={projects().length ? undefined : language.t("session.transfer.empty")}
            onSelect={(project) => {
              if (project && !state.pending) setState({ directory: project.directory, error: "" })
            }}
          >
            {(project) => (
              <div class="flex w-full min-w-0 items-center gap-3 pl-1" title={project.directory}>
                <Avatar
                  fallback={project.name}
                  src={project.icon?.override}
                  {...getAvatarColors(project.icon?.color)}
                  class="size-6 shrink-0 rounded"
                />
                <span
                  class="min-w-0 truncate text-14-medium text-text-base"
                  classList={{ "max-w-[45%]": project.duplicate }}
                >
                  {project.name}
                </span>
                <Show when={project.duplicate}>
                  <span class="min-w-0 truncate text-11-regular text-text-weak">{project.directory}</span>
                </Show>
              </div>
            )}
          </List>
        </div>
        <Show when={state.error}>
          <p role="alert" class="shrink-0 text-12-regular text-text-critical-base">
            {state.error}
          </p>
        </Show>
        <div class="flex shrink-0 flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            size="large"
            icon="close-small"
            disabled={!!state.pending}
            onClick={() => dialog.close()}
          >
            {language.t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="large"
            icon="copy"
            disabled={!selected() || !!state.pending}
            onClick={() => void submit("copy")}
          >
            {state.pending === "copy" ? language.t("prompt.loading") : language.t("session.transfer.copy")}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="large"
            icon="arrow-right"
            disabled={!selected() || !!state.pending}
            onClick={() => void submit("move")}
          >
            {state.pending === "move" ? language.t("prompt.loading") : language.t("session.transfer.move")}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
