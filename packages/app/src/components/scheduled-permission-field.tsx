import { createUniqueId } from "solid-js"
import { ApprovalModeSelect } from "@/components/approval-mode-select"
import { useLanguage } from "@/context/language"
import type { ApprovalMode } from "@/context/permission-auto-respond"

export function ScheduledPermissionField(props: { value: ApprovalMode; onChange: (mode: ApprovalMode) => void }) {
  const language = useLanguage()
  const hintID = createUniqueId()

  return (
    <div class="grid gap-2">
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span class="text-12-medium text-text-weak">{language.t("scheduled.permission.label")}</span>
        <ApprovalModeSelect
          modeLabel={language.t("scheduled.permission.label")}
          describe={(mode) => (mode === "auto-internal" ? language.t("scheduled.permission.internal") : undefined)}
          current={props.value}
          onSelect={(mode) => {
            if (mode !== "auto-current-consultation") props.onChange(mode)
          }}
          triggerVariant="field"
          describedBy={hintID}
          action="scheduled-permission-mode"
        />
      </div>
      <p id={hintID} class="text-12-regular text-text-weak">
        {language.t(props.value === "user" ? "scheduled.permission.userHint" : "scheduled.permission.autoHint")}
      </p>
    </div>
  )
}
