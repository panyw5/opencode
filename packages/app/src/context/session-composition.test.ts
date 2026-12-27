import { afterAll, beforeAll, expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import { createSessionRegistry, type SessionAddress } from "./session-runtime"
import { createSessionQueue } from "./session-queue"
import { createSessionOutbox } from "./session-outbox"
import { createSessionTransport } from "./session-transport"
import { submissionComposer } from "../components/prompt-input/submission-composer"

const disk = new Map<string, string>()
let createPromptSession: typeof import("./prompt").createPromptSession
let createCommentSession: typeof import("./comment-session").createCommentSession

beforeAll(async () => {
  mock.module("@/context/platform", () => ({ usePlatform: () => ({
    platform: "desktop",
    storage: (name: string) => ({
      getItem: async (key: string) => disk.get(`${name}/${key}`) ?? null,
      setItem: async (key: string, value: string) => { disk.set(`${name}/${key}`, value) },
      removeItem: async (key: string) => { disk.delete(`${name}/${key}`) },
    }),
  }) }))
  mock.module("@solidjs/router", () => ({ useParams: () => ({}), useLocation: () => ({}), useNavigate: () => () => {},
    useSearchParams: () => [{}, () => {}], useIsRouting: () => false, A: () => undefined, Navigate: () => undefined,
    Route: () => undefined, Router: () => undefined }))
  createPromptSession = (await import("./prompt")).createPromptSession
  createCommentSession = (await import("./comment-session")).createCommentSession
})
afterAll(() => mock.restore())

test("submission restores text, chips and their original comments after a different draft becomes active", async () => {
  await createRoot(async (dispose) => {
    const a: SessionAddress = { server: "local", workspace: "/fixture", kind: "draft", id: "draft_a" }
    const acquire = createSessionRegistry(1, (owner, retain) => {
      const context = { platform: "darwin", kind: "local-filesystem" } as const
      const comments = createCommentSession(owner.workspace, owner.id, context)
      const composer = createPromptSession(owner.workspace, owner.id, context, comments)
      const queue = createSessionQueue(composer, retain)
      const transport = createSessionTransport()
      return { owner, composer, comments, queue, retain, outbox: createSessionOutbox(retain),
        transport: () => transport, runtime: () => undefined }
    })
    const first = acquire(a)
    const { composer, comments } = first.value
    await Promise.all([composer.ready.promise, comments.ready.promise])
    const note = comments.add({ file: "file.ts", selection: { start: 1, end: 1 }, comment: "A" })
    composer.set([{ type: "text", content: "first", start: 0, end: 5 }])
    composer.context.add({ type: "file", path: note.file, commentID: note.id, comment: note.comment })
    const scope = { dir: "fixture", id: a.id }
    const submit = submissionComposer({ ...first.value, connected: () => true, visible: () => false,
      destination: () => acquire(a) }, scope, {
      prompt: composer.current(), context: composer.context.items(), images: [],
    })
    const release = first.value.retain()
    first.release()
    const second = acquire({ ...a, id: "draft_b" })
    await second.value.composer.ready.promise
    second.value.composer.set([{ type: "text", content: "other", start: 0, end: 5 }])
    submit.consume("prompt", "sync")
    expect(comments.all()).toHaveLength(0)
    await submit.recover(scope, "attempt")
    expect(comments.all()).toEqual([note])
    expect(composer.context.items()[0]?.type).toBe("file")
    expect(composer.current()[0]).toMatchObject({ content: "first" })
    expect(second.value.composer.current()[0]).toMatchObject({ content: "other" })
    expect(second.value.comments.all()).toHaveLength(0)
    release()
    second.release()
    const reopened = acquire(a).value
    expect(reopened).not.toBe(first.value)
    await Promise.all([reopened.composer.ready.promise, reopened.comments.ready.promise])
    expect(reopened.composer.current()[0]).toMatchObject({ content: "first" })
    expect(reopened.comments.all()).toEqual([note])
    dispose()
  })
})
