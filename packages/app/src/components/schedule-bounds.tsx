import type { ScheduledTaskSchedule } from "@opencode-ai/sdk/v2/client"
import { TextField } from "@opencode-ai/ui/text-field"
import { Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { formatDateTimeLocal, parseDateTimeLocal } from "@/utils/time"

type Fields = { startAt: string; endAt: string }

export function boundFields(schedule?: ScheduledTaskSchedule): Fields {
  if (!schedule || schedule.kind === "at") return { startAt: "", endAt: "" }
  return {
    startAt: schedule.startAt === undefined ? "" : formatDateTimeLocal(schedule.startAt),
    endAt: schedule.endAt === undefined ? "" : formatDateTimeLocal(schedule.endAt),
  }
}

export function parseBounds(fields: Fields) {
  const startAt = fields.startAt ? parseDateTimeLocal(fields.startAt) : undefined
  const endAt = fields.endAt ? parseDateTimeLocal(fields.endAt) : undefined
  if ([startAt, endAt].some((time) => time !== undefined && (!Number.isFinite(time) || time < 0))) return
  if (startAt !== undefined && endAt !== undefined && endAt <= startAt) return
  return { startAt, endAt }
}

export function scheduleLabel(
  schedule: ScheduledTaskSchedule,
  t: (key: string, vars?: Record<string, string | number>) => string,
) {
  if (schedule.kind === "at") return new Date(schedule.at).toLocaleString()
  const frequency =
    schedule.kind === "every"
      ? t("scheduled.schedule.every.interval", { count: Math.round(schedule.interval / 60_000) })
      : `${schedule.expression}${schedule.timezone ? ` · ${schedule.timezone}` : ""}`
  if (schedule.startAt === undefined && schedule.endAt === undefined) return frequency
  const date = (at?: number) => (at === undefined ? "…" : new Date(at).toLocaleString())
  return `${frequency} · ${date(schedule.startAt)} – ${date(schedule.endAt)}`
}

export function ScheduleBounds(props: { fields: Fields; onChange: (key: keyof Fields, value: string) => void }) {
  const language = useLanguage()
  return (
    <div class="col-span-full flex flex-col gap-2">
      <div class="flex flex-wrap gap-3">
        <TextField
          type="datetime-local"
          label={language.t("scheduled.startAt")}
          value={props.fields.startAt}
          onChange={(value) => props.onChange("startAt", value)}
        />
        <TextField
          type="datetime-local"
          label={language.t("scheduled.endAt")}
          value={props.fields.endAt}
          onChange={(value) => props.onChange("endAt", value)}
        />
      </div>
      <div class="text-12-regular text-text-weak">
        {language.t("scheduled.boundsHint", { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}
      </div>
      <Show when={!parseBounds(props.fields)}>
        <div role="alert" class="text-12-regular text-text-critical-base">
          {language.t("scheduled.boundsError")}
        </div>
      </Show>
    </div>
  )
}
