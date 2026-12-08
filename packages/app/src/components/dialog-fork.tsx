import { createMemo, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { Session } from "@opencode-ai/sdk/v2/client"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Button } from "@opencode-ai/ui/button"
import { useNavigate, useParams } from "@solidjs/router"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { usePrompt } from "@/context/prompt"
import { useLayout } from "@/context/layout"
import { extractPromptFromParts } from "@/utils/prompt"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { useLanguage } from "@/context/language"
import { DialogForkBranch, type ForkMessage } from "./session-graph/fork-dialog"
import { forkFailure, type ForkAnchor } from "./session-graph/fork-state"

// Slash command, message action and graph nodes all use the same engine form.
export function DialogFork(props: { anchor?: ForkAnchor } = {}) {
  const params = useParams()
  const navigate = useNavigate()
  const sync = useSync()
  const sdk = useSDK()
  const prompt = usePrompt()
  const layout = useLayout()
  const language = useLanguage()
  const [source, setSource] = createStore({ session: undefined as Session | undefined, error: "", loading: false })
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const loadSource = async () => {
    if (source.loading || !params.id) return
    const sessionID = params.id
    setSource({ loading: true, error: "" })
    try {
      // Read the authorized session metadata before mounting the common form:
      // route/list caches may still hold the session's previous workspace.
      const result = await sdk.client.session.get({ sessionID })
      if (!disposed && params.id === sessionID) {
        console.debug(`[session-graph] fork entry source=${sessionID} workspace=${result.data?.workspaceID ?? "local"}`)
        setSource("session", result.data)
      }
    } catch (error) {
      if (!disposed) setSource("error", forkFailure(error).message)
    } finally {
      if (!disposed) setSource("loading", false)
    }
  }
  onMount(() => void loadSource())
  const messages = createMemo((): ForkMessage[] =>
    (sync.data.message[params.id ?? ""] ?? [])
      .filter((message) => message.role === "user" || !!message.time.completed)
      .map((message) => ({
        id: message.id,
        role: message.role,
        store: "legacy" as const,
        text: (sync.data.part[message.id] ?? [])
          .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(" ")
          .replace(/\n/g, " ")
          .slice(0, 160),
      }))
      .reverse(),
  )
  return (
    <Show
      when={source.session}
      fallback={
        <Dialog title={language.t("sessionGraph.create")}>
          <div class="session-fork-form">
            <p role={source.error ? "alert" : "status"}>{source.error || language.t("common.loading")}</p>
            <Show when={source.error}>
              <Button onClick={() => void loadSource()}>{language.t("prompt.session.retry")}</Button>
            </Show>
          </div>
        </Dialog>
      }
    >
      {(session) => (
        <DialogForkBranch
          directory={session().directory}
          workspace={session().workspaceID}
          sessionID={session().id}
          anchor={props.anchor}
          messages={messages()}
          onCreated={(session, anchor) => {
            const dir = base64Encode(session.directory)
            if (anchor.kind === "message" && anchor.side === "before") {
              const restored = extractPromptFromParts(sync.data.part[anchor.messageID] ?? [], {
                directory: session.directory,
                attachmentName: language.t("common.attachment"),
              })
              prompt.set(restored, undefined, { dir, id: session.id })
            }
            layout.sessionBar.open(session.directory, session.id, session.title, session.parentID)
            navigate(`/${dir}/session/${session.id}`)
          }}
        />
      )}
    </Show>
  )
}
