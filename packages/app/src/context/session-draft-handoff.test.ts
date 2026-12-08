import { expect, test } from "bun:test"
import { handoffCreatedSession } from "./session-draft-handoff"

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
