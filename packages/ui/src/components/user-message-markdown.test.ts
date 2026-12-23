import { describe, expect, test } from "bun:test"
import { formatUserMessageMarkdown } from "./user-message-markdown"

describe("formatUserMessageMarkdown", () => {
  test("preserves raw HTML tags and newlines inside fenced code blocks", () => {
    const input = [
      "@群论讲义/其它李群/slides.md 帮我把 `>` 型的 注解 改为",
      "",
      "```",
      "<div class='proof comment'>",
      "",
      "...",
      "</div>",
      "```",
      "",
      "型的注解。参考本项目其它的 slides.md 的设计",
    ].join("\n")

    const result = formatUserMessageMarkdown(input)

    expect(result).toContain("```\n<div class='proof comment'>\n\n...\n</div>\n```")
    expect(result).not.toContain("&lt;div")
    expect(result).not.toContain("&lt;/div&gt;")
  })

  test("preserves raw HTML tags inside inline code spans while escaping prose tags", () => {
    const input = "Replace `<div class='proof'>` and `` `<span>` `` with <b>bold</b>"
    const result = formatUserMessageMarkdown(input)

    expect(result).toBe("Replace `<div class='proof'>` and `` `<span>` `` with &lt;b&gt;bold&lt;/b&gt;")
  })

  test("handles triple-backtick inline code spans on a single line", () => {
    const input = "```<div class='a'></div>``` outside <section>"
    const result = formatUserMessageMarkdown(input)

    expect(result).toBe("```<div class='a'></div>``` outside &lt;section&gt;")
  })

  test("handles tilde fences and nested backtick fences", () => {
    const input = ["~~~markdown", "```html", "<div class='x'>hi</div>", "```", "~~~", "<p>prose</p>"].join("\n")
    const result = formatUserMessageMarkdown(input)

    expect(result).toBe(
      ["~~~markdown", "```html", "<div class='x'>hi</div>", "```", "~~~", "&lt;p&gt;prose&lt;/p&gt;"].join("\n"),
    )
  })

  test("preserves unclosed fenced code blocks (e.g. preview truncation)", () => {
    const input = ["intro", "```html", "<div class='proof'>", "line 2"].join("\n")
    const result = formatUserMessageMarkdown(input)

    expect(result).toBe(["intro", "```html", "<div class='proof'>", "line 2"].join("\n"))
  })

  test("preserves single line breaks in prose without adding trailing spaces inside code", () => {
    const input = ["first line", "second line", "```ts", "const a = 1", "const b = 2", "```", "third line", "fourth line"].join(
      "\n",
    )
    const result = formatUserMessageMarkdown(input)

    expect(result).toBe(
      ["first line  ", "second line", "```ts", "const a = 1", "const b = 2", "```", "third line  ", "fourth line"].join(
        "\n",
      ),
    )
  })

  test("still escapes HTML tags when backticks are unmatched or escaped", () => {
    expect(formatUserMessageMarkdown("unmatched ` <div>")).toBe("unmatched ` &lt;div&gt;")
    expect(formatUserMessageMarkdown("escaped \\`<span>\\`")).toBe("escaped \\`&lt;span&gt;\\`")
  })
})
