import { marked } from "marked"

// Keep lists, tables and fenced code intact. Reference definitions can be
// used anywhere in a document, so keep those documents in one renderer.
export function previewBlocks(text: string) {
  if (text.length <= 1400) return [text]
  const tokens = marked.lexer(text)
  if (Object.keys(tokens.links).length) return [text]
  const blocks: string[] = []
  let current = ""
  let math = false
  for (const token of tokens) {
    if (current.length >= 900 && !math && token.type !== "space") {
      blocks.push(current)
      current = ""
    }
    current += token.raw
    if (token.type !== "code" && (token.raw.match(/(?<!\\)\$\$/g)?.length ?? 0) % 2) math = !math
  }
  if (current) blocks.push(current)
  return blocks
}
