import { Button } from "@opencode-ai/ui/button"
import { Icon } from "@opencode-ai/ui/icon"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { createEffect, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { useModels } from "@/context/models"
import { ModelSelectorPopover, parseModelRef, useBoundModelState } from "./dialog-select-model"

type Selection = { providerID: string; modelID: string; variant: string }

export function ScheduledModelSelect(props: { value: Selection; onChange: (next: Selection) => void }) {
  const language = useLanguage()
  const models = useModels()
  const ref = () => (props.value.modelID ? `${props.value.providerID}/${props.value.modelID}` : "")
  const model = useBoundModelState({
    value: ref,
    trackRecent: false,
    onChange(value) {
      const key = parseModelRef(value)
      if (!key) return
      const variants = models.find(key)?.variants ?? {}
      props.onChange({ ...key, variant: Object.hasOwn(variants, props.value.variant) ? props.value.variant : "" })
    },
    variant: () => props.value.variant || undefined,
    onVariantChange(next) {
      props.onChange({ ...props.value, variant: next ?? "" })
    },
  })

  createEffect(() => {
    if (props.value.providerID && props.value.modelID) return
    const recent = models.recent.list()[0]
    if (recent) return props.onChange({ ...recent, variant: props.value.variant })
    const first = models.list().find((item) => models.visible({ providerID: item.provider.id, modelID: item.id }))
    if (first) props.onChange({ providerID: first.provider.id, modelID: first.id, variant: props.value.variant })
  })

  return (
    <ModelSelectorPopover
      model={model}
      fitViewport
      triggerAs={Button}
      triggerProps={{ type: "button", variant: "ghost", class: "inset-control max-w-full gap-2" }}
    >
      <Show
        when={model.current()}
        fallback={<span class="truncate">{ref() || language.t("dialog.model.select.title")}</span>}
      >
        {(item) => (
          <>
            <ProviderIcon id={item().provider.id} class="size-4 shrink-0" />
            <span class="truncate">
              {item().provider.name} / {item().name}
            </span>
            <Show when={model.variant.current()}>
              {(v) => <span class="shrink-0 text-text-weak capitalize">· {v()}</span>}
            </Show>
          </>
        )}
      </Show>
      <Icon name="chevron-down" size="small" class="shrink-0 text-icon-weak" />
    </ModelSelectorPopover>
  )
}
