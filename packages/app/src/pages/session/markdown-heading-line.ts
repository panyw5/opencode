import { marked } from "marked"

function headingSlug(text: string) {
  return text.toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "").replace(/\s/g, "-")
}

export function markdownHeadingLine(source: string, heading: string) {
  const target = heading.toLowerCase()
  const used = new Set<string>()
  let line = 1
  for (const token of marked.lexer(source)) {
    if (token.type === "heading") {
      const text = marked.Parser.parseInline(token.tokens, { renderer: new marked.TextRenderer() })
      const base = headingSlug(text)
      let slug = base
      for (let i = 1; used.has(slug); i++) slug = `${base}-${i}`
      if (slug === target) return line
      used.add(slug)
    }
    line += token.raw.split("\n").length - 1
  }
}
