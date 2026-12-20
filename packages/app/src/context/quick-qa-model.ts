export type QuickQATurn = {
  id: string
  role: "user" | "assistant"
  text: string
  createdAt: number
}

export type QuickQAAnchor = {
  sessionID: string
  directory: string
  turnID: string
  role: "user" | "assistant"
  messageID?: string
  selectedMarkdown: string
  selectedText: string
  prefix: string
  suffix: string
  messageExcerpt: string
}

export type QuickQAChannel = {
  kind?: "acp" | "cli"
  advisor: string
  model?: string
  mode?: string
}

export type QuickQAItem = {
  id: string
  anchor: QuickQAAnchor
  qaSessionID?: string
  qaDirectory?: string
  qaChannel?: QuickQAChannel
  turns: QuickQATurn[]
  createdAt: number
  updatedAt: number
}

export type QuickQAState = {
  items: QuickQAItem[]
  deleted?: Record<string, number>
}

const MAX_EXCERPT_CHARS = 4000
const CONTEXT_PAD_CHARS = 48

export function normalizeSnippet(text: string, maxLength = 80): string {
  const compact = text.replace(/\s+/g, " ").trim()
  if (compact.length <= maxLength) return compact
  return `${compact.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

export function quickQASnippet(item: Pick<QuickQAItem, "anchor">, maxLength = 64): string {
  const source = item.anchor.selectedText || item.anchor.selectedMarkdown
  return normalizeSnippet(source, maxLength)
}

export function quickQATitle(item: Pick<QuickQAItem, "anchor" | "turns">, maxLength = 72): string {
  const firstQuestion = item.turns.find((t) => t.role === "user")?.text
  if (firstQuestion) return normalizeSnippet(firstQuestion, maxLength)
  return quickQASnippet(item, maxLength)
}

export function buildQuickQAPrompt(anchor: QuickQAAnchor, question: string): string {
  const snippet = (anchor.selectedMarkdown || anchor.selectedText).trim()
  const excerpt = anchor.messageExcerpt.trim().slice(0, MAX_EXCERPT_CHARS)
  const sections: string[] = [
    "You are answering a quick inline question about a selected excerpt from a conversation message. Be clear, direct, and concise.",
    "",
    "<selected_excerpt>",
    snippet,
    "</selected_excerpt>",
  ]
  if (excerpt && excerpt !== snippet) {
    sections.push("", "<surrounding_message>", excerpt, "</surrounding_message>")
  }
  sections.push("", "<user_question>", question.trim(), "</user_question>")
  return sections.join("\n")
}

export function formatQuickQAPreview(item: QuickQAItem, labels?: { quote?: string; question?: string; answer?: string }): string {
  const quoteLabel = labels?.quote ?? "Selected"
  const qLabel = labels?.question ?? "Q"
  const aLabel = labels?.answer ?? "A"
  const snippet = (item.anchor.selectedMarkdown || item.anchor.selectedText).trim()
  const quoted = snippet
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")
  const parts: string[] = [`**${quoteLabel}**\n\n${quoted}`]
  for (const turn of item.turns) {
    if (!turn.text.trim()) continue
    const prefix = turn.role === "user" ? `**${qLabel}:** ` : `**${aLabel}:**\n\n`
    parts.push(`${prefix}${turn.text.trim()}`)
  }
  return parts.join("\n\n---\n\n")
}

export function matchQuickQAForBubble(
  items: readonly QuickQAItem[],
  sessionID: string,
  turnID: string | undefined,
  role: "user" | "assistant" | undefined,
  messageID?: string,
): QuickQAItem[] {
  if (!turnID && !messageID) return []
  return items.filter((item) => {
    if (item.anchor.sessionID !== sessionID) return false
    if (role && item.anchor.role !== role) return false
    if (turnID && item.anchor.turnID === turnID) return true
    if (messageID && item.anchor.messageID && item.anchor.messageID === messageID) return true
    return false
  })
}

export function migrateQuickQAState(raw: unknown): QuickQAState {
  if (!raw || typeof raw !== "object") return { items: [] }
  const items = (raw as { items?: unknown }).items
  if (!Array.isArray(items)) return { items: [] }
  const valid: QuickQAItem[] = []
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue
    const candidate = entry as Partial<QuickQAItem>
    if (typeof candidate.id !== "string" || !candidate.anchor || typeof candidate.anchor !== "object") continue
    const anchor = candidate.anchor as Partial<QuickQAAnchor>
    if (typeof anchor.sessionID !== "string" || typeof anchor.turnID !== "string") continue
    const role = anchor.role === "user" || anchor.role === "assistant" ? anchor.role : "assistant"
    const turns = Array.isArray(candidate.turns)
      ? candidate.turns.filter(
          (t): t is QuickQATurn =>
            !!t &&
            typeof t === "object" &&
            typeof (t as QuickQATurn).id === "string" &&
            ((t as QuickQATurn).role === "user" || (t as QuickQATurn).role === "assistant") &&
            typeof (t as QuickQATurn).text === "string",
        )
      : []
    valid.push({
      id: candidate.id,
      anchor: {
        sessionID: anchor.sessionID,
        directory: typeof anchor.directory === "string" ? anchor.directory : "",
        turnID: anchor.turnID,
        role,
        messageID: typeof anchor.messageID === "string" ? anchor.messageID : undefined,
        selectedMarkdown: typeof anchor.selectedMarkdown === "string" ? anchor.selectedMarkdown : "",
        selectedText: typeof anchor.selectedText === "string" ? anchor.selectedText : "",
        prefix: typeof anchor.prefix === "string" ? anchor.prefix : "",
        suffix: typeof anchor.suffix === "string" ? anchor.suffix : "",
        messageExcerpt: typeof anchor.messageExcerpt === "string" ? anchor.messageExcerpt : "",
      },
      qaSessionID: typeof candidate.qaSessionID === "string" ? candidate.qaSessionID : undefined,
      qaDirectory: typeof candidate.qaDirectory === "string" ? candidate.qaDirectory : undefined,
      qaChannel:
        candidate.qaChannel &&
        typeof candidate.qaChannel === "object" &&
        typeof (candidate.qaChannel as Partial<QuickQAChannel>).advisor === "string"
          ? {
              kind:
                (candidate.qaChannel as Partial<QuickQAChannel>).kind === "cli" ||
                (candidate.qaChannel as Partial<QuickQAChannel>).kind === "acp"
                  ? (candidate.qaChannel as Partial<QuickQAChannel>).kind
                  : undefined,
              advisor: (candidate.qaChannel as QuickQAChannel).advisor,
              model:
                typeof (candidate.qaChannel as Partial<QuickQAChannel>).model === "string"
                  ? (candidate.qaChannel as QuickQAChannel).model
                  : undefined,
              mode:
                typeof (candidate.qaChannel as Partial<QuickQAChannel>).mode === "string"
                  ? (candidate.qaChannel as QuickQAChannel).mode
                  : undefined,
            }
          : undefined,
      turns,
      createdAt: typeof candidate.createdAt === "number" ? candidate.createdAt : Date.now(),
      updatedAt: typeof candidate.updatedAt === "number" ? candidate.updatedAt : Date.now(),
    })
  }
  const rawDeleted = (raw as { deleted?: unknown }).deleted
  const deleted: Record<string, number> = {}
  if (rawDeleted && typeof rawDeleted === "object" && !Array.isArray(rawDeleted)) {
    for (const [id, ts] of Object.entries(rawDeleted as Record<string, unknown>)) {
      if (typeof ts === "number" && Number.isFinite(ts)) deleted[id] = ts
    }
  }
  return { items: valid, ...(Object.keys(deleted).length ? { deleted } : {}) }
}

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000

export function mergeQuickQAStates(local: QuickQAState, remote: QuickQAState, now = Date.now()): QuickQAState {
  const byId = new Map<string, QuickQAItem>()
  const consider = (item: QuickQAItem) => {
    const prev = byId.get(item.id)
    if (!prev) {
      byId.set(item.id, item)
      return
    }
    if (
      item.updatedAt > prev.updatedAt ||
      (item.updatedAt === prev.updatedAt && item.turns.length > prev.turns.length)
    ) {
      byId.set(item.id, item)
    }
  }
  for (const item of remote.items) consider(item)
  for (const item of local.items) consider(item)

  const deleted: Record<string, number> = {}
  const recordDeleted = (source?: Record<string, number>) => {
    if (!source) return
    for (const [id, ts] of Object.entries(source)) {
      if (typeof ts !== "number" || !Number.isFinite(ts)) continue
      if (now - ts > TOMBSTONE_TTL_MS) continue
      deleted[id] = Math.max(deleted[id] ?? 0, ts)
    }
  }
  recordDeleted(remote.deleted)
  recordDeleted(local.deleted)

  const items: QuickQAItem[] = []
  for (const item of byId.values()) {
    const delTs = deleted[item.id] ?? 0
    if (delTs >= item.updatedAt) continue
    items.push(item)
  }
  items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  return {
    items,
    ...(Object.keys(deleted).length ? { deleted } : {}),
  }
}

type TextRun = {
  node: Text
  start: number
  end: number
}

function isIgnoredTextNode(node: Text): boolean {
  const parent = node.parentElement
  if (!parent) return true
  if (parent.closest('button, script, style, svg, .katex-mathml, [data-slot="user-message-meta"], [data-quick-qa-overlay]')) {
    return true
  }
  return false
}

function collectTextRuns(container: HTMLElement): { text: string; runs: TextRun[] } {
  const runs: TextRun[] = []
  let text = ""
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    const node = current as Text
    const value = node.nodeValue ?? ""
    if (value && !isIgnoredTextNode(node)) {
      const start = text.length
      text += value
      runs.push({ node, start, end: text.length })
    }
    current = walker.nextNode()
  }
  return { text, runs }
}

function rangeOffsetInRuns(runs: TextRun[], container: Node, offset: number): number | undefined {
  if (container.nodeType === Node.TEXT_NODE) {
    const found = runs.find((run) => run.node === container)
    if (found) return found.start + Math.max(0, Math.min(offset, found.end - found.start))
  }
  // Element boundary: find the first run inside or after (container, offset).
  const probe = document.createRange()
  try {
    probe.setStart(container, offset)
    probe.collapse(true)
  } catch {
    return undefined
  }
  for (const run of runs) {
    const cmp = probe.comparePoint(run.node, 0)
    if (cmp <= 0) return run.start
  }
  return runs.at(-1)?.end
}

export function extractSelectionContext(
  range: Range,
  container: HTMLElement,
): { selectedText: string; prefix: string; suffix: string; messageExcerpt: string } {
  const { text, runs } = collectTextRuns(container)
  const rawSelected = range.toString().trim()
  const startOffset = rangeOffsetInRuns(runs, range.startContainer, range.startOffset)
  const endOffset = rangeOffsetInRuns(runs, range.endContainer, range.endOffset)
  if (startOffset !== undefined && endOffset !== undefined && endOffset >= startOffset) {
    const slice = text.slice(startOffset, endOffset).trim()
    const selectedText = slice || rawSelected
    const prefix = text.slice(Math.max(0, startOffset - CONTEXT_PAD_CHARS), startOffset)
    const suffix = text.slice(endOffset, Math.min(text.length, endOffset + CONTEXT_PAD_CHARS))
    return {
      selectedText,
      prefix,
      suffix,
      messageExcerpt: text.slice(0, MAX_EXCERPT_CHARS),
    }
  }
  return {
    selectedText: rawSelected,
    prefix: "",
    suffix: "",
    messageExcerpt: text.slice(0, MAX_EXCERPT_CHARS),
  }
}

function positionForOffset(runs: TextRun[], offset: number, preferEnd: boolean): { node: Text; offset: number } | undefined {
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    if (preferEnd) {
      if (offset >= run.start && offset <= run.end) {
        return { node: run.node, offset: offset - run.start }
      }
    } else if (offset >= run.start && offset < run.end) {
      return { node: run.node, offset: offset - run.start }
    }
  }
  const last = runs.at(-1)
  if (!last) return undefined
  return { node: last.node, offset: last.end - last.start }
}

function commonSuffixScore(a: string, b: string): number {
  let score = 0
  const max = Math.min(a.length, b.length)
  for (let i = 1; i <= max; i++) {
    if (a[a.length - i] !== b[b.length - i]) break
    score++
  }
  return score
}

function commonPrefixScore(a: string, b: string): number {
  let score = 0
  const max = Math.min(a.length, b.length)
  for (let i = 0; i < max; i++) {
    if (a[i] !== b[i]) break
    score++
  }
  return score
}

export function findSelectionRangeInContainer(
  container: HTMLElement,
  anchor: Pick<QuickQAAnchor, "selectedText" | "selectedMarkdown" | "prefix" | "suffix">,
): Range | undefined {
  // First try exact KaTeX formula match if the selection is a single math expression.
  const trimmedMd = anchor.selectedMarkdown.trim()
  if ((trimmedMd.startsWith("$$") && trimmedMd.endsWith("$$")) || (trimmedMd.startsWith("$") && trimmedMd.endsWith("$"))) {
    const tex = trimmedMd.replace(/^\$\$?|\$\$?$/g, "").trim()
    if (tex) {
      const mathNodes = container.querySelectorAll<HTMLElement>("[data-opencode-math-tex], .katex")
      for (const node of mathNodes) {
        const source =
          node.getAttribute("data-opencode-math-tex") ??
          node.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
        if (source && source.trim() === tex) {
          const range = document.createRange()
          const target = node.closest(".katex-display") ?? node
          range.selectNode(target)
          return range
        }
      }
    }
  }

  const needle = anchor.selectedText.trim()
  if (!needle) return undefined
  const { text, runs } = collectTextRuns(container)
  if (!runs.length) return undefined

  const matches: number[] = []
  let cursor = 0
  while (cursor <= text.length - needle.length) {
    const idx = text.indexOf(needle, cursor)
    if (idx === -1) break
    matches.push(idx)
    cursor = idx + Math.max(1, needle.length)
  }

  let bestStart = -1
  let bestEnd = -1

  if (matches.length === 1) {
    bestStart = matches[0]
    bestEnd = bestStart + needle.length
  } else if (matches.length > 1) {
    let bestScore = -1
    for (const idx of matches) {
      const before = text.slice(Math.max(0, idx - CONTEXT_PAD_CHARS), idx)
      const after = text.slice(idx + needle.length, idx + needle.length + CONTEXT_PAD_CHARS)
      const score = commonSuffixScore(before, anchor.prefix) + commonPrefixScore(after, anchor.suffix)
      if (score > bestScore) {
        bestScore = score
        bestStart = idx
        bestEnd = idx + needle.length
      }
    }
  } else {
    // Fallback: collapse whitespace and match on normalized text with index map.
    const normChars: string[] = []
    const origIndex: number[] = []
    let prevSpace = false
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (/\s/.test(ch)) {
        if (!prevSpace && normChars.length > 0) {
          normChars.push(" ")
          origIndex.push(i)
        }
        prevSpace = true
      } else {
        normChars.push(ch)
        origIndex.push(i)
        prevSpace = false
      }
    }
    const normText = normChars.join("")
    const normNeedle = needle.replace(/\s+/g, " ").trim()
    const idx = normText.indexOf(normNeedle)
    if (idx !== -1) {
      bestStart = origIndex[idx]
      const lastNorm = idx + normNeedle.length - 1
      bestEnd = (origIndex[lastNorm] ?? bestStart) + 1
    }
  }

  if (bestStart < 0 || bestEnd <= bestStart) return undefined
  const startPos = positionForOffset(runs, bestStart, false)
  const endPos = positionForOffset(runs, bestEnd, true)
  if (!startPos || !endPos) return undefined

  const range = document.createRange()
  try {
    range.setStart(startPos.node, startPos.offset)
    range.setEnd(endPos.node, endPos.offset)
    return range
  } catch {
    return undefined
  }
}
