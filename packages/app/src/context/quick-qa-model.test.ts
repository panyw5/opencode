import { describe, expect, test } from "bun:test"
import {
  buildQuickQAPrompt,
  formatQuickQAPreview,
  matchQuickQAForBubble,
  migrateQuickQAState,
  quickQASnippet,
  quickQATitle,
  type QuickQAAnchor,
  type QuickQAItem,
} from "./quick-qa-model"

const sampleAnchor: QuickQAAnchor = {
  sessionID: "ses_1",
  directory: "/tmp/proj",
  turnID: "msg_user_1",
  role: "assistant",
  selectedMarkdown: "$$E = mc^2$$",
  selectedText: "E = mc^2",
  prefix: "Einstein showed that ",
  suffix: " relates energy and mass.",
  messageExcerpt: "Einstein showed that E = mc^2 relates energy and mass.",
}

describe("quick-qa-model", () => {
  test("buildQuickQAPrompt embeds selected excerpt, surrounding message, and question", () => {
    const prompt = buildQuickQAPrompt(sampleAnchor, "Why is c squared?")
    expect(prompt).toContain("<selected_excerpt>\n$$E = mc^2$$\n</selected_excerpt>")
    expect(prompt).toContain("<surrounding_message>")
    expect(prompt).toContain("<user_question>\nWhy is c squared?\n</user_question>")
  })

  test("formatQuickQAPreview renders blockquote and turns", () => {
    const item: QuickQAItem = {
      id: "qa_1",
      anchor: sampleAnchor,
      turns: [
        { id: "m1", role: "user", text: "What does c mean?", createdAt: 1 },
        { id: "m2", role: "assistant", text: "Speed of light in vacuum.", createdAt: 2 },
      ],
      createdAt: 1,
      updatedAt: 2,
    }
    const md = formatQuickQAPreview(item, { quote: "选中内容", question: "问", answer: "答" })
    expect(md).toContain("**选中内容**")
    expect(md).toContain("> $$E = mc^2$$")
    expect(md).toContain("**问:** What does c mean?")
    expect(md).toContain("**答:**\n\nSpeed of light in vacuum.")
  })

  test("matchQuickQAForBubble matches by sessionID, turnID, and role", () => {
    const items: QuickQAItem[] = [
      { id: "qa_1", anchor: sampleAnchor, turns: [], createdAt: 1, updatedAt: 1 },
      {
        id: "qa_2",
        anchor: { ...sampleAnchor, role: "user" },
        turns: [],
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "qa_3",
        anchor: { ...sampleAnchor, sessionID: "ses_other" },
        turns: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    expect(matchQuickQAForBubble(items, "ses_1", "msg_user_1", "assistant").map((i) => i.id)).toEqual(["qa_1"])
    expect(matchQuickQAForBubble(items, "ses_1", "msg_user_1", "user").map((i) => i.id)).toEqual(["qa_2"])
    expect(matchQuickQAForBubble(items, "ses_1", "msg_other", "assistant")).toEqual([])
  })

  test("quickQATitle prefers first user question and falls back to snippet", () => {
    const withTurn: QuickQAItem = {
      id: "qa_1",
      anchor: sampleAnchor,
      turns: [{ id: "m1", role: "user", text: "Explain this formula briefly", createdAt: 1 }],
      createdAt: 1,
      updatedAt: 1,
    }
    const withoutTurn: QuickQAItem = { ...withTurn, turns: [] }
    expect(quickQATitle(withTurn)).toBe("Explain this formula briefly")
    expect(quickQATitle(withoutTurn)).toBe("E = mc^2")
    expect(quickQASnippet(withoutTurn)).toBe("E = mc^2")
  })

  test("migrateQuickQAState filters invalid entries and preserves valid ones", () => {
    const migrated = migrateQuickQAState({
      items: [
        null,
        { id: "bad" },
        {
          id: "qa_ok",
          anchor: { sessionID: "s1", turnID: "t1", role: "assistant", selectedText: "hello" },
          turns: [{ id: "m1", role: "user", text: "hi", createdAt: 10 }, { invalid: true }],
        },
      ],
    })
    expect(migrated.items).toHaveLength(1)
    expect(migrated.items[0].id).toBe("qa_ok")
    expect(migrated.items[0].turns).toHaveLength(1)
  })
})
