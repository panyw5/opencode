import { Select } from "@opencode-ai/ui/select"
import { createMemo, createResource, Show, type Component, type JSX } from "solid-js"
import { loadChannelOptions } from "@/context/channel-options-cache"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import {
  executionModeKeys,
  executionModes,
  type ScheduledExecutionChange,
  type ScheduledExecutionFields,
} from "@/utils/scheduled-execution"
import { ScheduledModelSelect } from "./scheduled-model-select"
import { CHANNEL_LABELS, ChannelIcon, loadLocalAgentToggles, readyChannels } from "./session-channel-picker"

type Target = { id: string; label: string }

const wrapTrigger = { height: "auto", "min-height": "34px", "padding-block": "4px" }
const wrapMenu = { "min-width": "min(160px, calc(100vw - 24px))", "max-width": "min(23rem, calc(100vw - 24px))" }
const wrapText = "whitespace-normal text-start [overflow-wrap:anywhere]"

export function ScheduledExecutionSelect(props: {
  field: Component<{ label: string; children: JSX.Element }>
  directory: string
  value: ScheduledExecutionFields
  nativeAgents: string[]
  onChange: (next: ScheduledExecutionChange) => void
}) {
  const sdk = useGlobalSDK()
  const sync = useGlobalSync()
  const language = useLanguage()
  const platform = usePlatform()
  const [local] = createResource(() => loadLocalAgentToggles(platform.cliAgents))
  const project = createMemo(() => (props.directory ? sync.child(props.directory)[0] : undefined))
  const channels = createMemo(() => {
    if (local.loading) return []
    const config = project()?.config
    return readyChannels(config?.agent_backends ? config : sync.data.config, local.latest)
  })
  const targets = createMemo(() => {
    const options: Target[] = [{ id: "opencode", label: language.t("prompt.channel.native") }, ...channels()]
    const id = props.value.acpAdvisor
    if (id && !options.some((item) => item.id === id)) options.push({ id, label: CHANNEL_LABELS[id] ?? id })
    return options
  })
  const advisor = createMemo(() => channels().find((item) => item.id === props.value.acpAdvisor)?.id)
  const [models] = createResource(
    () => {
      const id = advisor()
      if (!props.directory || !id) return false
      const runtime = sdk.forDomain(domainFromDirectory(props.directory))
      return { advisor: id, directory: props.directory, url: runtime.url, client: runtime.client }
    },
    ({ client, ...target }) =>
      loadChannelOptions(target, () =>
        client.agentBackend.channelOptions({ directory: target.directory, advisor: target.advisor }),
      )
        .then((result) => ({ models: result.data?.models ?? [], failed: !result.data }))
        .catch(() => ({ models: [], failed: true })),
  )
  const modelOptions = createMemo(() => {
    const options = models.state === "ready" && advisor() ? (models()?.models ?? []) : []
    const id = props.value.acpModelID
    const saved = id && !options.some((item) => item.id === id)
    return [
      { id: "", name: language.t("scheduled.acp.defaultModel") },
      ...(saved ? [{ id, name: id }] : []),
      ...options,
    ]
  })
  const renderTarget = (item: Target) => (
    <span class="flex min-w-0 items-center gap-2">
      <ChannelIcon id={item.id} class="size-4 shrink-0" />
      <span class={wrapText}>{item.label}</span>
    </span>
  )
  const modeLabel = (mode: ScheduledExecutionFields["executionMode"]) => language.t(executionModeKeys[mode])
  const renderMode = (mode: ScheduledExecutionFields["executionMode"]) => (
    <span class={wrapText}>{modeLabel(mode)}</span>
  )

  return (
    <>
      <props.field label={language.t("scheduled.execution.target")}>
        <Select
          triggerVariant="field"
          triggerProps={{ "aria-label": language.t("scheduled.execution.target") }}
          triggerStyle={wrapTrigger}
          contentStyle={{
            ...wrapMenu,
            "--select-list-max-height": "calc(var(--kb-popper-content-available-height, 100dvh) - 16px)",
          }}
          options={targets()}
          current={targets().find((item) => item.id === (props.value.acpAdvisor || "opencode"))}
          value={(item) => item.id}
          label={(item) => item.label}
          renderValue={renderTarget}
          onSelect={(item) => {
            if (!item) return
            const id = item.id === "opencode" ? "" : item.id
            if (id !== props.value.acpAdvisor) props.onChange({ acpAdvisor: id, acpModelID: "" })
          }}
        >
          {(item) => item && renderTarget(item)}
        </Select>
      </props.field>
      <props.field label={language.t("scheduled.execution")}>
        <Select
          triggerVariant="field"
          triggerProps={{ "aria-label": language.t("scheduled.execution") }}
          triggerStyle={wrapTrigger}
          contentStyle={wrapMenu}
          options={[...executionModes]}
          current={props.value.executionMode}
          label={modeLabel}
          renderValue={renderMode}
          onSelect={(item) => item && props.onChange({ executionMode: item })}
        >
          {(item) => item && renderMode(item)}
        </Select>
      </props.field>
      <Show
        when={props.value.acpAdvisor}
        fallback={
          <>
            <props.field label={language.t("scheduled.agent")}>
              <Select
                triggerVariant="field"
                options={props.nativeAgents}
                current={props.value.agent}
                onSelect={(item) => item && props.onChange({ agent: item })}
              />
            </props.field>
            <props.field label={language.t("scheduled.model")}>
              <ScheduledModelSelect
                value={props.value}
                onChange={({ providerID, modelID, variant }) => props.onChange({ providerID, modelID, variant })}
              />
            </props.field>
          </>
        }
      >
        <props.field label={language.t("scheduled.model")}>
          <Select
            triggerVariant="field"
            triggerProps={{ "aria-label": language.t("scheduled.model") }}
            triggerStyle={wrapTrigger}
            contentStyle={wrapMenu}
            options={modelOptions()}
            current={modelOptions().find((item) => item.id === props.value.acpModelID)}
            value={(item) => `model:${item.id}`}
            label={(item) => item.name}
            renderValue={(item) => <span class={wrapText}>{item.name}</span>}
            onSelect={(item) => item && props.onChange({ acpModelID: item.id })}
          >
            {(item) => item && <span class={wrapText}>{item.name}</span>}
          </Select>
        </props.field>
        <Show when={models.loading || (advisor() && models.state === "ready" && models()?.failed)}>
          <div role="status" class="text-12-regular text-text-weak">
            {language.t(models.loading ? "prompt.channel.loading" : "scheduled.acp.modelsUnavailable")}
          </div>
        </Show>
      </Show>
    </>
  )
}
