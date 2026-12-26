import { describe, expect, test } from "bun:test"
import { AcpTitle } from "@/agent-backend/acp-title"

const isDefault = (title: string) => title.startsWith("New session - ")
const DEFAULT = "New session - 2026-12-25T14:11:38.323Z"
const GUIDANCE =
  "When you need the user to choose between options, use the question tool from the opencode-tools MCP server instead of your native ask_question tool or a numbered list in chat. Continue based on the tool result."

describe("AcpTitle.isEchoTitle", () => {
  test("recognises a verbatim echo of the user text (Kiro first publish)", () => {
    expect(AcpTitle.isEchoTitle("今天几号？", ["今天几号？"])).toBe(true)
  })

  test("recognises a long prefix of the agent-facing prompt (Pi, Mistral Vibe)", () => {
    const prompt = `你好\n\n${GUIDANCE}`
    expect(AcpTitle.isEchoTitle("你好  When you need the user to choose between options, use th", ["你好", prompt])).toBe(true)
    const long = "@数学物理方法讲义/ 读一下这个讲义，提一些期末考试复习用的思考题。不需要大量计算，重点是帮助学生深刻理解一些概念，以及它们之间的联系"
    expect(AcpTitle.isEchoTitle(long.slice(0, 60), [long])).toBe(true)
    expect(AcpTitle.isEchoTitle(`${long.slice(0, 60)}...`, [long])).toBe(true)
  })

  test("keeps a short generated title even when it prefixes the prompt (Claude Code)", () => {
    expect(AcpTitle.isEchoTitle("今天星期几", ["今天星期几？请直接用一句话回答，不要调用任何工具。"])).toBe(false)
  })

  test("keeps summarised titles", () => {
    expect(AcpTitle.isEchoTitle("询问当前日期", ["今天几号？"])).toBe(false)
    expect(AcpTitle.isEchoTitle("Chinese query asking today's weekday", ["今天星期几？"])).toBe(false)
  })
})

describe("AcpTitle.decide", () => {
  test("echo is provisional, then the generated title wins and settles the round", () => {
    const round = AcpTitle.begin(["今天几号？"])
    const echo = AcpTitle.decide({ round, title: "今天几号？", current: DEFAULT, isDefault })
    expect(echo).toMatchObject({ action: "apply", kind: "echo" })
    expect(round.phase).toBe("waiting")
    const generated = AcpTitle.decide({ round, title: "询问当前日期", current: "今天几号？", isDefault })
    expect(generated).toMatchObject({ action: "apply", kind: "agent", title: "询问当前日期" })
    expect(round.phase).toBe("agent")
    expect(AcpTitle.expire(round)).toBe(false)
    const later = AcpTitle.decide({ round, title: "另一个标题", current: "询问当前日期", isDefault })
    expect(later).toMatchObject({ action: "ignore", reason: "settled-agent" })
  })

  test("OpenCode takes over when no generated title arrives, and late agent titles are ignored", () => {
    const round = AcpTitle.begin(["你好"])
    AcpTitle.recordPrompt(round, `你好\n\n${GUIDANCE}`)
    const echo = AcpTitle.decide({
      round,
      title: "你好  When you need the user to choose between options, use th",
      current: DEFAULT,
      isDefault,
    })
    expect(echo).toMatchObject({ action: "apply", kind: "echo" })
    expect(AcpTitle.expire(round)).toBe(true)
    expect(round.phase).toBe("opencode")
    expect(AcpTitle.replaceable(round, round.echo!, isDefault)).toBe(true)
    expect(AcpTitle.replaceable(round, "用户改的标题", isDefault)).toBe(false)
    const late = AcpTitle.decide({ round, title: "查询今天是星期几", current: "OpenCode 标题", isDefault })
    expect(late).toMatchObject({ action: "ignore", reason: "settled-opencode" })
  })

  test("a rename inside the window stops both the agent and OpenCode", () => {
    const round = AcpTitle.begin(["今天几号？"])
    const decision = AcpTitle.decide({ round, title: "询问当前日期", current: "用户改的标题", isDefault })
    expect(decision).toMatchObject({ action: "ignore", reason: "renamed" })
    expect(round.phase).toBe("user")
    expect(AcpTitle.expire(round)).toBe(false)
  })

  test("without a round only default titles are filled", () => {
    expect(AcpTitle.decide({ round: undefined, title: "Resumed", current: DEFAULT, isDefault })).toMatchObject({
      action: "apply",
      reason: "no-round-default",
    })
    expect(AcpTitle.decide({ round: undefined, title: "Resumed", current: "Pinned", isDefault })).toMatchObject({
      action: "ignore",
    })
  })

  test("clips long titles to 100 characters", () => {
    const round = AcpTitle.begin(["x"])
    const decision = AcpTitle.decide({ round, title: "a".repeat(150), current: DEFAULT, isDefault })
    expect(decision.action === "apply" && decision.title.length).toBe(100)
  })
})
