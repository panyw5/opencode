import { checksum } from "@opencode-ai/core/util/encode"

type Entry = Readonly<{ hash: string; source: string; html: string; htmlHash: string; chars: number }>
const rendererScopes = new WeakMap<object, number>()
let rendererSequence = 0

export const MARKDOWN_HTML_CACHE_DEFAULT_LIMIT = 600
export const MARKDOWN_HTML_CACHE_DEFAULT_MAX_CHARS = 16 * 1024 * 1024
export const MARKDOWN_HTML_CACHE_DEFAULT_MAX_ENTRY_CHARS = 4 * 1024 * 1024

export function markdownRendererScope(renderer: object) {
  const hit = rendererScopes.get(renderer)
  if (hit !== undefined) return hit
  const id = ++rendererSequence
  rendererScopes.set(renderer, id)
  return id
}

export class MarkdownHtmlCache {
  protected entries = new Map<string, Entry>()
  private verified = new WeakSet<Entry>()
  private latest = new Map<string, { source: string; ticket: number; chars: number }>()
  private inflight = new Map<string, Promise<unknown>>()
  private sequence = 0
  private totalChars = 0
  private totalLatestChars = 0
  constructor(
    private limit = MARKDOWN_HTML_CACHE_DEFAULT_LIMIT,
    private maxChars = MARKDOWN_HTML_CACHE_DEFAULT_MAX_CHARS,
    private maxEntryChars = MARKDOWN_HTML_CACHE_DEFAULT_MAX_ENTRY_CHARS,
  ) {}

  private deleteEntry(key: string) {
    const existing = this.entries.get(key)
    if (!existing) return
    this.entries.delete(key)
    this.totalChars = Math.max(0, this.totalChars - existing.chars)
  }

  private deleteLatest(key: string) {
    const existing = this.latest.get(key)
    if (!existing) return
    this.latest.delete(key)
    this.totalLatestChars = Math.max(0, this.totalLatestChars - existing.chars)
  }

  // Registers an in-flight render for `key` so a component mounting mid-render
  // can join it instead of painting a raw-text fallback first.
  track(key: string, promise: Promise<unknown>) {
    this.inflight.set(key, promise)
    void promise.finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key)
    })
  }

  pending(key: string) {
    return this.inflight.get(key)
  }

  begin(key: string, hash: string, source = hash) {
    const ticket = ++this.sequence
    this.deleteLatest(key)
    const chars = source.length
    this.latest.set(key, { source, ticket, chars })
    this.totalLatestChars += chars
    while (this.latest.size > this.limit || (this.latest.size > 1 && this.totalLatestChars > this.maxChars)) {
      const oldest = this.latest.keys().next().value
      if (oldest === undefined) break
      this.deleteLatest(oldest)
    }
    return ticket
  }

  // A damaged entry is a new object identity, so the once-per-entry checksum
  // still catches corruption on the next read while repeat hits stay O(1).
  private integrity(entry: Entry) {
    if (this.verified.has(entry)) return true
    if (entry.htmlHash !== (checksum(entry.html) ?? "empty")) return false
    this.verified.add(entry)
    return true
  }

  get(key: string, hash: string, source = hash): string | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return
    if (
      !entry ||
      typeof entry.html !== "string" ||
      typeof entry.hash !== "string" ||
      entry.hash !== hash ||
      entry.source !== source ||
      !this.integrity(entry)
    ) {
      this.deleteEntry(key)
      console.debug(`[markdown-cache] discard key=${key} reason=integrity-or-source`)
      return
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.html
  }

  set(
    key: string,
    hash: string,
    html: string,
    options: { streaming?: boolean; fallback?: boolean; ticket?: number; source?: string } = {},
  ) {
    if (
      options.streaming ||
      options.fallback ||
      !key ||
      typeof hash !== "string" ||
      !hash ||
      typeof html !== "string"
    ) {
      if (options.fallback) console.debug(`[markdown-cache] skip key=${key} reason=render-fallback`)
      return false
    }
    const source = options.source ?? hash
    if (options.ticket !== undefined) {
      const latest = this.latest.get(key)
      if (
        !latest ||
        latest.source !== source ||
        !Number.isSafeInteger(options.ticket) ||
        options.ticket <= 0 ||
        options.ticket > latest.ticket
      ) {
        console.debug(`[markdown-cache] skip key=${key} reason=stale-render`)
        return false
      }
    } else {
      this.begin(key, hash, source)
    }
    const chars = source.length + html.length
    if (chars > this.maxEntryChars || chars > this.maxChars) {
      this.deleteEntry(key)
      console.debug(`[markdown-cache] skip key=${key} reason=size-budget chars=${chars}`)
      return false
    }
    this.deleteEntry(key)
    this.entries.set(key, Object.freeze({ hash, source, html, htmlHash: checksum(html) ?? "empty", chars }))
    this.totalChars += chars
    while (this.entries.size > this.limit || this.totalChars > this.maxChars) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.deleteEntry(oldest)
    }
    return true
  }

  get size() {
    return this.entries.size
  }

  get chars() {
    return this.totalChars
  }
}

export const markdownHtmlCache = new MarkdownHtmlCache()

export async function renderMarkdownWithFallback(input: {
  render: () => string | Promise<string>
  fallback: () => string | Promise<string>
  onError?: (error: unknown) => void
  timeout?: number
}): Promise<{ html: string; fallback: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const fallback = async () => ({ html: await input.fallback(), fallback: true })
  const render = Promise.resolve()
    .then(input.render)
    .then((html) => ({ html, fallback: false }))
    .catch((error) => {
      input.onError?.(error)
      return fallback()
    })
  try {
    return await Promise.race([
      render,
      new Promise<{ html: string; fallback: boolean }>((resolve, reject) => {
        timer = setTimeout(() => {
          input.onError?.(new Error("Markdown render timed out"))
          void fallback().then(resolve, reject)
        }, input.timeout ?? 8_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
