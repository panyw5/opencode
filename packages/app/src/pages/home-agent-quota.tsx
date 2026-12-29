import { Button } from "@opencode-ai/ui/button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js"
import { fetchAgentProfilesSummary, type ProfileSummaryItem } from "@/components/external-agent-profiles-card"
import { formatResetLabel, QUOTA_ADVISORS, useChannelQuotas } from "@/components/channel-quota"
import { ChannelIcon, loadLocalAgentToggles, readyChannels } from "@/components/session-channel-picker"
import { usePlatform } from "@/context/platform"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"

// The Grok and DSH quota probes are agent-wide even though they support multiple profiles.
const PROFILE_QUOTA_ADVISORS = new Set<string>(["codex", "claude", "antigravity"])

function barColor(percent: number) {
  if (percent <= 15) return "var(--border-critical-selected)"
  if (percent <= 35) return "var(--border-warning-selected)"
  return "var(--border-success-selected)"
}

type HomeQuotaCardItem = {
  key: string
  advisor: string
  label: string
  profileID?: string
  profileName?: string
  accountEmail?: string
}

export default function HomeAgentQuota() {
  const language = useLanguage()
  const sync = useGlobalSync()
  const sdk = useGlobalSDK()
  const platform = usePlatform()
  const [local] = createResource(() => loadLocalAgentToggles(platform.cliAgents))
  const [profilesByAdvisor, setProfilesByAdvisor] = createSignal<Record<string, ProfileSummaryItem[]>>({})

  const channels = createMemo(() =>
    readyChannels(sync.data.config, local.latest).filter((item) => QUOTA_ADVISORS.has(item.id)),
  )

  const profileQuotaChannelIDs = createMemo(() =>
    channels()
      .map((item) => item.id)
      .filter((id) => PROFILE_QUOTA_ADVISORS.has(id)),
  )

  createEffect(() => {
    const ids = profileQuotaChannelIDs()
    if (ids.length === 0) {
      setProfilesByAdvisor({})
      return
    }
    let alive = true
    void Promise.all(
      ids.map(async (advisor) => {
        const res = await fetchAgentProfilesSummary(sdk.client, advisor).catch(() => undefined)
        return [advisor, res?.profiles ?? []] as const
      }),
    ).then((entries) => {
      if (!alive) return
      const next: Record<string, ProfileSummaryItem[]> = {}
      for (const [advisor, profiles] of entries) next[advisor] = profiles
      setProfilesByAdvisor(next)
    })
    onCleanup(() => {
      alive = false
    })
  })

  const items = createMemo((): HomeQuotaCardItem[] => {
    const result: HomeQuotaCardItem[] = []
    const byAdvisor = profilesByAdvisor()
    for (const ch of channels()) {
      const profiles = byAdvisor[ch.id] ?? []
      if (PROFILE_QUOTA_ADVISORS.has(ch.id) && profiles.length > 1) {
        let added = 0
        for (const profile of profiles) {
          if (!profile.ready) continue
          added += 1
          result.push({
            key: `${ch.id}:${profile.id}`,
            advisor: ch.id,
            label: ch.label,
            profileID: profile.id,
            profileName: profile.displayName,
            accountEmail: profile.accountEmail,
          })
        }
        if (added === 0) {
          result.push({ key: ch.id, advisor: ch.id, label: ch.label })
        }
      } else {
        const single = profiles.length === 1 ? profiles[0] : undefined
        result.push({
          key: ch.id,
          advisor: ch.id,
          label: ch.label,
          accountEmail: single?.accountEmail,
        })
      }
    }
    return result
  })

  const quotas = useChannelQuotas(
    () => items().map((item) => ({ advisor: item.advisor, profileID: item.profileID })),
    sdk,
  )
  // Agents with live quota first; unavailable ones follow so their short cards stack together.
  const ordered = createMemo(() => {
    const live = (item: HomeQuotaCardItem) => (quotas.quota(item.advisor, item.profileID)?.available ? 0 : 1)
    return items().slice().sort((a, b) => live(a) - live(b))
  })

  return (
    <Show when={items().length > 0}>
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
              console.debug(`[home-agent-quota] refresh all count=${items().length}`)
              for (const item of items()) void quotas.refresh(item.advisor, item.profileID)
            }}
          >
            {language.t("home.agentQuota.refresh")}
          </Button>
        </div>
        <ul class="home-agent-quota-grid">
          <For each={ordered()}>
            {(item) => {
              const quota = () => quotas.quota(item.advisor, item.profileID)
              const subtitle = () => {
                const base = item.profileName || quota()?.plan
                if (item.accountEmail && base) return `${base} · ${item.accountEmail}`
                return item.accountEmail || base
              }
              return (
                <li class="home-agent-quota-card" data-agent-quota={item.key}>
                  <div class="flex items-center justify-between gap-2">
                    <span class="flex min-w-0 items-center gap-2">
                      <ChannelIcon id={item.advisor} class="size-4 shrink-0" />
                      <span class="truncate text-12-regular text-text-strong">{item.label}</span>
                      <Show when={subtitle()}>
                        {(plan) => <span class="truncate text-11-regular text-text-weak">{plan()}</span>}
                      </Show>
                    </span>
                    <Show
                      when={quota()?.available}
                      fallback={
                        <Show
                          when={quotas.loading(item.advisor, item.profileID)}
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
