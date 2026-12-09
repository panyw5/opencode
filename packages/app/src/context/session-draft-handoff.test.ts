import { expect, test } from "bun:test"
import {
  dropHandoff,
  findHandoff,
  HANDOFF_MAX,
  handoffCreatedSession,
  putHandoff,
  type TabHandoffEntry,
} from "./session-draft-handoff"

const entry = (draftID: string, id = `ses_${draftID}`, at = 1): TabHandoffEntry => ({ dir: "d", id, at, draftID })

test("a completed background import or submission cannot navigate away from the active draft", () => {
  const calls: string[] = []
  const input = {
    tab: { directory: "/target", id: "ses_created" },
    draft: { directory: "/origin", id: "draft_original" },
    tabs: {
      promoteDraft: (_tab: unknown, draft: { id: string }) => calls.push(`promote:${draft.id}`),
      ensureOpen: () => true,
    },
    handoff: { setTabs: () => calls.push("handoff") },
    navigate: () => calls.push("navigate"),
  }
  handoffCreatedSession({ ...input, active: false })
  expect(calls).toEqual(["promote:draft_original"])
  calls.length = 0
  handoffCreatedSession({ ...input, active: true })
  expect(calls).toEqual(["handoff", "promote:draft_original", "navigate"])
})

test("concurrent draft submissions do not overwrite each other and match by draftID or session id", () => {
  const list = putHandoff(putHandoff([], entry("A")), entry("B"))
  expect(list.map((item) => item.draftID)).toEqual(["A", "B"])
  expect(findHandoff(list, (item) => item.id === "ses_A")?.draftID).toBe("A")
  expect(findHandoff(list, (item) => item.id === "ses_B")?.draftID).toBe("B")
  expect(findHandoff(list, (item) => item.id === "ses_none")).toBeUndefined()
})

test("re-writing the same draftID keeps only the latest entry", () => {
  const list = putHandoff(putHandoff([], entry("A", "ses_1")), entry("A", "ses_2"))
  expect(list).toHaveLength(1)
  expect(list[0]!.id).toBe("ses_2")
})

test("dropHandoff deletes only matching entries or clears all", () => {
  const list = putHandoff(putHandoff([], entry("A")), entry("B"))
  const rest = dropHandoff(list, (item) => item.id === "ses_A")
  expect(rest.map((item) => item.draftID)).toEqual(["B"])
  expect(dropHandoff(list)).toEqual([])
})

test("putHandoff caps capacity by dropping oldest entries", () => {
  let list: TabHandoffEntry[] = []
  for (let i = 0; i < HANDOFF_MAX + 3; i++) list = putHandoff(list, entry(`D${i}`))
  expect(list).toHaveLength(HANDOFF_MAX)
  expect(list[0]!.draftID).toBe("D3")
  expect(list.at(-1)!.draftID).toBe(`D${HANDOFF_MAX + 2}`)
})
