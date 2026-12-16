import { expect, test } from "bun:test"
import { emptyTimelineSlots, previewTimeline, updateTimelineSlots, type TimelineSlots } from "./keepalive-slots"

function fixture(enabled = true) {
  const open = new Set(["1", "2", "3", "4", "5", "6"])
  let state = emptyTimelineSlots
  return {
    open,
    visit: (directory?: string, id?: string) => {
      state = updateTimelineSlots(state, {
        active: id && directory ? { key: `${directory}/${id}`, directory, sessionID: id } : undefined,
        enabled,
        open,
      })
      return state
    },
  }
}

const ids = (state: TimelineSlots) => state.entries.map(({ slot }) => slot.sessionID)

test("a pending cross-project tab can paint without changing ownership or recency", () => {
  const { visit } = fixture()
  const target = { directory: "other", id: "1" }
  const first = visit("other", "1").entries[0].slot
  const same = visit("here", "2").entries[1].slot
  const state = visit("here", "3")
  expect(previewTimeline(state, target, first)).toBe(first)
  expect(previewTimeline(state, undefined, first)).toBeUndefined()
  expect(previewTimeline(state, { directory: "here", id: "2" }, same)).toBeUndefined()
  expect(previewTimeline(state, target, { ...first })).toBeUndefined()
  expect(previewTimeline(state, { ...target, directory: "moved" }, first)).toBeUndefined()
  expect(state.activeKey).toBe("here/3")
  visit("here", "4")
  visit("here", "5")
  const evicted = visit("here", "6")
  expect(ids(evicted)).toEqual(["2", "3", "4", "5", "6"])
  expect(previewTimeline(evicted, target, first)).toBeUndefined()
})

test("a moved tab releases the old project binding", () => {
  const { visit } = fixture()
  const first = visit("old", "1").entries[0].slot
  const next = visit("current", "1")
  expect(ids(next)).toEqual(["1"])
  expect(next.entries[0].slot.directory).toBe("current")
  expect(next.entries[0].slot).not.toBe(first)
})

test("desktop applies one five-slot LRU across directories and reuses cached slots", () => {
  const { visit } = fixture()
  const first = visit("project-a", "1").entries[0].slot
  const second = visit("project-b", "2").entries[1].slot
  visit("project-a", "3")
  visit("project-b", "4")
  visit("project-a", "5")
  const revisit = visit("project-a", "1")
  expect(revisit.entries[0].slot).toBe(first)
  expect(revisit.activeKey).toBe("project-a/1")
  expect(visit("project-b", "6").entries.map(({ slot }) => slot.key)).toEqual([
    "project-a/1",
    "project-a/3",
    "project-b/4",
    "project-a/5",
    "project-b/6",
  ])
  const reopened = visit("project-b", "2")
  expect(ids(reopened)).toEqual(["1", "4", "5", "6", "2"])
  expect(reopened.entries[4].slot).not.toBe(second)
})

test("desktop removes closed slots by global session ID and retains open slots on a draft", () => {
  const { open, visit } = fixture()
  visit("project-a", "1")
  visit("project-b", "2")
  const active = visit("project-b", "3").entries[2].slot
  open.delete("1")
  expect(ids(visit("project-b", "3"))).toEqual(["2", "3"])
  const draft = visit()
  expect(ids(draft)).toEqual(["2", "3"])
  expect(draft.activeKey).toBeUndefined()
  expect(visit("project-b", "3").entries[1].slot).toBe(active)
})

test("web only mounts the active slot, also before its tab opens", () => {
  const { visit } = fixture(false)
  expect(ids(visit("project-a", "1"))).toEqual(["1"])
  expect(ids(visit("project-b", "unlisted"))).toEqual(["unlisted"])
  expect(ids(visit())).toEqual([])
})
