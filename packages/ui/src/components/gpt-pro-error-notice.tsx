import { Show } from "solid-js"
import { gptProDiagnostic, gptProIssue, type GptProIssueContext } from "@opencode-ai/util/gpt-pro-error"
import { Button } from "./button"
import { useI18n } from "../context/i18n"

export function GptProErrorDetails(props: { text: string; testId?: string }) {
  return (
    <pre class="gpt-pro-diagnostic" data-testid={props.testId}>
      {props.text}
    </pre>
  )
}

export function GptProErrorNotice(props: GptProIssueContext & { busy?: boolean; onOpenPage?: () => void }) {
  const t = useI18n().t
  const issue = () => gptProIssue(props)
  const details = () => gptProDiagnostic(props.error)
  const canOpen = () =>
    props.onOpenPage &&
    !["disabled", "owner_busy", "page_capacity", "queue_capacity", "cancelled"].includes(issue()?.code ?? "")
  return (
    <Show when={issue()}>
      {(current) => (
        <section
          data-component="gpt-pro-error-notice"
          data-error-code={current().code}
          data-tone={current().tone}
          role={current().tone === "info" ? "status" : "alert"}
        >
          <p class="gpt-pro-error-notice__title">{t(`ui.tool.gptPro.error.${current().code}.title`)}</p>
          <Show when={t(`ui.tool.gptPro.error.${current().code}.hint`)}>
            {(hint) => <p class="gpt-pro-error-notice__hint">{hint()}</p>}
          </Show>
          <Show when={details() || canOpen()}>
            <div class="gpt-pro-error-notice__body">
              <Show when={details()}>{(text) => <GptProErrorDetails text={text()} />}</Show>
              <Show when={canOpen()}>
                <Button
                  class="gpt-pro-error-notice__open"
                  size="small"
                  variant="ghost"
                  icon="square-arrow-top-right"
                  disabled={props.busy}
                  onClick={() => props.onOpenPage?.()}
                >
                  {t("ui.tool.gptPro.openOriginal")}
                </Button>
              </Show>
            </div>
          </Show>
        </section>
      )}
    </Show>
  )
}
