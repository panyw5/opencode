import { expect } from "bun:test"
import { Effect } from "effect"
import { Session } from "@/session/session"
import { SessionQuickQA } from "@/session/quick-qa"
import { testEffect } from "../lib/effect"

const it = testEffect(Session.defaultLayer)

it.instance(
  "persists quick Q&A items in SQLite, guards against stale overwrites, and cascades on session delete",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const s1 = yield* sessions.create({ title: "Math session" })
      const s2 = yield* sessions.create({ title: "Other session" })

      const item1: SessionQuickQA.Item = {
        id: "qa-1",
        anchor: {
          sessionID: s1.id,
          directory: s1.directory,
          turnID: "msg-1",
          role: "assistant",
          selectedMarkdown: "$$E = mc^2$$",
          selectedText: "E = mc^2",
          prefix: "formula ",
          suffix: " holds",
        },
        qaSessionID: "ses-qa-1",
        qaDirectory: "/tmp/qa",
        turns: [{ id: "t1", role: "user", text: "What is c?", createdAt: 100 }],
        createdAt: 100,
        updatedAt: 200,
      }

      const item2: SessionQuickQA.Item = {
        id: "qa-2",
        anchor: {
          sessionID: s2.id,
          directory: s2.directory,
          turnID: "msg-2",
          role: "user",
          selectedMarkdown: "code",
          selectedText: "code",
          prefix: "",
          suffix: "",
        },
        turns: [{ id: "t2", role: "user", text: "Explain?", createdAt: 150 }],
        createdAt: 150,
        updatedAt: 150,
      }

      const saved1 = SessionQuickQA.upsert(item1)
      expect(saved1.id).toBe("qa-1")
      expect(saved1.turns).toHaveLength(1)
      SessionQuickQA.upsert(item2)

      // Indexed query by single sessionID returns only that session's items.
      expect(SessionQuickQA.list([s1.id]).map((i) => i.id)).toEqual(["qa-1"])
      expect(SessionQuickQA.list([s1.id, s2.id]).map((i) => i.id)).toEqual(["qa-1", "qa-2"])

      // Stale overwrite (lower updatedAt) is ignored.
      const stale = SessionQuickQA.upsert({
        ...item1,
        turns: [],
        updatedAt: 150,
      })
      expect(stale.turns).toHaveLength(1)
      expect(stale.updatedAt).toBe(200)

      // Newer update succeeds.
      const updated = SessionQuickQA.upsert({
        ...item1,
        turns: [...item1.turns, { id: "t1-a", role: "assistant", text: "Speed of light.", createdAt: 250 }],
        updatedAt: 300,
      })
      expect(updated.turns).toHaveLength(2)
      expect(updated.updatedAt).toBe(300)

      // Explicit remove works.
      expect(SessionQuickQA.remove("qa-2")).toBe(true)
      expect(SessionQuickQA.remove("qa-2")).toBe(false)
      expect(SessionQuickQA.list([s2.id])).toEqual([])

      // Deleting parent session cascades and removes its Quick Q&A rows.
      yield* sessions.remove(s1.id)
      expect(SessionQuickQA.list([s1.id])).toEqual([])
    }),
)
