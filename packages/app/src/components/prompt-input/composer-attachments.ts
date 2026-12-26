import { batch } from "solid-js"
import { getFilename, pathIdentityKey } from "@opencode-ai/core/util/path"
import type { AgentPartInput, FilePartInput, TextPartInput } from "@opencode-ai/sdk/v2/client"
import type { FileSelection } from "@/context/file"
import { encodeFilePath } from "@/context/file/path"
import type {
  ContextItem,
  FileAttachmentPart,
  FileContextItem,
  ImageAttachmentPart,
  Prompt,
  SessionContextItem,
} from "@/context/prompt"
import { createEmptyPrompt } from "@/context/prompt-default"
import { Identifier } from "@/utils/id"
import { uuid } from "@/utils/uuid"
import { createCommentMetadata, formatCommentNote } from "@/utils/comment-note"
import { sessionReferenceContext, sessionReferenceText } from "./session-reference"

// One module for every composer chip: file, selection, comment and session-reference
// chips (stored in `context.items`) and images (stored in the prompt array). Inline
// `@file`, `@agent` and inline session capsules stay prompt parts outside this model.

export type AttachmentScope = { dir: string; id?: string }
export type ContextEntry = ContextItem & { key: string }
export type AttachmentKind = "file" | "selection" | "comment" | "session" | "image"

export type Attachment =
  | { kind: "file" | "selection" | "comment"; key: string; entry: FileContextItem & { key: string } }
  | { kind: "session"; key: string; entry: SessionContextItem & { key: string } }
  | { kind: "image"; key: string; image: ImageAttachmentPart }

/** Typed input for every add entry point. */
export type AttachmentInput =
  | { kind: "file"; path: string }
  | { kind: "selection"; path: string; selection: FileSelection; preview?: string }
  | {
      kind: "comment"
      path: string
      selection: FileSelection
      comment: string
      commentID: string
      commentOrigin?: "review" | "file"
      preview?: string
    }
  | { kind: "session"; reference: SessionContextItem }

/** What the request of one submit carries. */
export type SendRoute = "prompt" | "command" | "shell"

/** Composer state captured at submit time. Used for consume, restore and queued drafts. */
export type AttachmentSnapshot = {
  prompt: Prompt
  context: ContextEntry[]
  images: ImageAttachmentPart[]
}

export type ConsumePhase = "early" | "sync" | "deferred" | "queue"

/** Port onto the prompt store; `usePrompt()` satisfies it structurally. */
export interface AttachmentStore {
  current(): Prompt
  set(prompt: Prompt, cursor?: number, scope?: AttachmentScope): void
  reset(scope?: AttachmentScope): void
  context: {
    items(scope?: AttachmentScope): ContextEntry[]
    add(item: ContextItem, scope?: AttachmentScope): void
    remove(key: string, scope?: AttachmentScope): void
    removeComment(path: string, commentID: string, scope?: AttachmentScope): void
    updateComment(
      path: string,
      commentID: string,
      next: Partial<FileContextItem> & { comment?: string },
      scope?: AttachmentScope,
    ): void
    replaceComments(items: FileContextItem[], scope?: AttachmentScope): void
  }
}

export type PromptRequestPart = (TextPartInput | FilePartInput | AgentPartInput) & { id: string }

// Logs are plain strings (desktop logging rule): `[composer-attachments] stage=add kind=file ...`.
const format = (details: Record<string, unknown>) =>
  Object.entries(details)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join(" ")
const log = (details: Record<string, unknown>) => console.debug(`[composer-attachments] ${format(details)}`)
const warn = (details: Record<string, unknown>) => console.warn(`[composer-attachments] ${format(details)}`)

export function attachmentKind(item: ContextItem): Exclude<AttachmentKind, "image"> {
  if (item.type === "session") return "session"
  if (item.comment?.trim()) return "comment"
  return item.selection ? "selection" : "file"
}

export function listAttachments(input: { context: ContextEntry[]; images: ImageAttachmentPart[] }): Attachment[] {
  return [
    ...input.context.map((entry): Attachment => {
      if (entry.type === "session") return { kind: "session", key: entry.key, entry }
      return { kind: attachmentKind(entry) as "file" | "selection" | "comment", key: entry.key, entry }
    }),
    ...input.images.map((image): Attachment => ({ kind: "image", key: `image:${image.id}`, image })),
  ]
}

export function countAttachments(list: Attachment[]): Record<AttachmentKind, number> {
  const counts: Record<AttachmentKind, number> = { file: 0, selection: 0, comment: 0, session: 0, image: 0 }
  for (const item of list) counts[item.kind]++
  return counts
}

export function toContextItem(input: AttachmentInput): ContextItem {
  if (input.kind === "file") return { type: "file", path: input.path }
  if (input.kind === "selection")
    return { type: "file", path: input.path, selection: input.selection, preview: input.preview }
  if (input.kind === "comment")
    return {
      type: "file",
      path: input.path,
      selection: input.selection,
      comment: input.comment,
      commentID: input.commentID,
      commentOrigin: input.commentOrigin,
      preview: input.preview,
    }
  return { ...input.reference }
}

const filled = (value: unknown) => typeof value === "string" && value !== ""

export function validateAttachmentInput(input: AttachmentInput): string | undefined {
  if (input.kind === "session") {
    if (!filled(input.reference?.sessionID)) return "missing sessionID"
    if (!filled(input.reference.directory)) return "missing directory"
    return
  }
  if (!filled(input.path)) return "missing path"
  if (input.kind === "file") return
  if (!input.selection) return "missing selection"
  if (input.kind === "selection") return
  if (typeof input.comment !== "string" || !input.comment.trim()) return "empty comment"
  if (!filled(input.commentID)) return "missing commentID"
}

export function imagesOf(prompt: Prompt): ImageAttachmentPart[] {
  return prompt.filter((part): part is ImageAttachmentPart => part.type === "image")
}

export function appendImage(prompt: Prompt, image: ImageAttachmentPart): Prompt {
  log({ stage: "image-add", id: image.id, mime: image.mime })
  return [...prompt, image]
}

export function applyPreviewImage(prompt: Prompt, image: { id: string; src: string; filename: string }): Prompt {
  const index = prompt.findIndex((part) => part.type === "image" && part.id === image.id)
  const previous = prompt[index]
  if (previous?.type === "image" && previous.dataUrl === image.src) return prompt
  // Prompt equality compares image IDs. A changed image needs a fresh ID to persist.
  const attachment: ImageAttachmentPart = {
    type: "image",
    id: uuid(),
    filename: image.filename,
    mime: image.src.slice(5).split(/[;,]/, 1)[0],
    dataUrl: image.src,
  }
  if (index < 0) return appendImage(prompt, attachment)
  return prompt.map((part, i) => (i === index ? attachment : part))
}

export function removeImage(prompt: Prompt, id: string): Prompt {
  log({ stage: "image-remove", id })
  return prompt.filter((part) => part.type !== "image" || part.id !== id)
}

export function captureAttachments(input: {
  prompt: Prompt
  context: ContextEntry[]
  images: ImageAttachmentPart[]
}): AttachmentSnapshot {
  return { prompt: input.prompt.slice(), context: input.context.slice(), images: input.images.slice() }
}

/** The only place that decides what a send consumes: exactly what its request carries. */
export function carriedAttachments(
  snapshot: AttachmentSnapshot,
  route: SendRoute,
): { context: ContextEntry[]; images: ImageAttachmentPart[] } {
  if (route === "prompt") return { context: snapshot.context.slice(), images: snapshot.images.slice() }
  if (route === "command") return { context: [], images: snapshot.images.slice() }
  return { context: [], images: [] }
}

export function fileReferenceContext(prompt: Prompt, context: ContextEntry[]): ContextEntry[] {
  const items = context.slice()
  const seen = new Set(
    items.flatMap((item) =>
      item.type === "file" && !item.comment?.trim() ? [fileIdentityKey(item.path, item.selection)] : [],
    ),
  )
  for (const part of prompt) {
    if (part.type !== "file" || !part.path) continue
    const identity = fileIdentityKey(part.path, part.selection)
    if (seen.has(identity)) continue
    seen.add(identity)
    items.push({
      type: "file",
      path: part.path,
      selection: part.selection,
      key: `inline:file:${identity}`,
    })
  }
  return items
}

export function removeInlineFileReference(
  prompt: Prompt,
  file: Pick<FileContextItem, "path" | "selection">,
  cursor: number,
) {
  const identity = fileIdentityKey(file.path, file.selection)
  const parts: Prompt = []
  let position = 0
  let offset = 0
  let removed = 0
  for (const part of prompt) {
    if (part.type === "image") {
      parts.push(part)
      continue
    }
    const length = part.content.length
    if (part.type === "file" && fileIdentityKey(part.path, part.selection) === identity) {
      removed += Math.max(0, Math.min(length, cursor - offset))
    } else {
      const last = parts.at(-1)
      if (part.type === "text" && last?.type === "text") {
        last.content += part.content
        last.end += length
      } else {
        parts.push({ ...part, start: position, end: position + length })
      }
      position += length
    }
    offset += length
  }
  return {
    prompt: parts.length ? parts : createEmptyPrompt(),
    cursor: Math.max(0, Math.min(position, cursor - removed)),
  }
}

export function visibleContextEntries(prompt: Prompt, context: ContextEntry[], mode: "normal" | "shell") {
  if (mode !== "shell") return fileReferenceContext(prompt, sessionReferenceContext(prompt, context))
  return context.filter((item) => item.type === "file" && !item.comment?.trim())
}

export function commentCount(context: ContextEntry[], mode: "normal" | "shell") {
  if (mode === "shell") return 0
  return context.filter((item) => item.type === "file" && !!item.comment?.trim()).length
}

export const absolutePath = (directory: string, path: string) => {
  if (path.startsWith("/")) return path
  if (/^[A-Za-z]:[\\/]/.test(path) || /^[A-Za-z]:$/.test(path)) return path
  if (path.startsWith("\\\\") || path.startsWith("//")) return path
  return `${directory.replace(/[\\/]+$/, "")}/${path}`
}

export const fileQuery = (selection: FileSelection | undefined) =>
  selection ? `?start=${selection.startLine}&end=${selection.endLine}` : ""

export const fileIdentityKey = (path: string, selection: FileSelection | undefined) =>
  `${pathIdentityKey(path)}${fileQuery(selection)}`

export function imageRequestParts(images: ImageAttachmentPart[]): (FilePartInput & { id: string })[] {
  return images.map((attachment) => ({
    id: Identifier.ascending("part"),
    type: "file" as const,
    mime: attachment.mime,
    url: attachment.dataUrl,
    filename: attachment.filename,
  }))
}

/**
 * Converts chips into request parts. An inline `@file` wins over a file or selection
 * chip with the same identity (path plus line range); comment chips are always sent.
 * IDs are generated context first, then images, then sessions.
 */
export function attachmentRequestParts(input: {
  prompt: Prompt
  context: ContextEntry[]
  images: ImageAttachmentPart[]
  sessionDirectory: string
  sessionID: string
}) {
  const used = new Set(
    input.prompt
      .filter((part): part is FileAttachmentPart => part.type === "file")
      .map((part) => fileIdentityKey(absolutePath(input.sessionDirectory, part.path), part.selection)),
  )
  let deduped = 0
  let comments = 0
  const context = input.context.flatMap((item): PromptRequestPart[] => {
    if (item.type === "session") return []
    if (!item.path) {
      warn({ stage: "request-parts-skip", key: item.key })
      return []
    }
    const path = absolutePath(input.sessionDirectory, item.path)
    const url = `file://${encodeFilePath(path)}${fileQuery(item.selection)}`
    const key = fileIdentityKey(path, item.selection)
    const comment = item.comment?.trim()
    if (!comment && used.has(key)) {
      deduped++
      return []
    }
    used.add(key)

    const filePart = {
      id: Identifier.ascending("part"),
      type: "file",
      mime: "text/plain",
      url,
      filename: getFilename(item.path),
    } satisfies PromptRequestPart

    if (!comment) return [filePart]
    comments++

    return [
      {
        id: Identifier.ascending("part"),
        type: "text",
        text: formatCommentNote({ path: item.path, selection: item.selection, comment }),
        synthetic: true,
        metadata: createCommentMetadata({
          path: item.path,
          selection: item.selection,
          comment,
          preview: item.preview,
          origin: item.commentOrigin,
        }),
      } satisfies PromptRequestPart,
      filePart,
    ]
  })

  const images = imageRequestParts(input.images)

  const references = new Map<
    string,
    { item: SessionContextItem; sources: { value: string; start: number; end: number }[] }
  >()
  const referenceKey = (item: SessionContextItem) => JSON.stringify([item.directory, item.sessionID])
  for (const item of input.context) {
    if (item.type !== "session") continue
    references.set(referenceKey(item), { item, sources: [] })
  }
  for (const part of input.prompt) {
    if (part.type !== "session") continue
    const key = referenceKey(part.reference)
    const entry = references.get(key) ?? { item: part.reference, sources: [] }
    entry.item = part.reference
    entry.sources.push({ value: part.content, start: part.start, end: part.end })
    references.set(key, entry)
  }
  const sessions = [...references.values()].map(({ item, sources }) => ({
    id: Identifier.ascending("part"),
    type: "text" as const,
    text: sessionReferenceText(item),
    synthetic: true,
    metadata: { sessionReference: item, ...(sources.length ? { sessionReferenceSources: sources } : {}) },
  }))
  if (sessions.length)
    console.debug(`[session-reference] request built session=${input.sessionID} references=${sessions.length}`)
  log({
    stage: "request-parts",
    context: context.length,
    deduped,
    comments,
    sessions: sessions.length,
    images: images.length,
  })
  return { context, images, sessions }
}

export function createComposerAttachments(store: AttachmentStore) {
  const context = (scope?: AttachmentScope) => store.context.items(scope)

  const add = (input: AttachmentInput, options: { source: string; scope?: AttachmentScope }) => {
    const reason = validateAttachmentInput(input)
    if (reason) {
      warn({ stage: "add-rejected", source: options.source, kind: input.kind, reason })
      return false
    }
    store.context.add(toContextItem(input), options.scope)
    log({
      stage: "add",
      source: options.source,
      kind: input.kind,
      ...(input.kind === "session" ? { sessionID: input.reference.sessionID } : { path: input.path }),
      scope: options.scope,
    })
    return true
  }

  const remove = (entry: ContextEntry, options: { source: string; scope?: AttachmentScope }) => {
    if (entry.type === "session") {
      const matches = store.context
        .items(options.scope)
        .filter(
          (item) => item.type === "session" && item.sessionID === entry.sessionID && item.directory === entry.directory,
        )
      batch(() => {
        for (const item of matches) store.context.remove(item.key, options.scope)
      })
      log({
        stage: "remove",
        source: options.source,
        kind: "session",
        key: entry.key,
        removed: matches.length,
        scope: options.scope,
      })
      return
    }
    store.context.remove(entry.key, options.scope)
    log({ stage: "remove", source: options.source, kind: attachmentKind(entry), key: entry.key, scope: options.scope })
  }

  const updateComment = (
    path: string,
    commentID: string,
    next: Partial<FileContextItem> & { comment?: string },
    scope?: AttachmentScope,
  ) => {
    store.context.updateComment(path, commentID, next, scope)
    log({ stage: "comment-update", path, commentID, scope })
  }

  const removeComment = (path: string, commentID: string, scope?: AttachmentScope) => {
    store.context.removeComment(path, commentID, scope)
    log({ stage: "comment-remove", path, commentID, scope })
  }

  const replaceComments = (items: FileContextItem[], scope?: AttachmentScope) => {
    store.context.replaceComments(items, scope)
    log({ stage: "comments-replace", count: items.length, scope })
  }

  /** Clears exactly what the send carried, and resets the prompt text in the same batch. */
  const consume = (snapshot: AttachmentSnapshot, route: SendRoute, scope: AttachmentScope, phase: ConsumePhase) => {
    const carried = carriedAttachments(snapshot, route)
    const consumedKeys = new Set(carried.context.map((item) => item.key))
    batch(() => {
      for (const item of carried.context) store.context.remove(item.key, scope)
      if (route === "shell" && snapshot.images.length > 0)
        store.set([...createEmptyPrompt(), ...snapshot.images], 0, scope)
      else store.reset(scope)
    })
    const kept = {
      context: snapshot.context.filter((item) => !consumedKeys.has(item.key)),
      images: snapshot.images.filter((image) => !carried.images.includes(image)),
    }
    log({
      stage: "consume",
      phase,
      route,
      scope,
      consumed: countAttachments(listAttachments(carried)),
      kept: countAttachments(listAttachments(kept)),
    })
  }

  /** Rebuilds the full composer (chips and prompt, including images) in `scope` after a failed send. */
  const restore = (
    snapshot: AttachmentSnapshot,
    options: { scope: AttachmentScope; cursor: number; reason: string },
  ) => {
    batch(() => {
      for (const entry of snapshot.context) store.context.add(entry, options.scope)
      store.set(snapshot.prompt, options.cursor, options.scope)
    })
    log({
      stage: "restore",
      reason: options.reason,
      scope: options.scope,
      context: snapshot.context.length,
      images: snapshot.images.length,
    })
  }

  /** Loads a queued draft for editing: replaces every chip and the prompt. */
  const replace = (
    draft: { prompt: Prompt; context: ContextEntry[] },
    options: { cursor: number; scope?: AttachmentScope },
  ) => {
    batch(() => {
      for (const item of store.context.items(options.scope).slice()) store.context.remove(item.key, options.scope)
      for (const entry of draft.context) store.context.add(entry, options.scope)
      store.set(draft.prompt, options.cursor, options.scope)
    })
    log({
      stage: "replace",
      scope: options.scope,
      context: draft.context.length,
      images: imagesOf(draft.prompt).length,
    })
  }

  return { context, add, remove, updateComment, removeComment, replaceComments, consume, restore, replace }
}

export type ComposerAttachments = ReturnType<typeof createComposerAttachments>
