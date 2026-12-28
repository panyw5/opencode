import { Component, Show, onMount } from "solid-js"
import { useNavigate, useParams } from "@solidjs/router"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Tabs } from "@opencode-ai/ui/tabs"
import { Icon } from "@opencode-ai/ui/icon"
import { Button } from "@opencode-ai/ui/button"
import { showToast } from "@opencode-ai/ui/toast"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { SettingsGeneral } from "./settings-general"
import { SettingsAppearance } from "./settings-appearance"
import { SettingsKeybinds } from "./settings-keybinds"
import { SettingsProviders } from "./settings-providers"
import { SettingsModels } from "./settings-models"
import { SettingsAssistant } from "./settings-assistant"
import { SettingsRemote } from "./settings-remote"
import { SettingsSsh } from "./settings-ssh"
import { SettingsUpdates } from "./settings-updates"
import { createUpdateNotification } from "@/pages/layout/update-notification"
import { preloadRemoteAccess } from "@/remote/access-ui"
import type { ConfigReturnTarget } from "@/pages/config-navigation"

export const DialogSettings: Component<{ returnTarget?: ConfigReturnTarget; defaultTab?: string }> = (props) => {
  const language = useLanguage()
  const platform = usePlatform()
  const navigate = useNavigate()
  const params = useParams()
  const dialog = useDialog()
  const updateAvailable = createUpdateNotification(platform)

  onMount(() => {
    if (platform.remoteAccess) void preloadRemoteAccess(platform.remoteAccess)
  })

  const logoutRemote = async () => {
    try {
      const request = platform.fetch ?? fetch
      const response = await request("/remote/api/logout", { method: "POST", credentials: "same-origin" })
      if (!response.ok) throw new Error("Request failed")
      location.assign("/remote/connect")
    } catch {
      showToast({ title: language.t("settings.remote.logoutFailed") })
    }
  }

  const openConfig = () => {
    console.debug(`[settings-nav] dialog-config pathname=${window.location.pathname} dir=${params.dir ?? "none"}`)
    dialog.close()
    const target = params.dir ? `/${params.dir}/config` : "/config"
    console.debug(
      `[settings-nav] dialog-config navigate target=${target} return=${props.returnTarget?.href ?? "fallback"}`,
    )
    navigate(target, { state: props.returnTarget })
  }

  if (platform.remoteMode) {
    return (
      <Dialog
        size="x-large"
        title={language.t("settings.tab.general")}
        transition
        class="settings-dialog remote-settings-dialog"
      >
        <div data-component="remote-settings" class="flex min-h-0 flex-1 flex-col">
          <div data-slot="remote-settings-general" class="flex min-h-0 flex-1 flex-col overflow-hidden">
            <SettingsGeneral hideHeading />
          </div>
          <div class="flex shrink-0 items-center justify-between gap-3 border-t border-border-weak-base px-4 py-3">
            <span class="text-11-regular text-text-weak">v{platform.version}</span>
            <Button
              data-action="remote-settings-logout"
              size="small"
              variant="ghost"
              onClick={() => void logoutRemote()}
            >
              {language.t("settings.remote.logout")}
            </Button>
          </div>
        </div>
      </Dialog>
    )
  }

  return (
    <Dialog
      size="x-large"
      transition
      class="settings-dialog"
      containerStyle={{ height: "min(calc(100dvh - 32px), 760px)" }}
    >
      <Tabs orientation="vertical" variant="settings" defaultValue={props.defaultTab ?? "general"} class="h-full settings-dialog">
        <Tabs.List>
          <div class="flex flex-col justify-between h-full w-full">
            <div class="flex flex-col gap-3 w-full pt-3">
              <div class="flex flex-col gap-3">
                <div class="flex flex-col gap-1.5">
                  <Tabs.SectionTitle>{language.t("settings.section.desktop")}</Tabs.SectionTitle>
                  <div class="flex flex-col gap-1.5 w-full">
                    <Tabs.Trigger value="general">
                      <Icon name="sliders" />
                      {language.t("settings.tab.general")}
                    </Tabs.Trigger>
                    <Tabs.Trigger value="appearance">
                      <Icon name="eye" />
                      {language.t("settings.general.section.appearance")}
                    </Tabs.Trigger>
                    <Tabs.Trigger value="shortcuts">
                      <Icon name="keyboard" />
                      {language.t("settings.tab.shortcuts")}
                    </Tabs.Trigger>
                    <Show when={!platform.remoteMode}>
                      <Tabs.Trigger value="config" onClick={openConfig}>
                        <Icon name="settings-gear" />
                        {language.t("settings.tab.goConfig")}
                      </Tabs.Trigger>
                    </Show>
                    <Show when={platform.sshServers}>
                      <Tabs.Trigger value="ssh" data-tab="ssh">
                        <Icon name="server" />
                        {language.t("settings.ssh.title")}
                      </Tabs.Trigger>
                    </Show>
                    <Show when={platform.remoteAccess}>
                      <Tabs.Trigger value="remote">
                        <Icon name="wifi" />
                        {language.t("settings.remote.title")}
                      </Tabs.Trigger>
                    </Show>
                    <Show when={platform.getUpdaterState}>
                      <Tabs.Trigger value="updates">
                        <Icon name="arrow-down-to-line" />
                        <span class="flex-1 text-left truncate">{language.t("settings.tab.updates")}</span>
                        <Show when={updateAvailable()}>
                          <span
                            data-slot="settings-updates-tab-dot"
                            aria-hidden="true"
                            class="shrink-0 size-1.5 rounded-full bg-[var(--blue-light-9)]"
                          />
                        </Show>
                      </Tabs.Trigger>
                    </Show>
                  </div>
                </div>

                <Show when={!platform.remoteMode}>
                  <div class="flex flex-col gap-1.5">
                    <Tabs.SectionTitle>{language.t("settings.section.server")}</Tabs.SectionTitle>
                    <div class="flex flex-col gap-1.5 w-full">
                      <Tabs.Trigger value="providers">
                        <Icon name="providers" />
                        {language.t("settings.providers.title")}
                      </Tabs.Trigger>
                      <Tabs.Trigger value="models">
                        <Icon name="models" />
                        {language.t("settings.models.title")}
                      </Tabs.Trigger>
                      <Tabs.Trigger value="assistant">
                        <Icon name="bubble-5" />
                        {language.t("settings.assistant.title")}
                      </Tabs.Trigger>
                    </div>
                  </div>
                </Show>
              </div>
            </div>
            <div class="flex flex-col gap-1 pl-1 py-1 text-12-medium text-text-weak">
              <span>{language.t("app.name.desktop")}</span>
              <span class="text-11-regular">v{platform.version}</span>
            </div>
          </div>
        </Tabs.List>
        <Tabs.Content value="general" class="no-scrollbar">
          <SettingsGeneral />
        </Tabs.Content>
        <Tabs.Content value="appearance" class="no-scrollbar min-w-0">
          <SettingsAppearance />
        </Tabs.Content>
        <Tabs.Content value="shortcuts" class="no-scrollbar">
          <SettingsKeybinds />
        </Tabs.Content>
        <Show when={!platform.remoteMode}>
          <Tabs.Content value="config" class="no-scrollbar" />
          <Tabs.Content value="providers" class="no-scrollbar">
            <SettingsProviders />
          </Tabs.Content>
          <Tabs.Content value="models" class="no-scrollbar">
            <SettingsModels />
          </Tabs.Content>
          <Tabs.Content value="assistant" class="no-scrollbar">
            <SettingsAssistant />
          </Tabs.Content>
        </Show>
        <Show when={platform.sshServers}>
          <Tabs.Content value="ssh" class="no-scrollbar">
            <SettingsSsh />
          </Tabs.Content>
        </Show>
        <Show when={platform.remoteAccess}>
          <Tabs.Content value="remote" class="no-scrollbar">
            <SettingsRemote />
          </Tabs.Content>
        </Show>
        <Show when={platform.getUpdaterState}>
          <Tabs.Content value="updates" class="no-scrollbar">
            <SettingsUpdates />
          </Tabs.Content>
        </Show>
      </Tabs>
    </Dialog>
  )
}
