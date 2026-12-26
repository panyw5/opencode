import { beforeAll, describe, expect, mock, test } from "bun:test"
import type { AssistantMessage, Message, Part, SessionStatus, TextPart, ToolPart, UserMessage } from "@opencode-ai/sdk/v2"
import { createRoot, createSignal } from "solid-js"
import { isServer } from "solid-js/web"

// `./rows` transitively imports @solidjs/router and @kobalte/core (via
// @opencode-ai/ui/message-part), whose module scopes call client-only APIs that
// throw under bun:test. Follow the repo-wide pattern: mock those modules, then
// import the module under test lazily.
const KOBALTE_SUBPATHS = [
  "accordion",
  "button",
  "checkbox",
  "collapsible",
  "context-menu",
  "dialog",
  "dropdown-menu",
  "hover-card",
  "popover",
  "progress",
  "radio-group",
  "segmented-control",
  "select",
  "switch",
  "tabs",
  "text-field",
  "toast",
  "tooltip",
]
const KOBALTE_EXPORTS = [
  "Accordion",
  "Button",
  "Checkbox",
  "Collapsible",
  "ContextMenu",
  "Dialog",
  "DropdownMenu",
  "HoverCard",
  "Popover",
  "Progress",
  "RadioGroup",
  "SegmentedControl",
  "Select",
  "Switch",
  "Tabs",
  "TextField",
  "Toast",
  "Tooltip",
]
const kobalteStub = () => {
  const target: Record<string, unknown> = {}
  for (const name of KOBALTE_EXPORTS) target[name] = new Proxy({}, { get: () => () => undefined })
  target.toaster = new Proxy(() => undefined, { get: () => () => undefined })
  return new Proxy(target, {
    get: (obj, key) => Reflect.get(obj, key),
    ownKeys: () => Reflect.ownKeys(target),
  })
}

let construct: (typeof import("./rows"))["Timeline"]["constructMessageRows"]
let expandTools: (typeof import("./rows"))["Timeline"]["expandToolRows"]
let rowKey: (typeof import("./rows"))["TimelineRow"]["key"]
let Row: (typeof import("./rows"))["TimelineRow"]
let createProjection: (typeof import("./projection"))["createTimelineProjection"]

beforeAll(async () => {
  mock.module("@solidjs/router", () => ({
    A: () => undefined,
    Navigate: () => undefined,
    Route: () => undefined,
    Router: () => undefined,
    useIsRouting: () => false,
    useLocation: () => ({ pathname: "/", search: "", hash: "", state: undefined, key: "" }),
    useNavigate: () => () => undefined,
    useParams: () => ({}),
    useSearchParams: () => [{}, () => undefined],
  }))
  for (const subpath of KOBALTE_SUBPATHS) mock.module(`@kobalte/core/${subpath}`, () => kobalteStub())
  const mod = await import("./rows")
  construct = mod.Timeline.constructMessageRows
  expandTools = mod.Timeline.expandToolRows
  rowKey = mod.TimelineRow.key
  Row = mod.TimelineRow
  createProjection = (await import("./projection")).createTimelineProjection
})

// The default Bun suite resolves Solid's server build. Run this case with --conditions=browser.
test.skipIf(isServer)("projects execution changes immediately across message arrival, retry, and idle", () => {
  const current = userMessage("current")
  const next = userMessage("next")
  const active = assistantMessage("active", current.id)
  const stale = { ...assistantMessage("stale", current.id), time: { created: 2 } }
  const parts = [textPart(active.id, "active text"), textPart(stale.id, "stale text")]
  const execution = {
    revision: 1,
    activeUserMessageID: current.id,
    activeAssistantMessageID: active.id,
    queuedUserMessageIDs: [next.id],
  }
  const [status, setStatus] = createSignal<SessionStatus | undefined>({ type: "busy", execution })
  const [messages, setMessages] = createSignal<Message[]>([current, next])
  const { projection, dispose } = createRoot((dispose) => ({
    projection: createProjection({
      status,
      messages,
      userMessages: () => [current, next],
      parts: (messageID) => parts.filter((part) => part.messageID === messageID),
      showReasoningSummaries: () => true,
      showCustomHookParts: () => true,
    }),
    dispose,
  }))

  try {
    expect(projection.activeMessageID()).toBe(current.id)
    expect([...projection.queuedMessageIDs()]).toEqual([next.id])
    expect(projection.activeAssistantRowIndex()).toBeUndefined()
    expect(projection.rows().some((row) => row._tag === "Thinking" && row.userMessageID === current.id)).toBe(true)

    setMessages([current, next, active, stale])
    const row = projection.rows()[projection.activeAssistantRowIndex() ?? -1]
    expect(row).toMatchObject({ _tag: "AssistantPart", group: { ref: { messageID: active.id } } })

    setStatus({ type: "retry", attempt: 1, next: 100, message: "retry", execution })
    expect(projection.rows().some((row) => row._tag === "Retry" && row.userMessageID === current.id)).toBe(true)

    setStatus({ type: "busy", execution: { revision: 2, activeUserMessageID: next.id, queuedUserMessageIDs: [] } })
    expect(projection.activeMessageID()).toBe(next.id)
    expect(projection.activeAssistantRowIndex()).toBeUndefined()
    expect(projection.queuedMessageIDs().size).toBe(0)

    setStatus({ type: "busy" })
    expect(projection.activeMessageID()).toBe(current.id)
    setStatus({ type: "busy", execution: { revision: 3, queuedUserMessageIDs: [] } })
    expect(projection.activeMessageID()).toBeUndefined()
    expect(projection.activeAssistantRowIndex()).toBeUndefined()

    setStatus({ type: "busy" })
    expect(projection.activeMessageID()).toBe(current.id)
    setStatus({ type: "idle", execution: { ...execution, revision: 4 } })
    expect(projection.activeMessageID()).toBeUndefined()
    expect(projection.activeAssistantRowIndex()).toBeUndefined()
    expect(projection.queuedMessageIDs().size).toBe(0)
    expect(projection.rows().some((row) => row._tag === "Thinking" || row._tag === "Retry")).toBe(false)
  } finally {
    dispose()
  }
})

describe("timeline row field comparison", () => {
  const group = () => ({ type: "context" as const, key: "context:p1", refs: [{ messageID: "a1", partID: "p1" }] })
  test("compares freshly constructed groups by value without structural hashing", () => {
    const a = new Row.AssistantPart({ userMessageID: "u1", group: group(), previousAssistantPart: false })
    const b = new Row.AssistantPart({
      userMessageID: "u1",
      group: group(),
      previousAssistantPart: false,
      topSpacing: undefined,
    })
    expect(Row.equals(a, b)).toBe(true)
    expect(
      Row.equals(a, new Row.AssistantPart({ ...b, group: { ...group(), refs: [{ messageID: "a1", partID: "p2" }] } })),
    ).toBe(false)
    expect(Row.equals(a, new Row.AssistantPart({ ...b, topSpacing: true }))).toBe(false)
    expect(Row.equals(a, new Row.AssistantPart({ ...b, userMessageID: "u2" }))).toBe(false)
  })

  test("detects tool-group ordering, lifecycle and nested-reference changes", () => {
    const a = new Row.ToolGroup({ userMessageID: "u1", groups: [group()], previousAssistantPart: false })
    const b = new Row.ToolGroup({ ...a, groups: [group()] })
    expect(Row.equals(a, b)).toBe(true)
    expect(Row.equals(a, new Row.ToolGroup({ ...b, continuing: true }))).toBe(false)
    expect(Row.equals(a, new Row.ToolGroup({ ...b, end: 1 }))).toBe(false)
    expect(Row.equals(a, new Row.ToolGroup({ ...b, groups: [] }))).toBe(false)
    expect(Row.equals(a, new Row.ToolGroup({ ...b, groups: [{ ...group(), key: "context:p2" }] }))).toBe(false)
  })

  test("compares diff list entries by identity and detects replaced entries", () => {
    const diff = { file: "a.ts", additions: 1, deletions: 0, before: "", after: "x", status: "added" as const }
    const a = new Row.DiffSummary({ userMessageID: "u1", diffs: [diff] })
    expect(Row.equals(a, new Row.DiffSummary({ ...a, diffs: [diff] }))).toBe(true)
    expect(Row.equals(a, new Row.DiffSummary({ ...a, diffs: [{ ...diff, additions: 2 }] }))).toBe(false)
  })

  test("compares every simple row variant and its display fields", () => {
    const rows = [
      new Row.TurnGap({ userMessageID: "u1" }),
      new Row.CommentStrip({ userMessageID: "u1" }),
      new Row.Retry({ userMessageID: "u1" }),
      new Row.UserMessage({ userMessageID: "u1", anchor: true }),
      new Row.TurnDivider({ userMessageID: "u1", label: "interrupted" }),
      new Row.Thinking({ userMessageID: "u1", phase: "thinking", reasoningHeading: "Plan" }),
      new Row.Error({ userMessageID: "u1", text: "error" }),
    ]
    for (const row of rows) {
      expect(Row.equals(row, row)).toBe(true)
      expect(Row.equals(row, { ...row })).toBe(true)
      expect(Row.equals(row, { ...row, userMessageID: "u2" })).toBe(false)
    }
    expect(Row.equals(rows[0], rows[1])).toBe(false)
    expect(Row.equals(rows[3], new Row.UserMessage({ userMessageID: "u1", anchor: false }))).toBe(false)
    expect(Row.equals(rows[4], new Row.TurnDivider({ userMessageID: "u1", label: "compaction" }))).toBe(false)
    expect(Row.equals(rows[5], new Row.Thinking({ userMessageID: "u1", phase: "sending" }))).toBe(false)
    expect(Row.equals(rows[6], new Row.Error({ userMessageID: "u1", text: "other" }))).toBe(false)
  })
})

// Guards against a process-wide narrow mock of @opencode-ai/ui/context (for
// example from a sibling test file sharing this bun process): rows.ts
// transitively relies on the real exports, so they must stay functions.
test("keeps the real @opencode-ai/ui/context exports intact", async () => {
  const context = await import("@opencode-ai/ui/context")
  expect(typeof context.useData).toBe("function")
  expect(typeof context.DataProvider).toBe("function")
  expect(typeof context.createSimpleContext).toBe("function")
})

const userMessage = (id: string): UserMessage => ({
  id,
  sessionID: "ses_test",
  role: "user",
  time: { created: 0 },
  agent: "build",
  model: { providerID: "test", modelID: "test" },
})

const assistantMessage = (id: string, parentID: string): AssistantMessage => ({
  id,
  sessionID: "ses_test",
  parentID,
  role: "assistant",
  time: { created: 0, completed: 1 },
  agent: "build",
  modelID: "test",
  providerID: "test",
  mode: "build",
  path: { cwd: "/", root: "/" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
})

const textPart = (messageID: string, text: string, synthetic = false): Part =>
  ({
    id: `prt_${messageID}_${text.length}`,
    sessionID: "ses_test",
    messageID,
    type: "text",
    text,
    ...(synthetic ? { synthetic: true } : {}),
  }) as TextPart

const toolPart = (messageID: string, id: string, tool: string): ToolPart =>
  ({
    id,
    sessionID: "ses_test",
    messageID,
    type: "tool",
    callID: `call_${id}`,
    tool,
    state: {
      status: "completed",
      input: {},
      output: "ok",
      metadata: {},
      time: { start: 1, end: 2 },
    },
  }) as ToolPart

const gptProPart = (
  messageID: string,
  id: string,
  action: string,
  cid = "gpt_1",
  status: "completed" | "error" = "completed",
): ToolPart =>
  ({
    id,
    sessionID: "ses_test",
    messageID,
    type: "tool",
    callID: `call_${id}`,
    tool: "gpt_pro_consult",
    state:
      status === "error"
        ? {
            status,
            input: { action, consultation_id: cid },
            error: "failed",
            metadata: { consultation_id: cid },
            time: { start: 1, end: 2 },
          }
        : {
            status,
            input: { action, consultation_id: cid },
            output: "ok",
            title: "gpt_pro_consult",
            metadata: { consultation_id: cid },
            time: { start: 1, end: 2 },
          },
  }) as ToolPart

const presentFilePart = (messageID: string, id = "tool-present"): ToolPart =>
  ({
    ...toolPart(messageID, id, "present_file"),
    state: {
      status: "completed",
      input: {},
      output: "presented",
      title: "present_file",
      metadata: {
        presentation: { artifactID: "artifact-1", mime: "image/png", width: 640, height: 480, filename: "out.png" },
      },
      time: { start: 1, end: 2 },
    },
  }) as ToolPart

const partsByID = (parts: Part[]) => (messageID: string) => parts.filter((part) => part.messageID === messageID)

describe("constructMessageRows", () => {
  test("keeps the row for a normal user message", () => {
    const message = userMessage("user-1")
    const rows = construct(message, partsByID([textPart("user-1", "hello")]), [], 0, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["UserMessage"])
  })

  test("includes sending on the user row before assistant content arrives", () => {
    const message = userMessage("user-sending")
    const rows = construct(
      message,
      partsByID([textPart(message.id, "hello")]),
      [],
      0,
      true,
      true,
      "busy",
      true,
    )

    expect(rows.map((row) => row._tag)).toEqual(["UserMessage"])
    expect(rows[0]).toMatchObject({ status: "sending" })
  })
  test("first-message status follows the client phase, then the server's busy status", () => {
    const message = userMessage("user-first")
    const parts = partsByID([textPart(message.id, "hello")])
    const status = (state: "idle" | "busy", active: boolean, progress?: Parameters<typeof construct>[8]) =>
      (construct(message, parts, [], 0, true, true, state, active, progress)[0] as { status?: string }).status
    // Session still being created: no server status yet.
    expect(status("idle", false, { pending: "creating" })).toBe("creating")
    expect(status("idle", false, { pending: "creating-worktree" })).toBe("creating-worktree")
    // Bound and sent, optimistic busy without an execution owner.
    expect(status("busy", true, { pending: "sending" })).toBe("sending")
    expect(status("busy", true, {})).toBe("sending")
    // The server names this message: it owns the phase from here on.
    expect(status("busy", true, { pending: "sending", activeUserMessageID: message.id, starting: true })).toBe("starting")
    expect(status("busy", true, { activeUserMessageID: message.id })).toBe("waiting")
    // Another message is active, or the turn ended.
    expect(status("busy", false, { activeUserMessageID: "other" })).toBeUndefined()
    expect(status("idle", false, {})).toBeUndefined()
  })
  test("status clears once assistant content arrives", () => {
    const message = userMessage("user-reply")
    const assistant = assistantMessage("assistant-reply", message.id)
    const rows = construct(
      message,
      partsByID([textPart(message.id, "hello"), textPart(assistant.id, "reply")]),
      [assistant],
      0,
      true,
      true,
      "busy",
      true,
      { activeUserMessageID: message.id },
    )
    expect((rows[0] as { status?: string }).status).toBeUndefined()
  })

  test("switches user status to waiting once an assistant message exists even without execution owner", () => {
    const message = userMessage("user-assistant-created")
    const assistant = assistantMessage("assistant-created", message.id)
    const rows = construct(
      message,
      partsByID([textPart(message.id, "hello")]),
      [assistant],
      0,
      true,
      true,
      "busy",
      true,
    )
    expect(rows[0]).toMatchObject({ _tag: "UserMessage", status: "waiting" })
  })

  test("collapses consecutive tool groups into one timeline row", () => {
    const user = userMessage("user-tools")
    const assistant = assistantMessage("assistant-tools", user.id)
    const parts = [
      textPart(user.id, "work"),
      toolPart(assistant.id, "tool-read", "read"),
      toolPart(assistant.id, "tool-bash", "bash"),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["UserMessage", "ToolGroup"])
    const group = rows.find((row) => row._tag === "ToolGroup")
    expect(group?.groups.flatMap((item) => (item.type === "part" ? [item.ref] : item.refs))).toHaveLength(2)
  })

  test("starts a new tool group after assistant text", () => {
    const user = userMessage("user-split-tools")
    const assistant = assistantMessage("assistant-split-tools", user.id)
    const parts = [
      textPart(user.id, "work"),
      toolPart(assistant.id, "tool-before", "bash"),
      textPart(assistant.id, "progress"),
      toolPart(assistant.id, "tool-after", "bash"),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["UserMessage", "ToolGroup", "AssistantPart", "ToolGroup"])
  })

  test("keeps the trailing activity alive between completed tool calls", () => {
    const user = userMessage("user-tool-gap")
    const assistant = assistantMessage("assistant-tool-gap", user.id)
    const parts = [textPart(user.id, "work"), toolPart(assistant.id, "first", "read")]
    const build = (status: "busy" | "retry" | "idle", active = true) =>
      construct(user, partsByID(parts), [assistant], 0, true, true, status, active).filter(
        (row) => row._tag === "ToolGroup",
      )

    expect(build("busy")[0].continuing).toBe(true)
    expect(build("retry")[0].continuing).toBe(true)
    parts.push(toolPart(assistant.id, "second", "bash"))
    expect(build("busy")[0].continuing).toBe(true)
    expect(build("idle")[0].continuing).toBe(false)
    expect(build("busy", false)[0].continuing).toBe(false)
    parts.push(textPart(assistant.id, "done"))
    expect(build("busy")[0].continuing).toBe(false)
    parts.push(toolPart(assistant.id, "third", "bash"))
    expect(build("busy").map((row) => row.continuing)).toEqual([false, true])
    console.info("[tool-group-test] gap=continuing retry=continuing idle=stopped text=closed history=stopped")
  })

  test("closes the trailing tool group once the model starts responding or finishes", () => {
    const user = userMessage("user-tool-close")
    const step1 = {
      ...assistantMessage("assistant-tool-close-1", user.id),
      finish: "tool-calls",
      time: { created: 100, completed: 200 },
    }
    const step2 = assistantMessage("assistant-tool-close-2", user.id)
    const baseParts: Part[] = [textPart(user.id, "work"), toolPart(step1.id, "t1", "bash")]

    // Normal gap between tool-calls and next step stays continuing.
    const gapRows = construct(user, partsByID(baseParts), [step1, step2], 0, false, true, "busy", true)
    expect(gapRows.find((row) => row._tag === "ToolGroup")?.continuing).toBe(true)

    // Hidden reasoning after tool closes the trailing tool group even when showReasoning is false.
    const withHiddenReasoning: Part[] = [
      ...baseParts,
      {
        id: "r1",
        sessionID: "session",
        messageID: step2.id,
        type: "reasoning",
        text: "Thinking about the result",
        time: { start: 210 },
      } as Part,
    ]
    const reasoningRows = construct(user, partsByID(withHiddenReasoning), [step1, step2], 0, false, true, "busy", true)
    expect(reasoningRows.find((row) => row._tag === "ToolGroup")?.continuing).toBe(false)

    // Empty streaming text part after tool closes the trailing tool group.
    const withEmptyText: Part[] = [...baseParts, textPart(step2.id, "")]
    const emptyTextRows = construct(user, partsByID(withEmptyText), [step1, step2], 0, true, true, "busy", true)
    expect(emptyTextRows.find((row) => row._tag === "ToolGroup")?.continuing).toBe(false)

    // Pending question tool after tool closes the trailing tool group.
    const withPendingQuestion: Part[] = [
      ...baseParts,
      {
        id: "q1",
        sessionID: "session",
        messageID: step2.id,
        type: "tool",
        callID: "call-q1",
        tool: "question",
        state: { status: "pending", input: {}, raw: "" },
      } as ToolPart,
    ]
    const questionRows = construct(user, partsByID(withPendingQuestion), [step1, step2], 0, true, true, "busy", true)
    expect(questionRows.find((row) => row._tag === "ToolGroup")?.continuing).toBe(false)

    // Completed assistant message with finish !== "tool-calls" closes continuing even before status flips to idle.
    const doneAssistant = {
      ...step1,
      finish: "stop",
      time: { created: 100, completed: 250 },
    }
    const doneRows = construct(user, partsByID(baseParts), [doneAssistant], 0, true, true, "busy", true)
    expect(doneRows.find((row) => row._tag === "ToolGroup")?.continuing).toBe(false)
  })

  test("does not keep interrupted or failed trailing activity alive", () => {
    const user = userMessage("user-tool-error")
    const assistant = assistantMessage("assistant-tool-error", user.id)
    const parts = [textPart(user.id, "work"), toolPart(assistant.id, "first", "read")]
    for (const error of [
      { name: "MessageAbortedError", data: { message: "aborted" } },
      { name: "UnknownError", data: { message: "failed" } },
    ] as const) {
      const rows = construct(user, partsByID(parts), [{ ...assistant, error }], 0, true, true, "busy", true)
      expect(rows.find((row) => row._tag === "ToolGroup")?.continuing).toBe(false)
    }
  })

  test("settles at the next content boundary or turn completion, not the last tool end", () => {
    const user = userMessage("user-tool-end")
    const assistant = assistantMessage("assistant-tool-end", user.id)
    assistant.time.completed = 10_000
    const next = { ...textPart(assistant.id, "done"), time: { start: 8_000, end: 9_000 } } as TextPart
    const parts = [textPart(user.id, "work"), toolPart(assistant.id, "first", "read")]
    const build = (status: "busy" | "idle") =>
      construct(user, partsByID(parts), [assistant], 0, true, true, status, true).find(
        (row) => row._tag === "ToolGroup",
      )!
    expect(build("busy").end).toBeUndefined()
    expect(build("idle").end).toBe(10_000)
    parts.push(next)
    expect(build("busy").end).toBe(8_000)
    expect(build("idle").end).toBe(8_000)
  })

  test("allows a resumed group to continue without restarting the interrupted group", () => {
    const user = userMessage("user-tool-resume")
    const aborted = {
      ...assistantMessage("assistant-aborted", user.id),
      error: { name: "MessageAbortedError", data: { message: "aborted" } },
    } as AssistantMessage
    const resumed = assistantMessage("assistant-resumed", user.id)
    const parts = [
      textPart(user.id, "work"),
      toolPart(aborted.id, "first", "read"),
      toolPart(resumed.id, "second", "read"),
    ]
    const rows = construct(user, partsByID(parts), [aborted, resumed], 0, true, true, "busy", true)
    expect(rows.filter((row) => row._tag === "ToolGroup").map((row) => row.continuing)).toEqual([false, true])
  })

  test("keeps present_file as an independent assistant row", () => {
    const user = userMessage("user-present-file")
    const assistant = assistantMessage("assistant-present-file", user.id)
    const parts = [
      textPart(user.id, "work"),
      toolPart(assistant.id, "tool-before", "read"),
      presentFilePart(assistant.id),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["UserMessage", "ToolGroup", "AssistantPart"])
    const row = rows.at(-1)
    expect(row?._tag === "AssistantPart" && row.group.type === "part" && row.group.ref.partID).toBe("tool-present")
  })

  test("keeps gpt-pro controls visible outside collapsed tool groups", () => {
    const user = userMessage("user-gpt-pro")
    const assistant = assistantMessage("assistant-gpt-pro", user.id)
    const parts = [textPart(user.id, "consult"), toolPart(assistant.id, "tool-gpt", "gpt_pro_consult")]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["UserMessage", "AssistantPart"])
  })

  test("merges a status poll into the consult card for the same consultation", () => {
    const user = userMessage("user-gpt-status")
    const assistant = assistantMessage("assistant-gpt-status", user.id)
    const parts = [
      textPart(user.id, "consult"),
      gptProPart(assistant.id, "gpt-consult", "consult"),
      gptProPart(assistant.id, "gpt-status", "status"),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["UserMessage", "AssistantPart"])
    const row = rows.at(-1)
    expect(row?._tag === "AssistantPart" && row.group.type === "part" && row.group.ref.partID).toBe("gpt-consult")
  })

  test("keeps the first status card when the turn has no consult card", () => {
    const user = userMessage("user-gpt-orphan")
    const assistant = assistantMessage("assistant-gpt-orphan", user.id)
    const parts = [
      textPart(user.id, "wait"),
      gptProPart(assistant.id, "gpt-status-1", "status"),
      gptProPart(assistant.id, "gpt-status-2", "status"),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    const cards = rows.filter((row) => row._tag === "AssistantPart")
    expect(cards).toHaveLength(1)
    expect(cards[0].group.type === "part" && cards[0].group.ref.partID).toBe("gpt-status-1")
  })

  test("keeps an errored status call visible next to the consult card", () => {
    const user = userMessage("user-gpt-error")
    const assistant = assistantMessage("assistant-gpt-error", user.id)
    const parts = [
      textPart(user.id, "consult"),
      gptProPart(assistant.id, "gpt-consult", "consult"),
      gptProPart(assistant.id, "gpt-status", "status", "gpt_1", "error"),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    const cards = rows.filter((row) => row._tag === "AssistantPart")
    expect(cards).toHaveLength(2)
  })

  test("does not merge status polls for a different consultation", () => {
    const user = userMessage("user-gpt-two")
    const assistant = assistantMessage("assistant-gpt-two", user.id)
    const parts = [
      textPart(user.id, "consult"),
      gptProPart(assistant.id, "gpt-consult", "consult", "gpt_1"),
      gptProPart(assistant.id, "gpt-status", "status", "gpt_2"),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    expect(rows.filter((row) => row._tag === "AssistantPart")).toHaveLength(2)
  })

  test("keeps present_diagram out of the collapsed tool group", () => {
    const user = userMessage("user-present-diagram")
    const assistant = assistantMessage("assistant-present-diagram", user.id)
    const parts = [
      textPart(user.id, "work"),
      toolPart(assistant.id, "tool-before", "read"),
      toolPart(assistant.id, "tool-diagram", "present_diagram"),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["UserMessage", "ToolGroup", "AssistantPart"])
    const row = rows.at(-1)
    expect(row?._tag === "AssistantPart" && row.group.type === "part" && row.group.ref.partID).toBe("tool-diagram")
  })

  test("keeps present_task out of the collapsed tool group", () => {
    const user = userMessage("user-present-task")
    const assistant = assistantMessage("assistant-present-task", user.id)
    const parts = [
      textPart(user.id, "work"),
      toolPart(assistant.id, "tool-before", "read"),
      toolPart(assistant.id, "tool-task", "present_task"),
    ]
    const rows = construct(user, partsByID(parts), [assistant], 0, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["UserMessage", "ToolGroup", "AssistantPart"])
    const row = rows.at(-1)
    expect(row?._tag === "AssistantPart" && row.group.type === "part" && row.group.ref.partID).toBe("tool-task")
  })

  test("expands large context groups into individually virtualizable stable rows", () => {
    const user = userMessage("user-large-tools")
    const assistant = assistantMessage("assistant-large-tools", user.id)
    const tools = Array.from({ length: 200 }, (_, i) => toolPart(assistant.id, `tool-${i}`, i < 199 ? "read" : "bash"))
    const rows = construct(
      user,
      partsByID([textPart(user.id, "work"), ...tools]),
      [assistant],
      0,
      true,
      true,
      "idle",
      false,
    )
    const header = rows.find((row) => row._tag === "ToolGroup")!
    const expanded = expandTools(rows, (key) => key === rowKey(header))
    expect(expanded).toHaveLength(rows.length + tools.length)
    expect(expanded[1]).toBe(header)
    const details = expanded.filter((row) => row._tag === "AssistantPart")
    expect(details.map((row) => row.group.type === "part" && row.group.ref.partID)).toEqual(
      tools.map((part) => part.id),
    )
    expect(new Set(expanded.map(rowKey)).size).toBe(expanded.length)
    expect(expandTools(rows, () => false)).toEqual(rows)
    expect(expandTools(rows, () => true).map(rowKey)).toEqual(expanded.map(rowKey))
    console.info(`[tool-group-test] tools=${tools.length} virtualRows=${details.length} stableKeys=true`)
  })

  test("only expands the selected group and preserves detail keys when live tools arrive", () => {
    const user = userMessage("user-growing-tools")
    const assistant = assistantMessage("assistant-growing-tools", user.id)
    const parts = [
      textPart(user.id, "work"),
      toolPart(assistant.id, "before", "bash"),
      textPart(assistant.id, "progress"),
    ]
    const build = (count: number) =>
      construct(
        user,
        partsByID([...parts, ...Array.from({ length: count }, (_, i) => toolPart(assistant.id, `after-${i}`, "read"))]),
        [assistant],
        0,
        true,
        true,
        "busy",
        true,
      )
    const rows = build(2)
    const key = rowKey(rows.findLast((row) => row._tag === "ToolGroup")!)
    const expanded = expandTools(rows, (value) => value === key)
    const grown = expandTools(build(3), (value) => value === key)
    expect(expanded.filter((row) => row._tag === "AssistantPart")).toHaveLength(3)
    expect(grown.map(rowKey)).toEqual(expect.arrayContaining(expanded.map(rowKey)))
    expect(grown).toHaveLength(expanded.length + 1)
  })

  test("keeps the row for a synthetic math-worker event panel", () => {
    const message = userMessage("evt-1")
    const event: Part = {
      id: "prt_evt-1",
      sessionID: "ses_test",
      messageID: "evt-1",
      type: "text",
      text: '<math_worker_event kind="completed">report</math_worker_event>',
      synthetic: true,
      metadata: { kind: "math-worker-event", eventKind: "completed" },
    } as unknown as Part
    const rows = construct(message, partsByID([event]), [], 1, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["TurnGap", "UserMessage"])
  })

  test("skips the row for an unknown synthetic-only event", () => {
    const message = userMessage("evt-unknown")
    const event: Part = {
      id: "prt_evt-unknown",
      sessionID: "ses_test",
      messageID: "evt-unknown",
      type: "text",
      text: "internal event",
      synthetic: true,
      metadata: { kind: "internal-event" },
    } as unknown as Part
    const rows = construct(message, partsByID([event]), [], 1, true, true, "idle", false)
    expect(rows).toEqual([])
  })

  test("keeps the row for a synthetic background-shell injection", () => {
    const message = userMessage("evt-2")
    const event: Part = {
      id: "prt_evt-2",
      sessionID: "ses_test",
      messageID: "evt-2",
      type: "text",
      text: "Background shell completed: sleep 1",
      synthetic: true,
      metadata: { kind: "background-shell-injection" },
    } as unknown as Part
    const rows = construct(message, partsByID([event]), [], 1, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["TurnGap", "UserMessage"])
  })

  test("keeps an anchor row for an attachment-only user message", () => {
    const message = userMessage("attachment-1")
    const part: Part = {
      id: "prt_attachment-1",
      sessionID: "ses_test",
      messageID: "attachment-1",
      type: "file",
      mime: "image/png",
      url: "data:image/png;base64,YQ==",
    }
    const rows = construct(message, partsByID([part]), [], 1, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["TurnGap", "UserMessage"])
  })

  test("keeps a user row for a session reference without typed text", () => {
    const message = userMessage("reference-1")
    const part: Part = {
      id: "prt_reference-1",
      sessionID: "ses_test",
      messageID: "reference-1",
      type: "text",
      text: "quoted context",
      synthetic: true,
      metadata: {
        sessionReference: {
          type: "session",
          sessionID: "ses_source",
          directory: "/repo",
          title: "Source",
          summary: "Context",
          updatedAt: 1700000000000,
        },
      },
    }
    const rows = construct(message, partsByID([part]), [], 1, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["TurnGap", "UserMessage"])
  })

  test("uses a comment strip as the anchor for a comment-only user message", () => {
    const message = userMessage("comment-1")
    const part: Part = {
      id: "prt_comment-1",
      sessionID: "ses_test",
      messageID: "comment-1",
      type: "text",
      text: "comment context",
      synthetic: true,
      metadata: { opencodeComment: { path: "src/app.ts", comment: "Check this" } },
    } as unknown as Part
    const rows = construct(message, partsByID([part]), [], 1, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["TurnGap", "CommentStrip"])
  })

  test("does not create a user anchor for subtask-only content", () => {
    const message = userMessage("subtask-1")
    const part: Part = {
      id: "prt_subtask-1",
      sessionID: "ses_test",
      messageID: "subtask-1",
      type: "subtask",
      prompt: "internal",
      description: "internal",
      agent: "test",
      command: "research",
    }
    const rows = construct(message, partsByID([part]), [], 1, true, true, "idle", false)
    expect(rows).toEqual([])
  })

  test("keeps the turn gap when the hidden message still produced assistant output", () => {
    const message = userMessage("evt-3")
    const event: Part = {
      id: "prt_evt-3",
      sessionID: "ses_test",
      messageID: "evt-3",
      type: "text",
      text: "internal event",
      synthetic: true,
      metadata: { kind: "internal-event" },
    } as unknown as Part
    const assistant = assistantMessage("assistant-3", "evt-3")
    const assistantText = textPart("assistant-3", "done")
    const rows = construct(
      message,
      (id) => (id === "evt-3" ? [event] : [assistantText]),
      [assistant],
      1,
      true,
      true,
      "idle",
      false,
    )
    expect(rows.map((row) => row._tag)).toEqual(["TurnGap", "AssistantPart"])
  })

  test("keeps the interrupted divider for a hidden message with an aborted assistant reply", () => {
    const message = userMessage("evt-4")
    const event: Part = {
      id: "prt_evt-4",
      sessionID: "ses_test",
      messageID: "evt-4",
      type: "text",
      text: "internal event",
      synthetic: true,
      metadata: { kind: "internal-event" },
    } as unknown as Part
    const aborted = {
      ...assistantMessage("assistant-4", "evt-4"),
      error: { name: "MessageAbortedError", data: { message: "Aborted" } } as const,
    }
    const rows = construct(message, partsByID([event]), [aborted], 1, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["TurnGap", "TurnDivider"])
  })

  test("keeps the compaction divider for a compaction-only message", () => {
    const message = userMessage("compaction-1")
    const part: Part = {
      id: "prt_compaction-1",
      sessionID: "ses_test",
      messageID: "compaction-1",
      type: "compaction",
      synthetic: true,
    } as unknown as Part
    const rows = construct(message, partsByID([part]), [], 1, true, true, "idle", false)
    expect(rows.map((row) => row._tag)).toEqual(["TurnGap", "TurnDivider"])
  })
})
