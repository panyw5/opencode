import { marked, type Token } from "marked"

function headingSlug(text: string) {
  return text.toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, "").replace(/\s/g, "-")
}

function inlineText(tokens: Token[] | undefined): string {
  if (!tokens) return ""
  return tokens
    .map((token) => {
      if (token.type === "text" || token.type === "codespan" || token.type === "escape") return token.text
      if (token.type === "html") return ""
      if ("tokens" in token && token.tokens) return inlineText(token.tokens)
      return token.raw
    })
    .join("")
}

export function markdownHeadingLine(source: string, heading: string) {
  const target = heading.toLowerCase()
  const used = new Set<string>()
  let line = 1
  for (const token of marked.lexer(source)) {
    if (token.type === "heading") {
      const base = headingSlug(inlineText(token.tokens))
      let slug = base
      for (let i = 1; used.has(slug); i++) slug = `${base}-${i}`
      if (slug === target) return line
      used.add(slug)
    }
    line += token.raw.split("\n").length - 1
  }
}
