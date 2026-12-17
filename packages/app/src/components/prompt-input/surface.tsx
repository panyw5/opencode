import { createContext, createSignal, onCleanup, useContext, type JSX, type ParentProps } from "solid-js"
import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tooltip, TooltipKeybind } from "@opencode-ai/ui/tooltip"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useTheme } from "@opencode-ai/ui/theme/context"

type Actions = {
  normal: boolean
  read: boolean
  style: JSX.CSSProperties
  pick: () => void
  attachMarkdown: () => void
  expand: () => void
  toggleRead: () => void
}

type Attributes = JSX.HTMLAttributes<HTMLDivElement>
type EditorProps = Pick<Attributes, "aria-label" | "classList"> & {
  [K in
    | "onPointerOver"
    | "onPointerOut"
    | "onPointerDown"
    | "onInput"
    | "onPaste"
    | "onCompositionStart"
    | "onCompositionEnd"
    | "onBlur"
    | "onKeyDown"]: Extract<Attributes[K], (...args: never[]) => void>
} & {
  bind: (node: HTMLDivElement) => void
}

// Window-owned chrome. Only the current route supplies handlers. Never keep
// editor contents, selection, file inputs or project stores in a hidden view.
function createSurface() {
  const language = useLanguage()
  const command = useCommand()
  const theme = useTheme()
  const [actions, setActions] = createSignal<Actions>()
  const [editor, setEditor] = createSignal<EditorProps>()
  const node = (
    <div
      data-component="prompt-input"
      role="textbox"
      aria-multiline="true"
      contenteditable="true"
      autocapitalize="off"
      autocorrect="off"
      spellcheck={false}
      aria-label={editor()?.["aria-label"]}
      classList={editor()?.classList ?? {}}
      onPointerOver={(e) => editor()?.onPointerOver?.(e)}
      onPointerOut={(e) => editor()?.onPointerOut?.(e)}
      onPointerDown={(e) => editor()?.onPointerDown?.(e)}
      onInput={(e) => editor()?.onInput?.(e)}
      onPaste={(e) => editor()?.onPaste?.(e)}
      onCompositionStart={(e) => editor()?.onCompositionStart?.(e)}
      onCompositionEnd={(e) => editor()?.onCompositionEnd?.(e)}
      onBlur={(e) => editor()?.onBlur?.(e)}
      onKeyDown={(e) => editor()?.onKeyDown?.(e)}
    />
  ) as HTMLDivElement
  const Editor = (props: EditorProps) => {
    setEditor(props)
    props.bind(node)
    onCleanup(() => {
      if (editor() !== props) return
      setEditor(undefined)
      node.replaceChildren()
    })
    return node
  }
  const common = {
    get style() {
      return actions()?.style
    },
    get disabled() {
      return !actions()?.normal
    },
    get tabIndex() {
      return actions()?.normal ? undefined : -1
    },
  }
  const attach = (
    <TooltipKeybind
      skipDelayDuration={0}
      placement="top"
      title={language.t("prompt.action.attachFile")}
      keybind={command.keybind("file.attach")}
    >
      <Button
        {...common}
        data-action="prompt-attach"
        type="button"
        variant="ghost"
        class="size-9 rounded-full p-0"
        onClick={() => actions()?.pick()}
        aria-label={language.t("prompt.action.attachFile")}
      >
        <Icon name={theme.themeId() === "claude" ? "plus" : "link"} class="size-5" />
      </Button>
    </TooltipKeybind>
  )
  const markdown = (
    <Tooltip skipDelayDuration={0} placement="top" value={language.t("prompt.action.markdownAttachment")}>
      <IconButton
        {...common}
        data-action="prompt-markdown-attachment"
        type="button"
        icon="sticky-note"
        iconSize="normal"
        variant="ghost"
        class="size-9 rounded-full"
        onClick={() => actions()?.attachMarkdown()}
        aria-label={language.t("prompt.action.markdownAttachment")}
      />
    </Tooltip>
  )
  const expand = (
    <Tooltip skipDelayDuration={0} placement="top" value={language.t("prompt.action.expand")}>
      <Button
        {...common}
        data-action="prompt-expand"
        type="button"
        variant="ghost"
        class="size-9 rounded-full p-0"
        onClick={() => actions()?.expand()}
        aria-label={language.t("prompt.action.expand")}
      >
        <Icon name="expand-corners" size="medium" style={{ transform: "rotate(45deg)" }} />
      </Button>
    </Tooltip>
  )
  const read = (
    <Tooltip skipDelayDuration={0} placement="top" value={language.t("session.read")}>
      <IconButton
        data-action="prompt-read"
        type="button"
        icon="glasses"
        variant="ghost"
        class="size-9 shrink-0 rounded-full"
        iconSize="medium"
        style={{ ...actions()?.style, "border-radius": "9999px" }}
        onClick={() => actions()?.toggleRead()}
        aria-label={language.t("session.read")}
        aria-pressed={actions()?.read}
      />
    </Tooltip>
  )
  return {
    Editor,
    attach,
    markdown,
    expand,
    read,
    width: 0,
    suggestion: undefined as number | undefined,
    bind(next: Actions) {
      setActions(next)
      onCleanup(() => setActions((current) => (current === next ? undefined : current)))
    },
  }
}

const Context = createContext<ReturnType<typeof createSurface>>()

export function PromptSurfaceProvider(props: ParentProps) {
  return <Context.Provider value={createSurface()}>{props.children}</Context.Provider>
}

export function usePromptSurface() {
  return useContext(Context) ?? createSurface()
}
