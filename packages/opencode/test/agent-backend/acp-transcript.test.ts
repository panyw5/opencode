import { describe, expect, test } from "bun:test"
import { AcpTranscript } from "../../src/agent-backend/acp-transcript"
import type { AgentEvent } from "../../src/agent-backend/backend"

describe("ACP normalized transcript", () => {
  test("a tool or new user invalidates the last assistant boundary until a new answer arrives", () => {
    const replay = new AcpTranscript({ captureUser: true })
    const answer = (messageId: string) => replay.apply({ sessionId: "fixture", update: {
      sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: "answer" },
    } })
    answer("intermediate")
    replay.apply({ sessionId: "fixture", update: { sessionUpdate: "tool_call", title: "Read", toolCallId: "read" } })
    expect(replay.nativeMessageID).toBeUndefined()
    answer("final")
    expect(replay.nativeMessageID).toBe("final")
    replay.apply({ sessionId: "fixture", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "next" } } })
    expect(replay.nativeMessageID).toBeUndefined()
  })

  test("persists full patches before clipping previews and keeps status-only updates lossless", () => {
    const live = new AcpTranscript()
    const captured = new Map<string, AgentEvent>()
    live.onTranscript = (item) => captured.set(item.id, { ...captured.get(item.id), ...item })
    live.beginTurn("initial")
    const full = "a".repeat(16000)
    live.apply({
      sessionId: "fixture",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "read",
        title: "Read",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: full } }],
      },
    })
    live.apply({
      sessionId: "fixture",
      update: { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" },
    })
    expect(captured.get("1:tool:read")).toMatchObject({ text: full, status: "completed", title: "Read" })
    expect(live.transcript[0]?.text?.length).toBe(8000)
    for (let i = 0; i < 100; i++)
      live.apply({
        sessionId: "fixture",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: String(i),
          title: "Tool",
          status: "completed",
        },
      })
    expect(live.transcript).toHaveLength(80)
    expect(captured.size).toBe(101)
  })

  test("drops adapter metadata updates from the transcript", () => {
    const live = new AcpTranscript()
    live.beginTurn("initial")
    for (const update of [
      { sessionUpdate: "usage_update", used: 10, size: 100 },
      { sessionUpdate: "session_info_update", title: "External title" },
      { sessionUpdate: "current_mode_update", currentModeId: "agent" },
    ] as const)
      live.apply({ sessionId: "fixture", update: update as never })
    live.apply({
      sessionId: "fixture",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
    })
    expect(live.transcript).toHaveLength(1)
    expect(live.transcript[0]).toMatchObject({ kind: "message", text: "hello" })
  })

  test("normalizes ACP ToolKind into standard external kinds and preserves kind across status-only updates", () => {
    const live = new AcpTranscript()
    live.beginTurn("compute")
    live.apply({
      sessionId: "fixture",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "cmd1",
        kind: "execute",
        title: "wolframscript -file step4.wls",
        status: "in_progress",
      },
    })
    live.apply({
      sessionId: "fixture",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "cmd1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "done" } }],
      },
    })
    live.apply({
      sessionId: "fixture",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "edit1",
        kind: "edit",
        title: "step4.wls",
        status: "completed",
      },
    })
    live.apply({
      sessionId: "fixture",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "fetch1",
        kind: "fetch",
        title: "https://example.com",
        status: "completed",
      },
    })

    expect(live.transcript).toMatchObject([
      { id: "1:tool:cmd1", kind: "command", title: "wolframscript -file step4.wls", status: "completed", text: "done" },
      { id: "1:tool:edit1", kind: "file_change", title: "step4.wls", status: "completed" },
      { id: "1:tool:fetch1", kind: "web_search", title: "https://example.com", status: "completed" },
    ])
  })
})
