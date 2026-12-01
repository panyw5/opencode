import { expect, test } from "bun:test"
import { markdownHeadingLine } from "./markdown-heading-line"

test("resolves Chinese headings with punctuation to their source line", () => {
  const source = "# 证明\r\n\r\n```md\r\n## 3. 从 Pan–Peelaers 的反演闭式出发\r\n```\r\n\r\n## 3. 从 Pan–Peelaers 的反演闭式出发"
  expect(markdownHeadingLine(source, "3-从-panpeelaers-的反演闭式出发")).toBe(7)
  expect(markdownHeadingLine(source, "不存在")).toBeUndefined()
})

test("resolves inline formatting and duplicate headings", () => {
  const source = "**Read** `me`\n============\n\n## Read me\n"
  expect(markdownHeadingLine(source, "read-me")).toBe(1)
  expect(markdownHeadingLine(source, "read-me-1")).toBe(4)
})
