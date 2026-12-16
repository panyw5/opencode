import type { FilePart, Part } from "@opencode-ai/sdk/v2"
import type { PreviewImage } from "./attachment-image-preview"

export function attached(part: FilePart) {
  return part.url.startsWith("data:")
}

export function inline(part: FilePart) {
  if (attached(part)) return false
  return part.source?.text?.start !== undefined && part.source?.text?.end !== undefined
}

export function kind(part: FilePart) {
  return part.mime.startsWith("image/") ? "image" : "file"
}

export function sessionAttachmentImages(parts: readonly Part[], fallback: string): PreviewImage[] {
  return parts.flatMap((part) =>
    part.type === "file" && attached(part) && kind(part) === "image"
      ? [{ id: part.id, src: part.url, filename: part.filename ?? fallback }]
      : [],
  )
}
