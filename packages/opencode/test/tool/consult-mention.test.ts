import { describe, expect, test } from "bun:test"
import { pathToFileURL } from "url"
import {
  buildConsultMentionGuidance,
  consultMentionFor,
  gptProBackgroundChoice,
  gptProMentionFiles,
  CONSULT_MENTION_IDS,
  isAnyConsultMention,
  isConsultMention,
  isConsultTool,
  parseConsultMention,
} from "../../src/tool/consult-mention"

describe("consult-mention", () => {
  test("guidance maps each external mention once and tells the current agent to compose the prompt", () => {
    const guidance = buildConsultMentionGuidance(["codex", "claude", "codex", "explore"])
    expect(guidance.match(/codex_consult/g)).toHaveLength(1)
    expect(guidance).toContain("claude_consult")
    expect(guidance).not.toContain("explore")
    expect(guidance).not.toContain("gpt_pro_consult")
    expect(guidance).toContain("in your own words")
    expect(guidance).toContain("permission_mode=workspace-write")
    expect(buildConsultMentionGuidance(["explore"])).toBe("")
  })
  test("@gpt-pro produces call guidance instead of forwarding the user's message", () => {
    const guidance = buildConsultMentionGuidance(["gpt-pro"], {
      gptProFiles: { paths: ["/repo/Refs/a.md", "/repo/b.pdf"], pasted: ["pasted image.png"] },
      gptProBackground: true,
    })
    expect(guidance).toContain("call the gpt_pro_consult tool with action=consult")
    expect(guidance).toContain("Do not forward the user's message verbatim")
    expect(guidance).toContain("- /repo/Refs/a.md\n- /repo/b.pdf")
    expect(guidance).toContain("files parameter")
    expect(guidance).toContain("pasted image.png")
    expect(guidance).toContain("background=true")
    expect(guidance).toContain("do not start a replacement consultation")
  })
  test("@gpt-pro guidance omits optional lines when nothing was attached or chosen", () => {
    const guidance = buildConsultMentionGuidance(["gpt-pro"])
    expect(guidance).toContain("gpt_pro_consult")
    expect(guidance).not.toContain("background=")
    expect(guidance).not.toContain("Pasted attachments")
  })
  test("@gpt-pro respects tool exposure and the current advisor", () => {
    expect(buildConsultMentionGuidance(["gpt-pro"], { availableTools: new Set(["codex_consult"]) })).toContain(
      "gpt_pro_consult, which is not exposed",
    )
    expect(buildConsultMentionGuidance(["gpt-pro"], { currentAdvisor: "gpt-pro" })).toContain(
      "refers to the current agent",
    )
  })
  test("gptProMentionFiles separates local paths from pasted attachments", () => {
    const local = pathToFileURL("/repo/Refs/[Li] notes.md").href
    expect(
      gptProMentionFiles([
        { type: "text" },
        { type: "file", url: local, filename: "[Li] notes.md" },
        { type: "file", url: `${local}?start=1&end=3`, filename: "[Li] notes.md" },
        { type: "file", url: "data:image/png;base64,AAAA", filename: "pasted image.png" },
        { type: "file", url: "data:text/plain;base64,AAAA" },
      ]),
    ).toEqual({ paths: ["/repo/Refs/[Li] notes.md"], pasted: ["pasted image.png", "attachment"] })
  })
  test("gptProBackgroundChoice reads the composer toggle only when set", () => {
    expect(gptProBackgroundChoice([{ type: "text", metadata: { gptProBackground: false } }])).toBe(false)
    expect(gptProBackgroundChoice([{ type: "text" }, { type: "agent" }])).toBeUndefined()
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

  test("parses account-scoped mentions for multi-account advisors and injects profile directive", () => {
    expect(parseConsultMention("antigravity:fbisvlop02")).toEqual({
      id: "antigravity",
      tool: "antigravity_consult",
      label: "Antigravity",
      profile: "fbisvlop02",
    })
    expect(parseConsultMention("codex:work")).toEqual({
      id: "codex",
      tool: "codex_consult",
      label: "Codex",
      profile: "work",
    })
    expect(parseConsultMention("claude:team")).toEqual({
      id: "claude",
      tool: "claude_consult",
      label: "Claude",
      profile: "team",
    })
    expect(isAnyConsultMention("antigravity:fbisvlop02")).toBe(true)
    expect(isConsultMention("antigravity:fbisvlop02")).toBe(false)
    expect(parseConsultMention("grok:work")?.profile).toBe("work")
    expect(parseConsultMention("qoder:work")?.tool).toBe("qoder_consult")
    expect(parseConsultMention("kiro:work")).toBeUndefined()
    expect(parseConsultMention("antigravity:")).toBeUndefined()
    expect(parseConsultMention("antigravity:has space")).toBeUndefined()

    const guidance = buildConsultMentionGuidance(["antigravity:fbisvlop02", "codex:work", "dsh:team"])
    expect(guidance).toContain('For @antigravity:fbisvlop02, use the antigravity_consult tool with profile="fbisvlop02"')
    expect(guidance).toContain('For @codex:work, use the codex_consult tool with profile="work"')
    // dsh_consult's `profile` is the DSH boot profile, so accounts use `account`.
    expect(guidance).toContain('For @dsh:team, use the dsh_consult tool with account="team"')

    const crossAccount = buildConsultMentionGuidance(["antigravity:fbisvlop02"], { currentAdvisor: "antigravity" })
    expect(crossAccount).toContain('antigravity_consult tool with profile="fbisvlop02"')
    expect(crossAccount).not.toContain("refers to the current agent")

    const sameBare = buildConsultMentionGuidance(["antigravity"], { currentAdvisor: "antigravity" })
    expect(sameBare).toContain("refers to the current agent")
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
