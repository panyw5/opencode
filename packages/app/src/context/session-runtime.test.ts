import { expect, test } from "bun:test"
import { createRoot, onCleanup } from "solid-js"
import { createSessionRegistry, type SessionAddress } from "./session-runtime"
import { createSessionQueue, type RecoveredPrompt } from "./session-queue"
import { createSessionOutbox } from "./session-outbox"
import { createSessionTransport } from "./session-transport"
import { createEmptyPrompt } from "./prompt-default"
import type { Prompt } from "./prompt"

const a: SessionAddress = { server: "local", workspace: "/one", kind: "session", id: "one" }
const text = (content: string): Prompt => [{ type: "text", content, start: 0, end: content.length }]

function setup() {
  const disk = new Map<string, RecoveredPrompt[]>()
  const disposed: SessionAddress[] = []
  const create = () => createRoot((dispose) => {
    const acquire = createSessionRegistry(1, (owner, retain) => {
      const key = JSON.stringify(owner)
      onCleanup(() => disposed.push(owner))
      let revision = 0
      let parts = createEmptyPrompt()
      const composer = {
        ready: () => true,
        checkpoint: async () => {},
        revision: () => revision,
        current: () => parts,
        dirty: () => JSON.stringify(parts) !== JSON.stringify(createEmptyPrompt()),
        context: { items: () => [] },
        recovery: () => disk.get(key) ?? [],
        saveRecovery: async (items: RecoveredPrompt[]) => { disk.set(key, structuredClone(items)) },
        set(next: Prompt) { revision++; parts = next },
        restoreQueued(item: RecoveredPrompt) {
          composer.set(item.parts)
          disk.set(key, composer.recovery().filter((entry) => entry.id !== item.id))
        },
      }
      return { composer, queue: createSessionQueue(composer, retain), outbox: createSessionOutbox(retain) }
    })
    return { acquire, dispose }
  })
  return { create, disposed }
}

test("session owns its work across view eviction and A→B→A; same IDs on another server never alias", async () => {
  const { create } = setup()
  const { acquire, dispose } = create()
  const first = acquire(a)
  const gate = Promise.withResolvers<void>()
  const edit = { parts: text("removed"), connected: () => true }
  const work = first.value.queue.remove("m", () => gate.promise, edit)
  first.release()
  for (const owner of [{ ...a, server: "other" }, { ...a, workspace: "/two" }, { ...a, kind: "draft" as const }]) {
    const other = acquire(owner)
    expect(other.value).not.toBe(first.value)
    expect(other.value.queue.next()).toBeUndefined()
    other.release()
  }
  const again = acquire(a)
  expect(again.value).toBe(first.value)
  again.value.composer.set(text("typed"))
  again.value.composer.set(createEmptyPrompt())
  gate.resolve()
  await work
  expect(again.value.composer.current()).toEqual(createEmptyPrompt())
  expect(again.value.queue.next()?.parts).toEqual(edit.parts)
  dispose()
})

test("recovery is checkpointed before delete; an ambiguous result survives a new registry without auto-send", async () => {
  const { create } = setup()
  const root = create()
  const { queue, composer } = root.acquire(a).value
  let calls = 0
  const remove = async () => {
    calls++
    expect(composer.recovery()[0]?.uncertain).toBe(true)
    throw new Error("lost acknowledgement")
  }
  const operation = queue.remove("m", remove, { parts: text("recover"), connected: () => true })
  await queue.remove("m", remove)
  await expect(operation).rejects.toThrow("lost acknowledgement")
  expect(calls).toBe(1)
  root.dispose()
  const reopened = create()
  const session = reopened.acquire(a).value
  expect(session.queue.next()?.uncertain).toBe(true)
  session.composer.set(text("new"))
  session.queue.restore()
  expect(session.composer.current()).toEqual(text("new"))
  session.composer.set(createEmptyPrompt())
  session.queue.restore()
  expect(session.composer.current()).toEqual(text("recover"))
  expect(session.queue.next()).toBeUndefined()
  reopened.dispose()
})

test("storage failure prevents destructive edits", async () => {
  const root = setup().create()
  const { composer, queue } = root.acquire(a).value
  composer.saveRecovery = async () => { throw new Error("quota") }
  let removed = false
  await expect(queue.remove("m", async () => { removed = true }, {
    parts: text("message"), connected: () => true,
  })).rejects.toThrow("quota")
  expect(removed).toBe(false)
  root.dispose()
})

test("reacquiring a draft while a write drains prevents stale eviction", async () => {
  await createRoot(async (dispose) => {
    const gate = Promise.withResolvers<void>()
    const acquire = createSessionRegistry(1, () => ({}), () => gate.promise)
    const first = acquire(a)
    first.release()
    const other = acquire({ ...a, id: "two" })
    const again = acquire(a)
    again.release()
    gate.resolve()
    await gate.promise
    expect(acquire(a).value).toBe(first.value)
    other.release()
    dispose()
  })
})

test("disconnect during journal checkpoint rolls back the copy without deleting the server message", async () => {
  const root = setup().create()
  const { queue } = root.acquire(a).value
  let connected = true
  const run = queue.remove("m", async () => { throw new Error("unexpected delete") }, {
    parts: text("queued"), connected: () => connected,
  })
  connected = false
  await run
  expect(queue.next()).toBeUndefined()
  root.dispose()
})

test("abort drains all previous sends and excludes sends started after stop", async () => {
  const transport = createSessionTransport()
  const sends = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()]
  for (const send of sends) void transport.track(send.promise)
  const drain = transport.drain()
  const next = Promise.withResolvers<boolean>()
  void transport.track(next.promise)
  for (const send of sends) send.resolve(true)
  expect(await drain).toHaveLength(2)
  next.resolve(true)
  expect(await transport.drain()).toHaveLength(1)
})

test("local outbox retains a background session and pauses on failure", async () => {
  const root = setup().create()
  const first = root.acquire(a)
  const box = first.value.outbox
  box.add({ sessionID: "one", sessionDirectory: "/one", prompt: text("A"), context: [], agent: "test",
    model: { providerID: "fixture", modelID: "fixture" } })
  first.release()
  const second = root.acquire({ ...a, workspace: "/two" })
  expect(second.value.outbox.state.items).toHaveLength(0)
  const again = root.acquire(a)
  expect(again.value.outbox).toBe(box)
  const id = box.state.items[0]!.id
  await box.send(id, false, async () => false)
  expect(box.state.paused).toBe(true)
  box.add({ ...box.state.items[0]!, prompt: text("B") })
  expect(box.state.paused).toBe(true)
  expect(await box.send(id, false, async () => true)).toBe(false)
  expect(await box.send(id, true, async () => true)).toBe(true)
  expect(box.state.items).toHaveLength(1)
  root.dispose()
})
