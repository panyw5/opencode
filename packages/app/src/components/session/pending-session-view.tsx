import { Show } from "solid-js"
import { useParams } from "@solidjs/router"
import { Button } from "@opencode-ai/ui/button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { useLanguage } from "@/context/language"
import type { PendingSessionSubmission } from "@/components/prompt-input/pending-session"

// Slim, non-covering status for the first submission. On the session route the
// optimistic message's status line owns progress; the banner covers the draft
// route (a new worktree, before the message can be shown) and failures
// (retry/edit).
export function PendingSessionBanner(props: { submission: PendingSessionSubmission }) {
  const language = useLanguage()
  const params = useParams()
  const label = () => {
    const phase = props.submission.phase
    if (phase === "creating-worktree") return language.t("prompt.session.status.creatingWorktree")
    if (phase === "sending") return language.t("prompt.session.status.sending")
    return language.t("prompt.session.status.creating")
  }
  return (
    <Show when={props.submission.phase === "failed" || (!params.id && props.submission.phase === "creating-worktree")}>
      <div
        data-component="pending-session"
        data-phase={props.submission.phase}
        class="absolute top-3 inset-x-0 z-10 flex justify-center pointer-events-none"
      >
        <div
          class="pointer-events-auto flex items-center gap-2 rounded-md bg-background-stronger px-3 py-1.5 text-13-regular text-text-weak shadow-border"
          role="status"
        >
          <Show
            when={props.submission.phase !== "failed"}
            fallback={
              <>
                <span class="min-w-0 break-words">{props.submission.error}</span>
                <Button variant="ghost" size="small" onClick={() => props.submission.retry()}>
                  {language.t("prompt.session.retry")}
                </Button>
                <Button variant="ghost" size="small" onClick={() => props.submission.edit()}>
                  {language.t("common.edit")}
                </Button>
              </>
            }
          >
            <Spinner class="size-4" />
            <span>{label()}</span>
          </Show>
        </div>
      </div>
    </Show>
  )
}
