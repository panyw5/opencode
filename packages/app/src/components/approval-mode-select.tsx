import type { JSX } from "solid-js"
import { Icon, type IconProps } from "@opencode-ai/ui/icon"
import { Select, type SelectProps } from "@opencode-ai/ui/select"
import { useLanguage } from "@/context/language"
import { APPROVAL_MODES, type ApprovalMode } from "@/context/permission-auto-respond"

/** `auto-current-consultation` only exists on an external delegation's permission card. */
export type ApprovalChoice = ApprovalMode | "auto-current-consultation"

const CHOICE_META: Record<ApprovalChoice, { icon: IconProps["name"]; iconClass: string }> = {
  user: { icon: "user", iconClass: "text-icon-base" },
  "auto-internal": { icon: "shield-check", iconClass: "text-icon-success-base" },
  "auto-all": { icon: "warning", iconClass: "text-icon-critical-base" },
  "auto-current-consultation": { icon: "robot", iconClass: "text-icon-critical-base" },
}

export function approvalChoices(delegation: boolean): ApprovalChoice[] {
  return delegation ? [...APPROVAL_MODES, "auto-current-consultation"] : [...APPROVAL_MODES]
}

/** Shared approval-mode options and labels. */
export function ApprovalModeSelect(props: {
  current: ApprovalChoice
  onSelect: (choice: ApprovalChoice) => void
  /** Advisor of the external delegation that raised the card's request. */
  advisor?: string
  disabled?: boolean
  triggerVariant?: SelectProps<ApprovalChoice>["triggerVariant"]
  triggerStyle?: JSX.CSSProperties
  triggerClass?: string
  describedBy?: string
  modeLabel?: string
  describe?: (choice: ApprovalChoice) => string | undefined
  action?: string
}) {
  const language = useLanguage()
  const label = (choice: ApprovalChoice) => language.t(`session.permission.mode.${choice}`)
  const description = (choice: ApprovalChoice) =>
    props.describe?.(choice) ??
    language.t(`session.permission.mode.${choice}.description`, { advisor: props.advisor ?? "" })
  return (
    <Select
      data-action={props.action ?? "permission-approval-mode"}
      options={approvalChoices(props.advisor !== undefined)}
      current={props.current}
      label={label}
      valueClass="flex items-center min-w-0"
      renderValue={(choice) => (
        <span class="flex min-w-0 items-center gap-1.5">
          <Icon name={CHOICE_META[choice].icon} size="small" class={CHOICE_META[choice].iconClass} />
          <span class="truncate">{label(choice)}</span>
        </span>
      )}
      onSelect={(choice) => {
        if (!choice || choice === props.current) return
        console.debug(`[permission-mode] selected choice=${choice} previous=${props.current}`)
        props.onSelect(choice)
      }}
      disabled={props.disabled}
      variant="ghost"
      size={props.triggerVariant ? undefined : "small"}
      triggerVariant={props.triggerVariant}
      triggerStyle={props.triggerStyle}
      triggerClass={props.triggerClass}
      triggerProps={{
        "aria-label": `${props.modeLabel ?? language.t("session.permission.mode.label")}: ${label(props.current)}`,
        "aria-describedby": props.describedBy,
        title: description(props.current),
      }}
      contentStyle={{
        "max-width": "22rem",
        "--select-list-max-height": "min(60vh, 40rem)",
      }}
    >
      {(choice) =>
        choice && (
          <span class="flex min-w-0 items-start gap-2.5 py-0.5 text-left">
            <span class="mt-0.5 flex shrink-0">
              <Icon name={CHOICE_META[choice].icon} size="small" class={CHOICE_META[choice].iconClass} />
            </span>
            <span class="flex min-w-0 flex-col gap-0.5">
              <span
                class="text-13-medium"
                classList={{
                  "text-text-critical-base": choice === "auto-all" || choice === "auto-current-consultation",
                }}
              >
                {label(choice)}
              </span>
              <span class="text-12-regular text-text-weak whitespace-normal">{description(choice)}</span>
            </span>
          </span>
        )
      }
    </Select>
  )
}
