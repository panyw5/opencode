import { TextField } from "@opencode-ai/ui/text-field"
import { For, Show } from "solid-js"
import { useLanguage } from "@/context/language"

const units = ["年", "月", "日", "时", "分"]

export function ScheduleDateTime(props: { label: string; value: string; onChange: (value: string) => void }) {
  const language = useLanguage()
  const fields: HTMLInputElement[] = []
  const parts = () => (props.value || "--T:").split(/[-T:]/)
  const update = (index: number, value: string) => {
    const values = parts()
    values[index] = value
    const [year, month, day, hour, minute] = values
    props.onChange(values.some(Boolean) ? `${year}-${month}-${day}T${hour}:${minute}` : "")
  }

  return (
    <Show
      when={language.locale().startsWith("zh")}
      fallback={<TextField type="datetime-local" label={props.label} value={props.value} onChange={props.onChange} />}
    >
      <div class="flex min-w-0 w-full flex-col gap-2" role="group" aria-label={props.label}>
        <span class="text-12-medium text-text-base">{props.label}</span>
        <div
          data-component="schedule-date-time"
          class="flex flex-wrap items-center gap-x-1 gap-y-1.5 rounded-lg border border-border-weak-base bg-surface-base p-1.5 text-12-regular text-text-weak"
        >
          <For each={units}>
            {(unit, index) => {
              const i = index()
              const width = i === 0 ? 4 : 2
              return (
                <span class="flex items-center gap-1" classList={{ "ml-1": i === 3 }}>
                  <input
                    ref={(el) => (fields[i] = el)}
                    class="h-7 rounded-md border border-border-weak-base bg-background-base text-center text-14-regular tabular-nums text-text-strong focus:border-border-strong-base focus:outline-1 focus:outline-border-strong-base"
                    style={{ width: i === 0 ? "3.25rem" : "2rem" }}
                    aria-label={`${props.label} ${unit}`}
                    inputmode="numeric"
                    autocomplete="off"
                    maxLength={width}
                    placeholder={i === 0 ? "----" : "--"}
                    value={parts()[i] ?? ""}
                    onFocus={(event) => event.currentTarget.select()}
                    onInput={(event) => {
                      const el = event.currentTarget
                      el.value = el.value.replace(/\D/g, "")
                      update(i, el.value)
                      if (el.value.length === width) fields[i + 1]?.focus()
                    }}
                    onBlur={(event) => {
                      const value = event.currentTarget.value
                      if (width === 2 && value.length === 1) update(i, `0${value}`)
                    }}
                  />
                  {unit}
                </span>
              )
            }}
          </For>
          <div class="ml-auto flex items-center gap-1">
            <Show when={props.value}>
              <button
                type="button"
                class="size-6 rounded-md text-16-regular hover:bg-surface-base-hover"
                aria-label={language.t("common.clear")}
                onClick={() => props.onChange("")}
              >
                ×
              </button>
            </Show>
            <span class="relative grid size-7 place-items-center rounded-md hover:bg-surface-base-hover focus-within:ring-1">
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.75"
                stroke-linecap="round"
                aria-hidden="true"
              >
                <rect x="3" y="5" width="18" height="16" rx="3" />
                <path d="M7 3v4m10-4v4M3 10h18" />
              </svg>
              <input
                type="datetime-local"
                aria-label={props.label}
                class="absolute inset-0 size-full cursor-pointer opacity-0"
                value={/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(props.value) ? props.value : ""}
                onClick={(event) => event.currentTarget.showPicker?.()}
                onInput={(event) => props.onChange(event.currentTarget.value)}
              />
            </span>
          </div>
        </div>
      </div>
    </Show>
  )
}
