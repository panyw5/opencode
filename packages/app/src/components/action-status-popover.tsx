import { Popover as Kobalte } from "@kobalte/core/popover"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Show, type JSX } from "solid-js"
import { useLanguage } from "@/context/language"

export type ActionStatusPopoverPlacement =
  | "top"
  | "top-start"
  | "top-end"
  | "bottom"
  | "bottom-start"
  | "bottom-end"

/**
 * Trigger-anchored interactive status card used by external-agent settings actions
 * (save, probe, message test, managed ACP update/install/remove, etc.).
 */
export function ActionStatusPopover(props: {
  anchor: string
  open: boolean
  title?: string
  placement?: ActionStatusPopoverPlacement
  busy?: boolean
  role?: "dialog" | "alertdialog"
  ariaLabel?: string
  onClose?: () => void
  trigger: JSX.Element
  children: JSX.Element
}) {
  const { t } = useLanguage()

  return (
    <Kobalte
      open={props.open}
      onOpenChange={(next) => {
        if (!next && !props.busy) {
          console.info(`[action-status-popover] close anchor=${props.anchor}`)
          props.onClose?.()
        }
      }}
      modal={false}
      placement={props.placement ?? "bottom-start"}
      gutter={8}
      flip
      shift={8}
    >
      <Kobalte.Anchor class="inline-flex">{props.trigger}</Kobalte.Anchor>
      <Kobalte.Portal>
        <Kobalte.Content
          data-component="popover-content"
          data-action-popover={props.anchor}
          role={props.role}
          aria-label={props.ariaLabel ?? props.title}
          tabIndex={props.role === "alertdialog" ? -1 : undefined}
          ref={(element: HTMLElement) => {
            if (props.role !== "alertdialog") return
            requestAnimationFrame(() => {
              if (!element.isConnected) return
              element.focus({ preventScroll: true })
            })
          }}
          style={{
            "min-width": "280px",
            "max-width": "min(440px, calc(100vw - 2rem))",
            width: "max-content",
          }}
          onOpenAutoFocus={(event: Event) => {
            if (props.role !== "alertdialog") event.preventDefault()
          }}
          onCloseAutoFocus={(event: Event) => {
            event.preventDefault()
          }}
          onInteractOutside={(event: Event) => {
            if (props.busy) event.preventDefault()
          }}
          onEscapeKeyDown={(event: Event) => {
            if (props.busy) event.preventDefault()
          }}
        >
          <Show when={props.title || (!props.busy && props.onClose)}>
            <div data-slot="popover-header">
              <Show when={props.title} fallback={<span />}>
                <Kobalte.Title data-slot="popover-title" class="text-13-medium text-text-strong">
                  {props.title}
                </Kobalte.Title>
              </Show>
              <Show when={!props.busy && props.onClose}>
                <IconButton
                  data-slot="popover-close-button"
                  icon="close"
                  variant="ghost"
                  size="small"
                  aria-label={t("common.close")}
                  onClick={() => {
                    console.info(`[action-status-popover] close-button anchor=${props.anchor}`)
                    props.onClose?.()
                  }}
                />
              </Show>
            </div>
          </Show>
          <div data-slot="popover-body" class="max-h-[min(65vh,480px)] overflow-y-auto">
            {props.children}
          </div>
        </Kobalte.Content>
      </Kobalte.Portal>
    </Kobalte>
  )
}
