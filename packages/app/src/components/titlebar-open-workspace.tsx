import { AppIcon } from "@opencode-ai/ui/app-icon"
import { Button } from "@opencode-ai/ui/button"
import { DropdownMenu } from "@opencode-ai/ui/dropdown-menu"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Spinner } from "@opencode-ai/ui/spinner"
import { showToast } from "@opencode-ai/ui/toast"
import { createMemo, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useOpenApps } from "@/context/open-apps"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { dict as enDict } from "@/i18n/en"
import { getOpenPlan, type OpenApp } from "./session/open-app"

export function TitlebarOpenWorkspace(props: { directory: string }) {
  const platform = usePlatform()
  const server = useServer()
  const language = useLanguage()
  const command = useCommand()
  const { options, preference: current, select } = useOpenApps()
  const [state, setState] = createStore({ opening: false, copiedPath: "" })
  const canOpen = createMemo(() => platform.platform === "desktop" && !!platform.openPath && server.isLocal())
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(copiedTimer))

  const reportError = (action: string, error: unknown) => {
    const description = error instanceof Error ? error.message : String(error)
    console.debug(`[titlebar-open-workspace] ${action} failed error=${description}`)
    showToast({ variant: "error", title: language.t("common.requestFailed"), description })
  }

  const open = async (app: OpenApp) => {
    const directory = props.directory
    if (!directory || state.opening || !canOpen() || !platform.openPath) return
    const plan = getOpenPlan(app, options(), !!platform.openInEditor)
    setState("opening", true)
    console.debug(`[titlebar-open-workspace] open start app=${app} kind=${plan.kind} directory=${directory}`)
    try {
      if (plan.kind === "editor") await platform.openInEditor?.(plan.editor, directory)
      else await platform.openPath(directory, plan.app)
      console.debug(`[titlebar-open-workspace] open complete app=${app} directory=${directory}`)
    } catch (error) {
      reportError("open", error)
    } finally {
      setState("opening", false)
    }
  }

  command.register("session-header.open", () => {
    if (!props.directory || !canOpen()) return []
    return (
      [
        { name: "Ghostty", app: "ghostty" },
        { name: "WezTerm", app: "wezterm" },
      ] as const
    ).map(({ name, app }) => {
      const id = `terminal.open${name}` as const
      return {
        id,
        title: language.t(`command.${id}`),
        description: language.t(`command.${id}.description`),
        keywords:
          language.locale() === "en" ? undefined : `${enDict[`command.${id}`]} ${enDict[`command.${id}.description`]}`,
        category: language.t("command.category.terminal"),
        disabled: !options().some((item) => item.id === app),
        onSelect: () => void open(app),
      }
    })
  })

  const copyPath = async () => {
    const directory = props.directory
    if (!directory) return
    try {
      await navigator.clipboard.writeText(directory)
      console.debug(`[titlebar-open-workspace] copied directory=${directory}`)
      setState("copiedPath", directory)
      clearTimeout(copiedTimer)
      copiedTimer = setTimeout(() => setState("copiedPath", ""), 1_200)
    } catch (error) {
      reportError("copy", error)
    }
  }
  const copyIcon = () => (state.copiedPath === props.directory ? "check" : "copy")

  return (
    <Show when={props.directory}>
      <div class="hidden xl:flex items-center h-[24px] box-border rounded-md border border-border-weak-base bg-surface-panel overflow-hidden">
        <Show
          when={canOpen()}
          fallback={
            <Button
              variant="ghost"
              class="rounded-none h-full py-0 pr-3 pl-0.5 gap-1.5 border-none shadow-none"
              onClick={copyPath}
              aria-label={language.t("session.header.open.copyPath")}
            >
              <Icon name={copyIcon()} size="small" class="text-icon-base" />
              <span class="text-12-regular text-text-strong">{language.t("session.header.open.copyPath")}</span>
            </Button>
          }
        >
          <Button
            variant="ghost"
            class="rounded-none h-full px-0.5 border-none shadow-none disabled:!cursor-default"
            classList={{ "bg-surface-raised-base-active": state.opening }}
            onClick={() => void open(current().id)}
            disabled={state.opening}
            aria-label={language.t("session.header.open.ariaLabel", { app: current().label })}
          >
            <div class="flex size-5 shrink-0 items-center justify-center [&_[data-component=app-icon]]:size-5">
              <Show when={state.opening} fallback={<AppIcon id={current().icon} />}>
                <Spinner class="size-3.5" style={{ color: "var(--icon-base)" }} />
              </Show>
            </div>
          </Button>
          <DropdownMenu gutter={4} placement="bottom-end">
            <DropdownMenu.Trigger
              as={IconButton}
              icon="chevron-down"
              variant="ghost"
              disabled={state.opening}
              class="rounded-none h-full w-[20px] p-0 border-none shadow-none data-[expanded]:bg-surface-raised-base-active disabled:!cursor-default"
              classList={{ "bg-surface-raised-base-active": state.opening }}
              aria-label={language.t("session.header.open.menu")}
            />
            <DropdownMenu.Portal>
              <DropdownMenu.Content class="[&_[data-slot=dropdown-menu-item]]:pl-1 [&_[data-slot=dropdown-menu-radio-item]]:pl-1 [&_[data-slot=dropdown-menu-radio-item]+[data-slot=dropdown-menu-radio-item]]:mt-1">
                <DropdownMenu.Group>
                  <DropdownMenu.GroupLabel class="!px-1 !py-1">
                    {language.t("session.header.openIn")}
                  </DropdownMenu.GroupLabel>
                  <DropdownMenu.RadioGroup class="mt-1" value={current().id}>
                    <For each={options()}>
                      {(app) => (
                        <DropdownMenu.RadioItem
                          value={app.id}
                          disabled={state.opening}
                          onSelect={() => {
                            select(app.id)
                            void open(app.id)
                          }}
                        >
                          <div class="flex size-5 shrink-0 items-center justify-center [&_[data-component=app-icon]]:size-5">
                            <AppIcon id={app.icon} />
                          </div>
                          <DropdownMenu.ItemLabel>{app.label}</DropdownMenu.ItemLabel>
                          <DropdownMenu.ItemIndicator>
                            <Icon name="check-small" size="small" class="text-icon-weak" />
                          </DropdownMenu.ItemIndicator>
                        </DropdownMenu.RadioItem>
                      )}
                    </For>
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.Group>
                <DropdownMenu.Separator />
                <DropdownMenu.Item onSelect={copyPath}>
                  <div class="flex size-5 shrink-0 items-center justify-center">
                    <Icon name={copyIcon()} size="small" class="text-icon-weak" />
                  </div>
                  <DropdownMenu.ItemLabel>{language.t("session.header.open.copyPath")}</DropdownMenu.ItemLabel>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
        </Show>
      </div>
    </Show>
  )
}
