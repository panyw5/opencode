import { useNavigate } from "@solidjs/router"
import { onCleanup, onMount } from "solid-js"
import { createMediaQuery } from "@solid-primitives/media"
import { useCommand, type CommandOption, type CommandSource } from "@/context/command"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { previewSelectedLines } from "@opencode-ai/ui/pierre/selection-bridge"
import { useFile, selectionFromLines, type FileSelection, type SelectedLineRange } from "@/context/file"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useLocal } from "@/context/local"
import { usePermission } from "@/context/permission"
import { usePrompt } from "@/context/prompt"
import { useComposerAttachments } from "@/components/prompt-input/use-composer-attachments"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { usePlatform } from "@/context/platform"
import { sessionTabsTargetHref, useSessionTabs } from "@/context/session-tabs"
import { useTerminal } from "@/context/terminal"
import { DialogSelectFile } from "@/components/dialog-select-file"
import { DialogSelectModel } from "@/components/dialog-select-model"
import { DialogSelectMcp } from "@/components/dialog-select-mcp"
import { DialogSelectSkill } from "@/components/dialog-select-skill"
import { supportsForkMap, supportsNativeHistoryFork } from "@/components/session-graph/fork-state"
import { showToast } from "@opencode-ai/ui/toast"
import { findLast } from "@opencode-ai/core/util/array"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { createSessionTabs } from "@/pages/session/helpers"
import { extractPromptFromParts } from "@/utils/prompt"
import type { Message, UserMessage } from "@opencode-ai/sdk/v2"
import { useSessionLayout } from "@/pages/session/session-layout"
import { closeFocusedBrowserTab } from "@/browser/close-tab"
import { decode64 } from "@/utils/base64"
import { compareMessages, resolveMessage } from "@/utils/message-order"
import { dict as enDict } from "@/i18n/en"
import { SESSION_HOOK_CONTROL_COMMANDS, sessionHookControlInput } from "./session-hook-controls"
import { resolveNewSessionDirectory, shouldPreferSidebarForNewSession } from "@/pages/layout/helpers"
import { PROMPT_CONTEXT_REQUEST_EVENT, type PromptContextRequest } from "@/pages/session/prompt-context-request"

export type SessionCommandContext = {
  navigateMessageByOffset: (offset: number) => void
  setActiveMessage: (message: UserMessage | undefined) => void
  focusInput: () => void
  explicitMessages: () => Message[]
  visibleUserMessages: () => UserMessage[]
  review?: () => boolean
  openForkMap: () => void
}

const withCategory = (category: string) => {
  return (option: Omit<CommandOption, "category">): CommandOption => ({
    ...option,
    category,
  })
}

export const useSessionCommands = (actions: SessionCommandContext) => {
  const command = useCommand()
  const dialog = useDialog()
  const file = useFile()
  const language = useLanguage()
  const local = useLocal()
  const permission = usePermission()
  const prompt = usePrompt()
  const attachments = useComposerAttachments()
  const sdk = useSDK()
  const sync = useSync()
  const platform = usePlatform()
  const terminal = useTerminal()
  const layout = useLayout()
  const navigate = useNavigate()
  const { params, tabs, view } = useSessionLayout()

  type DictKey = keyof typeof enDict
  const kw = (...keys: DictKey[]) => (language.locale() === "en" ? undefined : keys.map((k) => enDict[k]).join(" "))

  const info = () => {
    const id = params.id
    if (!id) return
    return sync.session.get(id)
  }
  const hasReview = () => !!params.id
  const normalizeTab = (tab: string) => {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }
  const isDesktop = createMediaQuery(platform.platform === "web" ? "(min-width: 1024px)" : "(min-width: 768px)")
  const tabState = createSessionTabs({
    tabs,
    pathFromTab: file.pathFromTab,
    normalizeTab,
    review: actions.review,
    hasReview,
    canClose: () => isDesktop() && view().filePreview.opened(),
  })
  const activeFileTab = tabState.activeFileTab
  const closableTab = tabState.closableTab

  const projectDirectory = () => decode64(params.dir) ?? ""
  const sessionTabs = useSessionTabs()
  const newSessionDirectory = (source?: CommandSource) =>
    resolveNewSessionDirectory({
      sessionDirectory: info()?.directory,
      routeDirectory: sdk.directory || projectDirectory(),
      sidebarDirectory: layout.sidebar.project(),
      preferSidebar: shouldPreferSidebarForNewSession(source, layout.sidebar.opened()),
    })

  const messages = () => actions.explicitMessages()
  const userMessages = () => actions.visibleUserMessages()

  const showAllFiles = () => {
    if (layout.fileTree.tab() !== "changes") return
    layout.fileTree.setTab("all")
  }

  const selectionPreview = (path: string, selection: FileSelection) => {
    const content = file.get(path)?.content?.content
    if (!content) return undefined
    return previewSelectedLines(content, { start: selection.startLine, end: selection.endLine })
  }

  const addSelectionToContext = (path: string, selection: FileSelection) => {
    const preview = selectionPreview(path, selection)
    attachments.add({ kind: "selection", path, selection, preview }, { source: "selection-command" })
  }

  // File viewers (including extension viewers like WLS) request prompt
  // references through a window event — they have no access to this scope.
  onMount(() => {
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<PromptContextRequest>).detail
      if (!detail || typeof detail.path !== "string" || detail.path === "") return
      if (detail.directory !== undefined && detail.directory !== sdk.directory) return
      const normalized = file.normalize(detail.path)
      if (!normalized) {
        console.warn(`[prompt-context] rejected path=${detail.path}`)
        return
      }
      const range = detail.selection
      if (range && range.startLine > 0 && range.endLine >= range.startLine) {
        const selection = selectionFromLines({ start: range.startLine, end: range.endLine })
        attachments.add(
          {
            kind: "selection",
            path: normalized,
            selection,
            preview: typeof detail.preview === "string" ? detail.preview : selectionPreview(normalized, selection),
          },
          { source: "context-event" },
        )
        console.debug(
          `[prompt-context] added selection session=${params.id ?? "none"} path=${normalized} lines=${selection.startLine}-${selection.endLine}`,
        )
        return
      }
      attachments.add({ kind: "file", path: normalized }, { source: "context-event" })
      console.debug(`[prompt-context] added file session=${params.id ?? "none"} path=${normalized}`)
    }
    window.addEventListener(PROMPT_CONTEXT_REQUEST_EVENT, onRequest)
    onCleanup(() => window.removeEventListener(PROMPT_CONTEXT_REQUEST_EVENT, onRequest))
  })

  const canAddSelectionContext = () => {
    const tab = activeFileTab()
    if (!tab) return false
    const path = file.pathFromTab(tab)
    if (!path) return false
    return file.selectedLines(path) != null
  }

  const navigateMessageByOffset = actions.navigateMessageByOffset
  const setActiveMessage = actions.setActiveMessage
  const focusInput = actions.focusInput

  const sessionCommand = withCategory(language.t("command.category.session"))
  const fileCommand = withCategory(language.t("command.category.file"))
  const contextCommand = withCategory(language.t("command.category.context"))
  const viewCommand = withCategory(language.t("command.category.view"))
  const terminalCommand = withCategory(language.t("command.category.terminal"))
  const modelCommand = withCategory(language.t("command.category.model"))
  const projectCommand = withCategory(language.t("command.category.project"))
  const mcpCommand = withCategory(language.t("command.category.mcp"))
  const agentCommand = withCategory(language.t("command.category.agent"))
  const permissionsCommand = withCategory(language.t("command.category.permissions"))

  const isAutoAcceptActive = () => {
    const sessionID = params.id
    if (sessionID) return permission.isAutoAccepting(sessionID, sdk.directory)
    return permission.isAutoAcceptingDirectory(sdk.directory)
  }

  const setSessionHookControls = async (enabled: boolean) => {
    const sessionID = params.id
    if (!sessionID) return

    await sdk.client.session.hookControl({
      sessionID,
      pluginHookControlInput: sessionHookControlInput(enabled),
    })
  }

  command.register("session", () => {
    const share =
      sync.data.config.share === "disabled"
        ? []
        : [
            sessionCommand({
              id: "session.share",
              title: info()?.share?.url
                ? language.t("session.share.copy.copyLink")
                : language.t("command.session.share"),
              description: info()?.share?.url
                ? language.t("toast.session.share.success.description")
                : language.t("command.session.share.description"),
              keywords: kw("command.session.share", "command.session.share.description"),
              slash: "share",
              disabled: !params.id,
              onSelect: async () => {
                if (!params.id) return

                const write = (value: string) => {
                  const body = typeof document === "undefined" ? undefined : document.body
                  if (body) {
                    const textarea = document.createElement("textarea")
                    textarea.value = value
                    textarea.setAttribute("readonly", "")
                    textarea.style.position = "fixed"
                    textarea.style.opacity = "0"
                    textarea.style.pointerEvents = "none"
                    body.appendChild(textarea)
                    textarea.select()
                    const copied = document.execCommand("copy")
                    body.removeChild(textarea)
                    if (copied) return Promise.resolve(true)
                  }

                  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
                  if (!clipboard?.writeText) return Promise.resolve(false)
                  return clipboard.writeText(value).then(
                    () => true,
                    () => false,
                  )
                }

                const copy = async (url: string) => {
                  console.debug(`[session-share] copy url session=${params.id}`)
                  const ok = await write(url)
                  if (!ok) {
                    console.debug(`[session-share] copy url failed session=${params.id}`)
                    showToast({
                      title: language.t("toast.session.share.copyFailed.title"),
                      variant: "error",
                    })
                    return
                  }
                  console.debug(`[session-share] copied url session=${params.id}`)
                }

                const existing = info()?.share?.url
                if (existing) {
                  await copy(existing)
                  return
                }

                const url = await sdk.client.session
                  .share({ sessionID: params.id })
                  .then((res) => res.data?.share?.url)
                  .catch(() => undefined)
                if (!url) {
                  showToast({
                    title: language.t("toast.session.share.failed.title"),
                    description: language.t("toast.session.share.failed.description"),
                    variant: "error",
                  })
                  return
                }

                await copy(url)
              },
            }),
            sessionCommand({
              id: "session.unshare",
              title: language.t("command.session.unshare"),
              description: language.t("command.session.unshare.description"),
              keywords: kw("command.session.unshare", "command.session.unshare.description"),
              slash: "unshare",
              disabled: !params.id || !info()?.share?.url,
              onSelect: async () => {
                if (!params.id) return
                await sdk.client.session
                  .unshare({ sessionID: params.id })
                  .then(() =>
                    showToast({
                      title: language.t("toast.session.unshare.success.title"),
                      description: language.t("toast.session.unshare.success.description"),
                      variant: "success",
                    }),
                  )
                  .catch(() =>
                    showToast({
                      title: language.t("toast.session.unshare.failed.title"),
                      description: language.t("toast.session.unshare.failed.description"),
                      variant: "error",
                    }),
                  )
              },
            }),
          ]

    const commands = [
      sessionCommand({
        id: "session.new",
        title: language.t("command.session.new"),
        keywords: kw("command.session.new"),
        keybind: "mod+shift+s",
        slash: "new",
        onSelect: (source) => {
          const sidebarOpened = layout.sidebar.opened()
          const directory = newSessionDirectory(source)
          console.debug(
            `[session-new] source=${source ?? "session-command"} session=${params.id || "none"} session-directory=${info()?.directory || "none"} sdk-directory=${sdk.directory || "none"} route-directory=${projectDirectory() || "none"} sidebar-project=${layout.sidebar.project() || "none"} sidebar-opened=${sidebarOpened} prefer-sidebar=${shouldPreferSidebarForNewSession(source, sidebarOpened)} target=${directory || "none"}`,
          )
          if (!directory) return
          const draft = sessionTabs.createDraft(directory, source ?? "menu")
          navigate(sessionTabsTargetHref({ type: "draft", ...draft }))
          layout.sidebar.close()
        },
      }),
      fileCommand({
        id: "file.open",
        title: language.t("command.file.open"),
        description: language.t("session.header.searchFiles"),
        keywords: kw("command.file.open"),
        keybind: "mod+p",
        slash: "open",
        onSelect: () =>
          dialog.showForOwner(() => <DialogSelectFile mode="files" onOpenFile={showAllFiles} />, {
            modal: false,
            preventScroll: false,
          }),
      }),
      projectCommand({
        id: "project.copyPath",
        title: language.t("command.project.copyPath"),
        description: language.t("command.project.copyPath.description"),
        keywords: kw("command.project.copyPath", "command.project.copyPath.description"),
        disabled: !projectDirectory(),
        onSelect: () => {
          const directory = projectDirectory()
          if (!directory) return
          console.debug(`[project-command] copy path dir=${directory}`)
          navigator.clipboard
            .writeText(directory)
            .then(() => {
              console.debug(`[project-command] copied path dir=${directory}`)
            })
            .catch((err: unknown) => {
              console.debug(
                `[project-command] copy path failed dir=${directory} err=${err instanceof Error ? err.message : String(err)}`,
              )
              showToast({
                variant: "error",
                title: language.t("common.requestFailed"),
                description: err instanceof Error ? err.message : String(err),
              })
            })
        },
      }),
      fileCommand({
        id: "tab.close",
        title: language.t("command.tab.close"),
        keywords: kw("command.tab.close"),
        keybind: "mod+w",
        disabled:
          !closableTab() &&
          !params.id &&
          !params.draftID &&
          !(view().browser.opened() && layout.browserTabs.tabs().length > 0),
        onSelect: (source) => {
          if (closeFocusedBrowserTab(source, command.trigger)) return
          const tab = closableTab()
          console.debug(
            `[tab-close] source=${source ?? "unknown"} session=${params.id ?? params.draftID ?? "none"} preview=${view().filePreview.opened()} desktop=${isDesktop()} stored=${tabState.activeTab()} target=${tab ?? "session"}`,
          )
          if (!tab) {
            if (source === "keybind") command.trigger("sessionTabs.close", source)
            return
          }
          tabs().close(tab)
        },
      }),
      contextCommand({
        id: "context.addSelection",
        title: language.t("command.context.addSelection"),
        description: language.t("command.context.addSelection.description"),
        keywords: kw("command.context.addSelection", "command.context.addSelection.description"),
        keybind: "mod+shift+l",
        disabled: !canAddSelectionContext(),
        onSelect: () => {
          const tab = activeFileTab()
          if (!tab) return
          const path = file.pathFromTab(tab)
          if (!path) return

          const range = file.selectedLines(path) as SelectedLineRange | null | undefined
          if (!range) {
            showToast({
              title: language.t("toast.context.noLineSelection.title"),
              description: language.t("toast.context.noLineSelection.description"),
            })
            return
          }

          addSelectionToContext(path, selectionFromLines(range))
        },
      }),
      viewCommand({
        id: "terminal.toggle",
        title: language.t("command.terminal.toggle"),
        keywords: kw("command.terminal.toggle"),
        keybind: "ctrl+`",
        slash: "terminal",
        onSelect: () => view().terminal.toggle(),
      }),
      viewCommand({
        id: "browser.toggle",
        title: language.t("command.browser.toggle"),
        keywords: kw("command.browser.toggle"),
        keybind: "mod+alt+b",
        slash: "browser",
        onSelect: () => view().browser.toggle(),
      }),
      viewCommand({
        id: "review.toggle",
        title: language.t("command.review.toggle"),
        keywords: kw("command.review.toggle"),
        keybind: "mod+shift+r",
        onSelect: () => view().reviewPanel.toggle(),
      }),
      viewCommand({
        id: "filePreview.toggle",
        title: language.t("command.filePreview.toggle"),
        keywords: kw("command.filePreview.toggle"),
        onSelect: () => view().filePreview.toggle(),
      }),
      viewCommand({
        id: "fileTree.toggle",
        title: language.t("command.fileTree.toggle"),
        keywords: kw("command.fileTree.toggle"),
        keybind: "mod+\\",
        onSelect: () => layout.fileTree.toggle(),
      }),
      viewCommand({
        id: "input.focus",
        title: language.t("command.input.focus"),
        keywords: kw("command.input.focus"),
        keybind: "ctrl+l",
        onSelect: focusInput,
      }),
      terminalCommand({
        id: "terminal.new",
        title: language.t("command.terminal.new"),
        description: language.t("command.terminal.new.description"),
        keywords: kw("command.terminal.new", "command.terminal.new.description"),
        keybind: "ctrl+alt+t",
        onSelect: () => {
          if (terminal.all().length > 0) terminal.new()
          view().terminal.open()
        },
      }),
      sessionCommand({
        id: "message.previous",
        keybindScope: "session",
        title: language.t("command.message.previous"),
        description: language.t("command.message.previous.description"),
        keywords: kw("command.message.previous", "command.message.previous.description"),
        keybind: "mod+arrowup",
        disabled: !params.id,
        onSelect: () => navigateMessageByOffset(-1),
      }),
      sessionCommand({
        id: "message.next",
        keybindScope: "session",
        title: language.t("command.message.next"),
        description: language.t("command.message.next.description"),
        keywords: kw("command.message.next", "command.message.next.description"),
        keybind: "mod+arrowdown",
        disabled: !params.id,
        onSelect: () => navigateMessageByOffset(1),
      }),
      modelCommand({
        id: "model.choose",
        title: language.t("command.model.choose"),
        description: language.t("command.model.choose.description"),
        keywords: kw("command.model.choose", "command.model.choose.description"),
        keybind: "mod+'",
        slash: "model",
        onSelect: () => dialog.showForOwner(() => <DialogSelectModel model={local.model} />),
      }),
      mcpCommand({
        id: "mcp.toggle",
        title: language.t("command.mcp.toggle"),
        description: language.t("command.mcp.toggle.description"),
        keywords: kw("command.mcp.toggle", "command.mcp.toggle.description"),
        keybind: "mod+;",
        slash: "mcp",
        onSelect: () => dialog.showForOwner(() => <DialogSelectMcp />),
      }),
      withCategory(language.t("command.category.skill"))({
        id: "skill.list",
        title: language.t("command.skill.list"),
        description: language.t("command.skill.list.description"),
        keywords: kw("command.skill.list", "command.skill.list.description"),
        keybind: "mod+shift+;",
        onSelect: () => dialog.showForOwner(() => <DialogSelectSkill />),
      }),
      agentCommand({
        id: "agent.cycle",
        title: language.t("command.agent.cycle"),
        description: language.t("command.agent.cycle.description"),
        keywords: kw("command.agent.cycle", "command.agent.cycle.description"),
        keybind: "mod+.",
        slash: "agent",
        onSelect: () => local.agent.move(1),
      }),
      agentCommand({
        id: "agent.cycle.reverse",
        title: language.t("command.agent.cycle.reverse"),
        description: language.t("command.agent.cycle.reverse.description"),
        keywords: kw("command.agent.cycle.reverse", "command.agent.cycle.reverse.description"),
        keybind: "shift+mod+.",
        onSelect: () => local.agent.move(-1),
      }),
      modelCommand({
        id: "model.variant.cycle",
        title: language.t("command.model.variant.cycle"),
        description: language.t("command.model.variant.cycle.description"),
        keywords: kw("command.model.variant.cycle", "command.model.variant.cycle.description"),
        keybind: "shift+mod+d",
        onSelect: () => local.model.variant.cycle(),
      }),
      permissionsCommand({
        id: "permissions.autoaccept",
        title: isAutoAcceptActive()
          ? language.t("command.permissions.autoaccept.disable")
          : language.t("command.permissions.autoaccept.enable"),
        keywords: kw("command.permissions.autoaccept.enable", "command.permissions.autoaccept.disable"),
        keybind: "mod+shift+a",
        disabled: false,
        onSelect: () => {
          const sessionID = params.id
          if (sessionID) permission.toggleAutoAccept(sessionID, sdk.directory)
          else permission.toggleAutoAcceptDirectory(sdk.directory)

          const active = sessionID
            ? permission.isAutoAccepting(sessionID, sdk.directory)
            : permission.isAutoAcceptingDirectory(sdk.directory)
          showToast({
            title: active
              ? language.t("toast.permissions.autoaccept.on.title")
              : language.t("toast.permissions.autoaccept.off.title"),
            description: active
              ? language.t("toast.permissions.autoaccept.on.description")
              : language.t("toast.permissions.autoaccept.off.description"),
          })
        },
      }),
      sessionCommand({
        id: "session.hooks.disable",
        title: language.t("command.session.hooks.disable"),
        description: language.t("command.session.hooks.disable.description"),
        keywords: kw("command.session.hooks.disable", "command.session.hooks.disable.description"),
        slash: SESSION_HOOK_CONTROL_COMMANDS.stop,
        disabled: !params.id,
        onSelect: async () => {
          try {
            await setSessionHookControls(false)
            showToast({
              title: language.t("toast.session.hooks.disabled.title"),
              description: language.t("toast.session.hooks.disabled.description"),
            })
          } catch {
            showToast({
              title: language.t("toast.session.hooks.failed.title"),
              description: language.t("toast.session.hooks.failed.description"),
            })
          }
        },
      }),
      sessionCommand({
        id: "session.hooks.enable",
        title: language.t("command.session.hooks.enable"),
        description: language.t("command.session.hooks.enable.description"),
        keywords: kw("command.session.hooks.enable", "command.session.hooks.enable.description"),
        slash: SESSION_HOOK_CONTROL_COMMANDS.resume,
        disabled: !params.id,
        onSelect: async () => {
          try {
            await setSessionHookControls(true)
            showToast({
              title: language.t("toast.session.hooks.enabled.title"),
              description: language.t("toast.session.hooks.enabled.description"),
            })
          } catch {
            showToast({
              title: language.t("toast.session.hooks.failed.title"),
              description: language.t("toast.session.hooks.failed.description"),
            })
          }
        },
      }),
      sessionCommand({
        id: "session.undo",
        title: language.t("command.session.undo"),
        description: language.t("command.session.undo.description"),
        keywords: kw("command.session.undo", "command.session.undo.description"),
        slash: "undo",
        disabled:
          !!info()?.external || !params.id || userMessages().length === 0 || sync.session.revert.pending(params.id),
        onSelect: async () => {
          const sessionID = params.id
          if (!sessionID) return
          const directory = sdk.directory
          const previousDraft = JSON.stringify(prompt.current())
          const revert = info()?.revert?.messageID
          const boundary = revert
            ? (resolveMessage(messages(), revert) ?? resolveMessage(userMessages(), revert))
            : undefined
          const message = findLast(userMessages(), (x) => !boundary || compareMessages(x, boundary) < 0)
          if (!message) return
          const parts = sync.data.part[message.id]
          const restored = parts ? extractPromptFromParts(parts, { directory }) : undefined
          await sync.session.revert.change({ sessionID, messageID: message.id })
          if (params.id !== sessionID || sdk.directory !== directory) return
          if (restored && JSON.stringify(prompt.current()) === previousDraft) prompt.set(restored)
          const priorMessage = findLast(userMessages(), (x) => compareMessages(x, message) < 0)
          setActiveMessage(priorMessage)
        },
      }),
      sessionCommand({
        id: "session.redo",
        title: language.t("command.session.redo"),
        description: language.t("command.session.redo.description"),
        keywords: kw("command.session.redo", "command.session.redo.description"),
        slash: "redo",
        disabled:
          !!info()?.external || !params.id || !info()?.revert?.messageID || sync.session.revert.pending(params.id),
        onSelect: async () => {
          const sessionID = params.id
          if (!sessionID) return
          const directory = sdk.directory
          const previousDraft = JSON.stringify(prompt.current())
          const revertMessageID = info()?.revert?.messageID
          if (!revertMessageID) return
          const boundary = resolveMessage(messages(), revertMessageID) ??
            resolveMessage(userMessages(), revertMessageID) ?? {
              id: revertMessageID,
            }
          const allUsers = messages().filter((message) => message.role === "user") as UserMessage[]
          const nextMessage = allUsers.find((x) => compareMessages(x, boundary) > 0)
          if (!nextMessage) {
            await sync.session.revert.change({ sessionID })
            if (params.id !== sessionID || sdk.directory !== directory) return
            if (JSON.stringify(prompt.current()) === previousDraft) prompt.reset()
            const lastMsg = findLast(allUsers, (x) => compareMessages(x, boundary) >= 0)
            setActiveMessage(lastMsg)
            return
          }
          const parts = sync.data.part[nextMessage.id]
          const restored = parts ? extractPromptFromParts(parts, { directory }) : undefined
          await sync.session.revert.change({ sessionID, messageID: nextMessage.id })
          if (params.id !== sessionID || sdk.directory !== directory) return
          if (restored && JSON.stringify(prompt.current()) === previousDraft) prompt.set(restored)
          const priorMsg = findLast(userMessages(), (x) => compareMessages(x, nextMessage) < 0)
          setActiveMessage(priorMsg)
        },
      }),
      sessionCommand({
        id: "session.compact",
        title: language.t("command.session.compact"),
        description: language.t("command.session.compact.description"),
        keywords: kw("command.session.compact", "command.session.compact.description"),
        slash: "compact",
        disabled: !!info()?.external || !params.id || userMessages().length === 0,
        onSelect: async () => {
          const sessionID = params.id
          if (!sessionID) return
          const model = local.model.current()
          if (!model) {
            showToast({
              title: language.t("toast.model.none.title"),
              description: language.t("toast.model.none.description"),
            })
            return
          }
          await sdk.client.session.summarize({
            sessionID,
            modelID: model.id,
            providerID: model.provider.id,
          })
        },
      }),
      sessionCommand({
        id: "session.fork",
        title: language.t(supportsNativeHistoryFork(info()) ? "sessionGraph.tree" : "sessionGraph.treeReadonly"),
        description: language.t("command.session.fork.description"),
        keywords: kw("command.session.fork", "command.session.fork.description"),
        slash: "fork",
        disabled: !params.id || !supportsForkMap(info()),
        onSelect: () => actions.openForkMap(),
      }),
      ...share,
    ]
    if (!platform.remoteMode) return commands
    return commands.filter((item) => !["terminal.toggle", "terminal.new", "browser.toggle"].includes(item.id))
  })
}
