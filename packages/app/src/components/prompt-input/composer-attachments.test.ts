import { describe, expect, test } from "bun:test"
import type { ContextItem, FileContextItem, ImageAttachmentPart, Prompt, SessionContextItem } from "@/context/prompt"
import {
  appendImage,
  applyPreviewImage,
  attachmentKind,
  attachmentRequestParts,
  captureAttachments,
  carriedAttachments,
  commentCount,
  createComposerAttachments,
  fileReferenceContext,
  imagesOf,
  removeImage,
  removeInlineFileReference,
  toContextItem,
  visibleContextEntries,
  type AttachmentScope,
  type AttachmentStore,
  type ContextEntry,
} from "./composer-attachments"

const selection = { startLine: 1, startChar: 0, endLine: 3, endChar: 0 }
const key = (item: ContextItem) =>
  item.type === "session"
    ? `session:${item.directory}:${item.sessionID}`
    : `file:${item.path}:${item.selection?.startLine}:${item.selection?.endLine}${item.commentID ? `:c=${item.commentID}` : ""}`
const entry = <T extends ContextItem>(item: T) => ({ ...item, key: key(item) }) as T & { key: string }

const file = entry({ type: "file", path: "src/a.ts" } satisfies FileContextItem)
const sel = entry({ type: "file", path: "src/b.ts", selection, preview: "x" } satisfies FileContextItem)
const comment = entry({
  type: "file",
  path: "src/c.ts",
  selection,
  comment: "look",
  commentID: "cm-1",
} satisfies FileContextItem)
const reference: SessionContextItem = {
  type: "session",
  sessionID: "ses_1",
  directory: "/repo",
  title: "Source",
  updatedAt: 1700000000000,
  summary: "user: hi",
}
const session = entry(reference)
const image: ImageAttachmentPart = {
  type: "image",
  id: "img-1",
  filename: "a.png",
  mime: "image/png",
  dataUrl: "data:a",
}
const text = (content: string): Prompt[number] => ({ type: "text", content, start: 0, end: content.length })

describe("preview to prompt", () => {
  const preview = { id: image.id, src: "data:image/png;base64,AAAA", filename: "a-annotated.png" }
  const other = { ...image, id: "img-2" }
  const draft = [text("keep"), image, other]

  test("replaces a draft image in place with a new identity", () => {
    const next = applyPreviewImage(draft, preview)
    expect(next).toEqual([
      draft[0],
      { ...image, id: expect.any(String), dataUrl: preview.src, filename: preview.filename },
      other,
    ])
    expect(imagesOf(next)[0].id).not.toBe(image.id)
    expect(draft[1]).toBe(image)
  })

  test("keeps unchanged attachments and appends images from history", () => {
    expect(applyPreviewImage(draft, { ...preview, src: image.dataUrl })).toBe(draft)
    const next = applyPreviewImage(draft, { ...preview, id: "history", src: "data:image/jpeg;base64,BBBB" })
    expect(next.slice(0, -1)).toEqual(draft)
    expect(next.at(-1)).toMatchObject({ type: "image", mime: "image/jpeg", dataUrl: "data:image/jpeg;base64,BBBB" })
  })
})

function fakeStore() {
  const scopeKey = (scope?: AttachmentScope) => (scope ? `${scope.dir}:${scope.id ?? ""}` : "active")
  const items = new Map<string, ContextEntry[]>()
  const prompts = new Map<string, { prompt: Prompt; cursor?: number }>()
  const list = (scope?: AttachmentScope) => {
    const id = scopeKey(scope)
    if (!items.has(id)) items.set(id, [])
    return items.get(id)!
  }
  const store: AttachmentStore = {
    current: () => prompts.get("active")?.prompt ?? [text("")],
    set: (prompt, cursor, scope) => prompts.set(scopeKey(scope), { prompt, cursor }),
    reset: (scope) => prompts.set(scopeKey(scope), { prompt: [text("")], cursor: 0 }),
    context: {
      items: (scope) => list(scope),
      add: (item, scope) => {
        const value = { ...item, key: key(item) } as ContextEntry
        if (list(scope).some((x) => x.key === value.key)) return
        list(scope).push(value)
      },
      remove: (k, scope) =>
        items.set(
          scopeKey(scope),
          list(scope).filter((x) => x.key !== k),
        ),
      removeComment: (path, commentID, scope) =>
        items.set(
          scopeKey(scope),
          list(scope).filter((x) => !(x.type === "file" && x.path === path && x.commentID === commentID)),
        ),
      updateComment: (path, commentID, next, scope) =>
        items.set(
          scopeKey(scope),
          list(scope).map((x) =>
            x.type === "file" && x.path === path && x.commentID === commentID ? { ...x, ...next } : x,
          ),
        ),
      replaceComments: (next, scope) =>
        items.set(scopeKey(scope), [
          ...list(scope).filter((x) => !(x.type === "file" && x.comment?.trim())),
          ...next.map((x) => ({ ...x, key: key(x) })),
        ]),
    },
  }
  return { store, list, prompts }
}

const scope = { dir: "/repo", id: "ses_9" }
const other = { dir: "/repo", id: "draft-2" }

describe("attachment kinds and inputs", () => {
  test("attachmentKind derives the kind from stored fields", () => {
    expect(attachmentKind(file)).toBe("file")
    expect(attachmentKind(sel)).toBe("selection")
    expect(attachmentKind(comment)).toBe("comment")
    expect(attachmentKind(session)).toBe("session")
    expect(attachmentKind({ type: "file", path: "a", comment: "  " })).toBe("file")
    expect(attachmentKind({ type: "file", path: "a", selection, comment: " " })).toBe("selection")
  })

  test("toContextItem returns the legacy object shapes", () => {
    expect(toContextItem({ kind: "file", path: "a" })).toEqual({ type: "file", path: "a" })
    expect(toContextItem({ kind: "selection", path: "a", selection, preview: "p" })).toEqual({
      type: "file",
      path: "a",
      selection,
      preview: "p",
    })
    expect(
      toContextItem({
        kind: "comment",
        path: "a",
        selection,
        comment: "c",
        commentID: "id",
        commentOrigin: "review",
        preview: "p",
      }),
    ).toEqual({
      type: "file",
      path: "a",
      selection,
      comment: "c",
      commentID: "id",
      commentOrigin: "review",
      preview: "p",
    })
    expect(toContextItem({ kind: "session", reference })).toEqual(reference)
  })

  test("add rejects invalid inputs without touching the store", () => {
    const { store, list } = fakeStore()
    const attachments = createComposerAttachments(store)
    const options = { source: "test", scope }
    expect(attachments.add({ kind: "file", path: "" }, options)).toBe(false)
    expect(attachments.add({ kind: "selection", path: "a", selection: undefined as never }, options)).toBe(false)
    expect(attachments.add({ kind: "comment", path: "a", selection, comment: "  ", commentID: "id" }, options)).toBe(
      false,
    )
    expect(attachments.add({ kind: "comment", path: "a", selection, comment: "c", commentID: "" }, options)).toBe(false)
    expect(attachments.add({ kind: "session", reference: { ...reference, sessionID: "" } }, options)).toBe(false)
    expect(attachments.add({ kind: "session", reference: { ...reference, directory: "" } }, options)).toBe(false)
    expect(list(scope)).toEqual([])
    expect(attachments.add({ kind: "file", path: "src/a.ts" }, options)).toBe(true)
    expect(attachments.add({ kind: "file", path: "src/a.ts" }, options)).toBe(true)
    expect(list(scope)).toEqual([file])
  })
})

describe("consume, restore and replace", () => {
  const snapshot = () =>
    captureAttachments({ prompt: [text("hi"), image], context: [file, sel, comment, session], images: [image] })

  test("carriedAttachments decides per route", () => {
    const snap = snapshot()
    expect(carriedAttachments(snap, "prompt")).toEqual({ context: [file, sel, comment, session], images: [image] })
    expect(carriedAttachments(snap, "command")).toEqual({ context: [], images: [image] })
    expect(carriedAttachments(snap, "shell")).toEqual({ context: [], images: [] })
  })

  test("prompt route removes every chip and resets the prompt", () => {
    const { store, list, prompts } = fakeStore()
    list(scope).push(file, sel, comment, session)
    prompts.set("/repo:ses_9", { prompt: [text("hi"), image] })
    createComposerAttachments(store).consume(snapshot(), "prompt", scope, "sync")
    expect(list(scope)).toEqual([])
    expect(prompts.get("/repo:ses_9")).toEqual({ prompt: [text("")], cursor: 0 })
  })

  test("command route keeps chips and resets the prompt, consuming images", () => {
    const { store, list, prompts } = fakeStore()
    list(scope).push(file, sel, comment)
    createComposerAttachments(store).consume(snapshot(), "command", scope, "sync")
    expect(list(scope)).toEqual([file, sel, comment])
    expect(prompts.get("/repo:ses_9")).toEqual({ prompt: [text("")], cursor: 0 })
  })

  test("shell route keeps chips and images and clears only the text", () => {
    const { store, list, prompts } = fakeStore()
    list(scope).push(file)
    const attachments = createComposerAttachments(store)
    attachments.consume(snapshot(), "shell", scope, "sync")
    expect(list(scope)).toEqual([file])
    expect(prompts.get("/repo:ses_9")).toEqual({ prompt: [text(""), image], cursor: 0 })
    attachments.consume(captureAttachments({ prompt: [text("ls")], context: [], images: [] }), "shell", scope, "sync")
    expect(prompts.get("/repo:ses_9")).toEqual({ prompt: [text("")], cursor: 0 })
  })

  test("a chip added after the capture survives consume", () => {
    const { store, list } = fakeStore()
    list(scope).push(file)
    const snap = captureAttachments({ prompt: [text("hi")], context: [file], images: [] })
    list(scope).push(sel)
    createComposerAttachments(store).consume(snap, "prompt", scope, "deferred")
    expect(list(scope)).toEqual([sel])
  })

  test("restore re-adds every chip and the prompt into the same scope without duplicates", () => {
    const { store, list, prompts } = fakeStore()
    list(scope).push(sel)
    createComposerAttachments(store).restore(snapshot(), { scope, cursor: 2, reason: "send-failed" })
    expect(list(scope)).toEqual([sel, file, comment, session])
    expect(prompts.get("/repo:ses_9")).toEqual({ prompt: [text("hi"), image], cursor: 2 })
  })

  test("restore rebuilds the full composer in a different scope", () => {
    const { store, list, prompts } = fakeStore()
    createComposerAttachments(store).restore(snapshot(), { scope: other, cursor: 2, reason: "pending-edit" })
    expect(list(other)).toEqual([file, sel, comment, session])
    expect(prompts.get("/repo:draft-2")).toEqual({ prompt: [text("hi"), image], cursor: 2 })
  })

  test("replace clears existing chips and loads the draft chips and prompt", () => {
    const { store, list, prompts } = fakeStore()
    list(undefined).push(sel, comment)
    createComposerAttachments(store).replace({ prompt: [text("queued"), image], context: [file] }, { cursor: 6 })
    expect(list(undefined)).toEqual([file])
    expect(prompts.get("active")).toEqual({ prompt: [text("queued"), image], cursor: 6 })
  })

  test("remove drops every entry of a session and a file entry by key", () => {
    const { store, list } = fakeStore()
    const duplicate = { ...session, key: "session:legacy" }
    list(scope).push(file, sel, session, duplicate)
    const attachments = createComposerAttachments(store)
    attachments.remove({ ...session, key: "projected" }, { source: "test", scope })
    expect(list(scope)).toEqual([file, sel])
    attachments.remove(file, { source: "test", scope })
    expect(list(scope)).toEqual([sel])
  })

  test("comment helpers pass through to the store", () => {
    const { store, list } = fakeStore()
    list(scope).push(file, comment)
    const attachments = createComposerAttachments(store)
    attachments.updateComment("src/c.ts", "cm-1", { comment: "edited" }, scope)
    expect(list(scope)[1]).toMatchObject({ comment: "edited" })
    attachments.removeComment("src/c.ts", "cm-1", scope)
    expect(list(scope)).toEqual([file])
    attachments.replaceComments([{ type: "file", path: "d", selection, comment: "n", commentID: "cm-2" }], scope)
    expect(list(scope).map((item) => item.key)).toEqual([file.key, "file:d:1:3:c=cm-2"])
  })
})

describe("attachmentRequestParts", () => {
  const build = (prompt: Prompt, context: ContextEntry[], images: ImageAttachmentPart[] = []) =>
    attachmentRequestParts({ prompt, context, images, sessionDirectory: "/repo", sessionID: "ses_9" })
  const inline = (path: string, range?: typeof selection): Prompt[number] => ({
    type: "file",
    path,
    selection: range,
    content: `@${path}`,
    start: 0,
    end: path.length + 1,
  })

  test("a file chip plus an inline @file for the same path yields no chip part", () => {
    expect(build([inline("src/a.ts")], [file]).context).toEqual([])
    expect(build([inline("/repo/src/a.ts")], [file]).context).toEqual([])
  })

  test("a selection chip differs from an inline @file without a range", () => {
    const parts = build([inline("src/b.ts")], [sel]).context
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ type: "file", url: "file:///repo/src/b.ts?start=1&end=3" })
  })

  test("a selection chip with the same range as the inline @file is deduplicated", () => {
    expect(build([inline("src/b.ts", selection)], [sel]).context).toEqual([])
  })

  test("a comment chip on an inline @file still sends its note and file part", () => {
    const parts = build([inline("src/c.ts", selection)], [comment]).context
    expect(parts.map((part) => part.type)).toEqual(["text", "file"])
    expect(parts[0]).toMatchObject({ synthetic: true, metadata: { opencodeComment: { comment: "look" } } })
  })

  test("two identical file chips yield one part", () => {
    const parts = build([text("hi")], [file, { ...file, key: "dup" }]).context
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ url: "file:///repo/src/a.ts", filename: "a.ts" })
  })

  test("a session chip plus the same inline capsule yields one reference part with sources", () => {
    const capsule: Prompt[number] = { type: "session", reference, content: "@Source", start: 3, end: 10 }
    const parts = build([text("hi "), capsule], [session])
    expect(parts.sessions).toHaveLength(1)
    expect(parts.sessions[0]?.metadata).toEqual({
      sessionReference: reference,
      sessionReferenceSources: [{ value: "@Source", start: 3, end: 10 }],
    })
  })

  test("images become file parts with the data URL", () => {
    expect(build([text("hi")], [], [image]).images).toEqual([
      { id: expect.any(String), type: "file", mime: "image/png", url: "data:a", filename: "a.png" },
    ])
  })

  test("an empty-path entry is skipped", () => {
    expect(build([text("hi")], [{ type: "file", path: "", key: "bad" }, file]).context).toHaveLength(1)
  })
})

describe("image and view helpers", () => {
  const inlineFile = (path: string, sel?: typeof selection): Extract<Prompt[number], { type: "file" }> => ({
    type: "file",
    path,
    selection: sel,
    content: `@${path}`,
    start: 0,
    end: path.length + 1,
  })

  test("imagesOf, appendImage and removeImage", () => {
    const prompt = appendImage([text("hi")], image)
    expect(prompt).toEqual([text("hi"), image])
    expect(imagesOf(prompt)).toEqual([image])
    expect(removeImage(prompt, "img-1")).toEqual([text("hi")])
  })

  test("visibleContextEntries and commentCount depend on the mode", () => {
    const context = [file, sel, comment, session]
    expect(visibleContextEntries([text("hi")], context, "normal")).toEqual(context)
    expect(visibleContextEntries([text("hi")], context, "shell")).toEqual([file, sel])
    expect(commentCount(context, "normal")).toBe(1)
    expect(commentCount(context, "shell")).toBe(0)
  })

  test("visibleContextEntries merges inline @file mentions into cards and deduplicates against file chips", () => {
    const prompt: Prompt = [text("check "), inlineFile("src/a.ts"), text(" and "), inlineFile("src/new.ts")]
    const items = visibleContextEntries(prompt, [file], "normal")
    expect(items).toHaveLength(2)
    expect(items[0]).toEqual(file)
    expect(items[1]).toMatchObject({ type: "file", path: "src/new.ts" })
  })

  test("fileReferenceContext deduplicates repeated inline @file mentions", () => {
    const items = fileReferenceContext([inlineFile("src/x.ts"), text(" "), inlineFile("src/x.ts")], [])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: "file", path: "src/x.ts" })
  })

  test("removeInlineFileReference removes matching inline @file pills and adjusts cursor", () => {
    const mention = inlineFile("src/a.ts")
    const other = inlineFile("src/b.ts")
    const prompt: Prompt = [
      { type: "text", content: "see ", start: 0, end: 4 },
      { ...mention, start: 4, end: 4 + mention.content.length },
      { type: "text", content: " and ", start: 4 + mention.content.length, end: 9 + mention.content.length },
      { ...other, start: 9 + mention.content.length, end: 9 + mention.content.length + other.content.length },
    ]
    const totalEnd = 9 + mention.content.length + other.content.length
    const next = removeInlineFileReference(prompt, { path: "src/a.ts" }, totalEnd)
    expect(next.prompt).toEqual([
      { type: "text", content: "see  and ", start: 0, end: 9 },
      { ...other, start: 9, end: 9 + other.content.length },
    ])
    expect(next.cursor).toBe(9 + other.content.length)
  })
})
