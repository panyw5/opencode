import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Message, SessionStatus } from "@opencode-ai/sdk/v2"
import { active, working } from "./session-activity"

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

  test("idle status falls back to an incomplete last assistant", () => {
    expect(working(undefined, [assistant({ created: 1 })])).toBe(true)
    expect(working(idle, [assistant({ created: 1 })])).toBe(true)
    expect(working(undefined, [assistant({ created: 1 }), user()])).toBe(false)
    expect(working(idle, [assistant({ created: 1, completed: 2 }, "tool-calls")])).toBe(false)
  })
})
