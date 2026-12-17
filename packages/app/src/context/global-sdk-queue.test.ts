import { describe, expect, test } from "bun:test"
import type { Part } from "@opencode-ai/sdk/v2/client"
import { createStore, unwrap } from "solid-js/store"
import { createEventQueue, type QueuedEvent } from "./global-sdk-queue"
import { applyDirectoryEvent } from "./global-sync/event-reducer"
import type { State } from "./global-sync/types"

type Payload = QueuedEvent["payload"]

const DIR = "/repo"
const SESSION = "ses_1"
const MESSAGE = "msg_1"

const baseState = (part: State["part"] = {}) =>
  ({
    status: "complete",
    agent: [],
    command: [],
    project: "",
    projectMeta: undefined,
    icon: undefined,
    provider: {} as State["provider"],
    config: {} as State["config"],
    path: { directory: DIR } as State["path"],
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
    part,
  }) as unknown as State

const textPart = (id: string, text: string, messageID = MESSAGE) =>
  ({ id, sessionID: SESSION, messageID, type: "text", text }) as Part

const snapshot = (id: string, text: string, messageID = MESSAGE) =>
  ({
    id: `evt_${id}_${text.length}`,
    type: "message.part.updated",
    properties: { part: textPart(id, text, messageID) },
  }) as Payload

const delta = (id: string, offset: number | undefined, text: string, field = "text", messageID = MESSAGE) =>
  ({
    id: `evt_${id}_${String(offset)}`,
    type: "message.part.delta",
    properties: { sessionID: SESSION, messageID, partID: id, field, delta: text, offset },
  }) as Payload

const removed = (id: string, messageID = MESSAGE) =>
  ({
    id: `evt_rm_${id}`,
    type: "message.part.removed",
    properties: { sessionID: SESSION, messageID, partID: id },
  }) as Payload

const status = (type: "busy" | "idle") =>
  ({
    id: `evt_status_${type}`,
    type: "session.status",
    properties: { sessionID: SESSION, status: { type } },
  }) as Payload

const permission = (id: string) =>
  ({
    id: `evt_perm_${id}`,
    type: "permission.asked",
    properties: { id, sessionID: SESSION, permission: "bash", patterns: ["*"], metadata: {}, always: [] },
  }) as Payload

function reducer(initial: State["part"]) {
  const [store, setStore] = createStore(baseState(structuredClone(initial)))
  const apply = (event: QueuedEvent) =>
    applyDirectoryEvent({
      event: event.payload,
      store,
      setStore,
      push() {},
      directory: event.directory,
      loadLsp() {},
    })
  return { store, apply }
}

const view = (store: State) => {
  const state = unwrap(store)
  return {
    part: structuredClone(state.part),
    status: structuredClone(state.session_status),
    permission: structuredClone(state.permission),
  }
}

/** Dispatch one event at a time, the reference behavior. */
function sequential(initial: State["part"], events: Payload[]) {
  const { store, apply } = reducer(initial)
  for (const payload of events) apply({ directory: DIR, payload })
  return view(store)
}

/** Push through the real queue and dispatch each flush batch; `cuts` are stream indices where a flush happens. */
function queued(initial: State["part"], events: Payload[], cuts: number[] = []) {
  const { store, apply } = reducer(initial)
  const queue = createEventQueue()
  const flush = () => {
    for (const event of queue.take().events) apply(event)
  }
  events.forEach((payload, index) => {
    if (cuts.includes(index)) flush()
    queue.push(DIR, payload)
  })
  flush()
  return view(store)
}

const textOf = (state: ReturnType<typeof view>, id: string) =>
  (state.part[MESSAGE]?.find((part) => part.id === id) as { text?: string } | undefined)?.text

const expectSame = (initial: State["part"], events: Payload[], cuts: number[] = []) => {
  const expected = sequential(initial, events)
  expect(queued(initial, events, cuts)).toEqual(expected)
  return expected
}

describe("global SDK event queue to reducer", () => {
  test("snapshot A overlapped by queued A@0 and B@1 stays AB", () => {
    const initial = { [MESSAGE]: [textPart("p", "A")] }
    const events = [delta("p", 0, "A"), delta("p", 1, "B")]
    const queue = createEventQueue()
    for (const event of events) queue.push(DIR, event)
    const { events: taken, stats } = queue.take()
    expect(stats.merged).toBe(1)
    expect(taken).toHaveLength(1)
    expect((taken[0].payload as { properties: unknown }).properties).toMatchObject({ delta: "AB", offset: 0 })
    expect(textOf(expectSame(initial, events), "p")).toBe("AB")
  })

  test("update A, delta B, update AB, delta C keeps C", () => {
    const initial = { [MESSAGE]: [] as Part[] }
    const events = [snapshot("p", "A"), delta("p", 1, "B"), snapshot("p", "AB"), delta("p", 2, "C")]
    const queue = createEventQueue()
    for (const event of events) queue.push(DIR, event)
    const { events: taken, stats } = queue.take()
    expect(stats.superseded).toBe(2)
    expect(taken.map((event) => event.payload.type)).toEqual(["message.part.updated", "message.part.delta"])
    expect(textOf(expectSame(initial, events), "p")).toBe("ABC")
  })

  test("interleaved parts and fields fold only adjacent contiguous runs", () => {
    const initial = { [MESSAGE]: [textPart("p", ""), textPart("q", "")] }
    const events = [
      delta("p", 0, "a"),
      delta("p", 1, "b"),
      delta("q", 0, "x"),
      delta("p", 2, "c"),
      delta("p", 3, "d", "metadataText"),
      delta("p", 3, "e"),
      delta("q", 1, "y"),
      delta("q", 2, "z"),
    ]
    const queue = createEventQueue()
    for (const event of events) queue.push(DIR, event)
    const taken = queue.take().events.map((event) => {
      const props = (event.payload as { properties: unknown }).properties as {
        partID: string
        field: string
        delta: string
        offset?: number
      }
      return `${props.partID}:${props.field}:${props.offset}:${props.delta}`
    })
    expect(taken).toEqual([
      "p:text:0:ab",
      "q:text:0:x",
      "p:text:2:c",
      "p:metadataText:3:d",
      "p:text:3:e",
      "q:text:1:yz",
    ])
    const state = expectSame(initial, events)
    expect(textOf(state, "p")).toBe("abce")
    expect(textOf(state, "q")).toBe("xyz")
  })

  test("non-contiguous, overlapping, out-of-order and mixed offsets are dispatched separately", () => {
    const initial = { [MESSAGE]: [textPart("p", "")] }
    const cases = [
      [delta("p", 0, "ab"), delta("p", 1, "bc")],
      [delta("p", 0, "a"), delta("p", 5, "z")],
      [delta("p", 3, "d"), delta("p", 0, "abc")],
      [delta("p", 0, "a"), delta("p", undefined, "b")],
      [delta("p", undefined, "a"), delta("p", 1, "b")],
    ]
    for (const events of cases) {
      const queue = createEventQueue()
      for (const event of events) queue.push(DIR, event)
      expect(queue.take().events).toHaveLength(2)
      expectSame(initial, events)
    }
    const legacy = [delta("p", undefined, "a"), delta("p", undefined, "b")]
    const queue = createEventQueue()
    for (const event of legacy) queue.push(DIR, event)
    expect(queue.take().events).toHaveLength(2)
    expect(textOf(expectSame(initial, legacy), "p")).toBe("ab")
  })

  test("UTF-16 offsets fold at code-unit boundaries and keep the snapshot overlap", () => {
    const initial = { [MESSAGE]: [textPart("p", "数😀")] }
    const events = [delta("p", 0, "数"), delta("p", 1, "😀"), delta("p", 3, "公式"), delta("p", 5, "🧪!")]
    const queue = createEventQueue()
    for (const event of events) queue.push(DIR, event)
    expect(queue.take().events).toHaveLength(1)
    expect(textOf(expectSame(initial, events), "p")).toBe("数😀公式🧪!")
  })

  test("removal and recreation keep their order around snapshots", () => {
    const initial = { [MESSAGE]: [textPart("p", "old")] }
    const events = [snapshot("p", "A"), removed("p"), snapshot("p", "B"), delta("p", 1, "C")]
    expect(textOf(expectSame(initial, events), "p")).toBe("BC")

    const gone = [snapshot("p", "A"), delta("p", 1, "B"), removed("p")]
    expect(textOf(expectSame(initial, gone), "p")).toBeUndefined()

    const late = [removed("p"), delta("p", 3, "x")]
    expect(textOf(expectSame(initial, late), "p")).toBeUndefined()
  })

  test("deltas never fold across a status change or another event", () => {
    const initial = { [MESSAGE]: [textPart("p", "")] }
    const events = [delta("p", 0, "a"), status("busy"), delta("p", 1, "b"), status("idle"), delta("p", 2, "c")]
    const queue = createEventQueue()
    for (const event of events) queue.push(DIR, event)
    expect(queue.take().events.map((event) => event.payload.type)).toEqual([
      "message.part.delta",
      "session.status",
      "message.part.delta",
      "session.status",
      "message.part.delta",
    ])
    expectSame(initial, events)
  })

  test("permission prompts still jump ahead without reordering part events", () => {
    const initial = { [MESSAGE]: [textPart("p", "")] }
    const events = [
      delta("p", 0, "a"),
      permission("per_1"),
      delta("p", 1, "b"),
      snapshot("p", "ab"),
      delta("p", 2, "c"),
    ]
    const queue = createEventQueue()
    for (const event of events) queue.push(DIR, event)
    const taken = queue.take().events
    expect(taken[0].payload.type).toBe("permission.asked")
    const state = expectSame(initial, events)
    expect(textOf(state, "p")).toBe("abc")
    expect(state.permission[SESSION]?.map((item) => item.id)).toEqual(["per_1"])
  })

  test("same keys in different directories never merge or supersede each other", () => {
    const queue = createEventQueue()
    queue.push("/a", delta("p", 0, "a"))
    queue.push("/b", delta("p", 1, "b"))
    queue.push("/a", snapshot("p", "x"))
    expect(queue.take().events.map((event) => `${event.directory}:${event.payload.type}`)).toEqual([
      "/b:message.part.delta",
      "/a:message.part.updated",
    ])
  })

  test("lsp.updated is replaced in place per directory", () => {
    const queue = createEventQueue()
    const lsp = { id: "evt_lsp", type: "lsp.updated", properties: {} } as Payload
    queue.push(DIR, lsp)
    queue.push(DIR, status("busy"))
    queue.push(DIR, lsp)
    const { events, stats } = queue.take()
    expect(events.map((event) => event.payload.type)).toEqual(["lsp.updated", "session.status"])
    expect(stats.replaced).toBe(1)
  })

  test("randomized streams match one-by-one dispatch across flush boundaries and snapshot overlap", () => {
    let seed = 0x5eed
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]
    const pieces = ["a", "bc", "数", "😀", "公式", "\n", "🧪x", "$x$"]
    for (let round = 0; round < 300; round++) {
      const server = new Map<string, string>()
      const events: Payload[] = []
      const states: State["part"][] = []
      const record = () => {
        const parts = [...server.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, text]) => textPart(id, text))
        states.push(parts.length ? { [MESSAGE]: parts } : {})
      }
      record()
      for (let step = 0; step < 40; step++) {
        const id = pick(["p", "q"])
        const text = server.get(id)
        const roll = random()
        if (text === undefined || roll < 0.15) {
          const next = text ?? ""
          server.set(id, next)
          events.push(snapshot(id, next))
        } else if (roll < 0.75) {
          const piece = pick(pieces)
          events.push(delta(id, text.length, piece))
          server.set(id, text + piece)
        } else if (roll < 0.82) {
          server.delete(id)
          events.push(removed(id))
        } else if (roll < 0.9) {
          events.push(status(random() < 0.5 ? "busy" : "idle"))
        } else {
          events.push(snapshot(id, text))
        }
        record()
      }
      // Fetched snapshot taken at `fetched` while the queue replays from `start` (overlap).
      const fetched = Math.floor(random() * events.length)
      const start = Math.floor(random() * (fetched + 1))
      const initial = states[fetched]
      const stream = events.slice(start)
      const cuts = [Math.floor(random() * stream.length), Math.floor(random() * stream.length)]
      const expected = sequential(initial, stream)
      const actual = queued(initial, stream, cuts)
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`round ${round} diverged: ${JSON.stringify({ initial, stream, cuts, expected, actual })}`)
      }
    }
  })
})
