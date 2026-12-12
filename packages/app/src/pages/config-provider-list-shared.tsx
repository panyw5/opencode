import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { Icon } from "@opencode-ai/ui/icon"
import { createMemo, Match, Show, Switch, type JSX } from "solid-js"
import { ExtraAgentBrandIcon } from "@/components/extra-agent-brand-icon"
// App artwork from openai.com/codex and gemini.google.com, bundled for offline use.
import codex from "../../../ui/src/assets/icons/agent/codex.png"
import gemini from "../../../ui/src/assets/icons/agent/gemini.png"
import mistral from "../../../ui/src/assets/icons/agent/mistral.svg"
import type { ConfigProviderItem } from "./config-provider-list"
import "./config-provider-list.css"

export const CONFIG_MIDDLE_ITEM_CLASS =
  "config-list-entry group relative flex w-full cursor-pointer items-start justify-between gap-3 overflow-hidden px-4 py-3 text-left motion-safe:transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus"
export const CONFIG_MIDDLE_ITEM_ACTIVE_CLASS = "bg-surface-base-active"
export const CONFIG_MIDDLE_ITEM_INACTIVE_CLASS = "hover:bg-surface-base-hover"

function providerSdkBadge(item: ConfigProviderItem) {
  if (!item.sdk) return undefined
  if (!item.custom) return { label: item.name, icon: item.id }

  const sdk = item.sdk.toLowerCase()
  const identity = `${item.id} ${item.name}`.toLowerCase()

  if (identity.includes("deepseek")) return { label: "DeepSeek", icon: "deepseek" }
  if (identity.includes("anthropic") || identity.includes("claude") || sdk.includes("anthropic")) {
    return { label: "Claude Code", icon: "anthropic" }
  }
  if (item.id === "openai") return { label: "OpenAI", icon: "openai" }
  if (identity.includes("codex") || sdk === "@ai-sdk/openai") {
    return { label: "Codex", icon: "codex" }
  }
  if (sdk.includes("openai")) return { label: "OpenAI", icon: "openai" }
  if (sdk.includes("google")) return { label: "Google", icon: "google" }
  if (sdk.includes("xai")) return { label: "xAI", icon: "xai" }
  if (sdk.includes("mistral")) return { label: "Mistral", icon: "mistral" }

  return { label: item.sdk.replace(/^@ai-sdk\//, ""), icon: item.id }
}

function ProviderMark(props: { id: string }) {
  return (
    <span
      data-provider-mark={props.id}
      class="flex size-5 shrink-0 items-center justify-center text-text-strong"
      aria-hidden="true"
    >
      <Switch fallback={<ProviderIcon id={props.id} />}>
        <Match when={props.id === "codex"}>
          <img src={codex} alt="" />
        </Match>
        <Match when={props.id === "google" || props.id === "gemini"}>
          <img src={gemini} alt="" />
        </Match>
        <Match when={props.id === "mistral"}>
          <img src={mistral} alt="" />
        </Match>
        <Match when={props.id === "anthropic" || props.id === "claude"}>
          <ExtraAgentBrandIcon id="claude" />
        </Match>
        <Match when={props.id === "deepseek"}>
          <ExtraAgentBrandIcon id="dsh" />
        </Match>
      </Switch>
    </span>
  )
}

export function ProviderListButton(props: {
  active: boolean
  disabled?: boolean
  item: ConfigProviderItem
  models: string
  onClick: () => void
  extra?: JSX.Element
}) {
  const badge = createMemo(() => providerSdkBadge(props.item))
  const press = (event: KeyboardEvent) => {
    if (props.disabled) return
    if (event.key !== "Enter" && event.key !== " ") return
    event.preventDefault()
    props.onClick()
  }

  return (
    <div
      data-config-provider-item
      role="button"
      tabIndex={props.disabled ? -1 : 0}
      aria-disabled={props.disabled}
      aria-pressed={props.active}
      class="flex min-h-16 cursor-pointer items-center gap-3 px-4 py-3 text-left motion-safe:transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      onClick={() => {
        if (props.disabled) return
        props.onClick()
      }}
      onKeyDown={press}
    >
      <ProviderMark id={badge()?.icon ?? props.item.id} />
      <div class="min-w-0 flex-1">
        <div class="truncate text-14-medium text-text-strong" title={props.item.id}>
          {props.item.id}
        </div>
        <div class="mt-0.5 truncate text-12-regular text-text-weak">
          <Show when={badge()}>{(value) => <>{value().label} · </>}</Show>
          {props.models}
        </div>
      </div>
      <Show when={props.extra}>
        <div
          class="flex shrink-0 items-center"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {props.extra}
        </div>
      </Show>
      <Icon name="chevron-right" size="small" class="shrink-0 text-text-weak" />
    </div>
  )
}
