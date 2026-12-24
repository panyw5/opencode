import { describe, expect, test } from "bun:test"
import { cliCommand, createCliParser, validID } from "../../src/agent-backend/cli-protocol"
import { cliAdvisors, cliModes } from "@opencode-ai/util/cli-capabilities"

const SID = "c8e0ba46-449c-4b59-8b34-645df6dc3d23"

describe("cli-vibe protocol", () => {
  test("registers vibe in cliAdvisors and exposes expected modes", () => {
    expect(cliAdvisors).toContain("vibe")
    expect(cliModes("vibe")).toEqual(["restricted", "workspace-write", "vendor-default", "full-access"])
  })

  test("validates UUID session IDs", () => {
    expect(validID("vibe", SID)).toBe(true)
    expect(validID("vibe", "not-a-uuid")).toBe(false)
    expect(validID("vibe", `${SID}-extra`)).toBe(false)
  })

  test("builds argv for restricted, workspace-write, vendor-default, and full-access modes", () => {
    expect(
      cliCommand({ advisor: "vibe", cwd: "/repo", prompt: "hello", mode: "restricted", stdin: true }),
    ).toEqual(["vibe", "--workdir", "/repo", "--output", "streaming", "--disabled-tools", "*", "--approval-policy", "ask", "-p"])

    expect(
      cliCommand({ advisor: "vibe", cwd: "/repo", prompt: "hello", mode: "workspace-write", model: "devstral-2", stdin: true }),
    ).toEqual(["vibe", "--workdir", "/repo", "--output", "streaming", "--approval-policy", "accept-edits", "--model", "devstral-2", "-p"])

    expect(
      cliCommand({ advisor: "vibe", cwd: "/repo", prompt: "hello", mode: "vendor-default", sessionID: SID, stdin: false }),
    ).toEqual(["vibe", "--workdir", "/repo", "--output", "streaming", "--resume", SID, "-p", "hello"])

    expect(
      cliCommand({ advisor: "vibe", cwd: "/repo", prompt: "hello", mode: "full-access", stdin: true }),
    ).toEqual(["vibe", "--workdir", "/repo", "--output", "streaming", "--approval-policy", "auto-approve", "-p"])
  })

  test("parses streaming NDJSON events with sessionId, reasoning, and committed assistant message", () => {
    const parser = createCliParser("vibe")
    parser.push(
      JSON.stringify({
        id: "message-1",
        sessionId: SID,
        type: "message",
        role: "user",
        content: [{ type: "text", text: "Reply OK" }],
        generationStatus: "completed",
        outcome: null,
      }),
    )
    parser.push(
      JSON.stringify({
        id: "reasoning-1",
        sessionId: SID,
        type: "reasoning",
        text: "Thinking...",
        generationStatus: "completed",
        outcome: { type: "committed" },
      }),
    )
    parser.push(
      JSON.stringify({
        id: "assistant-1",
        sessionId: SID,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "OK" }],
        generationStatus: "completed",
        outcome: { type: "committed" },
      }),
    )

    expect(parser.snapshot()).toEqual({
      sessionID: SID,
      text: "OK",
      completed: true,
    })
  })

  test("fails on conflicting session IDs or failed outcome", () => {
    const parser = createCliParser("vibe", { sessionID: SID })
    parser.push(
      JSON.stringify({
        id: "message-1",
        sessionId: "f7732f4a-3014-47cf-6603-aee858862494",
        type: "message",
        role: "user",
        content: [{ type: "text", text: "hi" }],
      }),
    )
    expect(parser.snapshot().error).toBe("Unexpected CLI session identity")

    const failed = createCliParser("vibe")
    failed.push(
      JSON.stringify({
        id: "assistant-1",
        sessionId: SID,
        type: "message",
        role: "assistant",
        content: [],
        outcome: { type: "failed", message: "API quota exceeded" },
      }),
    )
    expect(failed.snapshot().completed).toBe(false)
    expect(failed.snapshot().error).toBe("API quota exceeded")
  })
})
