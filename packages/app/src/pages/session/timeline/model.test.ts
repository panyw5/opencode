import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import type { AssistantMessage, Message, Part, UserMessage } from "@opencode-ai/sdk/v2"
import {
  assistantCopySummary,
  createDisplayPartIndex,
  displayParts,
  loadOlderTimeline,
  selectUserMessages,
  selectTimelineMessages,
  selectVisibleUserMessages,
} from "./model"

const user = (id: string) => ({ id, role: "user" }) as UserMessage
const assistant = (id: string) => ({ id, role: "assistant" }) as AssistantMessage
const text = (id: string, messageID: string, value: string) => ({ id, messageID, type: "text", text: value }) as Part
const tool = (id: string, messageID: string) => ({ id, messageID, type: "tool" }) as Part
const toolPart = (input: { id: string; messageID: string; callID: string; status: "pending" | "completed" }) =>
  ({
    id: input.id,
    messageID: input.messageID,
    sessionID: "ses_parent",
    type: "tool",
    tool: "task",
    callID: input.callID,
    state:
      input.status === "completed"
        ? {
            status: "completed",
            input: {},
            output: input.id,
            title: input.id,
            metadata: {},
            time: { start: 1, end: 2 },
          }
        : { status: "pending", input: {}, raw: "" },
  }) as Part

describe("timeline model", () => {
  test("copies all assistant text across tool calls from the tail copy button", () => {
    const first = assistant("msg_assistant_1")
    const second = assistant("msg_assistant_2")
    const parts: Record<string, Part[]> = {
      [first.id]: [text("part_before", first.id, "Before tool"), tool("part_tool", first.id)],
      [second.id]: [text("part_after", second.id, "After tool")],
    }

    expect(assistantCopySummary([first, second], (messageID) => parts[messageID] ?? [])).toEqual({
      partID: "part_after",
      text: "Before tool\n\nAfter tool",
    })
  })

  test("selects users and applies the revert boundary", () => {
    const messages: Message[] = [user("msg_1"), assistant("msg_2"), user("msg_3"), user("msg_5")]
    const users = selectUserMessages(messages)

    expect(users.map((message) => message.id)).toEqual(["msg_1", "msg_3", "msg_5"])
    expect(selectVisibleUserMessages(users, "msg_5").map((message) => message.id)).toEqual(["msg_1", "msg_3"])
    expect(selectVisibleUserMessages(users)).toBe(users)
  })

  test("excludes reverted assistants so a pending send owns the active turn", () => {
    const retained = user("msg_1")
    const reverted = user("msg_3")
    const hiddenAssistant = { ...assistant("msg_4"), parentID: reverted.id, time: { created: 3 } }
    const pending = user("msg_5")
    const answer = { ...assistant("msg_2"), parentID: retained.id }
    expect(selectTimelineMessages([retained, answer, reverted, hiddenAssistant, pending], [retained, pending])).toEqual(
      [retained, answer, pending],
    )
  })

  test("collapses duplicate tool call parts while preserving surrounding parts", () => {
    const before = text("text_before", "msg_1", "before")
    const original = toolPart({ id: "prt_original", messageID: "msg_1", callID: "call_1", status: "completed" })
    const replay = toolPart({ id: "prt_replay", messageID: "msg_1", callID: "call_1", status: "completed" })
    const other = toolPart({ id: "prt_other", messageID: "msg_1", callID: "call_2", status: "completed" })

    expect(displayParts([before, original, replay, other]).map((part) => part.id)).toEqual([
      "text_before",
      "prt_original",
      "prt_other",
    ])
  })

  test("uses a terminal replay instead of an earlier pending duplicate", () => {
    const pending = toolPart({ id: "prt_pending", messageID: "msg_1", callID: "call_1", status: "pending" })
    const completed = toolPart({ id: "prt_completed", messageID: "msg_1", callID: "call_1", status: "completed" })

    expect(displayParts([pending, completed])).toEqual([completed])
  })

  test("orders user turns by created time when ids wrap", () => {
    const newer = { ...user("msg_00new"), time: { created: 200 } } as UserMessage
    const older = { ...user("msg_feold"), time: { created: 100 } } as UserMessage
    const users = selectUserMessages([newer, assistant("msg_a"), older])

    expect(users.map((message) => message.id)).toEqual(["msg_feold", "msg_00new"])
    expect(selectVisibleUserMessages(users, "msg_00new").map((message) => message.id)).toEqual(["msg_feold"])
  })

  test("loads pages until a visible user turn is added", async () => {
    let loaded = 10
    let visible = 2
    let calls = 0
    const anchors: Array<string | boolean> = []

    await loadOlderTimeline({
      sessionID: () => "ses_test",
      loaded: () => loaded,
      visible: () => visible,
      more: () => true,
      loading: () => false,
      loadMore: async () => {
        calls += 1
        loaded += 3
        if (calls === 2) visible += 1
      },
      before: () => anchors.push("before"),
      after: (done) => anchors.push("after", done),
    })

    expect(calls).toBe(2)
    expect(anchors).toEqual(["before", "after", false, "after", true])
  })

  test("stops when a page adds no raw messages", async () => {
    let calls = 0
    await loadOlderTimeline({
      sessionID: () => "ses_test",
      loaded: () => 10,
      visible: () => 2,
      more: () => true,
      loading: () => false,
      loadMore: async () => {
        calls += 1
      },
    })

    expect(calls).toBe(1)
  })

  test("does not restore an anchor after the session changes", async () => {
    let sessionID = "ses_old"
    let restore = 0

    await loadOlderTimeline({
      sessionID: () => sessionID,
      loaded: () => 10,
      visible: () => 2,
      more: () => true,
      loading: () => false,
      loadMore: async () => {
        sessionID = "ses_new"
      },
      after: () => {
        restore += 1
      },
    })

    expect(restore).toBe(0)
  })

  test("releases the anchor when loading history fails", async () => {
    let restore = 0

    await expect(
      loadOlderTimeline({
        sessionID: () => "ses_test",
        loaded: () => 10,
        visible: () => 2,
        more: () => true,
        loading: () => false,
        loadMore: async () => {
          throw new Error("history failed")
        },
        after: () => {
          restore += 1
        },
      }),
    ).rejects.toThrow("history failed")

    expect(restore).toBe(1)
  })
})

describe("createDisplayPartIndex", () => {
  test("joins adjacent answer text under the first part id", () => {
    createRoot((dispose) => {
      const index = createDisplayPartIndex(
        () => [assistant("msg_1")],
        () => [
          text("part_1", "msg_1", "讲义要求 $\\alpha,\\beta"),
          text("part_2", "msg_1", "\\ge0$。下一句"),
          tool("part_tool", "msg_1"),
          text("part_3", "msg_1", "工具之后"),
        ],
      )
      expect(index.parts("msg_1").map((part) => part.id)).toEqual(["part_1", "part_tool", "part_3"])
      expect(index.part("msg_1", "part_1")).toMatchObject({ text: "讲义要求 $\\alpha,\\beta\\ge0$。下一句" })
      expect(index.part("msg_1", "part_2")).toBeUndefined()
      dispose()
    })
  })

  test("leaves user text parts unmerged", () => {
    createRoot((dispose) => {
      const index = createDisplayPartIndex(
        () => [user("msg_u")],
        () => [text("part_a", "msg_u", "first"), text("part_b", "msg_u", "second")],
      )
      expect(index.parts("msg_u").map((part) => part.id)).toEqual(["part_a", "part_b"])
      dispose()
    })
  })
})
