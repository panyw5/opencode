export type MathRegion = {
  // Offset right after the opening delimiter.
  start: number
  // Offset of the closing delimiter, or the text length when unclosed.
  end: number
  // `inline` for `$...$` and `\(...\)`, `display` for `$$...$$` and `\[...\]`.
  mode: "inline" | "display"
}

type Open = { close: string; mode: MathRegion["mode"]; start: number }

/**
 * Returns the math region that contains `caret`, or undefined when the caret
 * is in plain text or Markdown code. Unclosed regions count, so typing
 * `$\fr` completes before the closing `$` exists.
 */
export function mathRegionAt(text: string, caret: number): MathRegion | undefined {
  let open: Open | undefined
  let i = 0
  while (i < caret) {
    const char = text[i]
    if (!open && char === "`") {
      const fence = text.startsWith("```", i) ? "```" : "`"
      const close = text.indexOf(fence, i + fence.length)
      if (close === -1) {
        // An unmatched backtick is literal text.
        i += fence.length
        continue
      }
      if (close + fence.length > caret) return undefined
      i = close + fence.length
      continue
    }
    if (char === "\\") {
      const next = text[i + 1]
      if (!open && (next === "(" || next === "[")) {
        open =
          next === "("
            ? { close: "\\)", mode: "inline", start: i + 2 }
            : { close: "\\]", mode: "display", start: i + 2 }
      } else if (open && (next === ")" || next === "]") && open.close === `\\${next}`) {
        open = undefined
      }
      // Skip the escaped character (covers `\$` and `\\`).
      i += 2
      continue
    }
    if (char === "$") {
      const double = text[i + 1] === "$"
      if (!open) {
        open = double ? { close: "$$", mode: "display", start: i + 2 } : { close: "$", mode: "inline", start: i + 1 }
        i += double ? 2 : 1
        continue
      }
      if (open.close === "$$" && double) {
        open = undefined
        i += 2
        continue
      }
      if (open.close === "$") {
        open = undefined
        i += 1
        continue
      }
    }
    i += 1
  }
  if (!open || caret < open.start) return undefined
  return { start: open.start, end: closingAt(text, caret, open.close), mode: open.mode }
}

function closingAt(text: string, from: number, close: string) {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") {
      if (close.startsWith("\\") && text.startsWith(close, i)) return i
      i++
      continue
    }
    if (text.startsWith(close, i)) return i
  }
  return text.length
}
