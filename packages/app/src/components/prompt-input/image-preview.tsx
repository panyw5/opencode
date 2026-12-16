import { AttachmentImagePreview } from "@opencode-ai/ui/attachment-image-preview"
import { SessionAttachmentImagePreview } from "@opencode-ai/ui/session-attachment-image-preview"
import type { ImageAttachmentPart } from "@/context/prompt"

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
  return <AttachmentImagePreview src={selected.src} filename={selected.filename} gallery={{ selected: selected.id, images: () => extras }} />
}
