import { Show, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useNavigate } from "@solidjs/router"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Button } from "@opencode-ai/ui/button"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLayout } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { domainFromDirectory } from "@/pages/layout/extra-agents"
import { forkFailure, type ForkAnchor } from "./fork-state"
import { DialogForkBranch } from "./fork-dialog"
import type { SessionGraphScope } from "./scope"

export function DialogSourceAnchor(
  props: SessionGraphScope & {
    sessionID: string
    messageID: string
    store: "legacy" | "v2"
    side: "before" | "after"
    onRefresh?: () => void
  },
) {
  const language = useLanguage()
  const sdk = useGlobalSDK()
  const layout = useLayout()
  const dialog = useDialog()
  const navigate = useNavigate()
  const scope: SessionGraphScope = { directory: props.directory, workspace: props.workspace }
  const client = sdk
    .forDomain(domainFromDirectory(props.directory))
    .createClient({ directory: props.directory, throwOnError: true })
  const [state, setState] = createStore({
    text: "",
    found: false,
    busy: false,
    error: "",
    cursor: undefined as string | undefined,
    turnID: undefined as string | undefined,
  })
  let disposed = false
  const cursors = new Set<string>()
  onCleanup(() => {
    disposed = true
  })
  const load = async () => {
    if (state.busy) return
    setState({ busy: true, error: "" })
    try {
      if (props.store === "legacy") {
        const result = await client.session.message({
          ...scope,
          sessionID: props.sessionID,
          messageID: props.messageID,
        })
        if (!disposed && result.data) {
          const message = result.data.info
          setState({
            found: true,
            text: result.data.parts.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n\n"),
            turnID: message.role === "assistant" ? message.parentID : message.id,
          })
        }
      } else {
        const result = await client.v2.session.messages({
          ...scope,
          sessionID: props.sessionID,
          cursor: state.cursor,
          limit: 100,
          order: "desc",
        })
        if (disposed || !result.data) return
        const message = result.data.items.find((item) => item.id === props.messageID)
        const cursor = result.data.cursor.next
        setState({
          found: !!message,
          text: message ? JSON.stringify(message, null, 2) : "",
          cursor: cursor && !cursors.has(cursor) ? cursor : undefined,
        })
        if (cursor) cursors.add(cursor)
        if (!message && !state.cursor) setState("error", language.t("sessionGraph.anchorUnavailable"))
      }
    } catch (error) {
      if (!disposed) setState("error", `${language.t("sessionGraph.anchorUnavailable")} ${forkFailure(error).message}`)
    } finally {
      if (!disposed) setState("busy", false)
    }
  }
  onMount(() => void load())
  const anchor: ForkAnchor = { kind: "message", store: props.store, messageID: props.messageID, side: props.side }
  let forkOpened = false
  const fork = (automatic: boolean) => {
    if (forkOpened || !state.found) return
    forkOpened = true
    dialog.show(() => (
      <DialogForkBranch
        {...scope}
        sessionID={props.sessionID}
        anchor={anchor}
        automatic={automatic}
        onRefresh={props.onRefresh}
      />
    ))
  }
  return (
    <Dialog title={language.t("sessionGraph.sourceMessage")} size="large">
      <div class="session-fork-form">
        <p>
          <code>{props.sessionID}</code> · {props.store}
        </p>
        <p>
          {language.t(props.side === "before" ? "sessionGraph.anchor.before" : "sessionGraph.anchor.after")} ·{" "}
          <code>{props.messageID}</code>
        </p>
        <Show when={state.busy}>
          <p role="status">{language.t("common.loading")}</p>
        </Show>
        <Show when={state.found}>
          <pre class="session-graph-anchor-text" tabIndex={0} data-autofocus>
            {state.text}
          </pre>
        </Show>
        <Show when={state.error}>
          <p role="alert">{state.error}</p>
        </Show>
        <Show when={!state.found && state.cursor}>
          <Button disabled={state.busy} onClick={() => void load()}>
            {language.t("sessionGraph.findOlderAnchor")}
          </Button>
        </Show>
        <p class="session-graph-muted">
          {language.t(props.store === "v2" ? "sessionGraph.v2Anchor" : "sessionGraph.turnAnchor")}
        </p>
        <div class="session-graph-actions">
          <Button
            onClick={() => {
              layout.sessionBar.open(props.directory, props.sessionID)
              dialog.close()
              navigate(
                `/${base64Encode(props.directory)}/session/${props.sessionID}${state.turnID ? `#message-${state.turnID}` : ""}`,
              )
            }}
          >
            {language.t("sessionGraph.open")}
          </Button>
          <Button disabled={!state.found} variant="primary" onClick={() => fork(true)}>
            {language.t("sessionGraph.automatic")}
          </Button>
          <Button disabled={!state.found} onClick={() => fork(false)}>
            {language.t("sessionGraph.create")}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
