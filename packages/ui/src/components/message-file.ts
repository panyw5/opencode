import type { FilePart, Part } from "@opencode-ai/sdk/v2"
import type { PreviewImage } from "./attachment-image-preview"

export function attached(part: FilePart) {
  return part.url.startsWith("data:")
}

export function inline(part: FilePart) {
  if (attached(part)) return false
  return part.source?.text?.start !== undefined && part.source?.text?.end !== undefined
}

export function lineReferences(files: readonly FilePart[]) {
  return files.flatMap((file) => {
    if (!file.url.startsWith("file://") || inline(file)) return []
    const url = URL.parse(file.url)
    const start = url?.searchParams.get("start")
    const end = url?.searchParams.get("end") ?? start
    if (!start || !end || !/^[1-9]\d*$/.test(start) || !/^[1-9]\d*$/.test(end) || Number(end) < Number(start)) return []
    return [{ file, range: start === end ? `:${start}` : `:${start}-${end}` }]
  })
}

export function kind(part: FilePart) {
  return part.mime.startsWith("image/") ? "image" : "file"
}

export const USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE = 5

export function clampAttachmentCarouselOffset(
  offset: number,
  total: number,
  visible = USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE,
) {
  const max = Math.max(0, total - visible)
  return Math.min(Math.max(0, offset), max)
}

export function sessionAttachmentImages(parts: readonly Part[], fallback: string): PreviewImage[] {
  return parts.flatMap((part) =>
    part.type === "file" && attached(part) && kind(part) === "image"
      ? [{ id: part.id, src: part.url, filename: part.filename ?? fallback }]
      : [],
  )
}
