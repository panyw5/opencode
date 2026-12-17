import { Select } from "@opencode-ai/ui/select"
import { useLanguage } from "@/context/language"
import { APPROVAL_MODES, type ApprovalMode } from "@/context/permission-auto-respond"

/** `auto-current-consultation` only exists on an external delegation's permission card. */
export type ApprovalChoice = ApprovalMode | "auto-current-consultation"

export function approvalChoices(delegation: boolean): ApprovalChoice[] {
  return delegation ? [...APPROVAL_MODES, "auto-current-consultation"] : [...APPROVAL_MODES]
}

/** Shared by the prompt toolbar and permission cards, so both describe the same risks. */
export function ApprovalModeSelect(props: {
  current: ApprovalChoice
  onSelect: (choice: ApprovalChoice) => void
  /** Advisor of the external delegation that raised the card's request. */
  advisor?: string
  disabled?: boolean
  triggerClass?: string
  action?: string
}) {
  const language = useLanguage()
  const label = (choice: ApprovalChoice) => language.t(`session.permission.mode.${choice}`)
  const description = (choice: ApprovalChoice) =>
    language.t(`session.permission.mode.${choice}.description`, { advisor: props.advisor ?? "" })
  return (
    <Select
      data-action={props.action ?? "permission-approval-mode"}
      options={approvalChoices(props.advisor !== undefined)}
      current={props.current}
      label={label}
      onSelect={(choice) => {
        if (!choice || choice === props.current) return
        console.debug(`[permission-mode] selected choice=${choice} previous=${props.current}`)
        props.onSelect(choice)
      }}
      disabled={props.disabled}
      variant="ghost"
      size="small"
      triggerClass={props.triggerClass}
      triggerProps={{
        "aria-label": `${language.t("session.permission.mode.label")}: ${label(props.current)}`,
        title: description(props.current),
      }}
      contentStyle={{
        "max-width": "22rem",
        "--select-list-max-height": "min(60vh, 40rem)",
      }}
    >
      {(choice) =>
        choice && (
          <span class="flex min-w-0 flex-col gap-0.5 py-0.5 text-left">
            <span
              class="text-13-medium"
              classList={{ "text-text-critical-base": choice === "auto-all" || choice === "auto-current-consultation" }}
            >
              {label(choice)}
            </span>
            <span class="text-12-regular text-text-weak whitespace-normal">{description(choice)}</span>
          </span>
        )
      }
    </Select>
  )
}
