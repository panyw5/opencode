import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Part, ToolPart } from "@opencode-ai/sdk/v2"
import {
  collectRunningExternalTools,
  findExternalToolSnapshot,
  formatExternalToolElapsed,
} from "./session-external-tool-activity"

function assistant(id: string, completed?: number): AssistantMessage {
  return {
    id,
    sessionID: "ses_1",
    role: "assistant",
    parentID: "msg_user",
    agent: "antigravity",
    mode: "antigravity",
    providerID: "external-antigravity",
    modelID: "gemini-4-neon",
    path: { cwd: "/repo", root: "/repo" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: completed === undefined ? { created: 1000 } : { created: 1000, completed },
  }
}

function externalTool(overrides: Partial<ToolPart> = {}): ToolPart {
  return {
    id: "prt_1",
    sessionID: "ses_1",
    messageID: "msg_a1",
    type: "tool",
    callID: "external:1:tool:call_1",
    tool: "external_tool",
    state: {
      status: "running",
      input: {},
      title: 'wolframscript -file "step4.wls"',
      metadata: {
        external: true,
        title: 'wolframscript -file "step4.wls"',
        toolKind: "execute",
        status: "running",
        output: "Test 5: OK\nRunning Calculation 2...",
      },
      time: { start: 10_000 },
    },
    ...overrides,
  }
}

describe("session external tool activity", () => {
  test("collects running external tools from active assistant messages", () => {
    const running = externalTool()
    const completed = externalTool({
      id: "prt_2",
      state: {
        status: "completed",
        input: {},
        title: "Run update_steps",
        output: "",
        metadata: { external: true, title: "Run update_steps", status: "completed" },
        time: { start: 9_000, end: 9_500 },
      },
    })
    const nativeTool = externalTool({
      id: "prt_3",
      tool: "bash",
    })

    const result = collectRunningExternalTools([assistant("msg_a1")], {
      msg_a1: [completed, running, nativeTool] as Part[],
    })

    expect(result).toEqual([
      {
        id: "prt_1",
        messageID: "msg_a1",
        callID: "external:1:tool:call_1",
        tool: "external_tool",
        title: 'wolframscript -file "step4.wls"',
        output: "Test 5: OK\nRunning Calculation 2...",
        toolKind: "execute",
        startedAt: 10_000,
        endedAt: undefined,
        status: "running",
      },
    ])
  })

  test("ignores stale running parts on completed assistant messages", () => {
    const result = collectRunningExternalTools([assistant("msg_a1", 20_000)], {
      msg_a1: [externalTool()] as Part[],
    })
    expect(result).toEqual([])
  })

  test("tracks live snapshot transitions from running to completed", () => {
    const finished = externalTool({
      state: {
        status: "completed",
        input: {},
        title: 'wolframscript -file "step4.wls"',
        output: "Saved K20, K11, K02 to K_results.m!",
        metadata: { external: true, title: 'wolframscript -file "step4.wls"', toolKind: "execute", status: "completed" },
        time: { start: 10_000, end: 90_000 },
      },
    })

    const snapshot = findExternalToolSnapshot({ msg_a1: [finished] as Part[] }, "msg_a1", "prt_1")
    expect(snapshot).toEqual({
      id: "prt_1",
      messageID: "msg_a1",
      callID: "external:1:tool:call_1",
      tool: "external_tool",
      title: 'wolframscript -file "step4.wls"',
      output: "Saved K20, K11, K02 to K_results.m!",
      toolKind: "execute",
      startedAt: 10_000,
      endedAt: 90_000,
      status: "completed",
    })
  })

  test("formats elapsed seconds and minutes", () => {
    expect(formatExternalToolElapsed(10_000, 14_350)).toBe("4.3s")
    expect(formatExternalToolElapsed(10_000, 91_000)).toBe("1m 21s")
    expect(formatExternalToolElapsed(undefined, 91_000)).toBe("")
  })
})
