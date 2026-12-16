import { createMemo, onCleanup, Show } from "solid-js"
import type { JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { cliModes, type CliMode } from "@opencode-ai/util/cli-capabilities"
import { Button } from "@opencode-ai/ui/button"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Select } from "@opencode-ai/ui/select"
import { showToast } from "@opencode-ai/ui/toast"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"

export function CliModePicker(props: {
  advisor: string
  sessionID?: string
  draftID?: string
  mode?: string
  compact?: boolean
  triggerStyle?: JSX.CSSProperties
  onSelectMode: (mode: string | undefined) => void
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const sdk = useSDK()
  const sync = useGlobalSync()
  const modes = createMemo(() => [...cliModes(props.advisor)])
  const [pending, setPending] = createStore<Record<string, true | undefined>>({})
  const scope = () => JSON.stringify([sdk.directory, props.sessionID, props.draftID, props.advisor])
  const updating = () => pending[scope()] === true
  const mode = () => props.mode ?? "restricted"
  const current = () => modes().find((option) => option === mode())
  const label = (mode: CliMode) => language.t(`prompt.cliMode.${mode}`)
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const select = (next: CliMode | undefined) => {
    if (!next || !modes().includes(next) || next === mode() || updating()) return
    const target = scope()
    const apply = async () => {
      if (disposed || scope() !== target || next === mode() || updating()) return
      const sessionID = props.sessionID
      if (!sessionID) {
        props.onSelectMode(next === "restricted" ? undefined : next)
        return
      }

      const directory = sdk.directory
      setPending(target, true)
      let accepted = false
      console.debug(`[channel] CLI mode update started session=${sessionID} mode=${next}`)
      try {
        const result = await sdk.client.session.channelUpdate({ sessionID, channelUpdateInput: { mode: next } })
        if (!result.data) throw result.error ?? new Error("Channel update rejected")
        accepted = true
        console.debug(`[channel] CLI mode update accepted session=${sessionID} mode=${next}`)
        if (scope() !== target || mode() !== next) {
          await sync.session.info.refresh(directory, sessionID)
        }
      } catch (error) {
        console.warn(`[channel] CLI mode update or refresh failed session=${sessionID} mode=${next}`, error)
        if (!disposed && scope() === target) {
          showToast({ title: language.t(accepted ? "prompt.cliMode.refreshFailed" : "prompt.cliMode.updateFailed") })
        }
      } finally {
        setPending(target, undefined)
      }
    }

    if (next === "restricted") {
      void apply()
      return
    }
    dialog.show(() => (
      <Dialog title={language.t("prompt.cliMode.confirmTitle", { mode: label(next) })}>
        <div class="flex flex-col gap-4 px-2.5 pb-3">
          <p class="text-14-regular text-text-base">{next === "workspace-write" && props.advisor === "claude"
            ? language.t("prompt.cliMode.claudeWrite") : language.t(`prompt.cliMode.risk.${next}`)}</p>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => dialog.close()} autofocus>
              {language.t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                dialog.close()
                void apply()
              }}
            >
              {language.t("prompt.cliMode.confirm")}
            </Button>
          </div>
        </div>
      </Dialog>
    ))
  }

  return (
    <Show when={modes().length > 0}>
      <Select
        size={props.compact ? "small" : "normal"}
        options={modes()}
        current={current()}
        placeholder={mode()}
        label={label}
        onSelect={select}
        disabled={updating()}
        class="prompt-pick prompt-agent"
        valueClass="truncate"
        triggerStyle={props.triggerStyle}
        variant="ghost"
        triggerProps={{
          "aria-label": language.t("prompt.cliMode.label"),
          "aria-busy": updating(),
          title: mode() === "restricted" ? language.t("prompt.cliMode.restrictedHint") : undefined,
        }}
      />
    </Show>
  )
}
