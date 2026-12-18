import { describe, expect, test } from "bun:test"
import type {
  Config,
  Message,
  Part,
  PermissionRequest,
  Project,
  QuestionRequest,
  Session,
} from "@opencode-ai/sdk/v2/client"
import { createStore } from "solid-js/store"
import type { SessionStatus, State } from "./types"
import { applyDirectoryEvent, applyGlobalEvent, cleanupDroppedSessionCaches } from "./event-reducer"
import { sessionToReconcileOnStatusEvent } from "./session-status-refresh"

const rootSession = (input: { id: string; parentID?: string; archived?: number }) =>
  ({
    id: input.id,
    parentID: input.parentID,
    time: {
      created: 1,
      updated: 1,
      archived: input.archived,
    },
  }) as Session

const userMessage = (id: string, sessionID: string) =>
  ({
    id,
    sessionID,
    role: "user",
    time: { created: 1 },
    agent: "assistant",
    model: { providerID: "openai", modelID: "gpt" },
  }) as Message

const textPart = (id: string, sessionID: string, messageID: string) =>
  ({
    id,
    sessionID,
    messageID,
    type: "text",
    text: id,
  }) as Part

const permissionRequest = (id: string, sessionID: string, title = id) =>
  ({
    id,
    sessionID,
    permission: title,
    patterns: ["*"],
    metadata: {},
    always: [],
  }) as PermissionRequest

const questionRequest = (id: string, sessionID: string, title = id) =>
  ({
    id,
    sessionID,
    questions: [
      {
        question: title,
        header: title,
        options: [{ label: title, description: title }],
      },
    ],
  }) as QuestionRequest

const baseState = (input: Partial<State> = {}) =>
  ({
    status: "complete",
    agent: [],
    command: [],
    project: "",
    projectMeta: undefined,
    icon: undefined,
    provider: {} as State["provider"],
    config: {} as State["config"],
    path: { directory: "/tmp" } as State["path"],
    session: [],
    sessionTotal: 0,
    session_status: {},
    session_diff: {},
    todo: {},
    permission: {},
    question: {},
    mcp: {},
    lsp: [],
    vcs: undefined,
    limit: 10,
    message: {},
    part: {},
    ...input,
  }) as State

test("ID-only scope revocation clears history, controls and metadata without recursively removing an independent branch", () => {
  const source = rootSession({ id: "source" })
  const branch = rootSession({ id: "branch" })
  const message = userMessage("message", source.id)
  const [store, setStore] = createStore(
    baseState({
      session: [source, branch],
      sessionTotal: 2,
      message: { source: [message], branch: [userMessage("independent", branch.id)] },
      part: { message: [textPart("private", source.id, message.id)] },
      permission: { source: [permissionRequest("permit", source.id)] },
      question: { source: [questionRequest("question", source.id)] },
    }),
  )
  const event = { type: "session.revoked", properties: { sessionID: source.id } }
  applyDirectoryEvent({ event, store, setStore, directory: "/tmp", push() {}, loadLsp() {} })
  expect(store.session.map((session) => session.id)).toEqual([branch.id])
  expect(store.sessionTotal).toBe(1)
  expect(store.message.source).toBeUndefined()
  expect(store.part.message).toBeUndefined()
  expect(store.permission.source).toBeUndefined()
  expect(store.question.source).toBeUndefined()
  expect(store.message.branch?.[0].id).toBe("independent")
})

describe("applyGlobalEvent", () => {
  test("upserts project.updated in sorted position", () => {
    const project = [{ id: "a" }, { id: "c" }] as Project[]
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "project.updated", properties: { id: "b" } },
      project,
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject(next) {
        if (typeof next === "function") next(project)
      },
      setGlobalConfig() {},
    })

    expect(project.map((x) => x.id)).toEqual(["a", "b", "c"])
    expect(refreshCount).toBe(0)
  })

  test("handles global.disposed by triggering refresh", () => {
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "global.disposed" },
      project: [],
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject() {},
      setGlobalConfig() {},
    })

    expect(refreshCount).toBe(1)
  })

  test("handles server.connected by triggering refresh", () => {
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "server.connected" },
      project: [],
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject() {},
      setGlobalConfig() {},
    })

    expect(refreshCount).toBe(1)
  })

  test("handles global.config.updated by updating config without refreshing", () => {
    const nextConfig: Config = { disabled_providers: ["anthropic"] }
    let refreshCount = 0
    let config: Config = {}

    applyGlobalEvent({
      event: { type: "global.config.updated", properties: nextConfig },
      project: [],
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject() {},
      setGlobalConfig(next) {
        config = next
      },
    })

    expect(config).toEqual(nextConfig)
    expect(refreshCount).toBe(0)
  })
})

describe("applyDirectoryEvent", () => {
  test("replaces complete execution snapshots and ignores replayed status and idle events", () => {
    const [store, setStore] = createStore(baseState())
    const apply = (event: Parameters<typeof applyDirectoryEvent>[0]["event"]) => {
      const completed = sessionToReconcileOnStatusEvent(event, store.session_status)
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/execution-events", loadLsp() {} })
      return completed
    }
    const status = (status: SessionStatus) =>
      apply({ type: "session.status", properties: { sessionID: "session", status } })
    const idle = (revision: number) => apply({ type: "session.idle", properties: { sessionID: "session", revision } })

    status({
      type: "retry",
      attempt: 1,
      message: "wait",
      next: 10,
      stopping: true,
      execution: {
        revision: 100,
        activeUserMessageID: "user",
        activeAssistantMessageID: "assistant",
        queuedUserMessageIDs: ["first", "second"],
      },
    })
    const busy: SessionStatus = { type: "busy", execution: { revision: 102, queuedUserMessageIDs: ["second"] } }
    status(busy)
    expect(idle(101)).toBeUndefined()
    expect(status({ type: "idle", execution: { revision: 101, queuedUserMessageIDs: [] } })).toBeUndefined()
    expect(status({ type: "idle" })).toBeUndefined()
    expect(store.session_status.session).toEqual(busy)

    const completed: SessionStatus = { type: "idle", execution: { revision: 103, queuedUserMessageIDs: [] } }
    expect(status(completed)).toBe("session")
    expect(idle(103)).toBeUndefined()
    status({ type: "busy", execution: { revision: 102, queuedUserMessageIDs: ["second"] } })
    expect(store.session_status.session).toEqual(completed)

    status({ type: "busy", execution: { revision: 104, queuedUserMessageIDs: [] } })
    expect(idle(105)).toBe("session")
    expect(store.session_status.session).toEqual({
      type: "idle",
      execution: { revision: 105, queuedUserMessageIDs: [] },
    })
  })

  test("inserts root sessions in sorted order and updates sessionTotal", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "b" })],
        sessionTotal: 1,
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: rootSession({ id: "a" }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual(["a", "b"])
    expect(store.sessionTotal).toBe(2)

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: rootSession({ id: "c", parentID: "a" }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.sessionTotal).toBe(2)
  })

  test("cleans session caches when archived", () => {
    const message = userMessage("msg_1", "ses_1")
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "ses_1" }), rootSession({ id: "ses_2" })],
        sessionTotal: 2,
        message: { ses_1: [message] },
        part: { [message.id]: [textPart("prt_1", "ses_1", message.id)] },
        session_diff: { ses_1: [] },
        todo: { ses_1: [] },
        permission: { ses_1: [] },
        question: { ses_1: [] },
        session_status: { ses_1: { type: "busy" } },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.updated", properties: { info: rootSession({ id: "ses_1", archived: 10 }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual(["ses_2"])
    expect(store.sessionTotal).toBe(1)
    expect(store.message.ses_1).toBeUndefined()
    expect(store.part[message.id]).toBeUndefined()
    expect(store.session_diff.ses_1).toBeUndefined()
    expect(store.todo.ses_1).toBeUndefined()
    expect(store.permission.ses_1).toBeUndefined()
    expect(store.question.ses_1).toBeUndefined()
    expect(store.session_status.ses_1).toBeUndefined()

    applyDirectoryEvent({
      event: { type: "session.updated", properties: { info: rootSession({ id: "ses_1", archived: 10 }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.sessionTotal).toBe(1)
  })

  test("restores archived root sessions into total count", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "ses_2" })],
        sessionTotal: 1,
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.updated", properties: { info: rootSession({ id: "ses_1" }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual(["ses_1", "ses_2"])
    expect(store.sessionTotal).toBe(2)
  })

  test("cleans session caches when deleted and decrements only root totals", () => {
    const cases = [
      { info: rootSession({ id: "ses_1" }), expectedTotal: 1 },
      { info: rootSession({ id: "ses_2", parentID: "ses_1" }), expectedTotal: 2 },
    ]

    for (const item of cases) {
      const message = userMessage("msg_1", item.info.id)
      const [store, setStore] = createStore(
        baseState({
          session: [
            rootSession({ id: "ses_1" }),
            rootSession({ id: "ses_2", parentID: "ses_1" }),
            rootSession({ id: "ses_3" }),
          ],
          sessionTotal: 2,
          message: { [item.info.id]: [message] },
          part: { [message.id]: [textPart("prt_1", item.info.id, message.id)] },
          session_diff: { [item.info.id]: [] },
          todo: { [item.info.id]: [] },
          permission: { [item.info.id]: [] },
          question: { [item.info.id]: [] },
          session_status: { [item.info.id]: { type: "busy" } },
        }),
      )

      applyDirectoryEvent({
        event: { type: "session.deleted", properties: { info: item.info } },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })

      expect(store.session.find((x) => x.id === item.info.id)).toBeUndefined()
      expect(store.sessionTotal).toBe(item.expectedTotal)
      expect(store.message[item.info.id]).toBeUndefined()
      expect(store.part[message.id]).toBeUndefined()
      expect(store.session_diff[item.info.id]).toBeUndefined()
      expect(store.todo[item.info.id]).toBeUndefined()
      expect(store.permission[item.info.id]).toBeUndefined()
      expect(store.question[item.info.id]).toBeUndefined()
      expect(store.session_status[item.info.id]).toBeUndefined()
    }
  })

  test("keeps cached sessions on session.created regardless of store limit", () => {
    const existing = rootSession({ id: "ses_a" })
    const kept = rootSession({ id: "ses_b" })
    const message = userMessage("msg_1", existing.id)
    const [store, setStore] = createStore(
      baseState({
        limit: 1,
        session: [existing],
        message: { [existing.id]: [message] },
        part: { [message.id]: [textPart("prt_1", existing.id, message.id)] },
        session_diff: { [existing.id]: [] },
        todo: { [existing.id]: [] },
        permission: { [existing.id]: [] },
        question: { [existing.id]: [] },
        session_status: { [existing.id]: { type: "busy" } },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: kept } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual([existing.id, kept.id])
    expect(store.message[existing.id]).toEqual([message])
    expect(store.part[message.id]).toEqual([textPart("prt_1", existing.id, message.id)])
    expect(store.session_diff[existing.id]).toEqual([])
    expect(store.todo[existing.id]).toEqual([])
    expect(store.permission[existing.id]).toEqual([])
    expect(store.question[existing.id]).toEqual([])
    expect(store.session_status[existing.id]).toEqual({ type: "busy" })
  })

  test("cleanupDroppedSessionCaches clears part-only orphan state", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "ses_keep" })],
        part: { msg_1: [textPart("prt_1", "ses_drop", "msg_1")] },
        session_history: { ses_history_drop: { complete: true } },
      }),
    )

    const stale = cleanupDroppedSessionCaches(store, setStore, store.session)

    expect(store.part.msg_1).toBeUndefined()
    expect(store.session_history?.ses_history_drop).toBeUndefined()
    expect(stale).toEqual(["ses_history_drop", "ses_drop"])
  })

  test("upserts and removes messages while clearing orphaned parts", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        message: { [sessionID]: [userMessage("msg_1", sessionID), userMessage("msg_3", sessionID)] },
        part: { msg_2: [textPart("prt_1", sessionID, "msg_2")] },
      }),
    )

    applyDirectoryEvent({
      event: { type: "message.updated", properties: { info: userMessage("msg_2", sessionID) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["msg_1", "msg_2", "msg_3"])

    applyDirectoryEvent({
      event: {
        type: "message.updated",
        properties: {
          info: {
            ...userMessage("msg_2", sessionID),
            role: "assistant",
          } as Message,
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.find((x) => x.id === "msg_2")?.role).toBe("assistant")

    applyDirectoryEvent({
      event: { type: "message.removed", properties: { sessionID, messageID: "msg_2" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["msg_1", "msg_3"])
    expect(store.part.msg_2).toBeUndefined()
  })

  test("replaces message cache from message list updates", () => {
    const sessionID = "ses_1"
    const oldMessage = userMessage("msg_old", sessionID)
    const nextMessage = userMessage("msg_next", sessionID)
    const [store, setStore] = createStore(
      baseState({
        message: { [sessionID]: [oldMessage] },
        part: {
          [oldMessage.id]: [textPart("prt_old", sessionID, oldMessage.id)],
          unrelated: [textPart("prt_other", "ses_2", "unrelated")],
        },
      }),
    )

    applyDirectoryEvent({
      event: {
        type: "message.list.updated",
        properties: {
          sessionID,
          messages: [{ info: nextMessage, parts: [textPart("prt_next", sessionID, nextMessage.id)] }],
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["msg_next"])
    expect(store.part[oldMessage.id]).toBeUndefined()
    expect(store.part[nextMessage.id]?.map((x) => x.id)).toEqual(["prt_next"])
    expect(store.part.unrelated?.map((x) => x.id)).toEqual(["prt_other"])
  })

  test("upserts and prunes message parts", () => {
    const sessionID = "ses_1"
    const messageID = "msg_1"
    const [store, setStore] = createStore(
      baseState({
        part: { [messageID]: [textPart("prt_1", sessionID, messageID), textPart("prt_3", sessionID, messageID)] },
      }),
    )

    applyDirectoryEvent({
      event: { type: "message.part.updated", properties: { part: textPart("prt_2", sessionID, messageID) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.part[messageID]?.map((x) => x.id)).toEqual(["prt_1", "prt_2", "prt_3"])

    applyDirectoryEvent({
      event: {
        type: "message.part.updated",
        properties: {
          part: {
            ...textPart("prt_2", sessionID, messageID),
            text: "changed",
          } as Part,
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    const updated = store.part[messageID]?.find((x) => x.id === "prt_2")
    expect(updated?.type).toBe("text")
    if (updated?.type === "text") expect(updated.text).toBe("changed")

    applyDirectoryEvent({
      event: { type: "message.part.removed", properties: { messageID, partID: "prt_1" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "message.part.removed", properties: { messageID, partID: "prt_2" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "message.part.removed", properties: { messageID, partID: "prt_3" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.part[messageID]).toBeUndefined()
  })

  test("tracks permission and question request lifecycles", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        permission: { [sessionID]: [permissionRequest("perm_1", sessionID), permissionRequest("perm_3", sessionID)] },
        question: { [sessionID]: [questionRequest("q_1", sessionID), questionRequest("q_3", sessionID)] },
      }),
    )

    applyDirectoryEvent({
      event: { type: "permission.asked", properties: permissionRequest("perm_2", sessionID) },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.map((x) => x.id)).toEqual(["perm_1", "perm_2", "perm_3"])

    applyDirectoryEvent({
      event: { type: "permission.asked", properties: permissionRequest("perm_2", sessionID, "updated") },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.find((x) => x.id === "perm_2")?.permission).toBe("updated")

    applyDirectoryEvent({
      event: { type: "permission.replied", properties: { sessionID, requestID: "perm_2" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.map((x) => x.id)).toEqual(["perm_1", "perm_3"])

    applyDirectoryEvent({
      event: { type: "question.asked", properties: questionRequest("q_2", sessionID) },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.map((x) => x.id)).toEqual(["q_1", "q_2", "q_3"])

    applyDirectoryEvent({
      event: {
        type: "question.updated",
        properties: {
          ...questionRequest("q_2", sessionID, "updated"),
          expiresAt: 15_000,
          timeoutPause: { remaining: 5000, until: 10_000 },
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.find((x) => x.id === "q_2")?.questions[0]?.header).toBe("updated")
    expect(store.question[sessionID]?.find((x) => x.id === "q_2")?.timeoutPause?.remaining).toBe(5000)

    applyDirectoryEvent({
      event: {
        type: "question.updated",
        properties: {
          ...questionRequest("q_2", sessionID, "updated"),
          expiresAt: 20_000,
          timeoutPause: { until: 15_000, remaining: 5000 },
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.map((x) => x.id)).toEqual(["q_1", "q_2", "q_3"])
    expect(store.question[sessionID]?.find((x) => x.id === "q_2")?.timeoutPause?.remaining).toBe(5000)

    applyDirectoryEvent({
      event: { type: "question.rejected", properties: { sessionID, requestID: "q_2" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.map((x) => x.id)).toEqual(["q_1", "q_3"])

    for (const requestID of ["perm_1", "perm_3"]) {
      applyDirectoryEvent({
        event: { type: "permission.replied", properties: { sessionID, requestID } },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })
    }
    for (const requestID of ["q_1", "q_3"]) {
      applyDirectoryEvent({
        event: { type: "question.replied", properties: { sessionID, requestID, answers: [] } },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })
    }
    expect(store.permission[sessionID]).toBeUndefined()
    expect(store.question[sessionID]).toBeUndefined()
  })

  test("updates vcs branch in store and cache", () => {
    const [store, setStore] = createStore(baseState({ vcs: { branch: "main", default_branch: "main" } }))
    const [cacheStore, setCacheStore] = createStore({
      value: { branch: "main", default_branch: "main" } as State["vcs"],
    })

    applyDirectoryEvent({
      event: { type: "vcs.branch.updated", properties: { branch: "feature/test" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
      vcsCache: {
        store: cacheStore,
        setStore: setCacheStore,
        ready: () => true,
      },
    })

    expect(store.vcs).toEqual({ branch: "feature/test", default_branch: "main" })
    expect(cacheStore.value).toEqual({ branch: "feature/test", default_branch: "main" })
  })

  test("routes disposal and lsp events to side-effect handlers", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        permission: { [sessionID]: [permissionRequest("perm_1", sessionID)] },
        question: { [sessionID]: [questionRequest("q_1", sessionID)] },
      }),
    )
    const pushes: string[] = []
    let lspLoads = 0

    applyDirectoryEvent({
      event: { type: "server.instance.disposed" },
      store,
      setStore,
      push(directory) {
        pushes.push(directory)
      },
      directory: "/tmp",
      loadLsp() {
        lspLoads += 1
      },
    })

    expect(store.permission).toEqual({})
    expect(store.question).toEqual({})

    applyDirectoryEvent({
      event: { type: "lsp.updated" },
      store,
      setStore,
      push(directory) {
        pushes.push(directory)
      },
      directory: "/tmp",
      loadLsp() {
        lspLoads += 1
      },
    })

    expect(pushes).toEqual(["/tmp"])
    expect(lspLoads).toBe(1)
  })

  test("streaming assistant text: empty part -> deltas -> final snapshot", () => {
    const [store, setStore] = createStore(baseState())
    const sessionID = "ses_stream"
    const assistantID = "msg_assistant"
    const partID = "prt_text"
    const apply = (event: { type: string; properties?: unknown }) =>
      applyDirectoryEvent({
        event,
        store,
        setStore,
        push() {},
        directory: "/genericagent",
        loadLsp() {},
      })

    apply({
      type: "message.updated",
      properties: {
        info: {
          id: assistantID,
          sessionID,
          role: "assistant",
          time: { created: 1 },
          parentID: "msg_user",
          agent: "genericagent",
          model: { providerID: "genericagent", modelID: "llm_0" },
        } as unknown as Message,
      },
    })
    apply({
      type: "message.part.updated",
      properties: {
        part: { id: partID, sessionID, messageID: assistantID, type: "text", text: "" } as unknown as Part,
      },
    })
    apply({
      type: "message.part.delta",
      properties: { sessionID, messageID: assistantID, partID, field: "text", delta: "Hello " },
    })
    apply({
      type: "message.part.delta",
      properties: { sessionID, messageID: assistantID, partID, field: "text", delta: "World" },
    })
    apply({
      type: "message.part.updated",
      properties: {
        part: {
          id: partID,
          sessionID,
          messageID: assistantID,
          type: "text",
          text: "Hello World final",
        } as unknown as Part,
      },
    })

    expect(store.message[sessionID]?.length).toBe(1)
    const parts = store.part[assistantID]
    expect(parts?.length).toBe(1)
    const text = (parts?.[0] as unknown as { text?: string })?.text
    expect(text).toBe("Hello World final")
  })

  test("streaming snapshot does not replay deltas already included in fetched text", () => {
    const [store, setStore] = createStore(baseState())
    const sessionID = "ses_snapshot"
    const messageID = "msg_snapshot"
    const partID = "prt_snapshot"
    const apply = (event: { type: string; properties?: unknown }) =>
      applyDirectoryEvent({
        event,
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })
    apply({
      type: "message.part.updated",
      properties: {
        part: { id: partID, sessionID, messageID, type: "text", text: "## Title\n\nAlready received" },
      },
    })
    const delta = (offset: number, text: string) =>
      apply({
        type: "message.part.delta",
        properties: {
          sessionID,
          messageID,
          partID,
          field: "text",
          delta: text,
          offset,
        },
      })
    delta(0, "## Title\n\n")
    delta(10, "Already ")
    delta(18, "received and next")
    delta(35, " paragraph")
    expect((store.part[messageID]![0] as { text: string }).text).toBe("## Title\n\nAlready received and next paragraph")
  })

  test("cleanupDroppedSessionCaches drops unprotected sessions and keeps protected ones", () => {
    const [store, setStore] = createStore(
      baseState({
        message: { keep: [], prot: [], gone: [] },
        session_history: { prot: { complete: false }, gone: { complete: false } },
      }),
    )
    const stale = cleanupDroppedSessionCaches(
      store,
      setStore,
      [{ id: "keep" } as Session],
      undefined,
      new Set(["prot"]),
    )
    expect(stale).toEqual(["gone"])
    expect(store.message.prot).toBeDefined()
    expect(store.session_history?.prot).toBeDefined()
    expect(store.message.gone).toBeUndefined()
  })

  test("cleanupDroppedSessionCaches keeps existing behavior without protection set", () => {
    const [store, setStore] = createStore(
      baseState({
        message: { keep: [], prot: [], gone: [] },
        session_history: { prot: { complete: false }, gone: { complete: false } },
      }),
    )
    const stale = cleanupDroppedSessionCaches(store, setStore, [{ id: "keep" } as Session])
    expect(stale.sort()).toEqual(["gone", "prot"])
  })
})
