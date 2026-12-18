import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { makePersisted } from "@solid-primitives/storage"
import { createForkJournal, type ForkJournalState } from "../src/context/fork-journal"
import type { FrozenForkRequest } from "../src/components/session-graph/fork-state"

const request = (requestID: string): FrozenForkRequest => ({
  requestID,
  strategy: "native-copy",
  anchor: { kind: "end", basis: "local-snapshot" },
  target: { backend: "native" },
  expectedSnapshot: "snapshot",
})

test("an in-flight create blocks another submission for the same source", () => {
  const [state, set] = createStore<ForkJournalState>({ entries: {} })
  const journal = createForkJournal(state, set, () => true)
  const release = journal.claim("A")!
  expect(journal.running.A).toBe(true)
  expect(journal.claim("A")).toBeUndefined()
  expect(journal.claim("B")).toBeFunction()
  release()
  expect(journal.running.A).toBeUndefined()
  expect(journal.claim("A")).toBeFunction()
})

test("closed A late success/inspect/cancel cannot erase or rewrite B's durable unknown request", async () => {
  const memory = new Map<string, string>()
  const storage = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value)
    },
    removeItem: (key: string) => {
      memory.delete(key)
    },
  }
  let dispose!: () => void
  const shared = createRoot((cleanup) => {
    dispose = cleanup
    const [state, set] = makePersisted(createStore<ForkJournalState>({ entries: {} }), { name: "journal", storage })
    return createForkJournal(state, set, () => true)
  })
  expect(shared.begin("A", request("request-A"))).toBe(true)
  const lateA = async () => {
    await Promise.resolve()
    shared.inspected("A", "request-A", "fork-A")
    shared.forget("A", "request-A")
  }
  const response = lateA()
  expect(shared.begin("B", request("request-B-unknown"))).toBe(true)
  await response
  expect(shared.state.entries.B.request.requestID).toBe("request-B-unknown")
  expect(JSON.parse(memory.get("journal")!).entries.B.request.requestID).toBe("request-B-unknown")
  shared.forget("B", "request-B-unknown")
  expect(shared.begin("B", request("request-C"))).toBe(true)
  shared.inspected("B", "request-B-unknown", "late-fork-B")
  shared.forget("B", "request-B-unknown")
  expect(shared.state.entries.B).toEqual({ request: request("request-C") })
  expect(shared.begin("B", request("duplicate"))).toBe(false)
  dispose()
})
