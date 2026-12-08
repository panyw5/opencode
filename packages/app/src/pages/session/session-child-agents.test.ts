import { describe, expect, test } from "bun:test"
import type { Message, Part, Session, SessionStatus, ToolPart } from "@opencode-ai/sdk/v2/client"
import { collectSessionChildAgentEntries } from "./session-child-agents"

const session = (input: { id: string; parentID?: string; title?: string; agent?: string; created: number }) =>
  ({
    id: input.id,
    slug: input.id,
    projectID: "proj",
    directory: "/repo",
    parentID: input.parentID,
    title: input.title ?? input.id,
    agent: input.agent,
    version: "0.0.0",
    time: { created: input.created, updated: input.created },
  }) as Session

const assistant = (input: {
  id: string
  sessionID: string
  created: number
  completed?: number | false
  finish?: string
  error?: { name: string; data?: { message?: string } }
}) => {
  const time =
    input.completed === false
      ? { created: input.created }
      : { created: input.created, completed: input.completed ?? input.created + 1 }

  return {
    id: input.id,
    sessionID: input.sessionID,
    role: "assistant",
    parentID: "msg_user",
    time,
    agent: "build",
    model: { providerID: "test", modelID: "model" },
    finish: input.finish,
    error: input.error,
  } as unknown as Message
}

const task = (input: {
  id: string
  sessionID: string
  messageID: string
  childID: string
  description: string
  agent: string
  started: number
  background?: boolean
  taskID?: string
}) =>
  ({
    id: input.id,
    sessionID: input.sessionID,
    messageID: input.messageID,
    type: "tool",
    callID: input.id,
    tool: "task",
    state: {
      status: "completed",
      input: {
        description: input.description,
        subagent_type: input.agent,
        ...(input.taskID ? { task_id: input.taskID } : {}),
      },
      output: "",
      title: input.description,
      metadata: {
        sessionId: input.childID,
        ...(input.background ? { background: true } : {}),
      },
      time: { start: input.started, end: input.started + 1 },
    },
  }) satisfies ToolPart

describe("collectSessionChildAgentEntries", () => {
  test("collects task tool child sessions in chronological order", () => {
    const messages = [
      assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 }),
      assistant({ id: "msg_2", sessionID: "ses_parent", created: 20 }),
    ]
    const parts: Record<string, Part[]> = {
      msg_1: [
        task({
          id: "prt_late",
          sessionID: "ses_parent",
          messageID: "msg_1",
          childID: "ses_late",
          description: "late task",
          agent: "scout",
          started: 200,
        }),
      ],
      msg_2: [
        task({
          id: "prt_early",
          sessionID: "ses_parent",
          messageID: "msg_2",
          childID: "ses_early",
          description: "early task",
          agent: "general",
          started: 100,
        }),
      ],
    }

    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages,
      parts,
      sessions: [
        session({ id: "ses_late", parentID: "ses_parent", title: "Late child", created: 200 }),
        session({ id: "ses_early", parentID: "ses_parent", title: "Early child", created: 100 }),
      ],
    })

    expect(entries.map((entry) => entry.sessionID)).toEqual(["ses_early", "ses_late"])
    expect(entries.map((entry) => entry.title)).toEqual(["Early child", "Late child"])
    expect(entries.map((entry) => entry.index)).toEqual([1, 2])
    expect(entries.map((entry) => entry.resume)).toEqual([false, false])
  })

  test("adds direct child sessions that are not present in loaded tool parts", () => {
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [],
      parts: {},
      sessions: [
        session({ id: "ses_child", parentID: "ses_parent", title: "Only child", agent: "general", created: 50 }),
      ],
    })

    expect(entries).toEqual([
      {
        id: "session:ses_child",
        sessionID: "ses_child",
        title: "Only child",
        agent: "general",
        created: 50,
        status: "unknown",
        index: 1,
        resume: false,
      },
    ])
  })

  test("omits the advisor prefix from external child titles while keeping the agent badge", () => {
    const externalChild = (advisor: "kiro" | "antigravity", title: string, created: number): Session => ({
      ...session({ id: `ses_${advisor}`, parentID: "ses_parent", title, agent: advisor, created }),
      external: { advisor, sourceMessageID: "msg_1", sourcePartID: "prt_1", callID: "call_1", historical: false },
    })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [],
      parts: {},
      sessions: [
        externalChild("kiro", "kiro: 只读审计", 10),
        externalChild("antigravity", "antigravity: 审查 OpenCode: 前端", 20),
        session({ id: "ses_local", parentID: "ses_parent", title: "kiro: 本地任务标题", agent: "kiro", created: 30 }),
      ],
    })

    expect(entries.map(({ title, agent }) => ({ title, agent }))).toEqual([
      { title: "只读审计", agent: "kiro" },
      { title: "审查 OpenCode: 前端", agent: "antigravity" },
      { title: "kiro: 本地任务标题", agent: "kiro" },
    ])
  })

  test("does not duplicate a direct child session already represented by a task tool", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "inspect bug",
            agent: "general",
            started: 25,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "Inspect bug", created: 25 })],
    })

    expect(entries).toHaveLength(1)
    expect(entries[0]?.id).toBe("tool:msg_1:prt_1:ses_child")
    expect(entries[0]?.status).toBe("completed")
    expect(entries[0]?.title).toBe("Inspect bug")
    expect(entries[0]?.index).toBe(1)
    expect(entries[0]?.resume).toBe(false)
  })

  test("marks resumed task calls with the same session index and resume flag", () => {
    const messages = [
      assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 }),
      assistant({ id: "msg_2", sessionID: "ses_parent", created: 20 }),
    ]
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages,
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "计算 flavored 指标",
            agent: "trellis-implement",
            started: 25,
          }),
        ],
        msg_2: [
          task({
            id: "prt_2",
            sessionID: "ses_parent",
            messageID: "msg_2",
            childID: "ses_child",
            description: "继续 flavored 计算",
            agent: "trellis-implement",
            started: 40,
            taskID: "ses_child",
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "计算 flavored 指标", created: 25 })],
    })

    // Titles stay plain; UI renders "#n" / "#n 续跑" from index + resume.
    expect(entries.map((entry) => entry.title)).toEqual(["计算 flavored 指标", "计算 flavored 指标"])
    expect(entries.map((entry) => entry.resume)).toEqual([false, true])
    expect(entries.map((entry) => entry.index)).toEqual([1, 1])
  })

  test("shows only the newest invocation of a resumed session as running", () => {
    const messages = [
      assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 }),
      assistant({ id: "msg_2", sessionID: "ses_parent", created: 20 }),
      assistant({ id: "msg_3", sessionID: "ses_parent", created: 30 }),
    ]
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages,
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "修复渠道无人值守回归",
            agent: "coder",
            started: 25,
            background: true,
          }),
        ],
        msg_2: [
          task({
            id: "prt_2",
            sessionID: "ses_parent",
            messageID: "msg_2",
            childID: "ses_child",
            description: "继续修复回归",
            agent: "coder",
            started: 40,
            taskID: "ses_child",
            background: true,
          }),
        ],
        msg_3: [
          task({
            id: "prt_3",
            sessionID: "ses_parent",
            messageID: "msg_3",
            childID: "ses_child",
            description: "再次续跑修复",
            agent: "coder",
            started: 55,
            taskID: "ses_child",
            background: true,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", created: 25 })],
      messagesBySession: {
        ses_child: [
          assistant({
            id: "msg_c1",
            sessionID: "ses_child",
            created: 26,
            completed: 30,
            error: { name: "MessageAbortedError" },
          }),
          assistant({ id: "msg_c2", sessionID: "ses_child", created: 41, completed: 50 }),
          assistant({ id: "msg_c3", sessionID: "ses_child", created: 56, completed: false }),
        ],
      },
      statuses: { ses_child: { type: "busy" } },
    })

    expect(entries.map((entry) => entry.status)).toEqual(["interrupted", "completed", "running"])
  })

  test("marks a cleanly finished superseded invocation as completed", () => {
    const messages = [
      assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 }),
      assistant({ id: "msg_2", sessionID: "ses_parent", created: 20 }),
    ]
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages,
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "first run",
            agent: "coder",
            started: 25,
          }),
        ],
        msg_2: [
          task({
            id: "prt_2",
            sessionID: "ses_parent",
            messageID: "msg_2",
            childID: "ses_child",
            description: "resumed run",
            agent: "coder",
            started: 40,
            taskID: "ses_child",
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", created: 25 })],
      messagesBySession: {
        ses_child: [
          assistant({ id: "msg_c1", sessionID: "ses_child", created: 26, completed: 30 }),
          assistant({ id: "msg_c2", sessionID: "ses_child", created: 41, completed: 50 }),
        ],
      },
    })

    expect(entries.map((entry) => entry.status)).toEqual(["completed", "completed"])
  })

  test("marks an aborted latest run as interrupted instead of failed", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "stopped run",
            agent: "coder",
            started: 25,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", created: 25 })],
      messagesBySession: {
        ses_child: [
          assistant({
            id: "msg_c1",
            sessionID: "ses_child",
            created: 30,
            completed: 35,
            error: { name: "MessageAbortedError" },
          }),
        ],
      },
    })

    expect(entries[0]?.status).toBe("interrupted")
  })

  test("uses the task description as the title when the child session is not loaded", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "inspect bug",
            agent: "Coder - Implementation Agent",
            started: 25,
          }),
        ],
      },
      sessions: [],
    })

    expect(entries[0]?.title).toBe("inspect bug")
    expect(entries[0]?.agent).toBe("Coder - Implementation Agent")
    expect(entries[0]?.status).toBe("completed")
    expect(entries[0]?.index).toBeUndefined()
    expect(entries[0]?.resume).toBe(false)
  })

  test("does not mistake background dispatch completion for child completion", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "background work",
            agent: "general",
            started: 25,
            background: true,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "Background work", created: 25 })],
    })

    expect(entries[0]?.status).toBe("unknown")
    expect(entries[0]?.background).toBe(true)
  })

  test("keeps background task children running while the child session is active", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "background work",
            agent: "general",
            started: 25,
            background: true,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "Background work", created: 25 })],
      statuses: { ses_child: { type: "busy" } },
    })

    expect(entries[0]?.status).toBe("running")
    expect(entries[0]?.background).toBe(true)
  })

  test("marks foreground task children without background flag", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "foreground work",
            agent: "general",
            started: 25,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "Foreground work", created: 25 })],
    })

    expect(entries[0]?.background).toBeUndefined()
  })

  test("uses unknown rather than inferring usage from missing task metadata", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_used",
            description: "used task",
            agent: "general",
            started: 25,
          }),
        ],
      },
      sessions: [
        session({ id: "ses_used", parentID: "ses_parent", title: "Used child", created: 25 }),
        session({ id: "ses_unused", parentID: "ses_parent", title: "Unused child", agent: "general", created: 30 }),
      ],
    })

    expect(entries).toHaveLength(2)
    expect(entries.map((entry) => [entry.sessionID, entry.status])).toEqual([
      ["ses_used", "completed"],
      ["ses_unused", "unknown"],
    ])
  })

  test("preserves known completion when historical parent calls load or unload", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const input = {
      sessionID: "ses_parent",
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "old background work",
            agent: "general",
            started: 25,
            background: true,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", created: 25 })],
      messagesBySession: {
        ses_child: [assistant({ id: "msg_child", sessionID: "ses_child", created: 30, completed: 40 })],
      },
    }

    for (const messages of [[], [message], []]) {
      const entries = collectSessionChildAgentEntries({ ...input, messages })
      expect(entries).toHaveLength(1)
      expect(entries[0]?.status).toBe("completed")
      expect(entries[0]?.index).toBe(1)
      expect(entries[0]).not.toHaveProperty("usage")
    }
  })

  test("idle alone does not prove completion for an unloaded child", () => {
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [],
      parts: {},
      sessions: [session({ id: "ses_child", parentID: "ses_parent", created: 50 })],
      statuses: { ses_child: { type: "idle" } },
    })

    expect(entries[0]?.status).toBe("unknown")
  })

  test.each(["busy", "retry"] as const)("uses live %s status without historical calls or child messages", (type) => {
    const status: SessionStatus = type === "retry" ? { type, attempt: 1, message: "retrying", next: 100 } : { type }
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [],
      parts: {},
      sessions: [session({ id: "ses_child", parentID: "ses_parent", created: 50 })],
      statuses: { ses_child: status },
    })

    expect(entries[0]?.status).toBe("running")
  })

  test("marks unreferenced direct child sessions as running while they are active", () => {
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [],
      parts: {},
      sessions: [
        session({ id: "ses_child", parentID: "ses_parent", title: "Active child", agent: "general", created: 50 }),
      ],
      messagesBySession: {
        ses_child: [assistant({ id: "msg_child", sessionID: "ses_child", created: 60, completed: false })],
      },
    })

    expect(entries).toEqual([
      {
        id: "session:ses_child",
        sessionID: "ses_child",
        title: "Active child",
        agent: "general",
        created: 50,
        status: "running",
        index: 1,
        resume: false,
      },
    ])
  })

  test("uses child session activity over completed task tool status", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "keep working",
            agent: "general",
            started: 25,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "Keep working", created: 25 })],
      messagesBySession: {
        ses_child: [assistant({ id: "msg_child", sessionID: "ses_child", created: 30, completed: false })],
      },
    })

    expect(entries[0]?.status).toBe("running")
  })

  test("uses child assistant errors over completed task tool status", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "run bad model",
            agent: "general",
            started: 25,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "Run bad model", created: 25 })],
      messagesBySession: {
        ses_child: [
          assistant({
            id: "msg_child",
            sessionID: "ses_child",
            created: 30,
            completed: 40,
            error: { name: "APIError", data: { message: "model not found: gpt-5.4" } },
          }),
        ],
      },
    })

    expect(entries[0]?.status).toBe("error")
  })

  test("preserves direct child session errors without historical task calls", () => {
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [],
      parts: {},
      sessions: [
        session({ id: "ses_child", parentID: "ses_parent", title: "Failed child", agent: "general", created: 50 }),
      ],
      messagesBySession: {
        ses_child: [
          assistant({
            id: "msg_child",
            sessionID: "ses_child",
            created: 60,
            completed: 70,
            error: { name: "APIError", data: { message: "model not found: gpt-5.4" } },
          }),
        ],
      },
    })

    expect(entries).toEqual([
      {
        id: "session:ses_child",
        sessionID: "ses_child",
        title: "Failed child",
        agent: "general",
        created: 50,
        status: "error",
        index: 1,
        resume: false,
      },
    ])
  })

  test("marks completed only when the child assistant has completed", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const entries = collectSessionChildAgentEntries({
      sessionID: "ses_parent",
      messages: [message],
      parts: {
        msg_1: [
          task({
            id: "prt_1",
            sessionID: "ses_parent",
            messageID: "msg_1",
            childID: "ses_child",
            description: "done work",
            agent: "general",
            started: 25,
          }),
        ],
      },
      sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "Done work", created: 25 })],
      messagesBySession: {
        ses_child: [assistant({ id: "msg_child", sessionID: "ses_child", created: 30, completed: 40 })],
      },
      statuses: {
        ses_child: { type: "busy" } as SessionStatus,
      },
    })

    expect(entries[0]?.status).toBe("completed")
  })

  test("keeps a busy child running between tool-call steps and completes once it stops", () => {
    const message = assistant({ id: "msg_1", sessionID: "ses_parent", created: 10 })
    const collect = (finish: string, status: SessionStatus) =>
      collectSessionChildAgentEntries({
        sessionID: "ses_parent",
        messages: [message],
        parts: {
          msg_1: [
            task({
              id: "prt_1",
              sessionID: "ses_parent",
              messageID: "msg_1",
              childID: "ses_child",
              description: "step work",
              agent: "explore",
              started: 25,
              background: true,
            }),
          ],
        },
        sessions: [session({ id: "ses_child", parentID: "ses_parent", title: "Step work", created: 25 })],
        messagesBySession: {
          ses_child: [assistant({ id: "msg_child", sessionID: "ses_child", created: 30, completed: 40, finish })],
        },
        statuses: { ses_child: status },
      })[0]?.status

    expect(collect("tool-calls", { type: "busy" })).toBe("running")
    expect(collect("tool-calls", { type: "idle" })).toBe("completed")
    expect(collect("stop", { type: "busy" })).toBe("completed")
  })
})
