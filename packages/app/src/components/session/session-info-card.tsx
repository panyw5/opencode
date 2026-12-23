import type { Session } from "@opencode-ai/sdk/v2/client"
import { DiffChanges } from "@opencode-ai/ui/diff-changes"
import { Icon } from "@opencode-ai/ui/icon"
import { Show, createMemo, onMount } from "solid-js"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"

/** Drop internal routing markers (`[im:name]`, `[scheduled]`) from session titles for display. */
export const cleanSessionTitle = (value: string) => {
  const stripped = value.replace(/^\[im:[^\]]*\]\s*/, "").replace(/^\[scheduled\]\s*/, "")
  return stripped || value
}

export type SessionInfoCardProps = {
  sessionID: string
  directory: string
  title?: string
  summary?: Session["summary"]
  projectName: string
}

/**
 * Overview card shown in hover popovers (session tab bar and sidebar session list):
 * full wrapped title, owning project, git branch, and diff stats.
 */
export function SessionInfoCard(props: SessionInfoCardProps) {
  const globalSync = useGlobalSync()
  const language = useLanguage()
  const [child] = globalSync.child(props.directory, { bootstrap: false })
  const session = createMemo(() => (child.session ?? []).find((item) => item.id === props.sessionID))
  const title = createMemo(() => {
    const raw = session()?.title || props.title
    return raw ? cleanSessionTitle(raw) : language.t("session.tab.session")
  })

  // Cold background sessions may not be loaded in the directory's session list yet,
  // so fetch the session record (including line-change summary) on demand when opened.
  onMount(() => {
    if (session() || props.summary) return
    console.debug(`[session-info-card] ensure session id=${props.sessionID} dir=${props.directory}`)
    void globalSync.session.info
      .ensure(props.directory, props.sessionID)
      .then((value) =>
        console.debug(
          `[session-info-card] ensure done id=${props.sessionID} found=${!!value} summary=${value?.summary ? `${value.summary.additions}/${value.summary.deletions}` : "none"}`,
        ),
      )
      .catch((err: unknown) =>
        console.debug(
          `[session-info-card] ensure failed id=${props.sessionID} err=${err instanceof Error ? err.message : String(err)}`,
        ),
      )
  })

  // `vcs` is only populated for git repositories, so a branch implies git.
  const branch = createMemo(() => child.vcs?.branch)
  const changes = createMemo(() => {
    const summary = session()?.summary ?? props.summary
    if (!summary || summary.additions + summary.deletions <= 0) return undefined
    return { additions: summary.additions, deletions: summary.deletions, files: summary.files }
  })

  return (
    <div
      data-component="session-tab-info"
      data-session-id={props.sessionID}
      class="flex flex-col gap-2 px-1.5 pb-0.5 pt-1"
    >
      <div class="line-clamp-3 break-words text-13-medium text-text-strong" title={title()}>
        {title()}
      </div>
      <div class="flex min-w-0 flex-wrap items-center gap-1.5">
        <span
          data-slot="session-tab-info-project"
          class="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full py-0.5 pl-1.5 pr-2.5 text-11-medium text-text-base"
          title={props.directory}
        >
          <Icon name="folder" size="small" class="shrink-0" />
          <span class="min-w-0 truncate">{props.projectName}</span>
        </span>
        <Show when={branch()}>
          {(name) => (
            <span
              data-slot="session-tab-info-branch"
              class="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full py-0.5 pl-1.5 pr-2.5 text-11-medium text-text-base"
              title={name()}
            >
              <Icon name="branch" size="small" class="shrink-0" />
              <span class="min-w-0 truncate">{name()}</span>
            </span>
          )}
        </Show>
        <Show when={changes()}>
          {(value) => (
            <span
              data-slot="session-tab-info-changes"
              class="inline-flex items-center gap-1 rounded-full py-0.5 pl-1.5 pr-2.5 text-11-medium text-text-base"
              title={language.t("session.tab.info.files", { count: String(value().files) })}
            >
              <Icon name="review" size="small" class="shrink-0" />
              <DiffChanges changes={value()} />
            </span>
          )}
        </Show>
      </div>
    </div>
  )
}
