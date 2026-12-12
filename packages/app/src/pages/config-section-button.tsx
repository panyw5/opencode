import { Icon, type IconProps } from "@opencode-ai/ui/icon"

export function SectionButton(props: {
  current: boolean
  title: string
  description?: string
  icon: IconProps["name"]
  disabled?: boolean
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      aria-current={props.current ? "page" : undefined}
      title={props.description}
      aria-description={props.description}
      class="config-section flex min-h-10 shrink-0 items-center gap-3 rounded-lg px-3 text-left text-14-medium text-text-base motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-border-focus xl:w-full"
      onClick={props.onClick}
    >
      <Icon name={props.icon} size="medium" class="shrink-0" />
      <span class="truncate">{props.title}</span>
    </button>
  )
}
