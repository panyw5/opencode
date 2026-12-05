import { expect, test } from "bun:test"
import { emptyTimelineSlots, updateTimelineSlots, type TimelineSlots } from "./keepalive-slots"

function fixture(enabled = true) {
  const open = new Set(["1", "2", "3", "4", "5", "6", "7"])
  const busy = new Set<string>()
  let state = emptyTimelineSlots
  return {
    open,
    busy,
    visit(id?: string) {
      state = updateTimelineSlots(state, {
        active: id ? { key: `dir/${id}`, sessionID: id } : undefined,
        enabled,
        open,
        busy: (id) => busy.has(id),
      })
      return state
    },
  }
}

const ids = (state: TimelineSlots) => state.entries.map(({ slot }) => slot.sessionID)

test("desktop keeps slot identity and creation order while refreshing recency", () => {
  const { visit } = fixture()
  const first = visit("1").entries[0].slot
  for (const id of ["2", "3", "4", "5"]) visit(id)
  expect(visit("1").entries[0].slot).toBe(first)
  expect(ids(visit("6"))).toEqual(["1", "3", "4", "5", "6"])
  expect(ids(visit("7"))).toEqual(["1", "4", "5", "6", "7"])
})

test("discard closed tabs, protect busy tabs, and hide all slots on a draft", () => {
  const { open, busy, visit } = fixture()
  busy.add("1")
  for (const id of ["1", "2", "3", "4", "5"]) visit(id)
  expect(ids(visit("6"))).toEqual(["1", "3", "4", "5", "6"])
  open.delete("1")
  expect(ids(visit("6"))).toEqual(["3", "4", "5", "6"])
  const draft = visit()
  expect(ids(draft)).toEqual(["3", "4", "5", "6"])
  expect(draft.activeKey).toBeUndefined()
})

test("web only mounts the active slot, also before its tab opens", () => {
  const { visit } = fixture(false)
  expect(ids(visit("1"))).toEqual(["1"])
  expect(ids(visit("unlisted"))).toEqual(["unlisted"])
  expect(ids(visit())).toEqual([])
})
