import { expect, test } from "bun:test"
import { previewBlocks } from "./preview-blocks"

test("preview defers later paragraphs without splitting fenced code or math", () => {
  const code = "\n\n```ts\n" + "const x = 1\n".repeat(100) + "```\n\n"
  const math = `$$\n${"x + ".repeat(260)}\n\ny\n$$`
  const source = "paragraph\n\n".repeat(160) + code + math + "\n\n**last**"
  const blocks = previewBlocks(source)
  expect(blocks.join("")).toBe(source)
  expect(blocks.length).toBeGreaterThan(2)
  expect(blocks.some((block) => block.includes(code.trim()))).toBe(true)
  expect(blocks.some((block) => block.includes(math))).toBe(true)
})

test("short previews and documents with reference links stay together", () => {
  for (const text of ["**hello**", "[read][ref]\n\n".repeat(200) + "[ref]: https://example.org"]) {
    expect(previewBlocks(text)).toEqual([text])
  }
})
