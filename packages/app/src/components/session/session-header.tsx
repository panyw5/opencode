import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { Tooltip, TooltipKeybind } from "@opencode-ai/ui/tooltip"
import { createMemo, Show, type JSX } from "solid-js"
import { createMediaQuery } from "@solid-primitives/media"
import { Portal } from "solid-js/web"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { focusTerminalById } from "@/pages/session/helpers"
import { browserApi } from "@/pages/session/browser-panel"
import { useSessionLayout } from "@/pages/session/session-layout"
import { decode64 } from "@/utils/base64"
import { useComponentMountProfile } from "@/utils/component-mount-profile"
import { SessionPanelMenu } from "./session-panel-menu"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { DialogCurrentSessionGraph } from "@/components/session-graph/dialog"

export function SessionHeader(props: { status: JSX.Element; activeTerminal: () => string | undefined }) {
  const dialog = useDialog()
  const layout = useLayout()
  const command = useCommand()
  const server = useServer()
  const platform = usePlatform()
  const tabletWidth = createMediaQuery("(max-width: 1439px)")
  const singlePanel = () => platform.platform === "web" && tabletWidth()
  const language = useLanguage()
  const { params, view } = useSessionLayout()

  useComponentMountProfile(() => ({
    name: "SessionHeader",
    session: params.id,
    workspace: decode64(params.dir) ?? "",
    surface: "session",
  }))

  const toggleTerminal = () => {
    const next = !view().terminal.opened()
    view().terminal.toggle()
    if (!next) return

    const id = props.activeTerminal()
    if (!id) return
    focusTerminalById(id)
  }

  const projectDirectory = () => decode64(params.dir) ?? ""
  const rightMount = createMemo(() => document.getElementById("opencode-titlebar-right"))

  return (
    <Show when={rightMount()}>
      {(mount) => (
        <Portal mount={mount()}>
          <div class="flex items-center gap-2">
            <Tooltip placement="bottom" value={language.t("status.popover.trigger")}>
              {props.status}
            </Tooltip>
            <div class="flex items-center gap-1">
              <Show when={params.id}>
                <Tooltip value={language.t("sessionGraph.family")} placement="bottom">
                  <Button
                    variant="ghost"
                    class="titlebar-icon w-8 h-8 p-0 box-border shrink-0"
                    aria-label={language.t("sessionGraph.family")}
                    data-action="session-graph-family"
                    disabled={!params.id}
                    onClick={() => {
                      console.debug(
                        `[session-graph] opening current entry source=${params.id} directory=${projectDirectory()}`,
                      )
                      dialog.show(() => (
                        <DialogCurrentSessionGraph directory={projectDirectory()} sessionID={params.id!} />
                      ))
                    }}
                  >
                    <Icon name="fork" size="normal" />
                  </Button>
                </Tooltip>
              </Show>
              <Show when={!platform.remoteMode}>
                <TooltipKeybind
                  title={language.t("command.terminal.toggle")}
                  keybind={command.keybind("terminal.toggle")}
                >
                  <Button
                    variant="ghost"
                    class="group/terminal-toggle titlebar-icon w-8 h-8 p-0 box-border shrink-0"
                    onClick={toggleTerminal}
                    aria-label={language.t("command.terminal.toggle")}
                    aria-expanded={view().terminal.opened()}
                    aria-controls="terminal-panel"
                  >
                    <Icon size="normal" name={view().terminal.opened() ? "terminal-active" : "terminal"} />
                  </Button>
                </TooltipKeybind>

                <Show when={browserApi()}>
                  <TooltipKeybind
                    title={language.t("command.browser.toggle")}
                    keybind={command.keybind("browser.toggle")}
                  >
                    <Button
                      variant="ghost"
                      class="group/browser-toggle titlebar-icon w-8 h-8 p-0 box-border shrink-0"
                      onClick={() => view().browser.toggle()}
                      aria-label={language.t("command.browser.toggle")}
                      aria-expanded={view().browser.opened()}
                      aria-controls="browser-panel"
                    >
                      <Icon size="normal" name={view().browser.opened() ? "globe-active" : "globe"} />
                    </Button>
                  </TooltipKeybind>
                </Show>
              </Show>

              <SessionPanelMenu
                panels={[
                  {
                    id: "fileTree",
                    icon: "file-tree",
                    opened: () => layout.fileTree.opened() && !(singlePanel() && layout.rightPanel.wide()),
                    toggle: () => {
                      if (singlePanel() && layout.rightPanel.wide()) {
                        layout.rightPanel.select("none")
                        layout.fileTree.open()
                        return
                      }
                      layout.fileTree.toggle()
                    },
                  },
                  {
                    id: "filePreview",
                    icon: "file",
                    opened: () => view().filePreview.opened(),
                    toggle: () => view().filePreview.toggle(),
                  },
                  {
                    id: "review",
                    icon: "review",
                    opened: () => view().reviewPanel.opened(),
                    toggle: () => view().reviewPanel.toggle(),
                  },
                  ...(!platform.remoteMode && server.isLocal() && platform.gitStatus
                    ? [
                        {
                          id: "git",
                          icon: "branch",
                          opened: () => layout.rightPanel.active() === "git",
                          toggle: () => layout.rightPanel.toggle("git"),
                        } as const,
                      ]
                    : []),
                ]}
              />
            </div>
          </div>
        </Portal>
      )}
    </Show>
  )
}
