import { AttachmentImagePreview, ImagePromptContext } from "@opencode-ai/ui/attachment-image-preview"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useParams } from "@solidjs/router"
import type { ParentProps } from "solid-js"
import { SessionAttachmentImagePreview } from "@opencode-ai/ui/session-attachment-image-preview"
import { usePrompt, type ImageAttachmentPart } from "@/context/prompt"
import { applyPreviewImage } from "./composer-attachments"

export function SessionImagePromptProvider(props: ParentProps) {
  const prompt = usePrompt()
  const params = useParams()
  const dialog = useDialog()
  const scope = () => JSON.stringify([params.dir, params.id, params.draftID])
  return (
    <ImagePromptContext.Provider
      value={(inline) => {
        if (!params.dir || !(params.id || params.draftID)) return
        const source = scope()
        return (image) => {
          if (source !== scope() || !prompt.ready()) return false
          prompt.set(applyPreviewImage(prompt.current(), image), prompt.cursor())
          if (!inline) dialog.close()
          return true
        }
      }}
    >
      {props.children}
    </ImagePromptContext.Provider>
  )
}

export function PromptImagePreview(props: {
  attachment: ImageAttachmentPart
  attachments: readonly ImageAttachmentPart[]
  session?: { id?: string }
}) {
  const image = (part: ImageAttachmentPart) => ({ id: part.id, src: part.dataUrl, filename: part.filename })
  const selected = image(props.attachment)
  const extras = props.attachments.map(image)
  if (props.session) {
    return <SessionAttachmentImagePreview sessionID={props.session.id} selected={selected} extras={extras} />
  }
  return (
    <AttachmentImagePreview
      src={selected.src}
      filename={selected.filename}
      gallery={{ selected: selected.id, images: () => extras }}
    />
  )
}
