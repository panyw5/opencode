import { Popover as Kobalte } from "@kobalte/core/popover"
import {
  Component,
  ComponentProps,
  createEffect,
  createMemo,
  createSignal,
  For,
  getOwner,
  JSX,
  on,
  onCleanup,
  onMount,
  runWithOwner,
  Show,
  ValidComponent,
} from "solid-js"
import { Portal } from "solid-js/web"
import { Icon } from "@opencode-ai/ui/icon"
import { createStore } from "solid-js/store"
import { useLocal, type ModelKey } from "@/context/local"
import { useModels } from "@/context/models"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { popularProviders, useProviders } from "@/hooks/use-providers"
import { compareProviderGroups } from "./provider-order"
import { Button } from "@opencode-ai/ui/button"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tag } from "@opencode-ai/ui/tag"
import { Dialog } from "@opencode-ai/ui/dialog"
import { List } from "@opencode-ai/ui/list"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { DialogSelectProvider } from "./dialog-select-provider"
import { DialogManageModels } from "./dialog-manage-models"
import { ModelTooltip } from "./model-tooltip"
import { modelProviderIconID, providerGroupIconID } from "./model-provider-icon"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"

function dbg() {
  if (typeof window === "undefined") return false
  try {
    return window.localStorage.getItem("opencode.ui.debug") === "1"
  } catch {
    return false
  }
}

function logModelOpen(kind: string, fields: Record<string, string | number | boolean | undefined>) {
  if (!dbg()) return
  console.debug(`[model-selector] ${kind} ${JSON.stringify(fields)}`)
}

function logStage(stage: string, fields: Record<string, string | number | boolean | undefined>) {
  if (!dbg()) return
  console.debug(`[model-selector-stage] ${stage} ${JSON.stringify(fields)}`)
}

function since(at: number) {
  return at ? Math.round(performance.now() - at) : "none"
}

function rect(el: HTMLElement | undefined) {
  if (!el) return
  const box = el.getBoundingClientRect()
  return {
    width: Math.round(box.width),
    height: Math.round(box.height),
    top: Math.round(box.top),
    left: Math.round(box.left),
  }
}

const isFree = (provider: string, cost: { input: number } | undefined) =>
  provider === "opencode" && (!cost || cost.input === 0)

export type ModelState = ReturnType<typeof useLocal>["model"] & {
  /** When false, this bound state does not persist variant selections and hides the thinking-effort submenu by default. */
  supportsVariants?: boolean
}

/** Parse `provider/model` config refs (first slash separates provider from model id). */
export function parseModelRef(raw: string): ModelKey | undefined {
  const value = raw.trim()
  if (!value) return undefined
  const idx = value.indexOf("/")
  if (idx <= 0 || idx >= value.length - 1) return undefined
  return { providerID: value.slice(0, idx), modelID: value.slice(idx + 1) }
}

/**
 * Bound model state for settings forms.
 * Reuses the session model picker (ModelSelectorPopover / DialogSelectModel)
 * without writing into the session-local selection.
 */
export function useBoundModelState(input: {
  value: () => string
  onChange: (next: string) => void
  variant?: () => string | undefined
  onVariantChange?: (next: string | undefined) => void
  trackRecent?: boolean
}): ModelState {
  const models = useModels()

  const key = createMemo(() => parseModelRef(input.value()))
  const current = () => {
    const item = key()
    if (!item) return undefined
    return models.find(item)
  }
  const recent = createMemo(() => models.recent.list().map(models.find).filter(Boolean))
  const variantList = () => Object.keys(current()?.variants ?? {})
  const variantSelected = () => {
    const raw = input.variant?.()
    const trimmed = raw?.trim()
    return trimmed ? trimmed : undefined
  }
  const variantCurrent = () => {
    const selected = variantSelected()
    if (!selected) return undefined
    return variantList().includes(selected) ? selected : undefined
  }

  const set = (item: ModelKey | undefined, options?: { recent?: boolean }) => {
    if (!item) {
      input.onChange("")
      return
    }
    input.onChange(`${item.providerID}/${item.modelID}`)
    models.setVisibility(item, true)
    if (options?.recent && input.trackRecent !== false) models.recent.push(item)
  }

  return {
    ready: models.ready,
    current,
    recent,
    list: models.list,
    supportsVariants: Boolean(input.onVariantChange),
    cycle(direction) {
      const items = recent()
      const item = current()
      if (!item || items.length === 0) return
      const index = items.findIndex((entry) => entry?.provider.id === item.provider.id && entry?.id === item.id)
      if (index === -1) return
      let next = index + direction
      if (next < 0) next = items.length - 1
      if (next >= items.length) next = 0
      const entry = items[next]
      if (!entry) return
      set({ providerID: entry.provider.id, modelID: entry.id })
    },
    set,
    visible(item) {
      return models.visible(item)
    },
    setVisibility(item, visible) {
      models.setVisibility(item, visible)
    },
    variant: {
      configured: () => undefined,
      selected: variantSelected,
      current: variantCurrent,
      list: variantList,
      set(value) {
        input.onVariantChange?.(value)
      },
      cycle() {
        const list = variantList()
        if (list.length === 0) return
        const currentValue = variantCurrent()
        if (!currentValue) {
          input.onVariantChange?.(list[0])
          return
        }
        const index = list.indexOf(currentValue)
        if (index === -1 || index === list.length - 1) {
          input.onVariantChange?.(undefined)
          return
        }
        input.onVariantChange?.(list[index + 1])
      },
    },
  }
}

const CurrentModelSummary: Component<{ model: ModelState; class?: string }> = (props) => {
  const language = useLanguage()
  const current = createMemo(() => props.model.current())

  return (
    <div
      class={`mb-2 rounded-lg border px-3 py-2.5 ${props.class ?? ""}`}
      style={{
        "background-color": "var(--apple-light-alpha-5)",
        "border-color": "var(--border-weak-base)",
      }}
    >
      <Show
        when={current()}
        fallback={<div class="text-13-regular text-text-subtle">{language.t("dialog.model.select.title")}</div>}
      >
        {(item) => (
          <div class="flex min-w-0 items-start gap-2.5">
            <ProviderIcon
              id={modelProviderIconID(item())}
              class="mt-0.5 size-6 shrink-0 icon-strong-base"
              aria-label={item().provider.name}
            />
            <div class="min-w-0 flex-1">
              <div class="truncate text-16-medium font-semibold text-text-strong">{item().name}</div>
              <div class="mt-0.5 flex items-center gap-1.5 text-12-regular text-text-weak">
                <span class="truncate">{item().provider.name}</span>
                <Show when={props.model.variant.current()}>
                  {(variant) => <span class="shrink-0 capitalize">· {variant()}</span>}
                </Show>
              </div>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}

type ModelItem = ReturnType<ModelState["list"]>[number]
type VariantOption = { value: string | undefined; label: string }

const VARIANT_OPEN_DELAY = 60
const VARIANT_SWITCH_DELAY = 140
const VARIANT_CLOSE_DELAY = 220
const VARIANT_GUTTER = 4
const VARIANT_INSET = 7
const VARIANT_Z = 101
const VARIANT_WIDTH = 176

const modelKey = (item: ModelItem) => `${item.provider.id}:${item.id}`
const variantKeys = (item: ModelItem) => Object.keys(item.variants ?? {})

function logVariant(kind: string, fields: Record<string, string | number | boolean | undefined>) {
  if (!dbg()) return
  console.debug(`[model-variant-menu] ${kind} ${JSON.stringify(fields)}`)
}

/** One model row. The chevron is a sibling of the list button so the row keeps a single, continuous hover surface. */
const ModelVariantRow: Component<{
  rowKey: string
  open: boolean
  selected: boolean
  hasVariant: boolean
  variant?: string
  children: JSX.Element
  onEnter: (row: HTMLElement) => void
  onLeave: () => void
  onMount: (row: HTMLElement) => void
  onUnmount: (row: HTMLElement) => void
}> = (props) => {
  let row!: HTMLDivElement
  onMount(() => props.onMount(row))
  onCleanup(() => props.onUnmount(row))
  return (
    <div
      ref={row}
      data-model-variant-row={props.rowKey}
      data-variant-open={props.open ? "" : undefined}
      class={`relative w-full [&>[data-slot=list-item]]:pl-[34px] [&>[data-slot=list-item]>[data-slot=list-item-selected-icon]]:hidden ${
        props.hasVariant ? "[&>[data-slot=list-item]]:pr-[34px]" : "[&>[data-slot=list-item]]:pr-[10px]"
      }`}
      onPointerEnter={() => props.onEnter(row)}
      onPointerLeave={() => props.onLeave()}
      onMouseEnter={() => props.onEnter(row)}
      onMouseLeave={() => props.onLeave()}
    >
      {props.children}
      <span
        aria-hidden="true"
        data-slot="model-variant-selected"
        style={{
          position: "absolute",
          left: "10px",
          top: "50%",
          transform: "translateY(-50%)",
          display: "flex",
          "pointer-events": "none",
          color: "var(--icon-strong-base)",
        }}
      >
        <Show when={props.selected}>
          <Icon name="circle-check" size="small" />
        </Show>
      </span>
      <Show when={props.hasVariant}>
        <span
        data-slot="model-variant-status"
        style={{
          position: "absolute",
          right: "30px",
          top: "50%",
          transform: "translateY(-50%)",
          "max-width": "96px",
          overflow: "hidden",
          "text-overflow": "ellipsis",
          "white-space": "nowrap",
          "pointer-events": "none",
          "font-family": "var(--font-family-sans)",
          "font-size": "var(--font-size-x-small, 11px)",
          "font-weight": "var(--font-weight-medium)",
          "letter-spacing": "var(--letter-spacing-normal)",
          color: "var(--text-weak)",
          "text-transform": "capitalize",
        }}
      >
          {props.variant}
        </span>
      </Show>
      <Show when={props.hasVariant}>
        <span
          aria-hidden="true"
          data-slot="model-variant-chevron"
        style={{
          position: "absolute",
          right: "10px",
          top: "50%",
          transform: "translateY(-50%)",
          display: "flex",
          "pointer-events": "none",
          color: "var(--icon-base)",
        }}
      >
          <Icon name="chevron-right" size="small" />
        </span>
      </Show>
    </div>
  )
}

/** Single floating panel for the hovered row; it sits to the right of the model list. */
const ModelVariantMenu: Component<{
  anchor: HTMLElement
  label: string
  options: VariantOption[]
  checked: (value: string | undefined) => boolean
  highlight: number
  onHighlight: (index: number) => void
  onPick: (value: string | undefined) => void
  onPointerEnter: () => void
  onPointerLeave: () => void
  onDismiss: (reason: "escape" | "scroll" | "resize") => void
}> = (props) => {
  let panel: HTMLDivElement | undefined
  const [pos, setPos] = createSignal({ top: 0, left: 0, flipped: false }, { equals: (a, b) => a.top === b.top && a.left === b.left && a.flipped === b.flipped })

  const place = () => {
    if (!panel || !props.anchor.isConnected) return
    const row = props.anchor.getBoundingClientRect()
    const shell =
      props.anchor.closest<HTMLElement>("[data-model-selector-popover-content]")?.getBoundingClientRect() ?? row
    const height = panel.offsetHeight
    const right = Math.round(shell.right + VARIANT_GUTTER)
    const flipped = right + VARIANT_WIDTH > window.innerWidth - 8
    const left = flipped ? Math.max(8, Math.round(shell.left - VARIANT_GUTTER - VARIANT_WIDTH)) : right
    const top = Math.max(8, Math.min(Math.round(row.top - 7), window.innerHeight - height - 8))
    setPos({ top, left, flipped })
    logVariant("place", {
      top,
      left,
      width: VARIANT_WIDTH,
      height,
      flipped,
      rowTop: Math.round(row.top),
      shellRight: Math.round(shell.right),
    })
  }

  createEffect(on(() => props.anchor, place))

  // The list can recycle row nodes while filtering or refreshing; dismiss rather than float over a stale row.
  createEffect(() => {
    const anchor = props.anchor
    if (!anchor.isConnected) props.onDismiss("scroll")
  })

  onMount(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopImmediatePropagation()
      props.onDismiss("escape")
    }
    const scroll = (event: Event) => {
      if (event.target instanceof Node && panel?.contains(event.target)) return
      props.onDismiss("scroll")
    }
    const resize = () => props.onDismiss("resize")
    window.addEventListener("keydown", key, true)
    document.addEventListener("scroll", scroll, true)
    window.addEventListener("resize", resize)
    onCleanup(() => {
      window.removeEventListener("keydown", key, true)
      document.removeEventListener("scroll", scroll, true)
      window.removeEventListener("resize", resize)
    })
  })

  return (
    <Portal>
      <div
        ref={panel}
        role="menu"
        aria-label={props.label}
        data-component="dropdown-menu-content"
        data-model-variant-menu=""
        data-kb-top-layer=""
        style={{
          position: "fixed",
          top: `${pos().top}px`,
          left: `${pos().left}px`,
          "z-index": VARIANT_Z,
          width: `${VARIANT_WIDTH}px`,
          "max-height": "min(360px, calc(100vh - 16px))",
          "overflow-y": "auto",
          "background-color": "var(--background-stronger)",
          "transform-origin": pos().flipped ? "top right" : "top left",
        }}
        onPointerEnter={() => props.onPointerEnter()}
        onPointerLeave={() => props.onPointerLeave()}
        onMouseDown={(event) => event.preventDefault()}
      >
        <For each={props.options}>
          {(option, index) => (
            <div
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={props.checked(option.value)}
              data-slot="dropdown-menu-radio-item"
              data-highlighted={props.highlight === index() ? "" : undefined}
              onPointerMove={() => {
                if (props.highlight !== index()) props.onHighlight(index())
              }}
              onClick={() => props.onPick(option.value)}
            >
              <span data-slot="dropdown-menu-item-label" class="capitalize truncate">
                {option.label}
              </span>
              <span data-slot="dropdown-menu-item-indicator" aria-hidden="true">
                <Show when={props.checked(option.value)}>
                  <Icon name="check-small" />
                </Show>
              </span>
            </div>
          )}
        </For>
      </div>
    </Portal>
  )
}

const ModelList: Component<{
  provider?: string
  class?: string
  onSelect: () => void
  action?: JSX.Element
  model?: ModelState
  tooltip?: boolean
  variants?: boolean
}> = (props) => {
  const owner = getOwner()
  const model: ModelState = props.model ?? useLocal().model
  const language = useLanguage()
  const providers = useProviders()
  const providerOrder = createMemo(() => providers.order())

  const models = createMemo(() =>
    model
      .list()
      .filter((m) => model.visible({ modelID: m.id, providerID: m.provider.id }))
      .filter((m) => (props.provider ? m.provider.id === props.provider : true)),
  )

  const variantsOn = () => props.variants ?? model.supportsVariants !== false
  const rows = new Map<string, HTMLElement>()
  const [menu, setMenu] = createStore<{
    key?: string
    item?: ModelItem
    anchor?: HTMLElement
    highlight: number
    keyboard: boolean
  }>({ highlight: -1, keyboard: false })
  let openTimer: number | undefined
  let closeTimer: number | undefined

  const clearOpen = () => {
    if (openTimer) window.clearTimeout(openTimer)
    openTimer = undefined
  }
  const clearClose = () => {
    if (closeTimer) window.clearTimeout(closeTimer)
    closeTimer = undefined
  }
  onCleanup(() => {
    clearOpen()
    clearClose()
  })

  const isActive = (item: ModelItem) => {
    const current = model.current()
    return !!current && current.provider.id === item.provider.id && current.id === item.id
  }
  const variantOptions = (item: ModelItem): VariantOption[] => [
    { value: undefined, label: language.t("common.default") },
    ...variantKeys(item).map((value) => ({ value, label: value })),
  ]
  const variantChecked = (item: ModelItem, value: string | undefined) =>
    isActive(item) && model.variant.current() === value

  const showVariants = (item: ModelItem, anchor: HTMLElement, source: "hover" | "keyboard") => {
    clearOpen()
    clearClose()
    const options = variantOptions(item)
    const checked = options.findIndex((option) => variantChecked(item, option.value))
    setMenu({
      key: modelKey(item),
      item,
      anchor,
      highlight: source === "keyboard" ? Math.max(0, checked) : -1,
      keyboard: source === "keyboard",
    })
    logVariant("open", {
      key: modelKey(item),
      source,
      count: options.length,
      active: isActive(item),
      current: model.variant.current() ?? "default",
    })
  }

  const hideVariants = (reason: string) => {
    clearOpen()
    clearClose()
    if (!menu.key) return
    logVariant("close", { key: menu.key, reason })
    setMenu({ key: undefined, item: undefined, anchor: undefined, highlight: -1, keyboard: false })
  }

  const enterRow = (item: ModelItem, row: HTMLElement) => {
    if (!variantsOn() || variantKeys(item).length === 0) return
    const key = modelKey(item)
    clearOpen()
    if (menu.key === key) {
      clearClose()
      return
    }
    const delay = menu.key ? VARIANT_SWITCH_DELAY : VARIANT_OPEN_DELAY
    logVariant("row-enter", { key, open: menu.key ?? "none", delay })
    openTimer = window.setTimeout(() => showVariants(item, row, "hover"), delay)
  }

  const leaveRow = () => {
    clearOpen()
    if (!menu.key) return
    clearClose()
    logVariant("schedule-close", { key: menu.key, delay: VARIANT_CLOSE_DELAY })
    closeTimer = window.setTimeout(() => hideVariants("leave"), VARIANT_CLOSE_DELAY)
  }

  const keepVariants = () => {
    clearOpen()
    clearClose()
  }

  const pickVariant = (item: ModelItem, value: string | undefined) => {
    logVariant("pick", { provider: item.provider.id, model: item.id, variant: value ?? "default" })
    hideVariants("pick")
    model.set({ modelID: item.id, providerID: item.provider.id }, { recent: true })
    model.variant.set(value)
    logVariant("picked", {
      model: model.current()?.id,
      variant: model.variant.current() ?? "default",
      selected: String(model.variant.selected()),
    })
    props.onSelect()
  }

  const handleKey = (event: KeyboardEvent, item: ModelItem | undefined) => {
    if (!variantsOn()) return
    const open = menu.item
    if (open && menu.keyboard) {
      const options = variantOptions(open)
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        const step = event.key === "ArrowDown" ? 1 : -1
        const next =
          menu.highlight < 0
            ? step > 0
              ? 0
              : options.length - 1
            : (menu.highlight + step + options.length) % options.length
        setMenu("highlight", next)
        return
      }
      if (event.key === "Enter" && !event.isComposing && menu.highlight >= 0) {
        event.preventDefault()
        pickVariant(open, options[menu.highlight]?.value)
        return
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault()
        hideVariants("arrow-left")
        return
      }
    }
    if (open && !menu.keyboard && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      hideVariants("keyboard-nav")
      return
    }
    if (event.key !== "ArrowRight" || !item || variantKeys(item).length === 0) return
    const input = event.target
    if (input instanceof HTMLInputElement && input.selectionStart !== input.value.length) return
    const row = rows.get(modelKey(item))
    if (!row) return
    event.preventDefault()
    showVariants(item, row, "keyboard")
  }

  return (
    <>
      <List
        class={`model-selector-list flex-1 min-h-0 [&_[data-slot=list-viewport]]:flex-1 [&_[data-slot=list-viewport]]:min-h-0 ${props.class ?? ""}`}
        virtual={false}
        search={{ placeholder: language.t("dialog.model.search.placeholder"), autofocus: true, action: props.action }}
        emptyMessage={language.t("dialog.model.empty")}
        key={(x) => `${x.provider.id}:${x.id}`}
        items={models}
        current={model.current()}
        filterKeys={["provider.name", "provider.id", "name", "id", "ref"]}
        sortBy={(a, b) => a.name.localeCompare(b.name)}
        groupBy={(x) => x.provider.name}
        groupHeader={(group) => (
          <span
            data-slot="model-provider-heading"
            title={[...new Set(group.items.map((item) => item.api?.npm).filter(Boolean))].join(" / ") || undefined}
          >
            <ProviderIcon id={providerGroupIconID(group.items)} aria-hidden="true" />
            <span class="truncate">{group.category}</span>
          </span>
        )}
        sortGroupsBy={(a, b) => {
          const aProvider = a.items[0].provider.id
          const bProvider = b.items[0].provider.id
          return compareProviderGroups(providerOrder(), aProvider, bProvider, popularProviders)
        }}
        onKeyEvent={handleKey}
        itemWrapper={(item, node) => {
          const key = modelKey(item)
          const content =
            props.tooltip === false
              ? node
              : runWithOwner(owner, () => (
                  <Tooltip
                    class="w-full"
                    placement="right-start"
                    gutter={12}
                    value={<ModelTooltip model={item} latest={item.latest} free={isFree(item.provider.id, item.cost)} />}
                  >
                    {node}
                  </Tooltip>
                ))
          const hasVariant = variantsOn() && variantKeys(item).length > 0
          return (
            <ModelVariantRow
              rowKey={key}
              open={menu.key === key}
              selected={isActive(item)}
              hasVariant={hasVariant}
              variant={hasVariant && isActive(item) ? model.variant.current() : undefined}
              onMount={(row) => rows.set(key, row)}
              onUnmount={(row) => {
                if (rows.get(key) === row) rows.delete(key)
                if (menu.anchor === row) hideVariants("row-unmounted")
              }}
              onEnter={(row) => {
                if (hasVariant) enterRow(item, row)
              }}
              onLeave={hasVariant ? leaveRow : () => undefined}
            >
              {content}
            </ModelVariantRow>
          )
        }}
        onSelect={(x) => {
          logModelOpen("select", { provider: x?.provider.id, model: x?.id })
          hideVariants("row-select")
          model.set(x ? { modelID: x.id, providerID: x.provider.id } : undefined, {
            recent: true,
          })
          if (x && variantsOn()) model.variant.set(undefined)
          props.onSelect()
        }}
      >
        {(i) => (
          <div class="w-full flex items-center gap-x-2 text-13-regular">
            <span class="truncate">{i.name}</span>
            <Show when={isFree(i.provider.id, i.cost)}>
              <Tag>{language.t("model.tag.free")}</Tag>
            </Show>
            <Show when={i.latest}>
              <Tag>{language.t("model.tag.latest")}</Tag>
            </Show>
          </div>
        )}
      </List>
      <Show when={menu.item && menu.anchor ? { item: menu.item, anchor: menu.anchor } : undefined} keyed>
        {(open) => (
          <ModelVariantMenu
            anchor={open.anchor}
            label={open.item.name}
            options={variantOptions(open.item)}
            checked={(value) => variantChecked(open.item, value)}
            highlight={menu.highlight}
            onHighlight={(index) => setMenu("highlight", index)}
            onPick={(value) => pickVariant(open.item, value)}
            onPointerEnter={keepVariants}
            onPointerLeave={leaveRow}
            onDismiss={(reason) => hideVariants(reason)}
          />
        )}
      </Show>
    </>
  )
}

type ModelSelectorTriggerProps = Omit<ComponentProps<typeof Kobalte.Trigger>, "as" | "ref">

export function ModelSelectorPopover(props: {
  provider?: string
  model?: ModelState
  placement?: "top-start" | "bottom-start"
  flip?: boolean
  fitViewport?: boolean
  style?: JSX.CSSProperties
  showSummary?: boolean
  /** Per-model thinking-effort submenu. Enabled by default whenever the model state supports variants. */
  variants?: boolean
  /** Rendered between the summary and the model list; `close` dismisses the popover for picks that bypass the list. */
  header?: (ctx: { close: () => void }) => JSX.Element
  children?: JSX.Element
  triggerAs?: ValidComponent
  triggerProps?: ModelSelectorTriggerProps
  debugName?: string
  onOpenChange?: (open: boolean) => void
}) {
  const model = props.model ?? useLocal().model
  const [store, setStore] = createStore<{
    open: boolean
    dismiss: "escape" | "outside" | null
  }>({
    open: false,
    dismiss: null,
  })
  const dialog = useDialog()
  const platform = usePlatform()
  let content: HTMLDivElement | undefined
  let trigger: HTMLElement | undefined
  let seq = 0
  let measureAt = 0
  let measureCount = 0
  let resizeAt = 0
  let resizeCount = 0
  let resizeObserver: ResizeObserver | undefined
  let stageAt = 0

  const handleManage = () => {
    setStore("open", false)
    dialog.show(() => <DialogManageModels />)
  }

  const handleConnectProvider = () => {
    setStore("open", false)
    dialog.show(() => <DialogSelectProvider />)
  }
  const language = useLanguage()

  return (
    <Kobalte
      open={store.open}
      onOpenChange={(next) => {
        const trace = dbg()
        const id = trace ? ++seq : seq
        if (trace && next && stageAt === 0) stageAt = performance.now()
        if (trace && !next) stageAt = 0
        if (next) setStore("dismiss", null)
        setStore("open", next)
        if (trace && next) {
          logStage("after-set-open", {
            seq: id,
            ms: since(stageAt),
            content: !!content,
          })
        }
        if (trace) {
          logModelOpen("open-change", {
            seq: id,
            open: next,
            dismiss: store.dismiss ?? "none",
            content: !!content,
          })
          logStage("open-change", {
            seq: id,
            ms: stageAt ? Math.round(performance.now() - stageAt) : 0,
            open: next,
            content: !!content,
          })
        }
        if (!next && resizeObserver) {
          resizeObserver.disconnect()
          resizeObserver = undefined
        }
        if (trace && next) {
          const list = model.list().filter((item) => (props.provider ? item.provider.id === props.provider : true))
          const visible = list.filter((item) => model.visible({ modelID: item.id, providerID: item.provider.id }))
          logModelOpen("toggle", {
            open: next,
            total: list.length,
            visible: visible.length,
            provider: props.provider ?? "all",
            current: model.current()?.id ?? "none",
          })
          logStage("after-list", {
            seq: id,
            ms: since(stageAt),
            total: list.length,
            visible: visible.length,
          })
          measureAt = performance.now()
          measureCount = 0
          logStage("raf-request", {
            seq: id,
            ms: since(stageAt),
          })
          queueMicrotask(() => {
            if (id !== seq) return
            logStage("microtask", {
              seq: id,
              ms: since(stageAt),
              content: !!content,
            })
          })
          setTimeout(() => {
            if (id !== seq) return
            logStage("timeout-0", {
              seq: id,
              ms: since(stageAt),
              content: !!content,
            })
          }, 0)
          requestAnimationFrame(() => {
            if (id !== seq) return
            const el = content
            const box = rect(el)
            const viewport = el?.querySelector('[data-slot="list-viewport"]')
            const item = el?.querySelector<HTMLElement>('[data-slot="list-item"]')
            logModelOpen("row-layout", {
              height: rect(item ?? undefined)?.height,
              gap: viewport ? getComputedStyle(viewport).rowGap : undefined,
              shrink: item ? getComputedStyle(item).flexShrink : undefined,
            })
            measureCount += 1
            logModelOpen("frame-1", {
              seq: id,
              stageMs: stageAt ? Math.round(performance.now() - stageAt) : "none",
              measures: measureCount,
              ms: Math.round(performance.now() - measureAt),
              nodes: el ? el.querySelectorAll("*").length : "none",
              items: el
                ? el.querySelectorAll('[data-slot="list-item"], [data-slot="select-select-item"]').length
                : "none",
              groups: el
                ? el.querySelectorAll('[data-slot="list-group"], [data-slot="select-section"]').length
                : "none",
              width: box?.width ?? "none",
              height: box?.height ?? "none",
              top: box?.top ?? "none",
              left: box?.left ?? "none",
              bottom: box ? box.top + box.height : "none",
              viewportH: window.innerHeight,
              connected: el?.isConnected ?? false,
              z: el ? window.getComputedStyle(el).zIndex : "none",
              display: el ? window.getComputedStyle(el).display : "none",
              triggerTop: rect(trigger)?.top ?? "none",
            })
            logStage("frame-1", {
              seq: id,
              ms: stageAt ? Math.round(performance.now() - stageAt) : "none",
              nodes: el ? el.querySelectorAll("*").length : "none",
              items: el
                ? el.querySelectorAll('[data-slot="list-item"], [data-slot="select-select-item"]').length
                : "none",
              width: box?.width ?? "none",
              height: box?.height ?? "none",
              top: box?.top ?? "none",
              left: box?.left ?? "none",
            })
            requestAnimationFrame(() => {
              if (id !== seq) return
              const nextEl = content
              const nextBox = rect(nextEl)
              measureCount += 1
              logModelOpen("frame-2", {
                seq: id,
                stageMs: stageAt ? Math.round(performance.now() - stageAt) : "none",
                measures: measureCount,
                ms: Math.round(performance.now() - measureAt),
                nodes: nextEl ? nextEl.querySelectorAll("*").length : "none",
                items: nextEl
                  ? nextEl.querySelectorAll('[data-slot="list-item"], [data-slot="select-select-item"]').length
                  : "none",
                groups: nextEl
                  ? nextEl.querySelectorAll('[data-slot="list-group"], [data-slot="select-section"]').length
                  : "none",
                width: nextBox?.width ?? "none",
                height: nextBox?.height ?? "none",
                top: nextBox?.top ?? "none",
                left: nextBox?.left ?? "none",
                bottom: nextBox ? nextBox.top + nextBox.height : "none",
                viewportH: window.innerHeight,
                connected: nextEl?.isConnected ?? false,
                z: nextEl ? window.getComputedStyle(nextEl).zIndex : "none",
                display: nextEl ? window.getComputedStyle(nextEl).display : "none",
                triggerTop: rect(trigger)?.top ?? "none",
              })
              logStage("frame-2", {
                seq: id,
                ms: stageAt ? Math.round(performance.now() - stageAt) : "none",
                nodes: nextEl ? nextEl.querySelectorAll("*").length : "none",
                items: nextEl
                  ? nextEl.querySelectorAll('[data-slot="list-item"], [data-slot="select-select-item"]').length
                  : "none",
                width: nextBox?.width ?? "none",
                height: nextBox?.height ?? "none",
                top: nextBox?.top ?? "none",
                left: nextBox?.left ?? "none",
              })
              if (box && nextBox) {
                logModelOpen("jump", {
                  seq: id,
                  stageMs: stageAt ? Math.round(performance.now() - stageAt) : "none",
                  dWidth: nextBox.width - box.width,
                  dHeight: nextBox.height - box.height,
                  dTop: nextBox.top - box.top,
                  dLeft: nextBox.left - box.left,
                })
                logStage("jump", {
                  seq: id,
                  ms: stageAt ? Math.round(performance.now() - stageAt) : "none",
                  dWidth: nextBox.width - box.width,
                  dHeight: nextBox.height - box.height,
                  dTop: nextBox.top - box.top,
                  dLeft: nextBox.left - box.left,
                })
              }
            })
          })
          requestAnimationFrame(() => {
            if (id !== seq) return
            const el = content
            if (!el) return
            measureCount += 1
            logModelOpen("content", {
              seq: id,
              measures: measureCount,
              ms: Math.round(performance.now() - measureAt),
              nodes: el.querySelectorAll("*").length,
              items: el.querySelectorAll('[data-slot="list-item"], [data-slot="select-select-item"]').length,
              groups: el.querySelectorAll('[data-slot="list-group"], [data-slot="select-section"]').length,
              height: Math.round(el.getBoundingClientRect().height),
            })
          })
        }
        props.onOpenChange?.(next)
        if (trace && next) {
          logStage("after-parent", {
            seq: id,
            ms: since(stageAt),
            content: !!content,
          })
        }
      }}
      modal={false}
      placement={props.placement ?? "top-start"}
      flip={props.flip}
      fitViewport={props.fitViewport}
      gutter={4}
    >
      <Kobalte.Trigger
        ref={(el: HTMLElement) => {
          trigger = el
        }}
        as={props.triggerAs ?? "div"}
        {...props.triggerProps}
      >
        {props.children}
      </Kobalte.Trigger>
      <Kobalte.Portal>
        <Kobalte.Content
          ref={(el) => {
            resizeObserver?.disconnect()
            resizeObserver = undefined
            content = el
            if (!dbg()) return
            if (el) stageAt = performance.now()
            const box = rect(el)
            logModelOpen("mount", {
              seq,
              width: box?.width ?? "none",
              height: box?.height ?? "none",
              top: box?.top ?? "none",
              left: box?.left ?? "none",
            })
            logStage("content-mount", {
              seq,
              ms: stageAt ? Math.round(performance.now() - stageAt) : "none",
              mounted: !!el,
              width: box?.width ?? "none",
              height: box?.height ?? "none",
              top: box?.top ?? "none",
              left: box?.left ?? "none",
            })
            if (!el) return
            resizeAt = performance.now()
            resizeCount = 0
            resizeObserver = new ResizeObserver(() => {
              resizeCount += 1
              const now = performance.now()
              const ms = Math.round(now - resizeAt)
              if (ms > 1200 || resizeCount > 8) {
                resizeObserver?.disconnect()
                resizeObserver = undefined
                return
              }
              const next = rect(el)
              logModelOpen("resize", {
                seq,
                count: resizeCount,
                ms,
                width: next?.width ?? "none",
                height: next?.height ?? "none",
                top: next?.top ?? "none",
                left: next?.left ?? "none",
                nodes: el.querySelectorAll("*").length,
                items: el.querySelectorAll('[data-slot="list-item"], [data-slot="select-select-item"]').length,
              })
            })
            resizeObserver.observe(el)
          }}
          data-component="popover-content"
          data-model-selector-popover-content
          // Mark the popover as a top layer so a parent modal Dialog's focus
          // trap never yanks focus back out of it (e.g. clicking the model
          // search input inside a dialog). Kobalte's focus trap and
          // ariaHideOutside both skip elements carrying this attribute; the
          // trap's pause/resume choreography with a non-modal popover is
          // racy, so this is defense at the yank point.
          data-kb-top-layer=""
          class="w-[390px] max-w-[calc(100vw-24px)] h-[39rem] max-h-[calc(100vh-96px)] flex flex-col p-2 overflow-hidden"
          style={{
            ...props.style,
            "z-index": 100,
          }}
          onEscapeKeyDown={(event) => {
            logModelOpen("close", {
              seq,
              reason: "escape",
            })
            setStore("dismiss", "escape")
            setStore("open", false)
            event.preventDefault()
            event.stopPropagation()
          }}
          onPointerDownOutside={(event) => {
            const target = event.detail?.originalEvent?.target ?? event.target
            if (target instanceof Element && target.closest("[data-model-variant-menu]")) {
              // The effort submenu is portaled outside the popover; keep the picker open for its clicks.
              event.preventDefault()
              logModelOpen("ignore-close", { seq, reason: "variant-menu-pointer" })
              return
            }
            logModelOpen("close", {
              seq,
              reason: "outside-pointer",
            })
            setStore("dismiss", "outside")
            setStore("open", false)
          }}
          onFocusOutside={(event) => {
            logModelOpen("ignore-close", {
              seq,
              reason: "outside-focus",
            })
            // Switching directly between adjacent model selectors briefly moves focus
            // through the previous trigger while its popover unmounts. Pointer-down and
            // Escape already provide deterministic dismissal; ignore this transient
            // focus-only event so the newly opened menu is not immediately torn down.
            event.preventDefault()
          }}
          onCloseAutoFocus={(event) => {
            logModelOpen("close-autofocus", {
              seq,
              dismiss: store.dismiss ?? "none",
            })
            if (store.dismiss === "outside") event.preventDefault()
            setStore("dismiss", null)
          }}
          onOpenAutoFocus={(event) => {
            const box = rect(content)
            logModelOpen("open-autofocus", {
              seq,
              width: box?.width ?? "none",
              height: box?.height ?? "none",
              top: box?.top ?? "none",
              left: box?.left ?? "none",
            })
            logStage("open-autofocus", {
              seq,
              ms: stageAt ? Math.round(performance.now() - stageAt) : "none",
              width: box?.width ?? "none",
              height: box?.height ?? "none",
              top: box?.top ?? "none",
              left: box?.left ?? "none",
            })
          }}
        >
          <Kobalte.Title class="sr-only">{language.t("dialog.model.select.title")}</Kobalte.Title>
          <Show when={props.showSummary !== false}>
            <CurrentModelSummary model={model} class="mx-1" />
          </Show>
          {props.header?.({ close: () => setStore("open", false) })}
          <ModelList
            provider={props.provider}
            model={props.model}
            onSelect={() => setStore("open", false)}
            class="p-1"
            tooltip={false}
            variants={props.variants}
            action={
              <div class="flex items-center gap-1">
                <Tooltip placement="top" value={language.t("command.provider.connect")}>
                  <IconButton
                    icon="plus-small"
                    variant="ghost"
                    iconSize="normal"
                    class="size-6"
                    aria-label={language.t("command.provider.connect")}
                    onClick={handleConnectProvider}
                  />
                </Tooltip>
                <Tooltip placement="top" value={language.t("dialog.model.manage")}>
                  <IconButton
                    icon="sliders"
                    variant="ghost"
                    iconSize="normal"
                    class="size-6"
                    aria-label={language.t("dialog.model.manage")}
                    onClick={handleManage}
                  />
                </Tooltip>
              </div>
            }
          />
        </Kobalte.Content>
      </Kobalte.Portal>
    </Kobalte>
  )
}

export const DialogSelectModel: Component<{ provider?: string; model?: ModelState; variants?: boolean }> = (props) => {
  const dialog = useDialog()
  const language = useLanguage()
  const model = props.model ?? useLocal().model

  return (
    <Dialog
      title={language.t("dialog.model.select.title")}
      containerStyle={{ height: "min(calc(100vh - 16px), 712px)" }}
      action={
        <Button
          class="h-7 -my-1 text-14-medium"
          icon="plus-small"
          tabIndex={-1}
          onClick={() => dialog.show(() => <DialogSelectProvider />)}
        >
          {language.t("command.provider.connect")}
        </Button>
      }
    >
      <CurrentModelSummary model={model} class="mx-4" />
      <ModelList
        provider={props.provider}
        model={props.model}
        variants={props.variants}
        onSelect={() => dialog.close()}
      />
      <Button
        variant="ghost"
        class="ml-3 mt-5 mb-6 text-text-base self-start"
        onClick={() => dialog.show(() => <DialogManageModels />)}
      >
        {language.t("dialog.model.manage")}
      </Button>
    </Dialog>
  )
}
