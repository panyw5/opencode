import { describe, expect, test } from "bun:test"
import {
  buildConsultFollowupSynthetic,
  buildConsultMentionGuidance,
  buildConsultPromptFromParts,
  consultMentionFor,
  CONSULT_MENTION_IDS,
  isConsultMention,
  isConsultTool,
} from "../../src/tool/consult-mention"

describe("consult-mention", () => {
  test("guidance maps each external mention once and tells the current agent to compose the prompt", () => {
    const guidance = buildConsultMentionGuidance(["codex", "claude", "codex", "explore", "gpt-pro"])
    expect(guidance.match(/codex_consult/g)).toHaveLength(1)
    expect(guidance).toContain("claude_consult")
    expect(guidance).not.toContain("explore")
    expect(guidance).not.toContain("gpt_pro_consult")
    expect(guidance).toContain("in your own words")
    expect(buildConsultMentionGuidance(["explore", "gpt-pro"])).toBe("")
  })

  test("recognizes reserved consult ids only", () => {
    for (const id of CONSULT_MENTION_IDS) {
      expect(isConsultMention(id)).toBe(true)
    }
    expect(isConsultMention("explore")).toBe(false)
    expect(isConsultMention("Codex")).toBe(false)
    expect(isConsultMention("codex_consult")).toBe(false)
  })

  test("maps ids to consult tools", () => {
    expect(consultMentionFor("codex")).toEqual({
      id: "codex",
      tool: "codex_consult",
      label: "Codex",
    })
    expect(consultMentionFor("claude")?.tool).toBe("claude_consult")
    expect(consultMentionFor("grok")?.tool).toBe("grok_consult")
    expect(consultMentionFor("dsh")?.tool).toBe("dsh_consult")
    expect(consultMentionFor("dsh")?.label).toBe("DeepSeek")
    expect(consultMentionFor("pi")).toEqual({ id: "pi", tool: "pi_consult", label: "Pi" })
    expect(consultMentionFor("cline")?.tool).toBe("cline_consult")
    expect(consultMentionFor("droid")?.tool).toBe("droid_consult")
    expect(consultMentionFor("qoder")?.tool).toBe("qoder_consult")
    expect(consultMentionFor("antigravity")?.tool).toBe("antigravity_consult")
    expect(consultMentionFor("devin")?.tool).toBe("devin_consult")
    expect(consultMentionFor("planner")).toBeUndefined()
  })

  test("isConsultTool matches tool ids", () => {
    expect(isConsultTool("codex_consult")).toBe(true)
    expect(isConsultTool("dsh_consult")).toBe(true)
    expect(isConsultTool("pi_consult")).toBe(true)
    expect(isConsultTool("cline_consult")).toBe(true)
    expect(isConsultTool("droid_consult")).toBe(true)
    expect(isConsultTool("qoder_consult")).toBe(true)
    expect(isConsultTool("antigravity_consult")).toBe(true)
    expect(isConsultTool("devin_consult")).toBe(true)
    expect(isConsultTool("task")).toBe(false)
  })

  test("buildConsultPromptFromParts uses user text and file paths", () => {
    const prompt = buildConsultPromptFromParts([
      { type: "text", text: "  Review the auth race  ", synthetic: false },
      { type: "text", text: "ignored synthetic", synthetic: true },
      { type: "file", filename: "auth.ts", source: { path: "/repo/src/auth.ts" } },
      { type: "agent", name: "codex" },
    ])
    expect(prompt).toContain("Review the auth race")
    expect(prompt).toContain("/repo/src/auth.ts")
    expect(prompt).not.toContain("ignored synthetic")
  })

  test("buildConsultPromptFromParts falls back to files only", () => {
    const prompt = buildConsultPromptFromParts([{ type: "file", filename: "a.ts", source: { path: "/a.ts" } }])
    expect(prompt).toBe("Referenced files:\n- /a.ts")
  })

  test("direct Pro prompts can omit path references because files are passed separately", () => {
    expect(
      buildConsultPromptFromParts(
        [
          { type: "text", text: "Review this" },
          { type: "file", filename: "auth.ts", source: { path: "/repo/src/auth.ts" } },
        ],
        false,
      ),
    ).toBe("Review this")
  })

  test("follow-up synthetic mentions advisors and forbids re-invoke", () => {
    const text = buildConsultFollowupSynthetic(["codex", "claude"])
    expect(text).toContain("Codex")
    expect(text).toContain("Claude")
    expect(text).toContain("Do not re-invoke")
    expect(text).toContain("task_transcript")
    expect(text).toContain("read_before_summary")
  })

  test("GPT-Pro guidance does not use the CLI child-session handoff", () => {
    const text = buildConsultFollowupSynthetic(["gpt-pro"])
    expect(text).toContain("consultation_id")
    expect(text).not.toContain("external_consultation")
    expect(text).not.toContain("task_transcript")
  })

  test("each CLI consultation describes the shared handoff and transcript-reading contract", async () => {
    for (const advisor of ["codex", "claude", "grok", "dsh", "pi", "cline", "droid", "qoder", "antigravity", "devin"]) {
      const description = await Bun.file(new URL(`../../src/tool/${advisor}_consult.txt`, import.meta.url)).text()
      expect(description).toContain("external_consultation")
      expect(description).toContain("task_transcript")
      expect(description).toContain("read_before_summary")
      expect(description).toContain("task_id")
    }
  })
})
