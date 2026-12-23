const HTML_TAG_RE = /<(\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)??)>/g
const FENCE_OPEN_RE = /^(?:[ \t]*>[ \t]?)*[ \t]*(`{3,}|~{3,})(.*)$/

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++
  return backslashes % 2 === 1
}

function findInlineCodeEnd(text: string, start: number): number | undefined {
  if (text[start] !== "`" || isEscaped(text, start)) return undefined
  let ticks = 0
  while (text[start + ticks] === "`") ticks++
  let i = start + ticks
  while (i < text.length) {
    if (text[i] !== "`") {
      i++
      continue
    }
    let run = 0
    while (text[i + run] === "`") run++
    if (run === ticks) return i + run
    i += run
  }
  return undefined
}

function escapeHtmlTags(text: string): string {
  return text.replace(HTML_TAG_RE, "&lt;$1&gt;")
}

function preserveLineBreaks(text: string): string {
  return text.replace(/\n/g, "  \n")
}

function transformProse(text: string): string {
  let out = ""
  let from = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "`") continue
    const end = findInlineCodeEnd(text, i)
    if (end === undefined) {
      while (text[i + 1] === "`") i++
      continue
    }
    if (i > from) out += preserveLineBreaks(escapeHtmlTags(text.slice(from, i)))
    out += text.slice(i, end)
    i = end - 1
    from = end
  }
  if (from < text.length) out += preserveLineBreaks(escapeHtmlTags(text.slice(from)))
  return out
}

/**
 * Prepare raw user message text for Markdown rendering:
 * - Escape raw HTML tags in prose so they display literally instead of being parsed as DOM.
 * - Preserve single line breaks in prose by turning `\n` into Markdown hard breaks (`  \n`).
 * - Leave fenced code blocks (``` / ~~~) and inline code spans (`...`) untouched so code is not
 *   double-escaped into `&lt;` / `&gt;` or polluted with trailing spaces.
 */
export function formatUserMessageMarkdown(input: string): string {
  const lines = input.split("\n")
  const out: string[] = []
  let prose: string[] = []
  let fenceChar = ""
  let fenceSize = 0

  const flushProse = () => {
    if (prose.length === 0) return
    out.push(transformProse(prose.join("\n")))
    prose = []
  }

  for (const line of lines) {
    if (!fenceChar) {
      const match = line.match(FENCE_OPEN_RE)
      if (match) {
        const marker = match[1]!
        const info = match[2]!
        // CommonMark: backtick fence info strings cannot contain backticks.
        if (marker[0] !== "`" || !info.includes("`")) {
          flushProse()
          fenceChar = marker[0]!
          fenceSize = marker.length
          out.push(line)
          continue
        }
      }
      prose.push(line)
      continue
    }

    out.push(line)
    const closeRe = new RegExp(`^(?:[ \\t]*>[ \\t]?)*[ \\t]*${fenceChar}{${fenceSize},}[ \\t]*$`)
    if (closeRe.test(line)) {
      fenceChar = ""
      fenceSize = 0
    }
  }

  flushProse()
  return out.join("\n")
}
