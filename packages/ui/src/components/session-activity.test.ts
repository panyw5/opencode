import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Message, SessionStatus } from "@opencode-ai/sdk/v2"
import { active, sessionActivity, working } from "./session-activity"

const busy = { type: "busy" } as SessionStatus
const idle = { type: "idle" } as SessionStatus
const retry = { type: "retry", attempt: 1, message: "retry", next: 2 } as SessionStatus

const user = () =>
  ({
    id: "msg_user",
    sessionID: "ses_1",
    role: "user",
    time: { created: 1 },
    agent: "build",
    model: { providerID: "openai", modelID: "gpt-5.4" },
  }) as Message

const assistant = (time: { created: number; completed?: number }, finish?: string) =>
  ({
    id: "msg_assistant",
    sessionID: "ses_1",
    role: "assistant",
    parentID: "msg_user",
    time,
    finish,
    agent: "build",
    providerID: "openai",
    modelID: "gpt-5.4",
    model: { providerID: "openai", modelID: "gpt-5.4" },
    mode: "chat",
    parts: [],
    tools: {},
  }) as unknown as AssistantMessage

describe("active", () => {
  test("is the last message only when it is an incomplete assistant", () => {
    expect(active([assistant({ created: 1 })])).toBeDefined()
    expect(active([assistant({ created: 1 }), user()])).toBeUndefined()
    expect(active([assistant({ created: 1, completed: 2 })])).toBeUndefined()
    expect(active(undefined)).toBeUndefined()
  })
})

describe("working", () => {
  test("non-idle status is running with no message, a user message or an incomplete assistant", () => {
    expect(working(retry, [])).toBe(true)
    expect(working(busy, undefined)).toBe(true)
    expect(working(busy, [user()])).toBe(true)
    expect(working(busy, [assistant({ created: 1 })])).toBe(true)
  })

  test("non-idle status stays running in the gap between steps of one turn", () => {
    expect(working(busy, [assistant({ created: 1, completed: 2 }, "tool-calls")])).toBe(true)
    expect(working(retry, [assistant({ created: 1, completed: 2 }, "tool-calls")])).toBe(true)
  })

  test("ignores a stale non-idle status once the turn ended", () => {
    expect(working(busy, [assistant({ created: 1, completed: 2 }, "stop")])).toBe(false)
    expect(working(busy, [assistant({ created: 1, completed: 2 }, "length")])).toBe(false)
    expect(working(busy, [assistant({ created: 1, completed: 2 })])).toBe(false)
  })

  test("missing status falls back to the newest incomplete assistant and explicit idle clears it", () => {
    expect(working(undefined, [assistant({ created: 1 })])).toBe(true)
    expect(working(idle, [assistant({ created: 1 })])).toBe(false)
    expect(working(idle, [assistant({ created: 1, completed: 2 }, "tool-calls")])).toBe(false)
  })
})

describe("session activity", () => {
  const execution = {
    revision: 7,
    activeUserMessageID: "server-user",
    activeAssistantMessageID: "server-assistant",
    queuedUserMessageIDs: ["server-queued"],
  }

  test("busy and retry retain server IDs before messages arrive and after a terminal message", () => {
    for (const status of [busy, retry]) {
      for (const messages of [undefined, [user(), assistant({ created: 1, completed: 2 }, "stop")]]) {
        expect(working({ ...status, execution }, messages)).toBe(true)
        expect(sessionActivity({ ...status, execution }, messages)).toEqual({
          running: true,
          activeUserMessageID: "server-user",
          activeAssistantMessageID: "server-assistant",
          queuedUserMessageIDs: ["server-queued"],
        })
      }
    }
  })

  test("an execution without active IDs or queued messages does not infer them", () => {
    const messages = [user(), assistant({ created: 1 }), { ...user(), id: "followup" }]
    const result = sessionActivity({ ...busy, execution: { revision: 8, queuedUserMessageIDs: [] } }, messages)
    expect(result.running).toBe(true)
    expect(result.activeUserMessageID).toBeUndefined()
    expect(result.activeAssistantMessageID).toBeUndefined()
    expect(result.queuedUserMessageIDs).toEqual([])
  })

  test("explicit idle clears active IDs and queue with either protocol", () => {
    const messages = [user(), assistant({ created: 1 }), { ...user(), id: "followup" }]
    for (const status of [idle, { ...idle, execution }]) {
      expect(working(status, messages)).toBe(false)
      expect(sessionActivity(status, messages)).toEqual({ running: false, queuedUserMessageIDs: [] })
    }
  })

  test("infers legacy queue with a trailing user and supports optimistic busy without an assistant", () => {
    const queuedUser = { ...user(), id: "followup" }
    expect(sessionActivity(undefined, [user(), assistant({ created: 1 }), queuedUser])).toEqual({
      running: true,
      activeUserMessageID: "msg_user",
      activeAssistantMessageID: "msg_assistant",
      queuedUserMessageIDs: ["followup"],
    })
    expect(sessionActivity(busy, [queuedUser]).activeUserMessageID).toBe("followup")
    expect(sessionActivity(undefined, [queuedUser]).running).toBe(false)
  })
})
