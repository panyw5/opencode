import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Part, ToolPart } from "@opencode-ai/sdk/v2"
import {
  collectRunningExternalBackgroundShells,
  findExternalBackgroundShellEntry,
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

describe("session external background shell adapter", () => {
  test("adapts running external tools into BackgroundShellMenuEntry items", () => {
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

    const result = collectRunningExternalBackgroundShells([assistant("msg_a1")], {
      msg_a1: [completed, running, nativeTool] as Part[],
    })

    expect(result).toEqual([
      {
        id: "prt_1",
        sessionID: "ses_1",
        messageID: "msg_a1",
        callID: "external:1:tool:call_1",
        ptyID: "",
        command: 'wolframscript -file "step4.wls"',
        cwd: "/repo",
        description: 'wolframscript -file "step4.wls"',
        background: true,
        status: "running",
        startedAt: 10_000,
        endedAt: undefined,
        outputTail: "Test 5: OK\nRunning Calculation 2...",
        source: "external",
        partID: "prt_1",
      },
    ])
  })

  test("ignores stale running parts on completed assistant messages", () => {
    const result = collectRunningExternalBackgroundShells([assistant("msg_a1", 20_000)], {
      msg_a1: [externalTool()] as Part[],
    })
    expect(result).toEqual([])
  })

  test("tracks live snapshot transitions from running to completed for the shared dialog", () => {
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

    const snapshot = findExternalBackgroundShellEntry({ msg_a1: [finished] as Part[] }, "msg_a1", "prt_1", {
      cwd: "/repo",
    })
    expect(snapshot).toEqual({
      id: "prt_1",
      sessionID: "ses_1",
      messageID: "msg_a1",
      callID: "external:1:tool:call_1",
      ptyID: "",
      command: 'wolframscript -file "step4.wls"',
      cwd: "/repo",
      description: 'wolframscript -file "step4.wls"',
      background: true,
      status: "completed",
      startedAt: 10_000,
      endedAt: 90_000,
      outputTail: "Saved K20, K11, K02 to K_results.m!",
      source: "external",
      partID: "prt_1",
    })
  })
})
