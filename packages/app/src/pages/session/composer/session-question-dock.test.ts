import { beforeAll, describe, expect, test } from "bun:test"
import type { Message, QuestionRequest } from "@opencode-ai/sdk/v2/client"

let questionAnswered: typeof import("./session-question-dock-helpers").questionAnswered
let createQuestionSubmissionGuard: typeof import("./session-question-dock-helpers").createQuestionSubmissionGuard
let questionAttachments: typeof import("./session-question-dock-helpers").questionAttachments
let questionSessionEnded: typeof import("./session-question-dock-helpers").questionSessionEnded
let questionReply: typeof import("./session-question-dock-helpers").questionReply
let questionRequestNotFound: typeof import("./session-question-dock-helpers").questionRequestNotFound
let permissionRequestNotFound: typeof import("./session-question-dock-helpers").permissionRequestNotFound
let questionSecondsRemaining: typeof import("./session-question-dock-helpers").questionSecondsRemaining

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
