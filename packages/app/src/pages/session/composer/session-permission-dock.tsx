import { createMemo, For, Show } from "solid-js"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { Button } from "@opencode-ai/ui/button"
import { DockPrompt } from "@opencode-ai/ui/dock-prompt"
import { Icon } from "@opencode-ai/ui/icon"
import { useLanguage } from "@/context/language"

function record(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined
}

export function SessionPermissionDock(props: {
  request: PermissionRequest
  responding: boolean
  onDecide: (response: "once" | "always" | "reject") => void
}) {
  const language = useLanguage()
  const acp = createMemo(() => {
    const metadata = props.request.metadata
    if (props.request.permission !== "external_agent_tool" || metadata?.backend !== "acp") return
    const tool = record(metadata.toolCall)
    const field = (key: string): unknown => (tool ? Reflect.get(tool, key) : undefined)
    const locations = field("locations")
    const content = field("content")
    const title = text(field("title"))
    const input = field("rawInput")
    return {
      advisor: text(metadata.advisor),
      title: title === field("toolCallId") ? undefined : title,
      kind: text(field("kind")),
      locations: Array.isArray(locations)
        ? locations.flatMap((item: unknown) => {
            const location = record(item)
            if (!location) return []
            const path = text(Reflect.get(location, "path"))
            const line = Reflect.get(location, "line")
            return path ? [typeof line === "number" ? `${path}:${line}` : path] : []
          })
        : [],
      input: input == null ? undefined : typeof input === "string" ? input : JSON.stringify(input, null, 2),
      content: Array.isArray(content) && content.length ? content : undefined,
    }
  })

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
    const agent = acp()
    if (agent) return [agent.advisor, "ACP", agent.kind].filter(Boolean).join(" · ")
    return [toolDescription(), browserAction()].filter(Boolean).join(" · ")
  })

  return (
    <DockPrompt
      kind="permission"
      expandLabel={language.t("session.question.expand")}
      collapseLabel={language.t("session.question.collapse")}
      header={
        <div data-slot="permission-row">
          <span data-slot="permission-icon">
            <Icon name="warning" size="normal" />
          </span>
          <span data-slot="permission-header-title">{language.t("notification.permission.title")}</span>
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
            <Show when={!acp()}>
              <Button
                variant="secondary"
                size="large"
                icon="check-double"
                onClick={() => props.onDecide("always")}
                disabled={props.responding}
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
      <Show
        when={acp()}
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
        {(agent) => (
          <div class="ml-7 mr-1 mt-1 flex min-w-0 flex-col gap-2 text-13-regular text-text-base [overflow-wrap:anywhere]">
            <Show when={agent().title}>
              <div dir="auto">{agent().title}</div>
            </Show>
            <For each={agent().locations}>
              {(location) => <code class="whitespace-pre-wrap font-mono" dir="ltr">{location}</code>}
            </For>
            <Show when={agent().input != null}>
              <div>
                <div class="text-text-weak">{language.t("session.permission.acp.input")}</div>
                <pre class="max-h-40 overflow-auto whitespace-pre-wrap font-mono" dir="ltr" tabIndex={0}>
                  {agent().input}
                </pre>
              </div>
            </Show>
            <Show when={agent().content}>
              <details>
                <summary class="cursor-pointer">{language.t("session.permission.acp.content")}</summary>
                <pre class="max-h-40 overflow-auto whitespace-pre-wrap font-mono" dir="ltr" tabIndex={0}>
                  {JSON.stringify(agent().content, null, 2)}
                </pre>
              </details>
            </Show>
            <Show when={!agent().title && !agent().locations.length && agent().input == null && !agent().content}>
              <span>{language.t("session.permission.acp.missing")}</span>
            </Show>
          </div>
        )}
      </Show>
    </DockPrompt>
  )
}
