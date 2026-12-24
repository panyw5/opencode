import { Icon, type IconProps } from "@opencode-ai/ui/icon"
import { useSearchParams } from "@solidjs/router"
import { createMemo, For, onMount, Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { SectionButton } from "./config-section-button"
import "./config-surfaces.css"

export const CONFIG_PANE_FOCUS_CLASS = "relative z-[1] outline outline-1 -outline-offset-1 outline-border-focus"

export const CORE_CONFIG_SECTIONS = [
  "providers",
  "agents-md",
  "agents",
  "skills",
  "plugins",
  "extensions",
  "mcp",
  "commands",
  "channels",
  "im",
  "claws",
] as const

export type CoreConfigSection = (typeof CORE_CONFIG_SECTIONS)[number]

type ConfigNavItem = {
  id: CoreConfigSection
  icon: IconProps["name"]
  label?: string
  titleKey?: Parameters<ReturnType<typeof useLanguage>["t"]>[0]
  descriptionKey: Parameters<ReturnType<typeof useLanguage>["t"]>[0]
  desktopOnly?: boolean
}

type ConfigNavGroup = {
  labelKey: Parameters<ReturnType<typeof useLanguage>["t"]>[0]
  items: readonly ConfigNavItem[]
}

export const CONFIG_NAV_GROUPS: readonly ConfigNavGroup[] = [
  {
    labelKey: "command.category.workspace",
    items: [
      {
        id: "providers",
        titleKey: "config.providers.title",
        descriptionKey: "config.nav.providersDescription",
        icon: "providers",
      },
      {
        id: "agents-md",
        label: "AGENTS.md",
        descriptionKey: "config.section.agentsMd",
        icon: "review",
      },
      {
        id: "agents",
        titleKey: "config.agents.title",
        descriptionKey: "config.nav.agentsDescription",
        icon: "robot",
      },
      {
        id: "skills",
        titleKey: "config.skills.title",
        descriptionKey: "config.nav.skillsDescription",
        icon: "book",
      },
    ],
  },
  {
    labelKey: "settings.permissions.section.tools",
    items: [
      {
        id: "plugins",
        titleKey: "config.plugins.title",
        descriptionKey: "config.nav.pluginsDescription",
        icon: "code",
      },
      {
        id: "extensions",
        titleKey: "config.extensions.title",
        descriptionKey: "config.nav.extensionsDescription",
        icon: "dot-grid",
      },
      {
        id: "mcp",
        titleKey: "config.mcp.title",
        descriptionKey: "config.nav.mcpDescription",
        icon: "mcp",
      },
      {
        id: "commands",
        titleKey: "config.commands.title",
        descriptionKey: "config.nav.commandsDescription",
        icon: "terminal",
      },
    ],
  },
  {
    labelKey: "config.nav.connections",
    items: [
      {
        id: "channels",
        titleKey: "config.channels.title",
        descriptionKey: "config.nav.channelsDescription",
        icon: "speech-bubble",
      },
      {
        id: "im",
        titleKey: "config.im.title",
        descriptionKey: "config.nav.imDescription",
        icon: "speech-bubble",
      },
      {
        id: "claws",
        titleKey: "config.claws.title",
        descriptionKey: "config.nav.clawsDescription",
        icon: "openclaw",
        desktopOnly: true,
      },
    ],
  },
] as const

const CONFIG_NAV_BY_ID = new Map<CoreConfigSection, ConfigNavItem>(
  CONFIG_NAV_GROUPS.flatMap((group) => group.items).map((item) => [item.id, item]),
)

export function ConfigShellLayout(props: {
  section: string
  clawsEnabled: boolean
  disabled?: boolean
  loadingSource?: "directory" | "suspense"
  focusVisible?: boolean
  focusPane?: "left" | "middle" | "right"
  onPaneMouseDown?: (pane: "left" | "middle" | "right") => void
  onBack?: () => void
  onSelectSection?: (section: CoreConfigSection) => void
  middle: JSX.Element
  right: JSX.Element
}) {
  const language = useLanguage()
  const t = language.t
  const paneFocused = (pane: "left" | "middle" | "right") => !!props.focusVisible && props.focusPane === pane

  return (
    <div
      data-component="config-page"
      data-loading-source={props.loadingSource}
      aria-busy={props.loadingSource ? "true" : undefined}
      class="size-full overflow-hidden bg-background-base"
    >
      <div class="flex h-full min-h-0 flex-col xl:flex-row">
        <aside
          class="shrink-0 xl:w-[204px]"
          classList={{ [CONFIG_PANE_FOCUS_CLASS]: paneFocused("left") }}
          data-config-pane="left"
          data-focused={paneFocused("left") ? "true" : undefined}
          onMouseDown={() => props.onPaneMouseDown?.("left")}
        >
          <div class="flex h-full min-h-0 xl:flex-col">
            <div class="flex shrink-0 items-center gap-2 px-2 xl:px-4 xl:py-4">
              <button
                type="button"
                disabled={props.disabled}
                class="flex size-8 shrink-0 items-center justify-center rounded-lg text-text-weak hover:bg-surface-base-hover hover:text-text-strong"
                onClick={props.onBack}
                aria-label={t("common.goBack")}
              >
                <Icon name="chevron-left" size="small" />
              </button>
              <h1 class="hidden text-16-medium text-text-strong xl:block">{t("config.title")}</h1>
            </div>
            <div class="config-scrollbar flex min-h-0 min-w-0 flex-1 gap-1 overflow-auto p-2 xl:flex-col xl:px-3">
              <For each={CONFIG_NAV_GROUPS}>
                {(group) => (
                  <>
                    <div class="config-category">{t(group.labelKey)}</div>
                    <For each={group.items}>
                      {(item) => (
                        <Show when={!item.desktopOnly || props.clawsEnabled}>
                          <SectionButton
                            current={props.section === item.id}
                            disabled={props.disabled}
                            title={item.titleKey ? t(item.titleKey) : (item.label ?? item.id)}
                            description={t(item.descriptionKey)}
                            icon={item.icon}
                            onClick={() => props.onSelectSection?.(item.id)}
                          />
                        </Show>
                      )}
                    </For>
                  </>
                )}
              </For>
            </div>
          </div>
        </aside>

        <div class="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row">
          <section
            class="h-[35%] shrink-0 lg:h-auto lg:w-[340px] 2xl:w-[380px]"
            classList={{ [CONFIG_PANE_FOCUS_CLASS]: paneFocused("middle") }}
            data-config-pane="middle"
            data-focused={paneFocused("middle") ? "true" : undefined}
            onMouseDown={() => props.onPaneMouseDown?.("middle")}
          >
            {props.middle}
          </section>

          <main
            class="min-h-0 min-w-0 flex-1 overflow-hidden bg-background-base"
            classList={{ [CONFIG_PANE_FOCUS_CLASS]: paneFocused("right") }}
            data-config-pane="right"
            data-focused={paneFocused("right") ? "true" : undefined}
            onMouseDown={() => props.onPaneMouseDown?.("right")}
          >
            {props.right}
          </main>
        </div>
      </div>
    </div>
  )
}

function configPerfSinceClick() {
  const clickAt = (window as Window & { __configNavClickAt?: number }).__configNavClickAt
  if (typeof clickAt !== "number") return "n/a"
  return `${(performance.now() - clickAt).toFixed(1)}ms`
}

export function ConfigShellPending(props: { source: "directory" | "suspense" }) {
  const language = useLanguage()
  const platform = usePlatform()
  const [query] = useSearchParams<{ section?: string }>()
  const clawsEnabled = () => platform.platform === "desktop"

  const activeItem = createMemo(() => {
    const raw = typeof query.section === "string" ? query.section : ""
    const candidate = CONFIG_NAV_BY_ID.get(raw as CoreConfigSection)
    if (candidate && (!candidate.desktopOnly || clawsEnabled())) return candidate
    return CONFIG_NAV_BY_ID.get("providers")!
  })

  onMount(() => {
    console.info(
      `[config-perf] shell-pending mount source=${props.source} section=${activeItem().id} sinceClick=${configPerfSinceClick()}`,
    )
  })

  return (
    <ConfigShellLayout
      section={activeItem().id}
      clawsEnabled={clawsEnabled()}
      disabled
      loadingSource={props.source}
      middle={
        <div class="config-scrollbar flex h-full min-h-0 flex-col overflow-y-auto lg:overflow-hidden">
          <div class="p-4">
            <p role="status" class="text-12-regular text-text-weak">
              {`${language.t("common.loading")}${language.t("common.loading.ellipsis")}`}
            </p>
          </div>
        </div>
      }
      right={<div class="size-full bg-background-base" />}
    />
  )
}
