import { beforeAll, describe, expect, mock, test } from "bun:test"
import type { Message, QuestionRequest } from "@opencode-ai/sdk/v2/client"
import { createQuestionDraftCache, questionKey, type QuestionDraft } from "./session-question-draft"
import { finishQuestionResponse } from "./session-question-dock-helpers"

let questionAnswered: typeof import("./session-question-dock-helpers").questionAnswered
let createQuestionSubmissionGuard: typeof import("./session-question-dock-helpers").createQuestionSubmissionGuard
let questionAttachments: typeof import("./session-question-dock-helpers").questionAttachments
let questionSessionEnded: typeof import("./session-question-dock-helpers").questionSessionEnded
let questionReply: typeof import("./session-question-dock-helpers").questionReply
let questionRequestNotFound: typeof import("./session-question-dock-helpers").questionRequestNotFound
let permissionRequestNotFound: typeof import("./session-question-dock-helpers").permissionRequestNotFound
let questionSecondsRemaining: typeof import("./session-question-dock-helpers").questionSecondsRemaining
let questionSubmitKey: typeof import("./session-question-dock-helpers").questionSubmitKey

beforeAll(async () => {
  const mod = await import("./session-question-dock-helpers")
  createQuestionSubmissionGuard = mod.createQuestionSubmissionGuard
  questionAnswered = mod.questionAnswered
  questionAttachments = mod.questionAttachments
  questionSessionEnded = mod.questionSessionEnded
  questionReply = mod.questionReply
  questionRequestNotFound = mod.questionRequestNotFound
  permissionRequestNotFound = mod.permissionRequestNotFound
  questionSecondsRemaining = mod.questionSecondsRemaining
  questionSubmitKey = mod.questionSubmitKey
})

const request = (messageID?: string) =>
  ({
    id: "que_1",
    sessionID: "ses_1",
    tool: messageID ? { messageID } : undefined,
    questions: [],
  }) as QuestionRequest

const message = (input: { id: string; role?: "assistant" | "user"; error?: boolean; created?: number }) =>
  ({
    id: input.id,
    sessionID: "ses_1",
    role: input.role ?? "assistant",
    time: { created: input.created ?? 1 },
    error: input.error ? { message: "boom" } : undefined,
  }) as Message

describe("session question dock helpers", () => {
  test("countdown uses an absolute deadline, rounds up and never becomes negative", () => {
    expect(questionSecondsRemaining(undefined, 1000)).toBeUndefined()
    expect(questionSecondsRemaining(NaN, 1000)).toBeUndefined()
    expect(questionSecondsRemaining(6000, 1000)).toBe(5)
    expect(questionSecondsRemaining(6000, 1001)).toBe(5)
    expect(questionSecondsRemaining(6000, 5001)).toBe(1)
    expect(questionSecondsRemaining(6000, 6000)).toBe(0)
    expect(questionSecondsRemaining(6000, 9000)).toBe(0)
  })

  test("uses Ctrl+Enter on Windows and Linux and Command+Enter on macOS", () => {
    const key = (modifiers: Partial<KeyboardEvent>) => ({
      key: "Enter",
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      ...modifiers,
    })

    expect(questionSubmitKey(key({ ctrlKey: true }), "windows")).toBe(true)
    expect(questionSubmitKey(key({ ctrlKey: true }), "linux")).toBe(true)
    expect(questionSubmitKey(key({ metaKey: true }), "macos")).toBe(true)
    expect(questionSubmitKey(key({ metaKey: true }), "windows")).toBe(false)
    expect(questionSubmitKey(key({ ctrlKey: true }), "macos")).toBe(false)
    expect(questionSubmitKey(key({ ctrlKey: true }), undefined)).toBe(true)
    expect(questionSubmitKey(key({ metaKey: true }), undefined)).toBe(true)
    expect(questionSubmitKey(key({ ctrlKey: true, shiftKey: true }), "windows")).toBe(false)
    expect(questionSubmitKey(key({ ctrlKey: true, altKey: true }), "windows")).toBe(false)
  })

  test("locks synchronously before mutation state updates", () => {
    const guard = createQuestionSubmissionGuard()

    expect(guard.acquire()).toBe(true)
    expect(guard.acquire()).toBe(false)

    guard.release()
    expect(guard.acquire()).toBe(true)
  })

  test("focus freezes the remaining budget until its lease expires", () => {
    const pause = { remaining: 2501, until: 10_000 }
    expect(questionSecondsRemaining(12_501, 2000, pause)).toBe(3)
    expect(questionSecondsRemaining(12_501, 9000, pause)).toBe(3)
    expect(questionSecondsRemaining(12_501, 10_000, pause)).toBe(3)
    expect(questionSecondsRemaining(12_501, 11_501, pause)).toBe(1)
    expect(questionSecondsRemaining(12_501, 12_501, pause)).toBe(0)
  })

  test("marks custom answers with images as answered even after editing closes", () => {
    expect(
      questionAnswered([], "", true, [
        {
          type: "image",
          id: "img_1",
          mime: "image/png",
          dataUrl: "data:image/png;base64,AAAA",
          filename: "proof.png",
        },
      ]),
    ).toBe(true)
  })

  test("maps stored images into preview attachments", () => {
    expect(
      questionAttachments([
        {
          type: "image",
          id: "img_1",
          mime: "image/png",
          dataUrl: "data:image/png;base64,AAAA",
          filename: "proof.png",
        },
      ]),
    ).toEqual([
      {
        type: "image",
        id: "img_1",
        mime: "image/png",
        filename: "proof.png",
        dataUrl: "data:image/png;base64,AAAA",
      },
    ])
  })

  test("merges text answers and image answers for reply payload", () => {
    expect(
      questionReply(
        [
          {
            question: "Test image paste",
            header: "Image",
            options: [{ label: "ok", description: "ok" }],
          },
        ],
        [["details"]],
        [
          [
            {
              type: "image",
              id: "img_1",
              mime: "image/png",
              dataUrl: "data:image/png;base64,BBBB",
              filename: "proof.png",
            },
          ],
        ],
      ),
    ).toEqual([
      ["details", { type: "image", mime: "image/png", url: "data:image/png;base64,BBBB", filename: "proof.png" }],
    ])
  })

  test("normalizes nested image data urls for reply payload", () => {
    expect(
      questionReply(
        [
          {
            question: "Test image paste",
            header: "Image",
            options: [{ label: "ok", description: "ok" }],
          },
        ],
        [[]],
        [
          [
            {
              type: "image",
              id: "img_1",
              mime: "image/png",
              dataUrl: "data:image/png;base64,data:image/png;base64,BBBB",
              filename: "proof.png",
            },
          ],
        ],
      ),
    ).toEqual([[{ type: "image", mime: "image/png", url: "data:image/png;base64,BBBB", filename: "proof.png" }]])
  })

  test("recognizes stale question request errors as already handled", () => {
    const error = new Error("Question request not found: que_1", {
      cause: {
        body: {
          _tag: "QuestionNotFoundError",
          requestID: "que_1",
          message: "Question request not found: que_1",
        },
        status: 404,
      },
    })

    expect(questionRequestNotFound(error, "que_1")).toBe(true)
    expect(questionRequestNotFound(error, "que_2")).toBe(false)
  })

  test("requires the error to identify this question request", () => {
    expect(questionRequestNotFound({ _tag: "QuestionNotFoundError", requestID: "que_1" }, "que_1")).toBe(true)
    expect(questionRequestNotFound(new Error("Not Found", { cause: { status: 404 } }), "que_1")).toBe(false)
    expect(questionRequestNotFound(new Error("Question request not found: que_1", {
      cause: { body: { _tag: "QuestionNotFoundError", requestID: "que_2" } },
    }), "que_1")).toBe(false)
  })

  test("recognizes stale permission request errors as already handled", () => {
    const error = new Error("Permission request not found: per_1", {
      cause: {
        body: {
          _tag: "PermissionNotFoundError",
          requestID: "per_1",
          message: "Permission request not found: per_1",
        },
        status: 404,
      },
    })

    expect(permissionRequestNotFound(error, "per_1")).toBe(true)
    expect(permissionRequestNotFound(error, "per_2")).toBe(false)
  })

  test("keeps questions pending when the source message is missing", () => {
    const history = [message({ id: "msg_1", error: true })]
    expect(questionSessionEnded(request(), history)).toBe(false)
    expect(questionSessionEnded(request("msg_missing"), history)).toBe(false)
  })

  test("keeps a pending question when later user messages arrive", () => {
    const source = message({ id: "msg_1" })
    const queued = message({ id: "msg_2", role: "user", created: 2 })
    const delivered = message({ id: "msg_3", role: "user", created: 3 })
    expect(questionSessionEnded(request(source.id), [source, queued, delivered])).toBe(false)
  })

  test("keeps a pending question when a later assistant message fails", () => {
    const source = message({ id: "msg_z" })
    const later = message({ id: "msg_a", created: 2, error: true })
    expect(questionSessionEnded(request(source.id), [later, source])).toBe(false)
  })

  test("keeps a pending question when a background notification is injected", () => {
    const source = message({ id: "msg_1" })
    const background = message({ id: "msg_inbox_synthetic", role: "user", created: 2 })
    expect(questionSessionEnded(request(source.id), [source, background])).toBe(false)
  })

  test("marks a question ready for cleanup when its own assistant message fails", () => {
    const source = message({ id: "msg_1", error: true })
    const later = message({ id: "msg_2", role: "user", created: 2 })
    expect(questionSessionEnded(request(source.id), [source, later])).toBe(true)
  })
})

describe("question draft and response lifecycle", () => {
  const key = questionKey("local", "/repo", request())
  const draft: QuestionDraft = {
    tab: 1,
    answers: [["first choice"], ["custom draft"]],
    custom: ["", "custom draft"],
    customOn: [false, true],
    editing: true,
    images: [[], [{ type: "image", id: "img_1", mime: "image/png", filename: "proof.png", dataUrl: "AAAA" }]],
  }

  test("restores choices, text, attachments and editor state after a failed submission or same-ID refresh", () => {
    const cache = createQuestionDraftCache()
    const initial = cache.open(key)
    expect(initial.submission.acquire()).toBe(true)
    initial.save(draft)

    const current = { ...request(), expiresAt: 2000, timeoutPause: { until: 1000, remaining: 2000 } }
    const reopened = cache.open(questionKey("local", "/repo", current))
    expect(reopened.draft).toEqual(draft)
    expect(reopened.submission.acquire()).toBe(false)
    initial.submission.release()
    expect(reopened.submission.acquire()).toBe(true)
    reopened.draft!.images[1][0].filename = "changed.png"
    expect(cache.open(key).draft).toEqual(draft)
  })

  test("isolates the same request ID between directories, backends and sessions", () => {
    const cache = createQuestionDraftCache()
    cache.open(key).save(draft)
    expect(cache.open(questionKey("local", "/other", request())).draft).toBeUndefined()
    expect(cache.open(questionKey("remote", "/repo", request())).draft).toBeUndefined()
    expect(cache.open(questionKey("local", "/repo", { ...request(), sessionID: "ses_2" })).draft).toBeUndefined()
    expect(cache.open(key).draft).toEqual(draft)
  })

  for (const missing of [false, true]) {
    test(missing ? "settles the explicitly missing question and refreshes" : "settles after HTTP success without SSE", () => {
      const cache = createQuestionDraftCache()
      const mounted = cache.open(key)
      mounted.save(draft)
      const finish = mock(() => {})
      const refresh = mock(async () => {})
      finishQuestionResponse({
        directory: "/repo",
        sessionID: "ses_1",
        id: "que_1",
        current: () => true,
        missing,
        discard: () => cache.finish(key),
        interactions: { finish, refresh },
      })
      mounted.save(draft)
      expect(cache.open(key).draft).toBeUndefined()
      expect(finish).toHaveBeenCalledTimes(1)
      expect(finish).toHaveBeenCalledWith("/repo", "question", "ses_1", "que_1")
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(refresh).toHaveBeenCalledWith("/repo", true)
    })
  }

  test("a late response clears only its original draft after a backend switch", () => {
    const cache = createQuestionDraftCache()
    const remoteKey = questionKey("remote", "/repo", request())
    cache.open(key).save(draft)
    cache.open(remoteKey).save(draft)
    const finish = mock(() => {})
    const refresh = mock(async () => {})
    finishQuestionResponse({
      directory: "/repo",
      sessionID: "ses_1",
      id: "que_1",
      current: () => false,
      missing: true,
      discard: () => cache.finish(key),
      interactions: { finish, refresh },
    })
    expect(finish).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(cache.open(key).draft).toBeUndefined()
    expect(cache.open(remoteKey).draft).toEqual(draft)
  })
})
