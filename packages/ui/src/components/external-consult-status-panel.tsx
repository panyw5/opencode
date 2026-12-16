import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { createSignal, Show } from "solid-js"
import { useI18n } from "../context/i18n"
import { Button } from "./button"
import { externalConsultDirectory } from "./external-consult-status"
import "./external-consult-status-panel.css"

export function ExternalConsultStatusPanel(props: {
  id: string
  request?: PermissionRequest
  focusPermissionRequest?: (requestID: string) => boolean
}) {
  const i18n = useI18n()
  return (
    <div id={props.id} data-component="external-consult-status">
      <Show when={props.request} keyed fallback={<div role="status">{i18n.t("ui.tool.advisor.starting.detail")}</div>}>
        {(request) => {
          const [unavailable, setUnavailable] = createSignal(false)
          const directory = () => externalConsultDirectory(request)
          const label = () => {
            const { permission } = request
            if (permission === "external_directory") return i18n.t("ui.tool.advisor.waiting.externalDirectory")
            if (permission === "external_consult_write") return i18n.t("ui.tool.advisor.waiting.workspaceWrite")
            if (permission.endsWith("_consult")) return i18n.t("ui.tool.advisor.waiting.consult")
            return i18n.t("ui.tool.advisor.waiting.permission", { permission })
          }
          return (
            <>
              <div role="status">
                {label()}
                <Show when={directory()}>{(path) => <code dir="ltr">{path()}</code>}</Show>
              </div>
              <div>{i18n.t("ui.tool.advisor.waiting.guide")}</div>
              <Show when={props.focusPermissionRequest}>
                {(focus) => (
                  <Button
                    variant="secondary"
                    size="small"
                    data-action="external-consult-approval"
                    onClick={() => setUnavailable(!focus()(request.id))}
                  >
                    {i18n.t("ui.tool.advisor.waiting.showApproval")}
                  </Button>
                )}
              </Show>
              <Show when={unavailable()}>
                <div role="status">{i18n.t("ui.tool.advisor.waiting.approvalUnavailable")}</div>
              </Show>
            </>
          )
        }}
      </Show>
    </div>
  )
}
