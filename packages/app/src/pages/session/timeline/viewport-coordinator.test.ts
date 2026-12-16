import { expect, test } from "bun:test"
import { createViewportCoordinator } from "./viewport-coordinator"

async function fixture() {
  const root = { scrollTop: 0, scrollHeight: 500, clientHeight: 200 }
  const state = { sessionKey: "a", generation: 0, following: true, settled: true, commits: 0 }
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  const viewport = createViewportCoordinator({
    root: () => root,
    token: () => ({ sessionKey: state.sessionKey, generation: state.generation }),
    following: () => state.following,
    settled: () => state.settled,
    commit: () => state.commits++,
    write: (node, top) => (node.scrollTop = top),
    request: (callback) => {
      frames.set(++id, callback)
      return id
    },
    cancel: (key) => frames.delete(key),
  })
  viewport.activate()
  await Promise.resolve()
  expect(root.scrollTop).toBe(300)
  function grow() {
    root.scrollHeight += 24
    viewport.measure(40, 64, true)
  }
  return { root, state, viewport, frames, grow }
}

test("a stream batch has one animation owner across range changes and retargets", async () => {
  const { root, state, viewport, frames, grow } = await fixture()
  grow()
  grow()
  viewport.activate()
  viewport.schedule("range")
  await Promise.resolve()
  expect(state.commits).toBe(2)
  expect(root.scrollTop).toBe(300)
  expect(frames.size).toBe(1)
  for (let time = 16; frames.size && time < 1500; time += 16) {
    const [key, tick] = [...frames][0]!
    frames.delete(key)
    tick(time)
    if (time === 16) {
      expect(root.scrollTop).toBeGreaterThan(300)
      expect(root.scrollTop).toBeLessThan(348)
      grow()
      await Promise.resolve()
      expect(frames.size).toBe(1)
    }
  }
  expect(frames.size).toBe(0)
  expect(372 - root.scrollTop).toBeLessThanOrEqual(1)
})

test("layout repairs preempt growth and remove the queued frame", async () => {
  const { root, state, viewport, frames, grow } = await fixture()
  grow()
  await Promise.resolve()
  viewport.measure(70, 60, true)
  grow()
  await Promise.resolve()
  expect(frames.size).toBe(0)
  expect(root.scrollTop).toBe(348)
  state.settled = false
  grow()
  await Promise.resolve()
  expect(root.scrollTop).toBe(372)
})

for (const reason of ["generation", "session", "reading", "deactivate"]) {
  test(`reject pending measurement and animation writes after ${reason}`, async () => {
    const { root, state, viewport, frames, grow } = await fixture()
    grow()
    await Promise.resolve()
    const stale = [...frames.values()][0]!
    grow()
    if (reason === "generation") state.generation++
    if (reason === "session") state.sessionKey = "b"
    if (reason === "reading") state.following = false
    if (reason === "deactivate") viewport.reset()
    await Promise.resolve()
    stale(16)
    expect(root.scrollTop).toBe(300)
    if (reason !== "reading") expect(state.commits).toBe(2)
    viewport.activate()
    await Promise.resolve()
    expect(root.scrollTop).toBe(state.following ? 348 : 300)
  })
}
