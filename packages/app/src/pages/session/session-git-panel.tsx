import { Button } from "@opencode-ai/ui/button"
import { Checkbox } from "@opencode-ai/ui/checkbox"
import { FileIcon } from "@opencode-ai/ui/file-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { createEffect, createMemo, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform, type GitPanelStatus } from "@/context/platform"
import { PanelCollapseButton } from "@/pages/session/panel-collapse-button"

type Change = GitPanelStatus["files"][number]

function pathParts(path: string) {
  const slash = path.lastIndexOf("/")
  return { name: path.slice(slash + 1), parent: path.slice(0, slash) }
}

const indeterminateIcon = (
  <svg viewBox="0 0 12 12" fill="none" width="10" height="10" xmlns="http://www.w3.org/2000/svg">
    <path d="M3 6H9" stroke="currentColor" stroke-width="1.5" stroke-linecap="square" />
  </svg>
)

// Clicking anywhere on a row toggles it; clicks on the checkbox itself are handled by Kobalte.
const fromCheckbox = (event: MouseEvent) =>
  event.target instanceof Element && !!event.target.closest('[data-component="checkbox"]')

export function SessionGitPanel(props: { directory: string }) {
  const platform = usePlatform()
  const layout = useLayout()
  const language = useLanguage()
  const t = language.t
  const [groups, setGroups] = createStore({
    trackedOpen: true,
    untrackedOpen: true,
  })
  // Git status is panel-local UI state, not a resource that can suspend the route.
  const [status, setStatus] = createStore({
    repo: undefined as GitPanelStatus | null | undefined,
    loading: true,
    error: undefined as string | undefined,
  })
  let disposed = false
  onCleanup(() => (disposed = true))

  const loadStatus = async (reason: "open" | "refresh" | "commit" | "commitPush" | "push") => {
    if (disposed) return
    const started = performance.now()
    console.debug(`[session-git] status start reason=${reason}`)
    setStatus({ loading: true, error: undefined })
    try {
      const next = (await platform.gitStatus?.(props.directory)) ?? null
      if (disposed) return
      setStatus("repo", reconcile(next, { key: "path" }))
      console.debug(`[session-git] status ready reason=${reason} files=${next?.files.length ?? 0}`)
    } catch (err) {
      if (disposed) return
      setStatus("error", err instanceof Error ? err.message : String(err))
      console.debug(`[session-git] status failed reason=${reason}`)
    } finally {
      if (!disposed) setStatus("loading", false)
      console.debug(
        `[session-git] status settled reason=${reason} disposed=${disposed} ms=${Math.round(performance.now() - started)}`,
      )
    }
  }
  onMount(() => void loadStatus("open"))

  const repo = () => status.repo
  const gitForm = createMemo(() => {
    const root = repo()?.root
    if (!root) return
    console.debug(`[session-git] bind form worktree=${root}`)
    return layout.gitForm(root)
  })
  const form = () => gitForm()?.[0]
  createEffect(
    on(
      () => form()?.busy,
      (busy, previous) => {
        if (previous && !busy) void loadStatus("refresh")
      },
    ),
  )

  const selected = (file: Change) => form()?.overrides[`/${file.path}`] ?? !file.untracked
  const files = () => repo()?.files ?? []
  const selectedFiles = () => files().filter(selected)
  const available = () => !form()?.busy && !status.loading && status.error === undefined && !!repo()?.branch
  const canCommit = () => available() && !!form()?.message.trim() && selectedFiles().length > 0
  const canPush = () => available() && !!repo()?.upstream
  const refresh = () => {
    if (!status.loading && !form()?.busy) void loadStatus("refresh")
  }

  const run = async (mode: "commit" | "commitPush" | "push") => {
    if ((mode !== "push" && !canCommit()) || (mode !== "commit" && !canPush())) return
    const current = repo()
    const draft = gitForm()
    if (!current?.branch || !draft || !platform.gitCommit || !platform.gitPush) return
    const [form, setForm] = draft
    const branch = current.branch
    const upstream = current.upstream
    const message = form.message.trim()
    const paths = selectedFiles().map((entry) => entry.path)
    let committed = false
    setForm({ busy: true, notice: undefined })
    try {
      if (mode !== "push") {
        await platform.gitCommit(props.directory, { paths, message, branch })
        committed = true
        setForm("message", "")
        setForm("overrides", reconcile({}))
        console.debug(`[session-git] cleared committed form worktree=${current.root}`)
      }
      if (mode !== "commit" && upstream) await platform.gitPush(props.directory, { branch, upstream })
      setForm("notice", {
        text: mode === "commit" ? t("session.git.committed") : t("session.git.pushed", { upstream: upstream ?? "" }),
      })
    } catch (err) {
      setForm("notice", {
        text: committed
          ? t("session.git.pushAfterCommitError")
          : t(mode === "push" ? "session.git.pushError" : "session.git.commitError"),
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setForm("busy", false)
    }
  }

  const group = (untracked: boolean) => {
    const entries = () => files().filter((entry) => entry.untracked === untracked)
    const count = () => entries().filter(selected).length
    const open = () => (untracked ? groups.untrackedOpen : groups.trackedOpen)
    const name = () => t(untracked ? "session.git.untracked" : "session.git.tracked")
    return (
      <Show when={entries().length > 0}>
        <section class="mb-1" aria-label={name()}>
          <div
            class="mx-1 flex h-8 cursor-pointer select-none items-center gap-1.5 rounded-md px-1 text-12-medium text-text-weak hover:bg-[color-mix(in_srgb,var(--text-strong)_9%,transparent)]"
            onClick={(event) => {
              if (fromCheckbox(event)) return
              setGroups(untracked ? "untrackedOpen" : "trackedOpen", !open())
            }}
          >
            <span class="grid size-5 shrink-0 place-items-center text-icon-weak" aria-hidden="true">
              <Icon name={open() ? "chevron-down" : "chevron-right"} size="small" />
            </span>
            <Checkbox
              hideLabel
              style={{ gap: "0" }}
              checked={count() === entries().length}
              indeterminate={count() > 0 && count() < entries().length}
              icon={count() > 0 && count() < entries().length ? indeterminateIcon : undefined}
              disabled={form()?.busy}
              onChange={(checked) => {
                gitForm()?.[1]("overrides", (previous) => ({
                  ...previous,
                  ...Object.fromEntries(entries().map((entry) => [`/${entry.path}`, checked])),
                }))
              }}
            >
              {name()}
            </Checkbox>
            <button
              type="button"
              class="min-w-0 flex-1 truncate text-left focus-visible:outline-none"
              aria-expanded={open()}
            >
              {name()}
            </button>
            <span class="grid h-4 min-w-4 place-items-center rounded-full bg-surface-raised-base px-1.5 text-11-medium tabular-nums text-text-base">
              {entries().length}
            </span>
          </div>
          <Show when={open()}>
            <For each={entries()}>
              {(entry) => {
                const path = pathParts(entry.path)
                return (
                  <div
                    class="mx-1 flex h-7 cursor-pointer items-center gap-2 rounded-md pl-7 pr-2 text-12-regular hover:bg-[color-mix(in_srgb,var(--text-strong)_9%,transparent)] focus-within:bg-[color-mix(in_srgb,var(--text-strong)_9%,transparent)]"
                    title={entry.path}
                    onClick={(event) => {
                      if (fromCheckbox(event) || form()?.busy) return
                      gitForm()?.[1]("overrides", `/${entry.path}`, !selected(entry))
                    }}
                  >
                    <Checkbox
                      hideLabel
                      style={{ gap: "0" }}
                      checked={selected(entry)}
                      disabled={form()?.busy}
                      onChange={(checked) => gitForm()?.[1]("overrides", `/${entry.path}`, checked)}
                    >
                      {entry.path}
                    </Checkbox>
                    <FileIcon node={{ path: entry.path, type: "file" }} class="size-4 shrink-0" />
                    <span class="min-w-0 shrink-0 truncate text-text-strong">{path.name}</span>
                    <span class="min-w-0 flex-1 truncate text-text-weak">{path.parent}</span>
                    <span
                      class="w-4 shrink-0 text-center text-11-medium"
                      classList={{ "text-text-success-base": entry.untracked, "text-text-info-base": !entry.untracked }}
                      title={entry.status}
                    >
                      {entry.untracked ? "U" : entry.status.trim()}
                    </span>
                  </div>
                )
              }}
            </For>
          </Show>
        </section>
      </Show>
    )
  }

  return (
    <div
      data-component="session-git-panel"
      aria-busy={status.loading || form()?.busy}
      class="flex size-full min-h-0 min-w-0 flex-col bg-background-base"
    >
      <header class="shrink-0 pt-2">
        <div class="flex h-10 items-center gap-2 px-3 pb-2">
          <div class="flex min-w-0 flex-1 items-baseline gap-2">
            <span class="shrink-0 text-16-medium text-text-strong">{t("session.git.title")}</span>
            <span class="min-w-0 truncate text-12-regular text-text-weak" title={repo()?.root ?? props.directory}>
              {(repo()?.root ?? props.directory).split(/[/\\]/).filter(Boolean).at(-1)}
            </span>
          </div>
          <Tooltip placement="bottom" value={t("session.git.refresh")}>
            <IconButton
              icon="refresh"
              variant="ghost"
              class="h-7 w-7 shrink-0"
              aria-label={t("session.git.refresh")}
              disabled={status.loading || form()?.busy}
              onClick={refresh}
            />
          </Tooltip>
          <PanelCollapseButton panel="git" />
        </div>
        <Show when={repo()}>
          {(data) => (
            <div class="flex h-9 min-w-0 items-center gap-2 border-b border-border-weaker-base px-3 text-12-regular">
              <Icon name="branch" size="small" class="shrink-0 text-icon-weak" />
              <span class="min-w-0 truncate text-12-medium text-text-strong" title={data().branch ?? undefined}>
                {data().branch ?? t("session.git.detached")}
              </span>
              <span class="min-w-0 flex-1 truncate text-text-weak" title={data().upstream ?? undefined}>
                {data().upstream ?? t("session.git.noUpstream")}
              </span>
              <Show when={data().upstream}>
                <span class="shrink-0 tabular-nums text-text-weak">
                  ↓{data().behind} ↑{data().ahead}
                </span>
                <Button
                  size="small"
                  variant="ghost"
                  icon="arrow-up"
                  disabled={!canPush()}
                  onClick={() => void run("push")}
                >
                  {t("session.git.push")}
                </Button>
              </Show>
            </div>
          )}
        </Show>
      </header>

      <div class="min-h-0 flex-1 overflow-auto py-1">
        <Show when={status.loading && repo() === undefined}>
          <div class="grid p-6 place-items-center">
            <Spinner />
          </div>
        </Show>
        <Show when={status.error}>
          {(error) => (
            <p role="alert" class="m-3 break-words text-12-regular text-text-weak">
              {t("session.git.statusError")}: {error()}
            </p>
          )}
        </Show>
        <Show when={repo() === null && !status.error}>
          <p class="m-3 text-12-regular text-text-weak">{t("session.git.noRepository")}</p>
        </Show>
        <Show when={repo() && !files().length}>
          <p class="m-3 text-12-regular text-text-weak">{t("session.git.clean")}</p>
        </Show>
        {group(false)}
        {group(true)}
      </div>

      <Show when={repo()}>
        <footer class="shrink-0 px-3 pb-3 pt-1">
          <Show when={form()?.notice}>
            {(notice) => (
              <div
                role={notice().error ? "alert" : "status"}
                class="mb-2 max-h-24 overflow-auto break-words text-12-regular text-text-weak"
              >
                <span class="text-text-strong">{notice().text}</span>
                <Show when={notice().error}>{(error) => <div class="mt-1 whitespace-pre-wrap">{error()}</div>}</Show>
              </div>
            )}
          </Show>
          <form
            data-slot="git-commit-box"
            class="border border-border-weak-base bg-background-stronger px-3 pb-2.5 pt-3 transition-colors focus-within:border-border-strong-base"
            onSubmit={(event) => {
              event.preventDefault()
              void run("commit")
            }}
          >
            <textarea
              aria-label={t("session.git.message")}
              placeholder={t("session.git.message")}
              class="block h-20 w-full resize-none bg-transparent px-1 py-0.5 text-13-regular text-text-strong outline-none placeholder:text-text-weak"
              value={form()?.message ?? ""}
              disabled={form()?.busy || !repo()?.branch}
              onInput={(event) => gitForm()?.[1]("message", event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.isComposing) return
                event.preventDefault()
                event.stopPropagation()
                void run("commit")
              }}
            />
            <div class="mt-1.5 flex flex-wrap items-center justify-end gap-2">
              <Show when={form()?.busy}>
                <Spinner class="mr-auto" />
              </Show>
              <Button
                type="button"
                size="small"
                variant="ghost"
                disabled={!canCommit() || !canPush()}
                onClick={() => void run("commitPush")}
              >
                {t("session.git.commitPush")}
              </Button>
              <Button type="submit" size="small" variant="primary" disabled={!canCommit()}>
                {t("session.git.commit", { count: selectedFiles().length })}
              </Button>
            </div>
          </form>
        </footer>
      </Show>
    </div>
  )
}
