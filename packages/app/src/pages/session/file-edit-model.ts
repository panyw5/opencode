import { checksum } from "@opencode-ai/core/util/encode"

export type FileTabMode = "preview" | "source" | "edit"

/** Same cap as the server write route (MAX_MUTATION_BYTES). */
export const FILE_EDIT_MAX_BYTES = 2 * 1024 * 1024

/**
 * Text revision token shared with `POST /file/write`: `<length>:<checksum>` of the text as
 * `file.read` returned it. The server refuses a save whose baseline no longer matches the disk.
 */
export function fileTextRevision(text: string) {
  return `${text.length}:${checksum(text) ?? "0"}`
}

/**
 * Modes offered by the file tab switch. Markdown and SVG have a rendered preview. The editor is
 * the text view; the read-only source view only remains for text that cannot be edited.
 */
export function fileTabModes(input: { rendered: boolean; editable: boolean }): FileTabMode[] {
  const text: FileTabMode = input.editable ? "edit" : "source"
  return input.rendered ? ["preview", text] : [text]
}

export function fileTabDefaultMode(input: { rendered: boolean; editable: boolean }): FileTabMode {
  if (input.rendered) return "preview"
  return input.editable ? "edit" : "source"
}

/** Whether loaded content can be edited as text and saved back. */
export function fileEditable(input: {
  type: "text" | "binary" | undefined
  encoding: string | undefined
  media: string | undefined
  size: number
}) {
  if (input.type !== "text") return false
  if (input.encoding === "base64") return false
  if (input.media === "image" || input.media === "audio" || input.media === "video" || input.media === "pdf")
    return false
  return input.size <= FILE_EDIT_MAX_BYTES
}

/** UTF-8 byte length without allocating the encoded copy. */
export function utf8Length(text: string) {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

/** CodeMirror joins lines with "\n" unless told otherwise; keep a CRLF file CRLF on save. */
export function fileLineSeparator(text: string): "\r\n" | undefined {
  const crlf = text.indexOf("\r\n")
  if (crlf < 0) return undefined
  const lf = text.indexOf("\n")
  return lf === crlf + 1 ? "\r\n" : undefined
}

/**
 * Reaction to a new disk text while a draft exists. A clean draft follows the disk; a dirty one
 * keeps the user's text and reports a conflict, unless the disk now holds exactly the draft.
 */
export function fileDraftOnDiskChange(input: { base: string; draft: string; disk: string }) {
  if (input.disk === input.base) return "keep" as const
  if (input.disk === input.draft) return "adopt" as const
  if (input.draft === input.base) return "adopt" as const
  return "conflict" as const
}

/**
 * The rendered block a source line belongs to: the last block starting at or before the line.
 * `lines` are the blocks' `data-source-line` values in document order.
 */
export function previewBlockForLine(lines: readonly number[], line: number) {
  let index = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] <= line) index = i
    else break
  }
  return lines.length === 0 ? -1 : Math.max(index, 0)
}
