import type { ComponentProps, JSX } from "solid-js"
import { Popover } from "@opencode-ai/ui/popover"
import { Switch } from "@opencode-ai/ui/switch"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { useLanguage } from "@/context/language"
import { FILE_EDITOR_FONT_SIZE, FILE_EDITOR_LINE_HEIGHT } from "@/context/layout"

export type FileEditorStyleProps = {
  fontSize: number
  lineHeight: number
  wrap: boolean
  onFontSize: (value: number) => void
  onLineHeight: (value: number) => void
  onWrap: (value: boolean) => void
  /** Undefined when the file type has no formatter. */
  onFormat?: () => void
  formatting: boolean
}

const round = (value: number, digits: number) => Number(value.toFixed(digits))

function Stepper(props: {
  value: string
  decreaseLabel: string
  increaseLabel: string
  decrease: JSX.Element
  increase: JSX.Element
  canDecrease: boolean
  canIncrease: boolean
  onDecrease: () => void
  onIncrease: () => void
}) {
  const button =
    "h-7 min-w-9 px-2 rounded-full border border-border-weak-base text-13-medium text-text-strong hover:bg-surface-raised-base-hover disabled:opacity-40 disabled:pointer-events-none"
  return (
    <div class="flex items-center gap-2">
      <button
        type="button"
        class={button}
        aria-label={props.decreaseLabel}
        disabled={!props.canDecrease}
        onClick={() => props.onDecrease()}
      >
        {props.decrease}
      </button>
      <span class="w-9 text-center text-13-regular text-text-weak tabular-nums">{props.value}</span>
      <button
        type="button"
        class={button}
        aria-label={props.increaseLabel}
        disabled={!props.canIncrease}
        onClick={() => props.onIncrease()}
      >
        {props.increase}
      </button>
    </div>
  )
}

/** "Aa" popover of the file editor: text size, line height, word wrap and format document. */
export function FileEditorStyle(props: FileEditorStyleProps) {
  const language = useLanguage()
  const row = "flex items-center justify-between gap-6 min-h-9"
  const label = "text-13-regular text-text-base whitespace-nowrap"
  return (
    <Tooltip value={language.t("session.fileTab.style.title")} placement="bottom">
      <Popover
        placement="bottom-end"
        gutter={4}
        triggerAs="button"
        triggerProps={
          {
            type: "button",
            "data-action": "file-editor-style",
            "aria-label": language.t("session.fileTab.style.title"),
            class: "h-8 px-2 rounded-md text-13-medium text-text-base hover:bg-surface-raised-base-hover",
          } as ComponentProps<"button">
        }
        trigger={<span aria-hidden="true">Aa</span>}
        class="w-72 [&>[data-slot=popover-body]]:p-3"
      >
        <div data-component="file-editor-style" class="flex flex-col gap-1">
          <div class={row}>
            <span class={label}>{language.t("session.fileTab.style.fontSize")}</span>
            <Stepper
              value={String(props.fontSize)}
              decreaseLabel={language.t("session.fileTab.style.smaller")}
              increaseLabel={language.t("session.fileTab.style.larger")}
              decrease={<span>A−</span>}
              increase={<span>A+</span>}
              canDecrease={props.fontSize > FILE_EDITOR_FONT_SIZE.min}
              canIncrease={props.fontSize < FILE_EDITOR_FONT_SIZE.max}
              onDecrease={() => props.onFontSize(round(props.fontSize - FILE_EDITOR_FONT_SIZE.step, 1))}
              onIncrease={() => props.onFontSize(round(props.fontSize + FILE_EDITOR_FONT_SIZE.step, 1))}
            />
          </div>
          <div class={row}>
            <span class={label}>{language.t("session.fileTab.style.lineHeight")}</span>
            <Stepper
              value={props.lineHeight.toFixed(2).replace(/0$/, "")}
              decreaseLabel={language.t("session.fileTab.style.tighter")}
              increaseLabel={language.t("session.fileTab.style.looser")}
              decrease={<span>−</span>}
              increase={<span>+</span>}
              canDecrease={props.lineHeight > FILE_EDITOR_LINE_HEIGHT.min + 0.001}
              canIncrease={props.lineHeight < FILE_EDITOR_LINE_HEIGHT.max - 0.001}
              onDecrease={() => props.onLineHeight(round(props.lineHeight - FILE_EDITOR_LINE_HEIGHT.step, 2))}
              onIncrease={() => props.onLineHeight(round(props.lineHeight + FILE_EDITOR_LINE_HEIGHT.step, 2))}
            />
          </div>
          <div class={row}>
            <span class={label}>{language.t("session.fileTab.style.wrap")}</span>
            <Switch
              checked={props.wrap}
              onChange={(value: boolean) => props.onWrap(value)}
              hideLabel
              aria-label={language.t("session.fileTab.style.wrap")}
            />
          </div>
          <div class={row}>
            <span class={label}>{language.t("session.fileTab.style.format")}</span>
            <button
              type="button"
              data-action="file-editor-format"
              class="h-7 px-3 rounded-full border border-border-weak-base text-13-medium text-text-strong hover:bg-surface-raised-base-hover disabled:opacity-40 disabled:pointer-events-none"
              disabled={!props.onFormat || props.formatting}
              title={props.onFormat ? undefined : language.t("session.fileTab.style.formatUnsupported")}
              onClick={() => props.onFormat?.()}
            >
              {props.formatting
                ? language.t("session.fileTab.style.formatting")
                : language.t("session.fileTab.style.formatAction")}
            </button>
          </div>
        </div>
      </Popover>
    </Tooltip>
  )
}
