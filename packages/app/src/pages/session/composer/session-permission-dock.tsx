import { createMemo, For, Show } from "solid-js"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { Button } from "@opencode-ai/ui/button"
import { DockPrompt } from "@opencode-ai/ui/dock-prompt"
import { Icon } from "@opencode-ai/ui/icon"
import { useLanguage } from "@/context/language"
import {
  consultPermissionNotice,
  consultWriteOnceOnly,
  formatExternalPermissionHint,
  parseExternalPermission,
} from "./session-permission-dock-helpers"

export function SessionPermissionDock(props: {
  request: PermissionRequest
  responding: boolean
  automaticFailed?: boolean
  onDecide: (response: "once" | "always" | "reject") => void
}) {
  const language = useLanguage()
  const external = createMemo(() => parseExternalPermission(props.request))
  const consultNotice = () => consultPermissionNotice(props.request)
  const writeOnceOnly = () => consultWriteOnceOnly(props.request)

  const toolDescription = () => {
    const key = `settings.permissions.tool.${props.request.permission}.description`
    const value = language.t(key as Parameters<typeof language.t>[0])
    if (value === key) return ""
    return value
  }

  const browserAction = () => {
    if (!props.request.permission.startsWith("browser_")) return ""
    const action = props.request.metadata?.action
    if (typeof action !== "string") return ""
    const key = `session.permission.browser.action.${action}`
    const value = language.t(key as Parameters<typeof language.t>[0])
    return value === key ? "" : value
  }

  const details = createMemo(() => {
    const agent = external()
    if (agent) return formatExternalPermissionHint(agent)
    return [toolDescription(), browserAction()].filter(Boolean).join(" · ")
  })

  return (
    <DockPrompt
      kind="permission"
      expandLabel={language.t("session.question.expand")}
      collapseLabel={language.t("session.question.collapse")}
      header={
        <div data-slot="permission-row" data-permission-request-id={props.request.id}>
          <span data-slot="permission-icon">
            <Icon name="warning" size="normal" />
          </span>
          <span data-slot="permission-header-title">{language.t("notification.permission.title")}</span>
          <Show when={props.automaticFailed}>
            <span role="status" data-slot="permission-hint">{language.t("session.permission.automaticFailed")}</span>
          </Show>
          <Show when={details()}>
            <span data-slot="permission-hint">{details()}</span>
          </Show>
        </div>
      }
      footer={
        <>
          <div data-slot="permission-footer-actions">
            <Button
              variant="ghost"
              size="large"
              icon="close-small"
              onClick={() => props.onDecide("reject")}
              disabled={props.responding}
            >
              {language.t("ui.permission.deny")}
            </Button>
            <Show when={!external()}>
              <Button
                variant="secondary"
                size="large"
                icon="check-double"
                onClick={() => props.onDecide("always")}
                disabled={props.responding || writeOnceOnly()}
              >
                {language.t("ui.permission.allowAlways")}
              </Button>
            </Show>
            <Button
              variant="primary"
              size="large"
              icon="check"
              onClick={() => props.onDecide("once")}
              disabled={props.responding}
            >
              {language.t("ui.permission.allowOnce")}
            </Button>
          </div>
        </>
      }
    >
      <Show when={consultNotice()}>
        {(notice) => <p class="ml-7 mr-1 mt-2 text-13-regular text-text-strong">{language.t(notice())}</p>}
      </Show>
      <Show when={writeOnceOnly()}>
        <p class="ml-7 mr-1 mt-2 text-12-regular text-text-weak">{language.t("session.permission.consult.onceOnly")}</p>
      </Show>
      <Show
        when={external()}
        fallback={
          <Show when={props.request.patterns.length > 0}>
            <div data-slot="permission-patterns">
              <For each={props.request.patterns}>
                {(pattern) => <code data-slot="permission-pattern">{pattern}</code>}
              </For>
            </div>
          </Show>
        }
      >
        {(agent) => {
          const cliTitle = () => (agent().backend === "cli" ? agent().description : undefined)
          const patterns = () => {
            const current = agent()
            return [...(current.command ? [current.command] : []), ...current.locations]
          }
          const hasMissingDetails = () =>
            !patterns().length && agent().rawInput == null && !agent().content && !agent().description
          const hasExtra = () => agent().rawInput != null || !!agent().content || hasMissingDetails()

          return (
            <>
              <Show when={cliTitle()}>
                <div class="ml-7 mr-1 mt-1 text-13-regular text-text-base [overflow-wrap:anywhere]" dir="auto">
                  {cliTitle()}
                </div>
              </Show>
              <Show when={patterns().length > 0}>
                <div data-slot="permission-patterns" data-wrap="true">
                  <For each={patterns()}>
                    {(pattern) => (
                      <code data-slot="permission-pattern" dir="ltr">
                        {pattern}
                      </code>
                    )}
                  </For>
                </div>
              </Show>
              <Show when={hasExtra()}>
                <div class="ml-7 mr-1 mt-2 flex min-w-0 flex-col gap-1.5 text-13-regular text-text-base [overflow-wrap:anywhere]">
                  <Show when={agent().rawInput != null}>
                    <Show
                      when={agent().collapseInput}
                      fallback={
                        <div>
                          <div class="text-text-weak">{language.t("session.permission.acp.input")}</div>
                          <pre
                            class="mt-1 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-12-regular"
                            dir="ltr"
                            tabIndex={0}
                          >
                            {agent().rawInput}
                          </pre>
                        </div>
                      }
                    >
                      <details>
                        <summary class="cursor-pointer text-12-regular text-text-weak">
                          {language.t("session.permission.acp.input")}
                        </summary>
                        <pre
                          class="mt-1 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-12-regular"
                          dir="ltr"
                          tabIndex={0}
                        >
                          {agent().rawInput}
                        </pre>
                      </details>
                    </Show>
                  </Show>
                  <Show when={agent().content}>
                    <details>
                      <summary class="cursor-pointer text-12-regular text-text-weak">
                        {language.t("session.permission.acp.content")}
                      </summary>
                      <pre
                        class="mt-1 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-12-regular"
                        dir="ltr"
                        tabIndex={0}
                      >
                        {JSON.stringify(agent().content, null, 2)}
                      </pre>
                    </details>
                  </Show>
                  <Show when={hasMissingDetails()}>
                    <span class="text-text-weak">{language.t("session.permission.acp.missing")}</span>
                  </Show>
                </div>
              </Show>
            </>
          )
        }}
      </Show>
    </DockPrompt>
  )
}
