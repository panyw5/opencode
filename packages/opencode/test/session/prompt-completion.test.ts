import { describe, expect, test } from "bun:test"
import { SessionPromptCompletion } from "../../src/session/prompt-completion"
import type { MessageV2 } from "../../src/session/message-v2"

const message = (role: "user" | "assistant", text: string, extra: Record<string, unknown> = {}) =>
  ({
    info: { role },
    parts: [{ type: "text", text, ...extra }],
  }) as unknown as MessageV2.WithParts

describe("SessionPromptCompletion.clean", () => {
  test("keeps the first line and drops think blocks", () => {
    expect(SessionPromptCompletion.clean("<think>hmm</think> run the tests\nsecond line", "please")).toBe(
      " run the tests",
    )
  })

  test("strips an echoed draft", () => {
    expect(SessionPromptCompletion.clean("fix the bug in parser", "fix the bug")).toBe(" in parser")
  })

  test("strips an echoed last line of a multi-line draft", () => {
    expect(SessionPromptCompletion.clean("then run tests now", "step one\nthen run")).toBe(" tests now")
  })

  test("collapses a duplicated space when the draft ends with whitespace", () => {
    expect(SessionPromptCompletion.clean(" again", "try it ")).toBe("again")
  })

  test("empty draft trims and unwraps quotes", () => {
    expect(SessionPromptCompletion.clean('  "重启 dev:desktop 后试一下"  ', "")).toBe("重启 dev:desktop 后试一下")
  })

  test("removes label prefixes and code fences", () => {
    expect(SessionPromptCompletion.clean("```\nSuggestion: add logs\n```", "")).toBe("add logs")
  })

  test("drops markdown emphasis", () => {
    expect(SessionPromptCompletion.clean("发布为 **prerelease**。", "")).toBe("发布为 prerelease。")
  })

  test("returns empty for blank output", () => {
    expect(SessionPromptCompletion.clean("  \n ", "x")).toBe("")
  })

  test("caps output length", () => {
    expect(SessionPromptCompletion.clean("a".repeat(1000), "").length).toBe(SessionPromptCompletion.OUTPUT_CAP)
  })
})

describe("SessionPromptCompletion.transcript", () => {
  test("skips synthetic parts and keeps chronological order", () => {
    const out = SessionPromptCompletion.transcript([
      message("user", "first"),
      message("assistant", "hidden", { synthetic: true }),
      message("assistant", "answer"),
    ])
    expect(out).toBe("[user]\nfirst\n\n[assistant]\nanswer")
  })

  test("keeps the newest messages within the budget", () => {
    const out = SessionPromptCompletion.transcript([message("user", "old".repeat(50)), message("user", "new")], 20)
    expect(out).toBe("[user]\nnew")
  })

  test("clips long messages keeping head and tail", () => {
    const text = "H".repeat(100) + "M".repeat(2000) + "T".repeat(100)
    const out = SessionPromptCompletion.clip(text, 300)
    expect(out.startsWith("H")).toBe(true)
    expect(out.endsWith("T")).toBe(true)
    expect(out).toContain("…")
  })
})

const tool = (name: string, state: Record<string, unknown>) => ({ type: "tool", tool: name, callID: name, state })
const assistant = (...parts: unknown[]) => ({ info: { role: "assistant" }, parts }) as unknown as MessageV2.WithParts

describe("SessionPromptCompletion.toolSummary", () => {
  test("summarizes only tool calls after the last real user message", () => {
    const out = SessionPromptCompletion.toolSummary([
      message("user", "old request"),
      assistant(
        tool("read", {
          status: "completed",
          input: { filePath: "a.ts" },
          title: "a.ts",
          output: "x",
          time: { start: 0, end: 1 },
        }),
      ),
      message("user", "run the tests"),
      assistant(
        tool("bash", {
          status: "completed",
          input: { command: "bun test" },
          title: "Run tests",
          output: "line one\n 13 pass\n 2 fail \n\n",
          time: { start: 0, end: 1 },
        }),
      ),
      assistant(
        tool("edit", {
          status: "error",
          input: { filePath: "src/x.ts" },
          error: "oldString\nnot found",
          time: { start: 0, end: 1 },
        }),
      ),
      assistant(tool("bash", { status: "running", input: { command: "bun run build" }, time: { start: 0 } })),
    ])
    expect(out).toBe(
      [
        "- bash [completed] Run tests → 2 fail",
        "- edit [error] src/x.ts error: oldString not found",
        "- bash [running] bun run build",
      ].join("\n"),
    )
  })

  test("skips ANSI codes, bare brackets and opaque hashes in results; labels questions by header", () => {
    const out = SessionPromptCompletion.toolSummary([
      message("user", "release"),
      assistant(
        tool("bash", {
          status: "completed",
          input: { command: "gh release view" },
          title: "Locate draft",
          output: '\x1b[1;34m"tag"\x1b[m: "v1"\r\n' + "A".repeat(88) + "\r\n\x1b[1;38m}\x1b[m\r\n",
          time: { start: 0, end: 1 },
        }),
        tool("question", {
          status: "error",
          input: { questions: [{ header: "Publish?", question: "Publish as prerelease?" }] },
          error: "timed out",
          time: { start: 0, end: 1 },
        }),
      ),
    ])
    expect(out).toBe('- bash [completed] Locate draft → "tag": "v1"\n- question [error] Publish? error: timed out')
  })

  test("returns empty when the latest round has no tools", () => {
    expect(SessionPromptCompletion.toolSummary([message("user", "hi"), message("assistant", "hello")])).toBe("")
  })

  test("skips compacted output and keeps the newest calls within the limit", () => {
    const calls = Array.from({ length: SessionPromptCompletion.TOOL_LIMIT + 3 }, (_, i) =>
      tool("read", {
        status: "completed",
        input: { filePath: `f${i}.ts` },
        title: `f${i}.ts`,
        output: "secret",
        time: { start: 0, end: 1, compacted: 2 },
      }),
    )
    const out = SessionPromptCompletion.toolSummary([message("user", "go"), assistant(...calls)])
    const lines = out.split("\n")
    expect(lines[0]).toBe("(3 earlier calls omitted)")
    expect(lines.at(-1)).toBe(`- read [completed] f${SessionPromptCompletion.TOOL_LIMIT + 2}.ts`)
    expect(out).not.toContain("secret")
  })
})

describe("SessionPromptCompletion.request", () => {
  test("adds the tool summary section", () => {
    expect(SessionPromptCompletion.request("", "", [], "- bash [completed] ok")).toContain(
      "<latest_tool_calls>\n- bash [completed] ok\n</latest_tool_calls>",
    )
    expect(SessionPromptCompletion.request("", "")).not.toContain("latest_tool_calls")
  })

  test("marks an empty draft", () => {
    expect(SessionPromptCompletion.request("", "")).toContain("<draft/>")
    expect(SessionPromptCompletion.request("", "")).toContain("Predict the user's next message.")
  })

  test("wraps a draft", () => {
    const out = SessionPromptCompletion.request("hello", "[user]\nhi")
    expect(out).toContain("<draft>\nhello\n</draft>")
    expect(out).toContain("Continue the draft.")
  })

  test("lists rejected suggestions", () => {
    const out = SessionPromptCompletion.request("", "", ["run tests", " "])
    expect(out).toContain("- run tests")
    expect(out).not.toContain("- \n")
  })
})
