import { createMemo } from "solid-js"
import { useNavigate, useParams } from "@solidjs/router"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { usePrompt } from "@/context/prompt"
import { useLayout } from "@/context/layout"
import { extractPromptFromParts } from "@/utils/prompt"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { useLanguage } from "@/context/language"
import { DialogForkBranch, type ForkMessage } from "./session-graph/fork-dialog"
import type { ForkAnchor } from "./session-graph/fork-state"

// Slash command, message action and graph nodes all use the same engine form.
export function DialogFork(props: { anchor?: ForkAnchor } = {}) {
  const params = useParams()
  const navigate = useNavigate()
  const sync = useSync()
  const sdk = useSDK()
  const prompt = usePrompt()
  const layout = useLayout()
  const language = useLanguage()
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
    <DialogForkBranch
      directory={sdk.directory}
      sessionID={params.id!}
      anchor={props.anchor}
      messages={messages()}
      onCreated={(session, anchor) => {
        const dir = base64Encode(session.directory)
        if (anchor.kind === "message" && anchor.side === "before") {
          const restored = extractPromptFromParts(sync.data.part[anchor.messageID] ?? [], {
            directory: sdk.directory,
            attachmentName: language.t("common.attachment"),
          })
          prompt.set(restored, undefined, { dir, id: session.id })
        }
        layout.sessionBar.open(session.directory, session.id, session.title, session.parentID)
        navigate(`/${dir}/session/${session.id}`)
      }}
    />
  )
}
