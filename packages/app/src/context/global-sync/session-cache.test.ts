import { describe, expect, test } from "bun:test"
import type {
  SnapshotFileDiff as FileDiff,
  Message,
  Part,
  PermissionRequest,
  QuestionRequest,
  SessionStatus,
  Todo,
} from "@opencode-ai/sdk/v2/client"
import {
  SESSION_CACHE_LIMIT,
  canCoolSessionCache,
  coolSessionCaches,
  dropSessionCaches,
  pickSessionCacheEvictions,
} from "./session-cache"

const msg = (id: string, sessionID: string) =>
  ({
    id,
    sessionID,
    role: "user",
    time: { created: 1 },
    agent: "assistant",
    model: { providerID: "openai", modelID: "gpt" },
  }) as Message

const part = (id: string, sessionID: string, messageID: string) =>
  ({
    id,
    sessionID,
    messageID,
    type: "text",
    text: id,
  }) as Part

describe("app session cache", () => {
  test("retains two lightweight overflow histories, then evicts the least recent unprotected session", () => {
    const seen = new Set(Array.from({ length: SESSION_CACHE_LIMIT }, (_, i) => String(i)))
    const store = {
      message: Object.fromEntries([...seen].map((id) => [id, [msg(id, id)]])),
      part: {},
      session_diff: {},
      todo: {},
    }
    const visit = (keep: string) =>
      pickSessionCacheEvictions({ seen, keep, limit: SESSION_CACHE_LIMIT, preserve: ["0"], overflowStore: () => store })
    expect(visit("8")).toEqual([])
    expect(visit("9")).toEqual([])
    expect(visit("1")).toEqual([])
    expect(visit("10")).toEqual(["2"])
    expect(seen.size).toBe(10)
  })

  test("rechecks growing parts before retaining extra histories and skips oversized tool output", () => {
    const seen = new Set(["small", "recent"])
    const store = {
      message: { small: [msg("m", "small")] },
      part: { m: [part("p", "small", "m")] },
      session_diff: {},
      todo: {},
    }
    const visit = () => pickSessionCacheEvictions({ seen, keep: "active", limit: 2, overflowStore: () => store })
    expect(visit()).toEqual([])
    store.part.m = [{ type: "tool", state: { status: "completed", output: "x".repeat(3 * 1024 * 1024) } } as Part]
    expect(visit()).toEqual(["small"])
    expect([...seen]).toEqual(["recent", "active"])
  })

  test("dropSessionCaches clears orphaned parts without message rows", () => {
    const store: {
      session_status: Record<string, SessionStatus | undefined>
      session_diff: Record<string, FileDiff[] | undefined>
      todo: Record<string, Todo[] | undefined>
      message: Record<string, Message[] | undefined>
      part: Record<string, Part[] | undefined>
      permission: Record<string, PermissionRequest[] | undefined>
      question: Record<string, QuestionRequest[] | undefined>
    } = {
      session_status: { ses_1: { type: "busy" } as SessionStatus },
      session_diff: { ses_1: [] },
      todo: { ses_1: [] as Todo[] },
      message: {},
      part: { msg_1: [part("prt_1", "ses_1", "msg_1")] },
      permission: { ses_1: [] as PermissionRequest[] },
      question: { ses_1: [] as QuestionRequest[] },
    }

    dropSessionCaches(store, ["ses_1"])

    expect(store.message.ses_1).toBeUndefined()
    expect(store.part.msg_1).toBeUndefined()
    expect(store.todo.ses_1).toBeUndefined()
    expect(store.session_diff.ses_1).toBeUndefined()
    expect(store.session_status.ses_1).toBeUndefined()
    expect(store.permission.ses_1).toBeUndefined()
    expect(store.question.ses_1).toBeUndefined()
  })

  test("dropSessionCaches clears message-backed parts", () => {
    const m = msg("msg_1", "ses_1")
    const store: {
      session_status: Record<string, SessionStatus | undefined>
      session_diff: Record<string, FileDiff[] | undefined>
      todo: Record<string, Todo[] | undefined>
      message: Record<string, Message[] | undefined>
      part: Record<string, Part[] | undefined>
      permission: Record<string, PermissionRequest[] | undefined>
      question: Record<string, QuestionRequest[] | undefined>
    } = {
      session_status: {},
      session_diff: {},
      todo: {},
      message: { ses_1: [m] },
      part: { [m.id]: [part("prt_1", "ses_1", m.id)] },
      permission: {},
      question: {},
    }

    dropSessionCaches(store, ["ses_1"])

    expect(store.message.ses_1).toBeUndefined()
    expect(store.part[m.id]).toBeUndefined()
  })

  test("coolSessionCaches drops heavy history and retains lightweight live state", () => {
    const m = msg("msg_1", "ses_1")
    const store = {
      session_status: { ses_1: { type: "idle" } as SessionStatus },
      session_diff: { ses_1: [] as FileDiff[] },
      todo: { ses_1: [] as Todo[] },
      message: { ses_1: [m] },
      part: { [m.id]: [part("prt_1", "ses_1", m.id)] },
      permission: { ses_1: [] as PermissionRequest[] },
      question: { ses_1: [] as QuestionRequest[] },
      session_history: { ses_1: { complete: true, show: 1, at: 1 } },
    }

    expect(canCoolSessionCache(store, "ses_1")).toBe(true)
    coolSessionCaches(store, ["ses_1"])

    expect(store.message.ses_1).toBeUndefined()
    expect(store.part[m.id]).toBeUndefined()
    expect(store.session_diff.ses_1).toBeUndefined()
    expect(store.todo.ses_1).toBeUndefined()
    expect(store.session_history.ses_1).toBeUndefined()
    expect(store.session_status.ses_1).toEqual({ type: "idle" })
    expect(store.permission.ses_1).toEqual([])
    expect(store.question.ses_1).toEqual([])
  })

  test("does not cool running sessions or sessions awaiting user input", () => {
    const base = {
      session_diff: {},
      todo: {},
      message: {},
      part: {},
      permission: {},
      question: {},
    }
    expect(canCoolSessionCache({ ...base, session_status: { ses_1: { type: "busy" } } }, "ses_1")).toBe(false)
    expect(
      canCoolSessionCache({ ...base, session_status: {}, permission: { ses_1: [{} as PermissionRequest] } }, "ses_1"),
    ).toBe(false)
    expect(
      canCoolSessionCache({ ...base, session_status: {}, question: { ses_1: [{} as QuestionRequest] } }, "ses_1"),
    ).toBe(false)
  })

  test("pickSessionCacheEvictions preserves requested sessions", () => {
    const seen = new Set(["ses_1", "ses_2", "ses_3"])

    const stale = pickSessionCacheEvictions({
      seen,
      keep: "ses_4",
      limit: 2,
      preserve: ["ses_1"],
    })

    expect(stale).toEqual(["ses_2", "ses_3"])
    expect([...seen]).toEqual(["ses_1", "ses_4"])
  })
})
