/**
 * Pure text normalization, CJK bigram extraction, query routing, exact grading,
 * and grapheme-safe highlighted snippet generation for session content search.
 */

// Hiragana, Katakana, Han, and Hangul letters (excluding punctuation/marks that
// would split a bigram token in FTS5 unicode61).
const CJK_LETTER =
  "\\u3041-\\u3096\\u309d-\\u309f\\u30a1-\\u30fa\\u30fc-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff"
const CJK_WORD_RE = new RegExp(`^[${CJK_LETTER}]{2,}$`)
const CJK_CHAR_RE = new RegExp(`[${CJK_LETTER}]`)
const CJK_RUNS_RE = new RegExp(`[${CJK_LETTER}]{2,}`, "g")
// Decomposed Hangul starts at U+1100; nothing below it can compose to a CJK letter.
const MAY_HOLD_CJK_RE = /[\u1100-\uffff]/
const CURLY_APOSTROPHES_RE = /[’‘]/g
const LATIN_DIACRITICS_RE = /[\u0300-\u036f]/g
const NON_ASCII_RE = /[^\x00-\x7f]/
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u

const MIN_TRIGRAM_LEN = 3
const EXACT_PHRASE_GAP = 16
const NEAR_WINDOW_CHARS = 180
const SNIPPET_LEAD = 24
const SNIPPET_LENGTH = 180

const segmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined

export type MatchRange = {
  start: number
  end: number
}

export type QueryPlan = {
  /** Normalized raw query (trimmed). */
  raw: string
  /** Whether the user wrapped the query in double quotes for exact phrase matching. */
  exact: boolean
  /** All search tokens in typed order (folded lowercase, NFC). */
  words: string[]
  /** Tokens eligible for trigram (>=3 chars) or CJK pair (2+ CJK chars) lookup. */
  long: string[]
  /** Shorter tokens (1-2 chars non-CJK, or single CJK char) that narrow results. */
  short: string[]
  /** Execution strategy selected for SQLite. */
  route: "trigram" | "cjk" | "scan"
  /** FTS5 MATCH expression for session_content_fts_trigram, if route === "trigram". */
  trigramMatch: string | null
  /** FTS5 MATCH expression for session_content_fts_cjk, if route === "cjk". */
  cjkMatch: string | null
  /** Folded substrings that SQL/JS must confirm are present. */
  sqlSubstrings: string[]
}

export type MessageMatch = {
  quality: number
  offset: number
  ranges: MatchRange[]
}

/** Decode backslash escapes in Markdown link labels (e.g. `\_\_init\_\_.py` -> `__init__.py`). */
function decodeLinkLabel(label: string): string {
  return label.replace(/\\([!-/:-@[-`{-~])/g, "$1")
}

/**
 * Strip inline Markdown links `[label](destination)` outside inline code spans so
 * searches match text as users read it.
 */
function stripMarkdownLinks(text: string): string {
  if (!text.includes("[") || !text.includes("](")) return text
  let out = ""
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    // Skip inline code spans untouched.
    if (ch === "`") {
      let end = i + 1
      while (end < text.length && text[end] === "`") end += 1
      const ticks = end - i
      const close = text.indexOf("`".repeat(ticks), end)
      if (close !== -1) {
        out += text.slice(i, close + ticks)
        i = close + ticks
        continue
      }
      out += text.slice(i, end)
      i = end
      continue
    }
    if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
      const prefixLen = ch === "!" ? 2 : 1
      const labelStart = i + prefixLen
      const closeBracket = text.indexOf("]", labelStart)
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const lineEnd = text.indexOf("\n", labelStart)
        if (lineEnd === -1 || closeBracket < lineEnd) {
          // Find matching ')' on the same line allowing one level of balanced parens.
          let depth = 1
          let p = closeBracket + 2
          const limit = lineEnd === -1 ? text.length : lineEnd
          while (p < limit && depth > 0) {
            const c = text[p]!
            if (c === "\\") {
              p += 2
              continue
            }
            if (c === "(") depth += 1
            else if (c === ")") depth -= 1
            p += 1
          }
          if (depth === 0) {
            const label = text.slice(labelStart, closeBracket)
            out += decodeLinkLabel(label)
            i = p
            continue
          }
        }
      }
    }
    out += ch
    i += 1
  }
  return out
}

const INJECTED_CURRENT_SESSION_RE = /<current-opencode-session>[\s\S]*?<\/current-opencode-session>\s*/g
const INJECTED_SURROUNDING_MESSAGE_RE = /<surrounding_message>[\s\S]*?<\/surrounding_message>\s*/g
const QUICK_QA_PREAMBLE =
  "You are answering a quick inline question about a selected excerpt from a conversation message. Be clear, direct, and concise."
const QUICK_QA_TAGS_RE = /<\/?(?:selected_excerpt|user_question)>/g

/**
 * Strip system-injected context blocks (Quick Assistant `<current-opencode-session>`
 * snapshots and Quick Q&A `<surrounding_message>`) so repeated context injections
 * do not produce duplicate false-positive hits in global search.
 */
export function stripInjectedContext(text: string): string {
  if (!text.includes("<")) return text
  let out = text
  if (out.includes("<current-opencode-session>")) {
    out = out.replace(INJECTED_CURRENT_SESSION_RE, "")
  }
  if (out.includes("<surrounding_message>")) {
    out = out.replace(INJECTED_SURROUNDING_MESSAGE_RE, "")
  }
  if (out.includes("<selected_excerpt>") || out.includes("<user_question>")) {
    out = out.replace(QUICK_QA_PREAMBLE, "").replace(QUICK_QA_TAGS_RE, "")
  }
  return out.trim()
}

/** Readable text used for matching and snippet display. */
export function normalizeReadableText(text: string): string {
  const cleaned = stripInjectedContext(text)
  if (!cleaned) return ""
  const stripped = stripMarkdownLinks(cleaned)
  const foldedQuotes = stripped.includes("’") || stripped.includes("‘") ? stripped.replace(CURLY_APOSTROPHES_RE, "'") : stripped
  return NON_ASCII_RE.test(foldedQuotes) ? foldedQuotes.normalize("NFC") : foldedQuotes
}

/**
 * Strip Latin combining diacritics while preserving CJK / Hangul / Kana composition.
 * Used for both trigram index storage and query folding so accented Latin matches
 * consistently even on SQLite builds without `trigram remove_diacritics 1`.
 */
export function foldLatinDiacritics(text: string): string {
  if (!NON_ASCII_RE.test(text)) return text.toLowerCase()
  let out = ""
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    const code = ch.charCodeAt(0)
    if (code < 0x80) {
      out += ch.toLowerCase()
    } else if ((code >= 0x00c0 && code <= 0x024f) || (code >= 0x1e00 && code <= 0x1eff)) {
      const stripped = ch.normalize("NFD").replace(LATIN_DIACRITICS_RE, "").toLowerCase()
      out += stripped.length === 1 ? stripped : ch.toLowerCase()[0] ?? ch
    } else {
      const lower = ch.toLowerCase()
      out += lower.length === 1 ? lower : ch
    }
  }
  return out
}

/** Text written into `session_content_fts_trigram`. */
export function foldIndexText(readableText: string): string {
  return foldLatinDiacritics(readableText)
}

/** Whether `token` consists of 2+ CJK letters covered by the bigram index. */
export function isCjkWord(token: string): boolean {
  return CJK_WORD_RE.test(token)
}

/** Whether `token` contains any CJK letter. */
export function hasCjkChar(token: string): boolean {
  return CJK_CHAR_RE.test(token)
}

/**
 * Extract unique adjacent 2-character CJK pairs separated by spaces, or `null`
 * when the text contains no 2+ character CJK runs.
 */
export function cjkSearchPairs(text: string): string | null {
  if (!MAY_HOLD_CJK_RE.test(text)) return null
  const seen = new Set<number>()
  const pairs: string[] = []
  const normalized = text.normalize("NFC")
  for (const match of normalized.matchAll(CJK_RUNS_RE)) {
    const run = match[0]
    for (let i = 1; i < run.length; i += 1) {
      const key = (run.charCodeAt(i - 1) << 16) | run.charCodeAt(i)
      if (!seen.has(key)) {
        seen.add(key)
        pairs.push(run.slice(i - 1, i + 1))
      }
    }
  }
  return pairs.length === 0 ? null : pairs.join(" ")
}

function quoteFtsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`
}

/**
 * Parse a user search query and choose the optimal SQLite retrieval path:
 * - `trigram`: all primary terms have >= 3 characters (fast substring + 3+ CJK).
 * - `cjk`: query includes a 2-char CJK word (uses the CJK bigram index).
 * - `scan`: query only has 1-2 char non-CJK terms or a single CJK character.
 */
export function buildQueryPlan(rawQuery: string): QueryPlan | null {
  const trimmed = rawQuery.trim()
  if (!trimmed) return null

  const exact = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
  const unwrapped = exact ? trimmed.slice(1, -1).trim() : trimmed
  if (!unwrapped) return null

  const normalized = foldLatinDiacritics(unwrapped.replace(CURLY_APOSTROPHES_RE, "'").normalize("NFC"))
  const words = normalized.split(/\s+/).filter(Boolean)
  if (words.length === 0) return null

  const long: string[] = []
  const short: string[] = []
  for (const word of words) {
    const len = Array.from(word).length
    if (len >= MIN_TRIGRAM_LEN || (len === 2 && isCjkWord(word))) {
      long.push(word)
    } else {
      short.push(word)
    }
  }

  // Case 1: Every primary token has >= 3 chars -> trigram index serves all of them.
  if (long.length > 0 && long.every((token) => Array.from(token).length >= MIN_TRIGRAM_LEN)) {
    const quoted = long.map(quoteFtsPhrase).join(" ")
    const trigramMatch =
      exact && long.length > 1
        ? `NEAR(${quoted}, ${words.join(" ").length + (words.length - 1) * EXACT_PHRASE_GAP})`
        : long.map(quoteFtsPhrase).join(" AND ")
    return {
      raw: trimmed,
      exact,
      words,
      long,
      short,
      route: "trigram",
      trigramMatch,
      cjkMatch: null,
      sqlSubstrings: short,
    }
  }

  // Case 2: At least one CJK word (length >= 2) -> CJK bigram index narrows to matching docs.
  const cjkWords = long.filter(isCjkWord)
  if (cjkWords.length > 0) {
    const pairSet = new Set<string>()
    for (const word of cjkWords) {
      for (let i = 0; i < word.length - 1; i += 1) {
        pairSet.add(word.slice(i, i + 2))
      }
    }
    const cjkPairs = Array.from(pairSet)
    const remaining = [
      ...long.filter((token) => Array.from(token).length > 2 || !cjkWords.includes(token)),
      ...short,
    ]
    return {
      raw: trimmed,
      exact,
      words,
      long,
      short,
      route: "cjk",
      trigramMatch: null,
      cjkMatch: cjkPairs.map(quoteFtsPhrase).join(" AND "),
      sqlSubstrings: remaining,
    }
  }

  // Case 3: Only 1-2 char non-CJK tokens or single CJK char -> bounded recent scan.
  return {
    raw: trimmed,
    exact,
    words,
    long,
    short,
    route: "scan",
    trigramMatch: null,
    cjkMatch: null,
    sqlSubstrings: words,
  }
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true
  const ch = text[index]!
  if (CJK_CHAR_RE.test(ch)) return true
  return !WORD_CHAR_RE.test(ch)
}

function mergeRanges(ranges: MatchRange[]): MatchRange[] {
  if (ranges.length <= 1) return ranges
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: MatchRange[] = [sorted[0]!]
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1]!
    const curr = sorted[i]!
    if (curr.start <= prev.end) {
      if (curr.end > prev.end) prev.end = curr.end
    } else {
      merged.push({ ...curr })
    }
  }
  return merged
}

/**
 * Prepare a fast matcher that verifies every token in `plan`, grades match quality
 * (exact phrase > whole word > word prefix > mid-word substring), and returns
 * character ranges for highlighting.
 */
export function createMessageMatcher(plan: QueryPlan): (readableText: string) => MessageMatch | null {
  const uniqueWords = Array.from(new Set(plan.words))
  const phraseNeedle = plan.words.join(" ")

  return (readableText: string): MessageMatch | null => {
    const folded = foldLatinDiacritics(readableText)

    // Verify exact phrase when quoted.
    let exactOffset = -1
    if (plan.exact && plan.words.length > 1) {
      const escaped = plan.words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\p{P}]{1,4}")
      const re = new RegExp(escaped, "u")
      const hit = re.exec(folded)
      if (!hit) return null
      exactOffset = hit.index
    }

    const tokenPositions: Array<{ token: string; positions: number[]; bestQuality: number }> = []
    const allRanges: MatchRange[] = []

    for (const token of uniqueWords) {
      const positions: number[] = []
      let bestQuality = 0
      const tokenIsCjk = hasCjkChar(token)
      let from = 0
      while (from <= folded.length - token.length) {
        const idx = folded.indexOf(token, from)
        if (idx === -1) break
        positions.push(idx)
        const end = idx + token.length
        allRanges.push({ start: idx, end })

        let q: number
        if (tokenIsCjk) {
          q = 1.0
        } else {
          const startBoundary = isWordBoundary(folded, idx - 1)
          const endBoundary = isWordBoundary(folded, end)
          if (startBoundary && endBoundary) q = 1.0
          else if (startBoundary) q = 0.72
          else q = 0.48
        }
        if (q > bestQuality) bestQuality = q
        from = idx + Math.max(1, token.length)
        // Cap per-token occurrences collected to keep very long messages fast.
        if (positions.length >= 64) break
      }
      if (positions.length === 0) return null
      tokenPositions.push({ token, positions, bestQuality })
    }

    // Overall base quality is the weakest token's best match quality (matches T3 Code semantics).
    let quality = Math.min(...tokenPositions.map((entry) => entry.bestQuality))

    // Phrase / proximity bonus for multi-word queries.
    let bestOffset = exactOffset !== -1 ? exactOffset : tokenPositions[0]!.positions[0]!
    if (plan.words.length > 1) {
      const directIdx = folded.indexOf(phraseNeedle)
      if (directIdx !== -1 || exactOffset !== -1) {
        quality += 0.4
        bestOffset = directIdx !== -1 ? directIdx : exactOffset
      } else {
        // Check if all tokens appear within NEAR_WINDOW_CHARS of each other.
        let bestSpan = Infinity
        let anchor = bestOffset
        for (const pos of tokenPositions[0]!.positions) {
          let minP = pos
          let maxP = pos
          let ok = true
          for (let t = 1; t < tokenPositions.length; t += 1) {
            const list = tokenPositions[t]!.positions
            let closest = list[0]!
            let bestDist = Math.abs(closest - pos)
            for (const candidate of list) {
              const dist = Math.abs(candidate - pos)
              if (dist < bestDist) {
                bestDist = dist
                closest = candidate
              }
            }
            if (bestDist > NEAR_WINDOW_CHARS) {
              ok = false
              break
            }
            if (closest < minP) minP = closest
            if (closest > maxP) maxP = closest
          }
          if (ok && maxP - minP < bestSpan) {
            bestSpan = maxP - minP
            anchor = minP
          }
        }
        if (bestSpan <= NEAR_WINDOW_CHARS) {
          quality += 0.15
          bestOffset = anchor
        }
      }
    }

    return {
      quality,
      offset: bestOffset,
      ranges: mergeRanges(allRanges),
    }
  }
}

function snapStartToGrapheme(text: string, index: number): number {
  if (index <= 0 || index >= text.length || !segmenter) return index
  const windowStart = Math.max(0, index - 16)
  const windowEnd = Math.min(text.length, index + 16)
  const seg = segmenter.segment(text.slice(windowStart, windowEnd)).containing(index - windowStart)
  if (!seg) return index
  const absStart = windowStart + seg.index
  return absStart < index ? absStart + seg.segment.length : absStart
}

function snapEndToGrapheme(text: string, index: number): number {
  if (index <= 0 || index >= text.length || !segmenter) return index
  const windowStart = Math.max(0, index - 16)
  const windowEnd = Math.min(text.length, index + 16)
  const seg = segmenter.segment(text.slice(windowStart, windowEnd)).containing(index - windowStart)
  if (!seg) return index
  return windowStart + seg.index
}

/**
 * Build a clean, single-line snippet centered around `matchOffset` with `<mark>…</mark>`
 * around every matched range inside the window. Safe for CJK, emoji, and Markdown.
 */
export function buildHighlightedSnippet(
  readableText: string,
  matchOffset: number,
  ranges: ReadonlyArray<MatchRange>,
): string {
  const rawStart = Math.max(0, matchOffset - SNIPPET_LEAD)
  let start = rawStart
  if (start > 0) {
    // Prefer starting on a whitespace boundary when close to the match (Latin text).
    const ws = readableText.slice(start, matchOffset).search(/\s/)
    if (ws !== -1 && ws <= 16) start += ws + 1
    start = snapStartToGrapheme(readableText, start)
  }

  let rawEnd = Math.min(readableText.length, start + SNIPPET_LENGTH * 2)
  if (rawEnd < readableText.length) {
    rawEnd = snapEndToGrapheme(readableText, rawEnd)
  }

  // Collapse whitespace and strip bold/inline-code markers while tracking index mapping
  // so <mark> tags land on the exact characters.
  const slice = readableText.slice(start, rawEnd)
  const markMask = new Uint8Array(slice.length)
  for (const r of ranges) {
    const s = Math.max(0, r.start - start)
    const e = Math.min(slice.length, r.end - start)
    for (let i = s; i < e; i += 1) markMask[i] = 1
  }

  let out = ""
  let visibleLen = 0
  let inMark = false
  let prevSpace = true
  let truncated = rawEnd < readableText.length

  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i]!
    // Skip literal `<mark>` or `</mark>` sequences in source text by breaking the tag.
    if (ch === "`") continue
    if (ch === "*" && slice[i + 1] === "*") {
      i += 1
      continue
    }

    const isSpace = /\s/.test(ch)
    if (isSpace) {
      if (prevSpace) continue
      prevSpace = true
      if (inMark) {
        out += "</mark>"
        inMark = false
      }
      if (visibleLen >= SNIPPET_LENGTH) {
        truncated = true
        break
      }
      out += " "
      visibleLen += 1
      continue
    }

    if (visibleLen >= SNIPPET_LENGTH) {
      truncated = true
      break
    }

    prevSpace = false
    const wantMark = markMask[i] === 1
    if (wantMark && !inMark) {
      out += "<mark>"
      inMark = true
    } else if (!wantMark && inMark) {
      out += "</mark>"
      inMark = false
    }

    // Prevent raw literal `<mark>` in content from colliding with highlight delimiters.
    if (ch === "<" && (slice.startsWith("<mark>", i) || slice.startsWith("</mark>", i))) {
      out += "\u2039"
    } else {
      out += ch
    }
    visibleLen += 1
  }

  if (inMark) out += "</mark>"
  out = out.trimEnd()
  return `${start > 0 ? "…" : ""}${out}${truncated ? "…" : ""}`
}
