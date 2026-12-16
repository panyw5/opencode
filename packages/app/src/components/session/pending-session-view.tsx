import { Show } from "solid-js"
import { useParams } from "@solidjs/router"
import { Button } from "@opencode-ai/ui/button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { useLanguage } from "@/context/language"
import type { PendingSessionSubmission } from "@/components/prompt-input/pending-session"

// Slim, non-covering status for the first submission. On the session route the
// timeline's optimistic message owns "sending"; while still on the draft route
// (e.g. awaiting project-task mount before navigation) the banner covers it,
// along with "preparing" and "failed" (retry/edit).
export function PendingSessionBanner(props: { submission: PendingSessionSubmission }) {
  const language = useLanguage()
  const params = useParams()
  return (
    <Show when={props.submission.phase !== "sending" || !params.id}>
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
            <span>
              {props.submission.phase === "sending"
                ? language.t("ui.sessionTurn.status.sending")
                : language.t("prompt.session.preparing")}
            </span>
          </Show>
        </div>
      </div>
    </Show>
  )
}
