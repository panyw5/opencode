import { Button } from "@opencode-ai/ui/button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { createMemo, createResource, For, Show } from "solid-js"
import { formatResetLabel, QUOTA_ADVISORS, useChannelQuotas } from "@/components/channel-quota"
import { ChannelIcon, loadLocalAgentToggles, readyChannels } from "@/components/session-channel-picker"
import { usePlatform } from "@/context/platform"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"

function barColor(percent: number) {
  if (percent <= 15) return "var(--border-critical-selected)"
  if (percent <= 35) return "var(--border-warning-selected)"
  return "var(--border-success-selected)"
}

export default function HomeAgentQuota() {
  const language = useLanguage()
  const sync = useGlobalSync()
  const sdk = useGlobalSDK()
  const platform = usePlatform()
  const [local] = createResource(() => loadLocalAgentToggles(platform.cliAgents))
  const channels = createMemo(() =>
    readyChannels(sync.data.config, local.latest).filter((item) => QUOTA_ADVISORS.has(item.id)),
  )
  const quotas = useChannelQuotas(() => channels().map((item) => item.id), sdk)
  // Agents with live quota first; unavailable ones follow so their short cards stack together.
  const ordered = createMemo(() => {
    const live = (id: string) => (quotas.quota(id)?.available ? 0 : 1)
    return channels().slice().sort((a, b) => live(a.id) - live(b.id))
  })

  return (
    <Show when={channels().length > 0}>
      <section class="home-section min-w-0" aria-labelledby="home-agent-quota">
        <div class="home-section-header flex min-h-8 items-center justify-between gap-3 pb-2">
          <h2 id="home-agent-quota" class="text-13-medium text-text-strong">
            {language.t("home.agentQuota")}
          </h2>
          <Button
            size="small"
            variant="ghost"
            icon="refresh"
            class="px-2 text-11-regular text-text-weak"
            onClick={() => {
              console.debug(`[home-agent-quota] refresh all count=${channels().length}`)
              for (const item of channels()) void quotas.refresh(item.id)
            }}
          >
            {language.t("home.agentQuota.refresh")}
          </Button>
        </div>
        <ul class="home-agent-quota-grid">
          <For each={ordered()}>
            {(item) => {
              const quota = () => quotas.quota(item.id)
              return (
                <li class="home-agent-quota-card" data-agent-quota={item.id}>
                  <div class="flex items-center justify-between gap-2">
                    <span class="flex min-w-0 items-center gap-2">
                      <ChannelIcon id={item.id} class="size-4 shrink-0" />
                      <span class="truncate text-12-regular text-text-strong">{item.label}</span>
                      <Show when={quota()?.plan}>
                        {(plan) => <span class="truncate text-11-regular text-text-weak">{plan()}</span>}
                      </Show>
                    </span>
                    <Show
                      when={quota()?.available}
                      fallback={
                        <Show
                          when={quotas.loading(item.id)}
                          fallback={
                            <span class="text-11-regular text-text-weak">
                              {language.t("home.agentQuota.unavailable")}
                            </span>
                          }
                        >
                          <Spinner class="size-3.5" />
                        </Show>
                      }
                    >
                      <span class="text-11-regular tabular-nums text-text-base">{quota()?.summary}</span>
                    </Show>
                  </div>
                  <Show when={quota()?.available}>
                    <For each={quota()?.windows}>
                      {(win) => {
                        const percent = () => Math.max(0, Math.min(100, Number(win.remainingPercent)))
                        const reset = () => formatResetLabel(win.resetAt, language.intl(), language.t)
                        return (
                          <div class="flex flex-col gap-1">
                            <div class="flex items-baseline justify-between gap-2 text-11-regular">
                              <span class="min-w-0 truncate text-text-weak">{win.label}</span>
                              <span class="flex shrink-0 items-baseline gap-2 tabular-nums">
                                <Show when={reset()}>
                                  {(text) => <span class="text-[10px] text-text-weak">{text()}</span>}
                                </Show>
                                <span class="font-medium text-text-strong">{win.detail ?? `${percent()}%`}</span>
                              </span>
                            </div>
                            <div class="h-1 w-full overflow-hidden rounded-full bg-border-weak-base/60">
                              <div
                                class="h-full rounded-full transition-[width] duration-300"
                                style={{ width: `${percent()}%`, "background-color": barColor(percent()) }}
                              />
                            </div>
                          </div>
                        )
                      }}
                    </For>
                  </Show>
                </li>
              )
            }}
          </For>
        </ul>
      </section>
    </Show>
  )
}
