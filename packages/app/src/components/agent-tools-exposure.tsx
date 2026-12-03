import { createResource, createSignal, For, Show } from "solid-js"
import { Icon } from "@opencode-ai/ui/icon"
import type { Config, OpencodeClient } from "@opencode-ai/sdk/v2/client"
import { useLanguage } from "@/context/language"
import { AgentSettingsCard } from "./agent-settings-layout"
import type { AdvisorID } from "./agent-backend-settings"

type AcpConfig = Extract<NonNullable<NonNullable<Config["agent_backends"]>["claude"]>, { type: "acp" }>
type Group = "present" | "browser" | "task" | "consult"

const GROUPS: Group[] = ["present", "browser", "task", "consult"]

/**
 * Per-agent opt-in list of OpenCode tools offered through the `opencode-tools`
 * MCP bridge. Saved immediately; the selection is independent of the ACP
 * connection draft, and applies to agent sessions started afterwards.
 */
export function AgentToolsExposure(props: {
  advisor: AdvisorID
  client: OpencodeClient
  config: Config
  backend: AcpConfig
  onSave: (patch: Partial<Config>) => Promise<unknown>
}) {
  const { t } = useLanguage()
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal("")
  const [catalog] = createResource(
    () => props.client,
    async (client) => {
      console.info(`[agent-tools.exposure] load catalog advisor=${props.advisor}`)
      const result = await client.agentBackend.tools(undefined, { throwOnError: true })
      console.info(`[agent-tools.exposure] catalog loaded advisor=${props.advisor} count=${result.data.length}`)
      return result.data
    },
  )
  // Reading a failed resource throws, so only read it once it is ready.
  const tools = () => (catalog.state === "ready" ? catalog() : undefined) ?? []
  const selected = () => new Set(props.backend.tools ?? [])

  const commit = async (next: string[]) => {
    if (saving()) return
    setSaving(true)
    setError("")
    console.info(`[agent-tools.exposure] save advisor=${props.advisor} count=${next.length}`)
    try {
      await props.onSave({
        agent_backends: {
          ...props.config.agent_backends,
          [props.advisor]: { ...props.backend, tools: next },
        },
      })
      console.info(`[agent-tools.exposure] saved advisor=${props.advisor}`)
    } catch (cause) {
      console.warn(`[agent-tools.exposure] save failed advisor=${props.advisor} error=${String(cause)}`)
      setError(`${t("agentTools.saveFailed")}: ${String(cause)}`)
    } finally {
      setSaving(false)
    }
  }

  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected())
    if (on) next.add(id)
    else next.delete(id)
    return commit([...next])
  }

  const toggleGroup = (ids: string[], on: boolean) => {
    const next = new Set(selected())
    for (const id of ids) {
      if (on) next.add(id)
      else next.delete(id)
    }
    return commit([...next])
  }

  return (
    <AgentSettingsCard title={t("agentTools.title")} size="wide">
      <p class="text-12-regular text-text-weak">{t("agentTools.description")}</p>
      <Show when={catalog.state === "errored"}>
        <p class="text-12-regular text-text-warning-base" role="alert">
          {t("agentTools.loadFailed")}: {String(catalog.error)}
        </p>
      </Show>
      <Show when={catalog.loading}>
        <p class="text-12-regular text-text-weak">{t("common.loading")}</p>
      </Show>
      <For each={GROUPS}>
        {(group) => {
          const items = () => tools().filter((item) => item.group === group)
          const allOn = () => items().length > 0 && items().every((item) => selected().has(item.id))
          return (
            <Show when={items().length > 0}>
              <div data-agent-tools-group={group} class="space-y-2">
                <div class="flex flex-wrap items-center gap-2">
                  <h4 class="text-12-medium text-text-strong">{t(`agentTools.group.${group}` as never)}</h4>
                  <button
                    type="button"
                    disabled={saving()}
                    class="rounded-md px-1.5 py-0.5 text-11-medium text-text-weak outline-none transition-colors hover:text-text-base focus-visible:ring-2 focus-visible:ring-border-focus disabled:opacity-50"
                    onClick={() =>
                      toggleGroup(
                        items().map((item) => item.id),
                        !allOn(),
                      )
                    }
                  >
                    {allOn() ? t("agentTools.clearGroup") : t("agentTools.selectGroup")}
                  </button>
                </div>
                <Show when={group === "consult"}>
                  <p class="text-11-regular text-text-weak">{t("agentTools.consultNote")}</p>
                </Show>
                <ul class="flex flex-wrap gap-2">
                  <For each={items()}>
                    {(item) => (
                      <li>
                        <button
                          type="button"
                          data-agent-tool={item.id}
                          aria-pressed={selected().has(item.id)}
                          title={item.description}
                          disabled={saving()}
                          class="inline-flex h-7 items-center gap-1.5 rounded-full border px-3 font-mono text-12-regular outline-none transition-colors focus-visible:ring-2 focus-visible:ring-border-focus disabled:opacity-60"
                          classList={{
                            "border-border-interactive-base bg-surface-interactive-weak text-text-strong":
                              selected().has(item.id),
                            "border-border-weak-base text-text-weak hover:border-border-base hover:text-text-base":
                              !selected().has(item.id),
                          }}
                          onClick={() => toggle(item.id, !selected().has(item.id))}
                        >
                          <Show when={selected().has(item.id)}>
                            <Icon name="check-small" size="small" />
                          </Show>
                          {item.id}
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>
          )
        }}
      </For>
      <p class="text-11-regular text-text-weak">{t("agentTools.applies")}</p>
      <Show when={error()}>
        <p class="text-12-regular text-text-warning-base" role="alert">
          {error()}
        </p>
      </Show>
    </AgentSettingsCard>
  )
}
