import { fallbackAnchoredMarkdown, useMarked } from "../context/marked"
import { useI18n } from "../context/i18n"
import { sanitizeMarkdown } from "./markdown-sanitize"
import morphdom from "morphdom"
import { checksum } from "@opencode-ai/core/util/encode"
import { renderStreaming, type StreamRenderState } from "./markdown-stream"
import { createMarkdownFade } from "./markdown-fade"
import { markdownHtmlCache as cache, markdownRendererScope, renderMarkdownWithFallback } from "./markdown-cache"
import { applyResolvedIcon, readDocumentIconPack, refreshDomIcons, resolveIcon, type IconName } from "./icon"
import { chooseIconName } from "./file-icon"
import fileIconSprite from "./file-icons/sprite.svg"
import {
  batch,
  ComponentProps,
  createContext,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  onMount,
  splitProps,
  untrack,
  useContext,
} from "solid-js"
import { isServer } from "solid-js/web"

type Mark = Record<string, string | number | boolean | undefined>

export type MarkdownStage = "lite" | "structure" | "full"

/** A retained surface can pause Markdown DOM work without remounting its contents. */
export const MarkdownActive = createContext<() => boolean>(() => true)

/** An animating surface can defer heavy Markdown upgrades until motion settles. */
export const MarkdownPromoteActive = createContext<() => boolean>(() => true)

export function beginMarkdownDomUpdate(
  container: HTMLDivElement,
  before?: (container: HTMLDivElement) => void | (() => void),
) {
  const after = untrack(() => before?.(container))
  let finished = false
  return () => {
    if (finished) return
    finished = true
    if (after) untrack(after)
  }
}

export function initialMarkdownEager(input: {
  stage?: MarkdownStage
  eager?: boolean
  math?: "full" | "defer"
}): boolean {
  if (input.stage) return input.stage !== "lite"
  // A full math request must not first paint a lite parser result without KaTeX.
  return input.math === "full" || !!input.eager
}

export function initialMarkdownMathSeen(input: {
  stage?: MarkdownStage
  eager?: boolean
  math?: "full" | "defer"
}): boolean {
  const eager = initialMarkdownEager(input)
  const mathMode = input.stage === "full" ? "full" : input.stage === "structure" ? "defer" : (input.math ?? "full")
  return eager || mathMode !== "defer"
}

type MarkedApi = ReturnType<typeof useMarked>

export function prepareMarkdownSource(markdown: string, streaming: boolean) {
  const normalized = normalize(markdown)
  if (!streaming) return normalized
  // Streaming text is healed per chunk by renderStreaming instead of up-front:
  // healing the whole document every frame was O(document) work that grew with
  // the message, and the full-text `marked.lexer` it used was superlinear.
  return normalized
}

export function upgradeStreamingMath(
  html: string,
  input: { mode: "full" | "fast" | "lite" | "plain"; math: "full" | "defer" },
  renderMath?: (html: string) => string,
) {
  if (input.mode !== "fast" || input.math !== "full" || !renderMath) return html
  return renderMath(html)
}

// Tall code blocks render inside a fixed-height window instead of pushing the
// whole timeline open. The window is a share of the enclosing session scroll
// viewport. While the block is streaming the window stays anchored to the
// bottom (like a terminal); once done, a toggle expands the full block.
const codeCollapseWindowRatio = 0.8
const codeCollapseFallbackHeight = 320
const codeCollapseMargin = 80
const expandedCodeBlocks = new Map<string, boolean>()

function codeCollapseWindow(wrapper: HTMLElement) {
  const viewport = view(wrapper)
  const fromViewport = viewport ? Math.round(viewport.clientHeight * codeCollapseWindowRatio) : 0
  return Math.max(fromViewport, codeCollapseFallbackHeight)
}

function applyCodeCollapseWindow(wrapper: HTMLElement, maxHeight = codeCollapseWindow(wrapper)) {
  wrapper.style.setProperty("--markdown-code-max-height", `${maxHeight}px`)
}

function setExpandedCodeBlock(key: string, value: boolean) {
  expandedCodeBlocks.delete(key)
  expandedCodeBlocks.set(key, value)
  if (expandedCodeBlocks.size <= 500) return
  const first = expandedCodeBlocks.keys().next().value
  if (first !== undefined) expandedCodeBlocks.delete(first)
}

function expandLabels(labels: CopyLabels) {
  return {
    expand: labels.expand ?? "Show all",
    collapse: labels.collapse ?? "Show less",
  }
}

function setExpandButtonState(button: HTMLButtonElement, labels: CopyLabels, expanded: boolean) {
  const text = expanded ? expandLabels(labels).collapse : expandLabels(labels).expand
  button.setAttribute("data-expanded", expanded ? "true" : "false")
  button.setAttribute("aria-label", text)
  const label = button.querySelector("[data-slot='markdown-expand-label']")
  if (label) label.textContent = text
}

function ensureExpandButton(wrapper: HTMLElement, labels: CopyLabels, expanded: boolean) {
  let button = wrapper.querySelector<HTMLButtonElement>(":scope > [data-slot='markdown-expand-button']")
  if (!button) {
    button = document.createElement("button")
    button.type = "button"
    button.setAttribute("data-slot", "markdown-expand-button")
    button.setAttribute("aria-label", "")
    const label = document.createElement("span")
    label.setAttribute("data-slot", "markdown-expand-label")
    button.appendChild(label)
    button.appendChild(createIcon("chevron-down", "expand-icon"))
    wrapper.appendChild(button)
  }
  setExpandButtonState(button, labels, expanded)
}

export function toggleCodeExpand(wrapper: HTMLElement, button: HTMLButtonElement, labels: CopyLabels) {
  const code = wrapper.querySelector("pre code") ?? wrapper.querySelector("pre")
  const key = checksum(code?.textContent ?? "")
  const expanded = button.getAttribute("data-expanded") !== "true"
  if (key) setExpandedCodeBlock(key, expanded)
  applyCodeCollapseWindow(wrapper)
  if (expanded) wrapper.setAttribute("data-code-expanded", "true")
  else wrapper.removeAttribute("data-code-expanded")
  const pre = wrapper.querySelector("pre")
  if (pre) pre.scrollTop = 0
  setExpandButtonState(button, labels, expanded)
}

export function updateCodeCollapse(
  root: HTMLElement,
  streaming: boolean,
  labels: CopyLabels,
  viewportHeight?: number,
  targets?: HTMLElement[],
) {
  const wrappers = targets ?? Array.from(root.querySelectorAll<HTMLElement>('[data-component="markdown-code"]'))
  if (!wrappers.length) return
  // Measure first, mutate second: the first scrollHeight read pays the forced
  // layout once, and interleaved writes below can't re-dirty it. Wrappers in
  // one markdown root share the scroll viewport, so the collapse window is
  // computed a single time — from the caller's pre-write snap when available
  // (the viewport's own size doesn't change when content does).
  let maxHeight =
    viewportHeight !== undefined
      ? Math.max(Math.round(viewportHeight * codeCollapseWindowRatio), codeCollapseFallbackHeight)
      : 0
  const measured: { wrapper: HTMLElement; pre: HTMLElement; height: number }[] = []
  for (const wrapper of wrappers) {
    const pre = wrapper.querySelector("pre")
    if (!pre) continue
    if (!maxHeight) maxHeight = codeCollapseWindow(wrapper)
    measured.push({ wrapper, pre, height: pre.scrollHeight })
  }
  const cleanup = (wrapper: HTMLElement) => {
    delete wrapper.dataset.codeCollapse
    delete wrapper.dataset.codeStreaming
    delete wrapper.dataset.codeExpanded
    wrapper.querySelector(":scope > [data-slot='markdown-expand-button']")?.remove()
  }
  for (const { wrapper, pre, height } of measured) {
    if (height <= maxHeight + codeCollapseMargin) {
      cleanup(wrapper)
      continue
    }
    // The checksum keys the expanded-state map, which only the non-streaming
    // branch reads — skip the textContent walk entirely while streaming.
    let expanded = false
    if (!streaming) {
      const text = pre.querySelector("code")?.textContent ?? pre.textContent ?? ""
      const key = text ? checksum(text) : ""
      if (!key) {
        cleanup(wrapper)
        continue
      }
      expanded = expandedCodeBlocks.get(key) === true
    }
    wrapper.dataset.codeCollapse = "true"
    applyCodeCollapseWindow(wrapper, maxHeight)
    if (streaming) {
      wrapper.dataset.codeStreaming = "true"
      delete wrapper.dataset.codeExpanded
      wrapper.querySelector(":scope > [data-slot='markdown-expand-button']")?.remove()
      pre.scrollTop = height
      continue
    }
    delete wrapper.dataset.codeStreaming
    if (expanded) wrapper.dataset.codeExpanded = "true"
    else delete wrapper.dataset.codeExpanded
    pre.scrollTop = 0
    ensureExpandButton(wrapper, labels, expanded)
  }
}
const anchoredUpgrades = new Map<HTMLElement, { viewport?: HTMLElement; active: () => boolean; promote: () => void }>()
let anchoredUpgradeFrame: number | undefined

function scheduleAnchoredUpgrade() {
  if (anchoredUpgradeFrame !== undefined || anchoredUpgrades.size === 0) return
  anchoredUpgradeFrame = requestAnimationFrame(() => {
    anchoredUpgradeFrame = undefined
    for (const [container, request] of anchoredUpgrades) {
      anchoredUpgrades.delete(container)
      if (!container.isConnected || !request.active()) continue
      const box = container.getBoundingClientRect()
      const viewport = request.viewport?.getBoundingClientRect()
      const top = viewport?.top ?? 0
      const bottom = viewport?.bottom ?? innerHeight
      // Initial bottom settling can move queued top-of-history messages out
      // of view before this frame. Never typeset those obsolete candidates.
      if (box.bottom < top - 200 || box.top > bottom + 200) continue
      request.promote()
      break
    }
    scheduleAnchoredUpgrade()
  })
}

function cancelAnchoredUpgrade(container: HTMLElement) {
  anchoredUpgrades.delete(container)
  if (anchoredUpgrades.size === 0 && anchoredUpgradeFrame !== undefined) {
    cancelAnimationFrame(anchoredUpgradeFrame)
    anchoredUpgradeFrame = undefined
  }
}

function mark(name: string, data: Mark = {}) {
  if (
    typeof window === "undefined" ||
    !(window as Window & { __opencodeMarkdownDebug?: boolean }).__opencodeMarkdownDebug
  )
    return
  console.debug(`[markdown] ${name} ${JSON.stringify(data)}`)
}

function markImpact(kind: string, data: Mark = {}) {
  mark(kind, data)
}

function sanitize(html: string) {
  const start = performance.now()
  const safe = sanitizeMarkdown(html)
  mark("sanitize", { source: html.length, html: safe.length, took: Math.round(performance.now() - start) })
  return safe
}

function escape(text: string) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function fallback(markdown: string) {
  return escape(markdown).replace(/\r\n?/g, "\n").replace(/\n/g, "<br>")
}

function clip(text: string, size = 40) {
  return JSON.stringify(text.slice(-size))
}

function view(node: HTMLElement) {
  const known = node.closest("[data-slot='scroll-view-viewport'],[data-slot='session-turn-content']") as HTMLElement | null
  if (known) return known
  if (typeof getComputedStyle !== "function") return null
  let cur = node.parentElement
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const overflowY = getComputedStyle(cur).overflowY
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return cur
    cur = cur.parentElement
  }
  return null
}

function snap(node: HTMLElement | null) {
  if (!node) return
  const max = Math.max(0, node.scrollHeight - node.clientHeight)
  return {
    top: Math.round(node.scrollTop),
    height: Math.round(node.scrollHeight),
    client: Math.round(node.clientHeight),
    max: Math.round(max),
    gap: Math.round(max - node.scrollTop),
  }
}

type CopyLabels = {
  copy: string
  copied: string
  expand?: string
  collapse?: string
}

export type FileLink = {
  path: string
  line?: number
  col?: number
  endLine?: number
  heading?: string
}

const urlPattern = /^https?:\/\/[^\s<>()`"']+$/

function codeUrl(text: string) {
  const href = text.trim().replace(/[),.;!?]+$/, "")
  if (!urlPattern.test(href)) return
  try {
    const url = new URL(href)
    return url.toString()
  } catch {
    return
  }
}

function decodeFileLinkPart(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function markdownFileLink(href: string) {
  const target = href.trim()
  const hashIndex = target.indexOf("#")
  if (hashIndex === 0) return
  const value = hashIndex < 0 ? target : target.slice(0, hashIndex)
  const fragment = hashIndex < 0 ? undefined : decodeFileLinkPart(target.slice(hashIndex + 1))
  if (!value) return
  const win = /^[A-Za-z]:[\\/]/.test(value)
  const suffix = value.match(/:(\d+)(?:-(\d+))?(?::(\d+))?$/)
  const encodedPath = suffix ? value.slice(0, -suffix[0].length) : value
  if (!win && /^[A-Za-z][A-Za-z\d+.-]*:/.test(encodedPath)) return

  // GitHub-style hash anchors: "#L20", "#L20C3", "#L20-L30", "#L20C3-L30C7".
  const hash = fragment?.match(/^L(\d+)(?:C(\d+))?(?:-L(\d+)(?:C(\d+))?)?$/i)
  const hashLine = hash?.[1] ? Number(hash[1]) : undefined
  const hashCol = hash?.[2] ? Number(hash[2]) : undefined
  const hashEndLine = hash?.[3] ? Number(hash[3]) : undefined
  const decodedPath = decodeFileLinkPart(encodedPath)
  const markdown = /\.(md|markdown|mdx)$/i.test(decodedPath)
  const heading = markdown && !hash ? fragment : undefined
  const literalHash = !hash && !markdown && fragment !== undefined
  const path = literalHash ? `${decodeFileLinkPart(value)}#${fragment}` : decodedPath
  const location = literalHash ? undefined : suffix
  const next = path.replace(/[\\/]+$/, "")
  if (!next || next !== path) return
  const leaf = next.split(/[\\/]/).at(-1) ?? ""
  if (!/[\\/]/.test(next) && !leaf.includes(".")) return

  const link: FileLink = {
    path,
    line: hashLine ?? (location?.[1] ? Number(location[1]) : undefined),
    col: hashCol ?? (location?.[3] ? Number(location[3]) : undefined),
    endLine: hashEndLine ?? (location?.[2] ? Number(location[2]) : undefined),
    ...(heading ? { heading } : {}),
  }

  if (link.line !== undefined && (!Number.isInteger(link.line) || link.line <= 0)) return
  if (link.col !== undefined && (!Number.isInteger(link.col) || link.col <= 0)) return
  if (link.endLine !== undefined && (!Number.isInteger(link.endLine) || link.endLine <= 0)) return
  return link
}

function fileHref(link: FileLink) {
  if (link.heading) return `opencode-file:${encodeURIComponent(`${link.path}#${link.heading}`)}`
  if (!link.line) return `opencode-file:${encodeURIComponent(`${link.path}`)}`
  const range = link.endLine ? `-${link.endLine}` : ""
  const col = link.col ? `:${link.col}` : ""
  return `opencode-file:${encodeURIComponent(`${link.path}:${link.line}${range}${col}`)}`
}

function ensureFileLinkIcon(node: HTMLAnchorElement, path: string) {
  if (node.querySelector(":scope > [data-file-link-icon]")) return
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use")
  svg.dataset.fileLinkIcon = ""
  svg.setAttribute("aria-hidden", "true")
  use.setAttribute("href", `${fileIconSprite}#${chooseIconName(path, "file", false)}`)
  svg.appendChild(use)
  node.insertBefore(svg, node.firstChild)
}

function applyFileLink(node: HTMLAnchorElement, link: FileLink) {
  node.href = fileHref(link)
  node.classList.remove("external-link")
  node.removeAttribute("target")
  node.removeAttribute("rel")
  node.dataset.fileLink = ""
  node.dataset.path = link.path
  node.title = link.path
  if (link.line) node.dataset.line = String(link.line)
  else delete node.dataset.line
  if (link.endLine) node.dataset.endLine = String(link.endLine)
  else delete node.dataset.endLine
  if (link.col) node.dataset.col = String(link.col)
  else delete node.dataset.col
  if (link.heading) node.dataset.heading = link.heading
  else delete node.dataset.heading
  ensureFileLinkIcon(node, link.path)
}

function markMarkdownFileLinks(root: HTMLElement) {
  for (const node of Array.from(root.querySelectorAll("a[href]"))) {
    if (!(node instanceof HTMLAnchorElement)) continue
    if (node.dataset.fileLink !== undefined) {
      const path = node.dataset.path
      if (path) ensureFileLinkIcon(node, path)
      continue
    }
    const href = node.getAttribute("href") ?? ""
    const link = markdownFileLink(href)
    if (!link) continue
    applyFileLink(node, link)
  }
}

function createIcon(name: IconName, slot: string) {
  const icon = document.createElement("div")
  icon.setAttribute("data-size", "small")
  icon.setAttribute("data-slot", slot)
  icon.setAttribute("data-icon-name", name)
  applyResolvedIcon(icon, resolveIcon(name, readDocumentIconPack()))
  return icon
}

type CopyButtonPosition = "top" | "bottom"

const copyButtonPositions: CopyButtonPosition[] = ["top", "bottom"]
const codeCopyButtonSinglePositions: CopyButtonPosition[] = ["bottom"]
const codeCopyButtonLineThreshold = 15
const mathCopyButtonTopPositions: CopyButtonPosition[] = ["top"]
const mathBottomCopyMinHeight = 160

function markdownCodeLineCount(text: string): number {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n$/, "")
  if (!normalized) return 0
  return normalized.split("\n").length
}

export function shouldShowMarkdownCodeTopCopy(text: string): boolean {
  return markdownCodeLineCount(text) > codeCopyButtonLineThreshold
}

function codeCopyButtonPositions(block: HTMLPreElement): CopyButtonPosition[] {
  const text = block.querySelector("code")?.textContent ?? block.textContent ?? ""
  return shouldShowMarkdownCodeTopCopy(text) ? copyButtonPositions : codeCopyButtonSinglePositions
}

export function shouldShowMarkdownMathBottomCopy(height: number): boolean {
  return height >= mathBottomCopyMinHeight
}

function isMathAutoVisibilityMeasuring(wrapper: HTMLElement): boolean {
  return wrapper.parentElement?.dataset.markdownMathVisibility === "measure"
}

function entryBlockHeight(entry: ResizeObserverEntry): number | undefined {
  const box = entry.borderBoxSize
  const blockSize = Array.isArray(box) ? box[0]?.blockSize : (box as { blockSize?: number } | undefined)?.blockSize
  if (typeof blockSize === "number" && blockSize > 0) return blockSize
  const contentHeight = entry.contentRect?.height
  return typeof contentHeight === "number" && contentHeight > 0 ? contentHeight : undefined
}

export function isMathAutoVisibilitySkipped(wrapper: HTMLElement): boolean {
  if (wrapper.parentElement?.dataset.markdownMathVisibility === "auto" && !wrapper.hasAttribute("data-math-nearby")) {
    return true
  }
  const section = wrapper.closest('[data-slot="markdown-section"]')
  if (section && !section.hasAttribute("data-section-nearby") && !wrapper.hasAttribute("data-math-nearby")) {
    return true
  }
  if (wrapper.style.contentVisibility === "auto") return true
  const viewport = wrapper.querySelector<HTMLElement>(":scope > [data-slot='markdown-math-viewport']")
  return viewport?.style.contentVisibility === "auto"
}

export function mathCopyButtonPositions(wrapper: HTMLElement): CopyButtonPosition[] {
  // Never read `wrapper.offsetHeight` on an offscreen `content-visibility: auto`
  // math block, which would force synchronous layout of the skipped KaTeX subtree.
  // Visible and nearby formulas are measured directly; offscreen formulas are
  // re-checked once IntersectionObserver marks them `data-math-nearby`.
  if (isMathAutoVisibilitySkipped(wrapper)) return mathCopyButtonTopPositions
  return shouldShowMarkdownMathBottomCopy(wrapper.offsetHeight) ? copyButtonPositions : mathCopyButtonTopPositions
}

function updateMathCopyButtonsForWrappers(wrappers: HTMLElement[], labels: CopyLabels) {
  const measured: { wrapper: HTMLElement; positions: CopyButtonPosition[] }[] = []
  for (const wrapper of wrappers) {
    if (!wrapper.isConnected || isMathAutoVisibilitySkipped(wrapper)) continue
    measured.push({ wrapper, positions: mathCopyButtonPositions(wrapper) })
  }
  for (const { wrapper, positions } of measured) {
    ensureCopyButtons(wrapper, labels, positions)
  }
}

function createCopyButton(labels: CopyLabels, position: CopyButtonPosition) {
  const button = document.createElement("button")
  button.type = "button"
  button.setAttribute("data-component", "icon-button")
  button.setAttribute("data-variant", "secondary")
  button.setAttribute("data-size", "small")
  button.setAttribute("data-slot", "markdown-copy-button")
  button.setAttribute("data-position", position)
  button.setAttribute("aria-label", labels.copy)
  button.setAttribute("data-tooltip", labels.copy)
  button.appendChild(createIcon("copy", "copy-icon"))
  button.appendChild(createIcon("check", "check-icon"))
  return button
}

function setCopyState(button: HTMLButtonElement, labels: CopyLabels, copied: boolean) {
  if (copied) {
    button.setAttribute("data-copied", "true")
    button.setAttribute("aria-label", labels.copied)
    button.setAttribute("data-tooltip", labels.copied)
    return
  }
  button.removeAttribute("data-copied")
  button.setAttribute("aria-label", labels.copy)
  button.setAttribute("data-tooltip", labels.copy)
}

function ensureCopyButtons(parent: Element, labels: CopyLabels, positions: CopyButtonPosition[] = copyButtonPositions) {
  const buttons = Array.from(parent.children).filter(
    (el): el is HTMLButtonElement =>
      el instanceof HTMLButtonElement && el.getAttribute("data-slot") === "markdown-copy-button",
  )
  const used = new Set<HTMLButtonElement>()

  for (const position of positions) {
    let button = buttons.find(
      (candidate) => candidate.getAttribute("data-position") === position && !used.has(candidate),
    )
    if (!button && position === "top") {
      button = buttons.find((candidate) => !candidate.getAttribute("data-position") && !used.has(candidate))
    }

    if (button) {
      button.setAttribute("data-position", position)
      used.add(button)
      // Legacy copy buttons predate data-icon-name; rebuild icons so pack swaps apply.
      const hasNamedIcons = button.querySelectorAll("[data-component=icon][data-icon-name]").length > 0
      if (!hasNamedIcons) {
        button.querySelectorAll("[data-component=icon]").forEach((node) => node.remove())
        button.appendChild(createIcon("copy", "copy-icon"))
        button.appendChild(createIcon("check", "check-icon"))
      } else {
        refreshDomIcons(readDocumentIconPack(), button)
      }
      continue
    }

    parent.appendChild(createCopyButton(labels, position))
  }

  for (const button of buttons) {
    if (!used.has(button)) button.remove()
  }
}

function markCodeLinks(root: HTMLElement) {
  const codeNodes = Array.from(root.querySelectorAll(":not(pre) > code"))
  for (const code of codeNodes) {
    const parent = code.parentElement instanceof HTMLAnchorElement ? code.parentElement : null
    const href = codeUrl(code.textContent ?? "")
    const parentLink = parent?.classList.contains("external-link") ? parent : null

    if (!href) {
      if (parentLink) parentLink.replaceWith(code)
      continue
    }

    if (parentLink) {
      parentLink.href = href
      continue
    }

    const link = document.createElement("a")
    link.href = href
    link.className = "external-link"
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    code.parentNode?.replaceChild(link, code)
    link.appendChild(code)
  }
}

const MARKDOWN_ALERT_TITLES: Record<string, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
}

const MARKDOWN_ALERT_MARKER = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n)?/i

/** GitHub alerts (`> [!NOTE]` and friends): the blockquote becomes a titled callout. */
export function markMarkdownAlerts(root: HTMLElement) {
  for (const quote of Array.from(root.querySelectorAll("blockquote:not([data-callout])"))) {
    if (!(quote instanceof HTMLElement)) continue
    const first = quote.firstElementChild
    if (!(first instanceof HTMLParagraphElement)) continue
    const head = first.firstChild
    if (!head || head.nodeType !== Node.TEXT_NODE) continue
    const text = head as Text
    const match = MARKDOWN_ALERT_MARKER.exec(text.data)
    if (!match) continue
    const kind = match[1].toLowerCase()
    text.data = text.data.slice(match[0].length)
    if (!text.data) {
      const next = text.nextSibling
      text.remove()
      if (next instanceof HTMLBRElement) next.remove()
    }
    if (!first.textContent?.trim() && first.children.length === 0) first.remove()
    quote.dataset.callout = kind
    const title = document.createElement("div")
    title.dataset.slot = "markdown-callout-title"
    title.textContent = MARKDOWN_ALERT_TITLES[kind]
    quote.insertBefore(title, quote.firstChild)
  }
}

export function prepareMarkdownDom(root: HTMLElement, options: { fileLinks?: boolean } = {}) {
  wrapMarkdownBlocks(root)
  if (options.fileLinks !== false) markMarkdownFileLinks(root)
  markCodeLinks(root)
  markMarkdownAlerts(root)
}

const MARKDOWN_DOM_STASH_MIN_HTML = 32 * 1024
export const MARKDOWN_DOM_STASH_MAX_ENTRY_HTML = 512 * 1024
export const MARKDOWN_DOM_STASH_MAX_TOTAL_HTML = 2 * 1024 * 1024
export const MARKDOWN_DOM_STASH_MAX_ENTRY_NODES = 6_000
export const MARKDOWN_DOM_STASH_MAX_TOTAL_NODES = 12_000
export const MARKDOWN_DOM_STASH_LIMIT = 8
type DomStashEntry = { html: string; fileLinks: boolean; fragment: DocumentFragment; chars: number; nodes: number }
const markdownDomStash = new Map<string, DomStashEntry>()
let markdownDomStashChars = 0
let markdownDomStashNodes = 0

function deleteMarkdownDomStash(slotKey: string) {
  const existing = markdownDomStash.get(slotKey)
  if (!existing) return
  markdownDomStash.delete(slotKey)
  markdownDomStashChars = Math.max(0, markdownDomStashChars - existing.chars)
  markdownDomStashNodes = Math.max(0, markdownDomStashNodes - existing.nodes)
}

export function putMarkdownDomStash(
  slotKey: string,
  entry: { html: string; fileLinks: boolean; fragment: DocumentFragment; nodes?: number },
): boolean {
  const chars = entry.html.length
  const nodes = entry.nodes ?? entry.fragment.querySelectorAll("*").length
  if (
    chars < MARKDOWN_DOM_STASH_MIN_HTML ||
    chars > MARKDOWN_DOM_STASH_MAX_ENTRY_HTML ||
    nodes > MARKDOWN_DOM_STASH_MAX_ENTRY_NODES
  ) {
    deleteMarkdownDomStash(slotKey)
    return false
  }
  deleteMarkdownDomStash(slotKey)
  markdownDomStash.set(slotKey, {
    html: entry.html,
    fileLinks: entry.fileLinks,
    fragment: entry.fragment,
    chars,
    nodes,
  })
  markdownDomStashChars += chars
  markdownDomStashNodes += nodes
  while (
    markdownDomStash.size > MARKDOWN_DOM_STASH_LIMIT ||
    markdownDomStashChars > MARKDOWN_DOM_STASH_MAX_TOTAL_HTML ||
    markdownDomStashNodes > MARKDOWN_DOM_STASH_MAX_TOTAL_NODES
  ) {
    const oldest = markdownDomStash.keys().next().value
    if (oldest === undefined) break
    deleteMarkdownDomStash(oldest)
  }
  return true
}

export function takeMarkdownDomStash(slotKey: string, html: string, fileLinks: boolean): DocumentFragment | undefined {
  const entry = markdownDomStash.get(slotKey)
  if (!entry) return
  deleteMarkdownDomStash(slotKey)
  if (entry.html !== html || entry.fileLinks !== fileLinks) return
  return entry.fragment
}

export function clearMarkdownDomStash() {
  markdownDomStash.clear()
  markdownDomStashChars = 0
  markdownDomStashNodes = 0
}

export function markdownDomStashStats() {
  return {
    size: markdownDomStash.size,
    chars: markdownDomStashChars,
    nodes: markdownDomStashNodes,
  }
}

function updateMarkdownEnhancements(
  root: HTMLDivElement,
  labels: CopyLabels,
  options?: {
    hasResizeObserver?: boolean
    measuredMathHeights?: WeakMap<HTMLElement, number>
  },
) {
  const hasResizeObserver = options?.hasResizeObserver ?? false
  const measuredMathHeights = options?.measuredMathHeights
  // Read every formula before inserting buttons: interleaving these operations
  // forces a separate layout for each formula in a newly mounted message.
  const math = Array.from(root.querySelectorAll<HTMLElement>('[data-component="markdown-math"]')).map((wrapper) => {
    const cached = measuredMathHeights?.get(wrapper)
    if (cached !== undefined) {
      return {
        wrapper,
        positions: shouldShowMarkdownMathBottomCopy(Math.round(cached)) ? copyButtonPositions : mathCopyButtonTopPositions,
      }
    }
    if (hasResizeObserver) {
      // Preserve an existing bottom button (e.g. from DOM stash, morph, or
      // streaming prefix) until ResizeObserver reports a real height change.
      const hasBottom = !!wrapper.querySelector(':scope > [data-slot="markdown-copy-button"][data-position="bottom"]')
      return {
        wrapper,
        positions: hasBottom ? copyButtonPositions : mathCopyButtonTopPositions,
      }
    }
    return {
      wrapper,
      positions: mathCopyButtonPositions(wrapper),
    }
  })
  for (const block of root.querySelectorAll("pre")) {
    if (block.parentElement) ensureCopyButtons(block.parentElement, labels, codeCopyButtonPositions(block))
  }
  for (const { wrapper, positions } of math) {
    ensureCopyButtons(wrapper, labels, positions)
  }
  return math.map(({ wrapper }) => wrapper)
}

export function decorateMarkdown(root: HTMLDivElement, labels: CopyLabels, options: { fileLinks?: boolean } = {}) {
  prepareMarkdownDom(root, options)
  updateMarkdownEnhancements(root, labels)
}

function labelsEqual(root: HTMLDivElement, labels: CopyLabels) {
  return root.dataset.copyLabel === labels.copy && root.dataset.copiedLabel === labels.copied
}

function setLabels(root: HTMLDivElement, labels: CopyLabels) {
  root.dataset.copyLabel = labels.copy
  root.dataset.copiedLabel = labels.copied
}

function createMarkdownDomController(options: {
  active: () => boolean
  getLabels: () => CopyLabels
  getCommittedHtml: () => string
}) {
  let disposed = false
  let root: HTMLDivElement | undefined
  let enhancedHtml: string | undefined
  let cancelEnhancement: (() => void) | undefined
  let mathVisibilityCleanup: (() => void) | undefined
  let sectionVisibilityCleanup: (() => void) | undefined
  let visibilityMode: "none" | "sections" | "math" = "none"
  let visibilityViewport: HTMLElement | undefined
  let visibilityLength = -1
  let mathResizeObserver: ResizeObserver | undefined
  let nearbyMathFrame: number | undefined
  const observedMath = new Set<HTMLElement>()
  const measuredMathHeights = new WeakMap<HTMLElement, number>()
  const pendingNearbyMath = new Set<HTMLElement>()
  let measuredNearbyMath = new WeakSet<HTMLElement>()
  const copyTimeouts = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>()

  const clearCopyTimeouts = () => {
    for (const timeout of copyTimeouts.values()) clearTimeout(timeout)
    copyTimeouts.clear()
  }

  const cancelPendingEnhancement = () => {
    const cancel = cancelEnhancement
    cancelEnhancement = undefined
    cancel?.()
  }

  const cancelNearbyMathMeasure = () => {
    if (nearbyMathFrame !== undefined) {
      cancelAnimationFrame(nearbyMathFrame)
      nearbyMathFrame = undefined
    }
    pendingNearbyMath.clear()
  }

  const unobserveMathWrapper = (wrapper: HTMLElement) => {
    if (!observedMath.delete(wrapper)) return
    mathResizeObserver?.unobserve(wrapper)
  }

  const clearMathResizeObserver = () => {
    mathResizeObserver?.disconnect()
    mathResizeObserver = undefined
    observedMath.clear()
  }

  const applyMathHeight = (wrapper: HTMLElement, labels: CopyLabels, height: number) => {
    measuredMathHeights.set(wrapper, height)
    const tall = shouldShowMarkdownMathBottomCopy(Math.round(height))
    const hasTop = !!wrapper.querySelector(':scope > [data-slot="markdown-copy-button"][data-position="top"]')
    const hasBottom = !!wrapper.querySelector(':scope > [data-slot="markdown-copy-button"][data-position="bottom"]')
    if (hasTop && tall === hasBottom) return
    ensureCopyButtons(wrapper, labels, tall ? copyButtonPositions : mathCopyButtonTopPositions)
  }

  const ensureMathResizeObserver = () => {
    if (mathResizeObserver || typeof ResizeObserver === "undefined") return mathResizeObserver
    // Let layout deliver sizes instead of synchronously unlocking offscreen rows.
    mathResizeObserver = new ResizeObserver((entries) => {
      if (disposed || !options.active() || !root?.isConnected) return
      const labels = options.getLabels()
      for (const entry of entries) {
        const target = entry.target
        if (!(target instanceof HTMLElement)) continue
        if (!observedMath.has(target)) continue
        if (!root.contains(target) || isMathAutoVisibilitySkipped(target)) {
          unobserveMathWrapper(target)
          continue
        }
        const height = entryBlockHeight(entry)
        if (height === undefined) continue
        applyMathHeight(target, labels, height)
      }
    })
    return mathResizeObserver
  }

  const observeMathWrapper = (wrapper: HTMLElement) => {
    if (disposed || typeof ResizeObserver === "undefined") return
    if (observedMath.has(wrapper)) return
    if (isMathAutoVisibilitySkipped(wrapper) || isMathAutoVisibilityMeasuring(wrapper)) return
    const observer = ensureMathResizeObserver()
    if (!observer) return
    observedMath.add(wrapper)
    observer.observe(wrapper, { box: "border-box" })
  }

  const pruneDetachedMath = () => {
    if (!root || !observedMath.size) return
    for (const wrapper of Array.from(observedMath)) {
      if (!root.contains(wrapper)) unobserveMathWrapper(wrapper)
    }
  }

  const isEnhancedForCommitted = () => {
    const committed = options.getCommittedHtml()
    return !!committed && enhancedHtml === committed
  }

  const scheduleNearbyMathFallback = (elements: HTMLElement[]) => {
    if (!isEnhancedForCommitted()) return
    for (const element of elements) {
      if (!measuredNearbyMath.has(element)) pendingNearbyMath.add(element)
    }
    if (!pendingNearbyMath.size || nearbyMathFrame !== undefined) return
    nearbyMathFrame = requestAnimationFrame(() => {
      nearbyMathFrame = undefined
      if (disposed || !options.active() || !root?.isConnected) {
        pendingNearbyMath.clear()
        return
      }
      const batch = Array.from(pendingNearbyMath).filter(
        (el) =>
          el.isConnected &&
          (el.hasAttribute("data-math-nearby") || !!el.closest('[data-slot="markdown-section"][data-section-nearby]')),
      )
      pendingNearbyMath.clear()
      if (!batch.length) return
      for (const el of batch) measuredNearbyMath.add(el)
      updateMathCopyButtonsForWrappers(batch, options.getLabels())
    })
  }

  const handleNearbyMath = (elements: HTMLElement[]) => {
    if (disposed || !root) return
    if (typeof ResizeObserver !== "undefined") {
      if (!isEnhancedForCommitted()) return
      for (const element of elements) {
        if (root.contains(element)) observeMathWrapper(element)
      }
      return
    }
    scheduleNearbyMathFallback(elements)
  }

  const handleLeaveNearbyMath = (elements: HTMLElement[]) => {
    if (disposed) return
    for (const element of elements) {
      unobserveMathWrapper(element)
    }
  }

  const handleMathMeasure = (wrapper: HTMLElement, height: number) => {
    if (disposed || !root || !root.contains(wrapper)) return
    measuredMathHeights.set(wrapper, height)
    if (isEnhancedForCommitted()) {
      applyMathHeight(wrapper, options.getLabels(), height)
    }
  }

  const handleMathAutoReady = () => {
    if (disposed || !root || !isEnhancedForCommitted() || typeof ResizeObserver === "undefined") return
    for (const wrapper of Array.from(observedMath)) {
      if (!root.contains(wrapper) || isMathAutoVisibilitySkipped(wrapper)) {
        unobserveMathWrapper(wrapper)
      }
    }
    for (const wrapper of root.querySelectorAll<HTMLElement>('[data-component="markdown-math"][data-math-nearby]')) {
      observeMathWrapper(wrapper)
    }
  }

  const handleClick = async (event: MouseEvent) => {
    if (disposed || !root) return
    const target = event.target
    if (!(target instanceof Element)) return

    const expandButton = target.closest('[data-slot="markdown-expand-button"]')
    if (expandButton instanceof HTMLButtonElement) {
      const wrapper = expandButton.closest('[data-component="markdown-code"]')
      if (!(wrapper instanceof HTMLElement)) return
      toggleCodeExpand(wrapper, expandButton, options.getLabels())
      return
    }

    const button = target.closest('[data-slot="markdown-copy-button"]')
    if (!(button instanceof HTMLButtonElement)) return
    const wrapper = button.closest('[data-component="markdown-code"],[data-component="markdown-math"]')
    if (!wrapper) return
    const content =
      wrapper.getAttribute("data-component") === "markdown-math"
        ? (wrapper.getAttribute("data-opencode-math-tex") ?? "")
        : (wrapper.querySelector("code")?.textContent ?? "")
    if (!content) return
    const clipboard = navigator?.clipboard
    if (!clipboard) return
    const currentRoot = root
    await clipboard.writeText(content)
    if (disposed || root !== currentRoot || !wrapper.isConnected) return
    const labels = options.getLabels()
    const buttons = Array.from(wrapper.querySelectorAll('[data-slot="markdown-copy-button"]')).filter(
      (el): el is HTMLButtonElement => el instanceof HTMLButtonElement,
    )
    for (const actionButton of buttons) {
      setCopyState(actionButton, labels, true)
      const existing = copyTimeouts.get(actionButton)
      if (existing) clearTimeout(existing)
      const timeout = setTimeout(() => {
        copyTimeouts.delete(actionButton)
        if (disposed || root !== currentRoot || !actionButton.isConnected) return
        setCopyState(actionButton, options.getLabels(), false)
      }, 2000)
      copyTimeouts.set(actionButton, timeout)
    }
  }

  const resetVisibility = () => {
    cancelNearbyMathMeasure()
    mathVisibilityCleanup?.()
    mathVisibilityCleanup = undefined
    sectionVisibilityCleanup?.()
    sectionVisibilityCleanup = undefined
    visibilityMode = "none"
    visibilityViewport = undefined
    visibilityLength = -1
  }

  const detach = () => {
    cancelPendingEnhancement()
    resetVisibility()
    clearMathResizeObserver()
    clearCopyTimeouts()
    if (root) root.removeEventListener("click", handleClick)
    root = undefined
    enhancedHtml = undefined
    measuredNearbyMath = new WeakSet()
  }

  return {
    attach(container: HTMLDivElement) {
      if (root === container) return
      if (root) detach()
      root = container
      container.addEventListener("click", handleClick)
    },
    beforeDomMutation() {
      cancelPendingEnhancement()
      resetVisibility()
      measuredNearbyMath = new WeakSet()
    },
    afterDomMutation() {
      pruneDetachedMath()
    },
    clearContent() {
      cancelPendingEnhancement()
      resetVisibility()
      clearMathResizeObserver()
      clearCopyTimeouts()
      enhancedHtml = undefined
      measuredNearbyMath = new WeakSet()
    },
    resetVisibility,
    updateVisibility(
      container: HTMLDivElement,
      input: {
        enabled: boolean
        sectioned: boolean
        htmlLength: number
        viewport: HTMLElement | undefined
      },
    ) {
      if (!input.enabled) return
      const nextMode = input.sectioned ? "sections" : "math"
      if (
        visibilityMode === nextMode &&
        visibilityViewport === input.viewport &&
        visibilityLength === input.htmlLength
      ) {
        return
      }
      resetVisibility()
      visibilityMode = nextMode
      visibilityViewport = input.viewport
      visibilityLength = input.htmlLength
      if (input.sectioned) {
        sectionVisibilityCleanup = observeMarkdownSections(
          container,
          input.viewport,
          options.active,
          handleNearbyMath,
          { onLeaveNearbyMath: handleLeaveNearbyMath },
        )
        return
      }
      mathVisibilityCleanup = observeMarkdownMathVisibility(
        container,
        input.htmlLength,
        options.active,
        handleNearbyMath,
        {
          viewport: input.viewport,
          onLeave: handleLeaveNearbyMath,
          onMeasure: handleMathMeasure,
          onAuto: handleMathAutoReady,
        },
      )
    },
    isEnhancedFor(html: string) {
      return !!html && enhancedHtml === html
    },
    markEnhanced(html: string) {
      enhancedHtml = html
    },
    needsEnhancement(container: HTMLDivElement, content: string, labels: CopyLabels) {
      return enhancedHtml !== content || !labelsEqual(container, labels)
    },
    scheduleEnhancement(run: () => void) {
      cancelPendingEnhancement()
      if (disposed) return
      const invoke = () => {
        cancelEnhancement = undefined
        if (disposed) return
        run()
      }
      if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
        const id = window.requestIdleCallback(invoke, { timeout: 1_000 })
        cancelEnhancement = () => window.cancelIdleCallback(id)
        return
      }
      const id = setTimeout(invoke, 150)
      cancelEnhancement = () => clearTimeout(id)
    },
    cancelPendingEnhancement,
    syncEnhancements(container: HTMLDivElement, content: string, labels: CopyLabels) {
      if (disposed || root !== container) return
      const hasResizeObserver = typeof ResizeObserver !== "undefined"
      const mathWrappers = updateMarkdownEnhancements(container, labels, {
        hasResizeObserver,
        measuredMathHeights,
      })

      for (const button of container.querySelectorAll('[data-slot="markdown-copy-button"]')) {
        if (button instanceof HTMLButtonElement) {
          setCopyState(button, labels, button.getAttribute("data-copied") === "true")
        }
      }
      for (const button of container.querySelectorAll('[data-slot="markdown-expand-button"]')) {
        if (button instanceof HTMLButtonElement) {
          setExpandButtonState(button, labels, button.getAttribute("data-expanded") === "true")
        }
      }

      setLabels(container, labels)
      enhancedHtml = content

      if (hasResizeObserver) {
        for (const wrapper of Array.from(observedMath)) {
          if (
            !container.contains(wrapper) ||
            isMathAutoVisibilitySkipped(wrapper) ||
            isMathAutoVisibilityMeasuring(wrapper)
          ) {
            unobserveMathWrapper(wrapper)
          }
        }
        for (const wrapper of mathWrappers) {
          observeMathWrapper(wrapper)
        }
        return
      }

      for (const wrapper of mathWrappers) {
        if (!isMathAutoVisibilitySkipped(wrapper)) measuredNearbyMath.add(wrapper)
      }
    },
    dispose() {
      disposed = true
      detach()
    },
  }
}

export function markdownCacheMode(input: {
  highlight?: "full" | "defer"
  chunked?: boolean
  math: "full" | "defer"
  annotated?: boolean
  anchored?: boolean
}) {
  return [
    "math-protect-v8",
    input.highlight ?? "full",
    input.math ?? "full",
    input.chunked ? "chunked" : "plain",
    input.annotated ? "lines" : "nolines",
    input.anchored ? "anchors-v1" : "noanchors",
  ].join(":")
}

/**
 * Renders `text` through the full pipeline into `markdownHtmlCache` under the
 * exact slot a future <Markdown> mount will query. Callers that know a message
 * is about to mount (e.g. an optimistic first prompt) use this so the
 * component's synchronous cache read in `initialValue` finds finished HTML.
 *
 * `text`/`cacheKey` must be the values the target component will receive
 * (post-transform text, e.g. userMessageMarkdownInput), `math`/`highlight` the
 * same options — a mismatch lands the render under a different cache slot.
 *
 * Resolves in at most `timeoutMs`; the background render still finishes and
 * populates the cache when the caller stops waiting.
 */
export function prewarmMarkdown(input: {
  marked: MarkedApi
  text: string
  cacheKey: string
  math?: "full" | "defer"
  highlight?: "full" | "defer"
  timeoutMs?: number
}): Promise<boolean> {
  const normalized = prepareMarkdownSource(input.text, false)
  const hash = checksum(normalized)
  if (!hash) return Promise.resolve(false)
  const math = input.math ?? "full"
  const slot = `${markdownRendererScope(input.marked)}:${markdownCacheMode({
    highlight: input.highlight,
    math,
  })}:full:${input.cacheKey}`
  if (cache.get(slot, hash, normalized) !== undefined) return Promise.resolve(true)
  const ticket = cache.begin(slot, hash, normalized)
  const done = (async () => {
    try {
      const parsed =
        math === "defer" && input.marked.parseNoMath
          ? await input.marked.parseNoMath(normalized)
          : await input.marked.parse(normalized)
      return cache.set(slot, hash, sanitize(parsed), { ticket, source: normalized })
    } catch (error) {
      console.debug(
        `[markdown-prewarm] failed key=${input.cacheKey} error=${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    }
  })()
  cache.track(slot, done)
  return Promise.race([
    done,
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), input.timeoutMs ?? 150)),
  ])
}

function wrapCodeBlocks(container: HTMLElement) {
  for (const block of Array.from(container.querySelectorAll("pre"))) {
    const parent = block.parentElement
    if (!parent) continue
    if (parent.getAttribute("data-component") === "markdown-code") continue
    const wrapper = document.createElement("div")
    wrapper.setAttribute("data-component", "markdown-code")
    parent.replaceChild(wrapper, block)
    wrapper.appendChild(block)
  }
}

function wrapMathBlocks(container: HTMLElement) {
  for (const block of Array.from(container.querySelectorAll(".katex-display[data-opencode-math-tex]"))) {
    if (!(block instanceof HTMLElement)) continue
    const tex = block.getAttribute("data-opencode-math-tex")
    if (!tex) continue
    const existing = block.closest('[data-component="markdown-math"]')
    if (existing instanceof HTMLElement) {
      existing.setAttribute("data-opencode-math-tex", tex)
      const viewport = Array.from(existing.children).find(
        (child): child is HTMLDivElement =>
          child instanceof HTMLDivElement && child.getAttribute("data-slot") === "markdown-math-viewport",
      )
      if (viewport) {
        if (block.parentElement !== viewport) viewport.appendChild(block)
      } else {
        const next = document.createElement("div")
        next.setAttribute("data-slot", "markdown-math-viewport")
        block.parentElement?.replaceChild(next, block)
        next.appendChild(block)
      }
      continue
    }
    const parent = block.parentElement
    if (!parent) continue
    const wrapper = document.createElement("div")
    wrapper.setAttribute("data-component", "markdown-math")
    wrapper.setAttribute("data-opencode-math-tex", tex)
    const viewport = document.createElement("div")
    viewport.setAttribute("data-slot", "markdown-math-viewport")
    parent.replaceChild(wrapper, block)
    wrapper.appendChild(viewport)
    viewport.appendChild(block)
  }
}

function wrapMarkdownBlocks(container: HTMLElement) {
  wrapCodeBlocks(container)
  wrapMathBlocks(container)
}

function readLang(code: Element) {
  const cls = code.getAttribute("class") ?? ""
  const match = cls.match(/(?:^|\s)language-([^\s]+)/)
  return match?.[1]
}

async function upgradeNode(marked: MarkedApi, node: Element) {
  const host = document.createElement("div")
  host.innerHTML = marked.renderMath ? marked.renderMath(node.outerHTML) : node.outerHTML

  for (const code of Array.from(host.querySelectorAll("pre > code"))) {
    const pre = code.parentElement
    if (!(pre instanceof HTMLPreElement)) continue
    if (!marked.highlight) continue
    const html = await marked.highlight(code.textContent ?? "", readLang(code))
    const temp = document.createElement("div")
    temp.innerHTML = html
    const next = temp.firstElementChild
    if (!next) continue
    pre.replaceWith(next)
  }

  const frag = document.createDocumentFragment()
  for (const child of Array.from(host.childNodes)) {
    frag.appendChild(child)
  }
  node.replaceWith(frag)
}

const NORMALIZE_TRIM_WS = /^[\t \u00A0\u200B\u3000]+|[\t \u00A0\u200B\u3000]+$/g
const NORMALIZE_STRONG = /\*\*([\t \u00A0\u200B\u3000]*)([^\n]*?)([\t \u00A0\u200B\u3000]*)\*\*/g
const NORMALIZE_UNDERLINE = /__([\t \u00A0\u200B\u3000]*)([^\n]*?)([\t \u00A0\u200B\u3000]*)__/g

function normalizeStrong(m: string, pre: string, body: string, post: string) {
  if (!pre && !post) return m
  const trimmed = `${pre}${body}${post}`.replace(NORMALIZE_TRIM_WS, "")
  if (!trimmed) return m
  return `**${trimmed}**`
}

function normalizeUnderline(m: string, pre: string, body: string, post: string) {
  if (!pre && !post) return m
  const trimmed = `${pre}${body}${post}`.replace(NORMALIZE_TRIM_WS, "")
  if (!trimmed) return m
  return `__${trimmed}__`
}

function normalizeFix(s: string) {
  if (!s.includes("**") && !s.includes("__")) return s
  return s.replace(NORMALIZE_STRONG, normalizeStrong).replace(NORMALIZE_UNDERLINE, normalizeUnderline)
}

function normalize(text: string) {
  const fence = (at: number, line: number) => {
    const ch = text[at]
    if (ch !== "`" && ch !== "~") return
    if (at - line > 3) return
    for (let k = line; k < at; k++) {
      if (text[k] !== " ") return
    }

    let n = 0
    while (text[at + n] === ch) n++
    if (n < 3) return

    let i = text.indexOf("\n", at)
    if (i === -1) return { from: line, to: text.length }

    for (;;) {
      const next = i + 1
      if (next >= text.length) return

      let j = next
      while (j < text.length && j - next <= 3 && text[j] === " ") j++

      let run = 0
      while (text[j + run] === ch) run++
      if (run >= n) {
        const end = text.indexOf("\n", j + run)
        return { from: line, to: end === -1 ? text.length : end + 1 }
      }

      i = text.indexOf("\n", next)
      if (i === -1) return
    }
  }

  const code = (at: number) => {
    if (text[at] !== "`") return
    let n = 0
    while (text[at + n] === "`") n++
    const mark = "`".repeat(n)
    const end = text.indexOf(mark, at + n)
    if (end === -1) return
    return { from: at, to: end + n }
  }

  let out = ""
  let from = 0
  let line = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "\n") {
      line = i + 1
      continue
    }
    if (ch !== "`" && ch !== "~") continue

    const block = fence(i, line)
    if (block) {
      out += normalizeFix(text.slice(from, block.from))
      out += text.slice(block.from, block.to)
      i = block.to - 1
      from = block.to
      line = block.to
      continue
    }

    const inline = code(i)
    if (inline) {
      out += normalizeFix(text.slice(from, inline.from))
      out += text.slice(inline.from, inline.to)
      i = inline.to - 1
      from = inline.to
    }
  }

  out += normalizeFix(text.slice(from))
  return out
}

function math(el: Element) {
  return (
    el.classList.contains("katex") ||
    el.classList.contains("katex-display") ||
    el.classList.contains("katex-html") ||
    el.classList.contains("katex-mathml")
  )
}

function stable(el: Element) {
  return math(el) || el.querySelector(".katex,.katex-display,.katex-html,.katex-mathml") !== null
}

const markdownEnhancementSelector = '[data-slot="markdown-copy-button"],[data-slot="markdown-expand-button"]'

const mathViewportSelector = ':scope > [data-component="markdown-math"] > [data-slot="markdown-math-viewport"]'

export function markdownMathVisibilityTargets(root: HTMLElement, htmlLength: number) {
  // KaTeX expands each formula into HTML and MathML. Keep short renders and
  // messages with only a few standalone formulas on the normal layout path.
  if (htmlLength < 64 * 1024) return []
  const viewports = root.querySelectorAll<HTMLElement>(mathViewportSelector)
  return viewports.length >= 12 ? Array.from(viewports) : []
}

export function observeNearbyMath(
  root: HTMLElement,
  targets: HTMLElement[],
  active: () => boolean,
  onNearby?: (elements: HTMLElement[]) => void,
  options?: {
    viewport?: HTMLElement
    onLeave?: (elements: HTMLElement[]) => void
  },
) {
  // Chromium can skip auto-visible formulas for the first paint after a tab
  // returns. Keep the last reading window eager, including during route preview.
  let disposed = false
  const boxes = targets.map((viewport) => viewport.parentElement!)
  const near = new IntersectionObserver(
    (entries) => {
      if (disposed || !active()) return
      const entered: HTMLElement[] = []
      const left: HTMLElement[] = []
      for (const entry of entries) {
        const wasNearby = entry.target.hasAttribute("data-math-nearby")
        entry.target.toggleAttribute("data-math-nearby", entry.isIntersecting)
        if (entry.isIntersecting && !wasNearby && entry.target instanceof HTMLElement) {
          entered.push(entry.target)
        } else if (!entry.isIntersecting && wasNearby && entry.target instanceof HTMLElement) {
          left.push(entry.target)
        }
      }
      if (entered.length && onNearby) onNearby(entered)
      if (left.length && options?.onLeave) options.onLeave(left)
    },
    { root: options?.viewport ?? view(root), rootMargin: "800px 0px" },
  )
  for (const box of boxes) near.observe(box)
  return () => {
    disposed = true
    near.disconnect()
    for (const box of boxes) box.removeAttribute("data-math-nearby")
  }
}

export const MARKDOWN_SECTION_MIN_HTML = 64 * 1024
export const MARKDOWN_SECTION_MIN_BLOCKS = 40
export const MARKDOWN_SECTION_RESIZE_EVENT = "opencode:markdown-section-resize"
const MARKDOWN_SECTION_TARGET_BLOCKS = 16
const MARKDOWN_SECTION_MIN_GROUP_BLOCKS = 4
const MARKDOWN_SECTION_HEADING_SPLIT_BLOCKS = 8
const MARKDOWN_SECTION_TARGET_NODES = 700
const MARKDOWN_SECTION_NEARBY_MARGIN = "1200px 0px"
const MARKDOWN_SECTION_READING_LINE = 0.5

function estimateMarkdownBlockHeight(node: HTMLElement): number {
  const tag = node.tagName
  if (tag === "H1" || tag === "H2" || tag === "H3" || tag === "H4" || tag === "H5" || tag === "H6") return 64
  if (tag === "HR") return 80
  if (node.getAttribute("data-component") === "markdown-math") {
    const rows = node.getElementsByClassName("mtr").length
    const hasFrac = node.getElementsByClassName("mfrac").length > 0
    if (rows > 1) return Math.min(480, Math.max(96, rows * 52 + (hasFrac ? 28 : 0)))
    return hasFrac ? 128 : 88
  }
  if (tag === "PRE" || node.getAttribute("data-component") === "markdown-code") return 200
  if (tag === "TABLE") {
    const rows = node.getElementsByTagName("tr").length || 4
    return Math.min(600, Math.max(120, rows * 38 + 44))
  }
  if (tag === "UL" || tag === "OL") {
    const items = node.getElementsByTagName("li").length || 2
    return Math.max(60, items * 34 + 24)
  }
  const textLen = node.textContent?.length ?? 60
  return Math.max(40, Math.ceil(textLen / 55) * 28 + 16)
}

function parseIntrinsicBlockSize(section: HTMLElement): number | undefined {
  const match = /([0-9]+(?:\.[0-9]+)?)px/.exec(section.style.containIntrinsicBlockSize)
  if (!match) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Keep sections near the viewport eagerly rendered (`data-section-nearby` ->
 * `contain: layout style paint` instead of `content-visibility: auto`) so fast
 * trackpad scrolls never paint a blank frame above the footer meta row, and
 * compensate `scrollTop` synchronously inside the ResizeObserver pass when a
 * section above the reading line resolves from its intrinsic estimate to its
 * actual laid-out height.
 */
export function observeMarkdownSections(
  root: HTMLElement,
  viewport: HTMLElement | undefined,
  active: () => boolean,
  onNearbyMath?: (elements: HTMLElement[]) => void,
  options?: {
    onLeaveNearbyMath?: (elements: HTMLElement[]) => void
  },
) {
  if (typeof IntersectionObserver === "undefined" || typeof ResizeObserver === "undefined") return undefined
  const sections = Array.from(root.querySelectorAll<HTMLElement>(':scope > [data-slot="markdown-section"]'))
  if (!sections.length) return undefined

  let disposed = false

  // Seed boundary sections as nearby immediately so scrolling up into the tail
  // (above the meta footer) or down into the head never paints a blank frame
  // waiting for Chromium's content-visibility:auto proximity pass.
  sections[0]?.toggleAttribute("data-section-nearby", true)
  sections[sections.length - 1]?.toggleAttribute("data-section-nearby", true)

  const scrollRoot = () => viewport ?? view(root)
  const knownHeight = new Map<HTMLElement, number>()
  for (const section of sections) {
    // Only pre-seed offscreen (auto-contained) sections with their intrinsic
    // estimate; eagerly nearby boundary sections record their real height on
    // their initial ResizeObserver delivery without producing a fake delta.
    if (!section.hasAttribute("data-section-nearby")) {
      const est = parseIntrinsicBlockSize(section)
      if (est !== undefined) knownHeight.set(section, est)
    }
  }

  const near = new IntersectionObserver(
    (entries) => {
      if (disposed || !active()) return
      const enteredMath: HTMLElement[] = []
      const leftMath: HTMLElement[] = []
      for (const entry of entries) {
        const section = entry.target
        if (!(section instanceof HTMLElement)) continue
        const wasNearby = section.hasAttribute("data-section-nearby")
        section.toggleAttribute("data-section-nearby", entry.isIntersecting)
        if (entry.isIntersecting && !wasNearby && onNearbyMath) {
          for (const wrapper of section.querySelectorAll<HTMLElement>('[data-component="markdown-math"]')) {
            enteredMath.push(wrapper)
          }
        } else if (!entry.isIntersecting && wasNearby && options?.onLeaveNearbyMath) {
          for (const wrapper of section.querySelectorAll<HTMLElement>('[data-component="markdown-math"]')) {
            leftMath.push(wrapper)
          }
        }
      }
      if (enteredMath.length) onNearbyMath?.(enteredMath)
      if (leftMath.length) options?.onLeaveNearbyMath?.(leftMath)
    },
    { root: scrollRoot(), rootMargin: MARKDOWN_SECTION_NEARBY_MARGIN },
  )
  for (const section of sections) near.observe(section)

  const resize = new ResizeObserver((entries) => {
    if (disposed || !active() || !root.isConnected) return
    const scroller = scrollRoot()
    let viewRect: DOMRect | undefined
    let readingLine = 0
    let aboveDelta = 0
    for (const entry of entries) {
      const section = entry.target
      if (!(section instanceof HTMLElement)) continue
      const next = entryBlockHeight(entry)
      if (next === undefined) continue
      const prev = knownHeight.get(section)
      knownHeight.set(section, next)
      if (section.hasAttribute("data-section-nearby") || (prev !== undefined && Math.abs(next - prev) >= 0.5)) {
        const rounded = Math.round(next)
        const target = `auto ${rounded}px`
        if (section.style.containIntrinsicBlockSize !== target) {
          section.style.containIntrinsicBlockSize = target
        }
      }
      if (prev === undefined) continue
      const delta = next - prev
      if (Math.abs(delta) < 0.5) continue
      if (!scroller) continue
      if (!viewRect) {
        viewRect = scroller.getBoundingClientRect()
        readingLine = viewRect.top + viewRect.height * MARKDOWN_SECTION_READING_LINE
      }
      const secRect = section.getBoundingClientRect()
      if (secRect.bottom - delta <= readingLine + 1) {
        aboveDelta += delta
      }
    }
    if (Math.abs(aboveDelta) < 0.5) return
    const event = new CustomEvent<{ delta: number }>(MARKDOWN_SECTION_RESIZE_EVENT, {
      bubbles: true,
      cancelable: true,
      detail: { delta: aboveDelta },
    })
    root.dispatchEvent(event)
    if (!event.defaultPrevented && scroller && getComputedStyle(scroller).overflowAnchor === "none") {
      scroller.scrollTop = Math.max(0, scroller.scrollTop + aboveDelta)
    }
  })
  for (const section of sections) resize.observe(section, { box: "border-box" })

  return () => {
    disposed = true
    near.disconnect()
    resize.disconnect()
    for (const section of sections) section.removeAttribute("data-section-nearby")
  }
}

/**
 * Group top-level blocks of very large completed Markdown documents into
 * `content-visibility: auto` sections so Chromium only styles, lays out, and
 * paints the sections intersecting the viewport instead of the entire subtree
 * on mount.
 */
export function partitionMarkdownSections(
  container: HTMLElement,
  htmlLength: number,
  options: { supportsContentVisibility?: boolean } = {},
): boolean {
  if (htmlLength < MARKDOWN_SECTION_MIN_HTML) return false
  if (container.children.length < MARKDOWN_SECTION_MIN_BLOCKS) return false
  const supported =
    options.supportsContentVisibility ??
    (typeof CSS !== "undefined" &&
      CSS.supports("content-visibility", "auto") &&
      CSS.supports("contain-intrinsic-block-size", "auto 0px"))
  if (!supported) return false

  const nodes = Array.from(container.childNodes)
  const doc = container.ownerDocument
  const fragment = doc.createDocumentFragment()

  let section = doc.createElement("div")
  section.setAttribute("data-slot", "markdown-section")
  let blocks = 0
  let descendants = 0
  let estHeight = 0

  const flush = () => {
    if (!section.childNodes.length) return
    const clamped = Math.min(4000, Math.max(120, Math.round(estHeight)))
    section.style.containIntrinsicBlockSize = `auto ${clamped}px`
    fragment.appendChild(section)
    section = doc.createElement("div")
    section.setAttribute("data-slot", "markdown-section")
    blocks = 0
    descendants = 0
    estHeight = 0
  }

  for (const node of nodes) {
    if (node instanceof HTMLElement) {
      const nodeCount = node.getElementsByTagName("*").length + 1
      const isHeading = node.tagName === "H1" || node.tagName === "H2" || node.tagName === "H3"
      const shouldSplit =
        blocks >= MARKDOWN_SECTION_TARGET_BLOCKS ||
        (blocks >= MARKDOWN_SECTION_MIN_GROUP_BLOCKS && descendants + nodeCount > MARKDOWN_SECTION_TARGET_NODES) ||
        (isHeading && blocks >= MARKDOWN_SECTION_HEADING_SPLIT_BLOCKS)
      if (shouldSplit) flush()
      section.appendChild(node)
      blocks += 1
      descendants += nodeCount
      estHeight += estimateMarkdownBlockHeight(node)
    } else if (section.childNodes.length > 0 || (node.textContent && node.textContent.trim().length > 0)) {
      section.appendChild(node)
    }
  }
  flush()

  container.replaceChildren(fragment)
  return true
}

export function observeMarkdownMathVisibility(
  root: HTMLElement,
  htmlLength: number,
  active: () => boolean,
  onNearby?: (elements: HTMLElement[]) => void,
  options?: {
    viewport?: HTMLElement
    onLeave?: (elements: HTMLElement[]) => void
    onMeasure?: (wrapper: HTMLElement, height: number) => void
    onAuto?: () => void
  },
) {
  if (
    typeof ResizeObserver === "undefined" ||
    typeof IntersectionObserver === "undefined" ||
    typeof CSS === "undefined"
  ) {
    return
  }
  if (!CSS.supports("content-visibility", "auto") || !CSS.supports("contain-intrinsic-block-size", "auto 0px")) {
    return undefined
  }
  const targets = markdownMathVisibilityTargets(root, htmlLength)
  if (!targets.length) return
  let disposed = false
  const pending = new Set(targets)

  const releaseNearby = observeNearbyMath(root, targets, active, onNearby, {
    viewport: options?.viewport,
    onLeave: options?.onLeave,
  })

  // Measure every standalone formula once before enabling `content-visibility: auto`
  // so Chromium records each block's exact last-remembered size. Skipping this
  // leaves unvisited formulas at the 64px intrinsic fallback, which causes
  // repeated height shifts and viewport jitter as formulas enter `data-math-nearby`.
  root.dataset.markdownMathVisibility = "measure"
  let frame: number | undefined
  const observer = new ResizeObserver((entries) => {
    if (disposed) return
    for (const entry of entries) {
      const target = entry.target
      if (!(target instanceof HTMLElement) || entry.contentRect.width <= 0 || entry.contentRect.height <= 0) continue
      observer.unobserve(target)
      pending.delete(target)
      const wrapper = target.parentElement
      const height = entryBlockHeight(entry)
      if (wrapper instanceof HTMLElement && height !== undefined) {
        options?.onMeasure?.(wrapper, height)
      }
    }
    if (pending.size || frame !== undefined) return
    // Changing containment can resize the observed parent timeline row.
    // Commit after this delivery cycle, before the next layout pass.
    frame = requestAnimationFrame(() => {
      frame = undefined
      if (disposed) return
      root.dataset.markdownMathVisibility = "auto"
      options?.onAuto?.()
    })
  })
  for (const viewport of pending) observer.observe(viewport)

  return () => {
    disposed = true
    observer.disconnect()
    releaseNearby()
    if (frame !== undefined) cancelAnimationFrame(frame)
    delete root.dataset.markdownMathVisibility
  }
}

function markdownNodeEqual(current: Node, incoming: Node) {
  if (current.isEqualNode(incoming)) return true
  if (!(current instanceof Element) || !(incoming instanceof Element)) return false
  if (!current.querySelector(markdownEnhancementSelector)) return false

  const canonical = current.cloneNode(true) as Element
  canonical.querySelectorAll(markdownEnhancementSelector).forEach((node) => node.remove())
  return canonical.isEqualNode(incoming)
}

export function reconcileMarkdownDom(container: HTMLElement, incoming: HTMLElement) {
  morphdom(container, incoming, {
    childrenOnly: true,
    onBeforeElUpdated: (fromEl, toEl) => {
      if (markdownNodeEqual(fromEl, toEl)) return false
      if (fromEl.getAttribute("data-opencode-math-tex") !== toEl.getAttribute("data-opencode-math-tex")) return true
      if (stable(fromEl) && stable(toEl) && fromEl.textContent === toEl.textContent) return false
      return true
    },
    onBeforeNodeDiscarded: (node) => {
      if (node instanceof Element && node.matches(markdownEnhancementSelector)) return false
      return true
    },
  })
}

// Debounce delay before upgrading from fast parse to full parse (with shiki)
const HIGHLIGHT_DEBOUNCE_MS = 600
const HIGHLIGHT_IDLE_TIMEOUT_MS = 4_000
const DOM_WARN_MS = 50

// Converts the `data-ml` marker spans emitted by `parseAnnotated` into
// `data-source-line` attributes on the rendered top-level elements, removing
// the markers. Runs on the detached staging node before it enters the DOM.
export function applyLineAnnotations(root: HTMLElement) {
  let line: number | undefined
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof HTMLElement && node.dataset.ml) {
      const value = Number(node.dataset.ml)
      node.remove()
      if (Number.isFinite(value) && value > 0) line = value
      continue
    }
    if (node instanceof HTMLElement && line !== undefined) {
      node.dataset.sourceLine = String(line)
    }
  }
}

export function Markdown(
  props: ComponentProps<"div"> & {
    text: string
    cacheKey?: string
    stage?: MarkdownStage
    onStage?: (key: string, stage: MarkdownStage | undefined) => void
    plain?: boolean
    eager?: boolean
    viewport?: HTMLElement
    class?: string
    classList?: Record<string, boolean>
    streaming?: boolean
    instant?: boolean
    highlight?: "full" | "defer"
    chunked?: boolean
    math?: "full" | "defer"
    fileLinks?: boolean
    annotateLines?: boolean
    anchorBlocks?: boolean
    onBeforeDomUpdate?: (container: HTMLDivElement) => void | (() => void)
  },
) {
  const [local, others] = splitProps(props, [
    "text",
    "cacheKey",
    "stage",
    "onStage",
    "plain",
    "eager",
    "viewport",
    "class",
    "classList",
    "streaming",
    "instant",
    "highlight",
    "chunked",
    "math",
    "fileLinks",
    "annotateLines",
    "anchorBlocks",
    "onBeforeDomUpdate",
  ])
  const marked = useMarked()
  const active = useContext(MarkdownActive)
  const promoteActive = useContext(MarkdownPromoteActive)
  const rendererScope = markdownRendererScope(marked)
  const i18n = useI18n()
  const [root, setRoot] = createSignal<HTMLDivElement>()
  const [ready, setReady] = createSignal(true)
  const eager = createMemo(() => initialMarkdownEager(local))
  const mathMode = createMemo<"full" | "defer">(() => {
    if (local.stage === "full") return "full"
    if (local.stage === "structure") return "defer"
    return local.math ?? "full"
  })
  const [seen, setSeen] = createSignal(eager())
  const [mathSeen, setMathSeen] = createSignal(
    initialMarkdownMathSeen({ stage: local.stage, eager: local.eager, math: local.math }),
  )
  const labels = createMemo(() => ({
    copy: i18n.t("ui.message.copy"),
    copied: i18n.t("ui.message.copied"),
    expand: i18n.t("ui.message.expandAll"),
    collapse: i18n.t("ui.message.showLess"),
  }))

  const visible = createMemo(() => eager() || seen())
  const mathReady = createMemo(() => mathMode() !== "defer" || eager() || mathSeen())
  const mode = createMemo<"full" | "fast" | "lite" | "plain">(() => {
    if (local.plain) return "plain"
    if (local.streaming) return "fast"
    if (!visible()) return "lite"
    return "full"
  })
  const stage = createMemo<MarkdownStage>(() => {
    if (mode() === "lite") return "lite"
    if (mathReady()) return "full"
    return "structure"
  })
  const normalizedSource = createMemo(() => (active() ? prepareMarkdownSource(local.text, !!local.streaming) : ""))
  const normalizedHash = createMemo(() => (active() && !local.streaming ? checksum(normalizedSource()) : undefined))
  const key = createMemo(() => local.cacheKey ?? (normalizedHash() || `len:${local.text.length}`))

  const src = createMemo(() => {
    if (!ready() || !active()) return
    const markdown = local.text
    const normalized = normalizedSource()
    const hash = normalizedHash()
    const current = mode()
    const math: "full" | "defer" = mathReady() ? "full" : "defer"
    const annotated = !!local.annotateLines && !local.streaming
    const anchored = !!local.anchorBlocks
    const cache = `${rendererScope}:${markdownCacheMode({ highlight: local.highlight, chunked: local.chunked, math, annotated, anchored })}`
    const key = hash ? `${cache}:${current}:${hash}` : undefined
    return {
      markdown,
      normalized,
      hash,
      mode: current,
      key,
      cacheKey: local.cacheKey ? `${cache}:${current}:${local.cacheKey}` : undefined,
      streaming: !!local.streaming,
      highlight: local.highlight,
      chunked: local.chunked,
      math,
      annotated,
      anchored,
    }
  })

  createEffect(() => {
    const input = src()
    if (!input) return
    markImpact("src", {
      key: input.cacheKey ?? input.key,
      mode: input.mode,
      math: input.math,
      text: input.markdown.length,
      streaming: input.streaming,
    })
  })

  // Streaming render state: chunk inputs and their sanitized html, reused
  // across frames so only the unfinished tail is re-parsed (see renderStreaming).
  // Keyed by the cache slot so the same component re-used for another message
  // starts over.
  let streamRender: (StreamRenderState & { slot: string; text: string }) | undefined
  let streamSeq = 0
  let streamAppliedSeq = 0
  let committedChunks: { htmls: string[]; nodeCounts: number[]; fileLinks: boolean } | undefined
  let committedHtml = ""
  let committedContainer: HTMLDivElement | undefined
  let committedStash: { key: string; fileLinks: boolean } | undefined
  const [committedVersion, setCommittedVersion] = createSignal(0)

  // The initial cache hit is final even while the async fetcher is resolving.
  let warmSource: ReturnType<typeof src> | undefined
  const [html] = createResource(
    src,
    async (input): Promise<{ html: string; fallback: boolean; chunks?: string[] }> => {
      if (!input) return { html: "", fallback: false }
      if (isServer) return { html: fallback(input.markdown), fallback: false }

      const key = input.cacheKey ?? input.key
      if (!input.streaming && key && input.hash) {
        const hit = cache.get(key, input.hash, input.normalized)
        if (hit !== undefined) {
          mark("cache-hit", {
            key: input.cacheKey ?? input.key,
            mode: input.mode,
            math: input.math,
            text: input.markdown.length,
          })
          return { html: hit, fallback: false }
        }
        // A prewarm for this exact slot may still be in flight — join it rather
        // than racing a duplicate parse (the mount already painted empty).
        const inFlight = cache.pending(key)
        if (inFlight) {
          await inFlight.catch(() => {})
          const joined = cache.get(key, input.hash, input.normalized)
          if (joined !== undefined) {
            mark("cache-hit", {
              key: input.cacheKey ?? input.key,
              mode: input.mode,
              math: input.math,
              text: input.markdown.length,
            })
            return { html: joined, fallback: false }
          }
        }
      }

      if (!untrack(promoteActive)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        if (!live) return { html: "", fallback: false }
      }

      const ticket = !input.streaming && key && input.hash ? cache.begin(key, input.hash, input.normalized) : undefined
      const time = performance.now()
      // Line-annotated rendering requires the local full pipeline (KaTeX-aware
      // tokenization); anything else silently falls back to plain rendering.
      const { parseAnnotated } = marked
      const useAnnotated =
        input.annotated === true &&
        input.mode === "full" &&
        input.math === "full" &&
        typeof parseAnnotated === "function"
      const renderFallback = () =>
        input.anchored ? fallbackAnchoredMarkdown(input.normalized) : fallback(input.normalized)
      const renderFailure = (err: unknown) => {
        console.error(
          `[markdown] render failed key=${input.cacheKey ?? input.key ?? "none"} text=${input.markdown.length} error=${err instanceof Error ? err.message : String(err)}`,
        )
      }
      let streamChunks: string[] | undefined
      const rendered = await renderMarkdownWithFallback({
        fallback: renderFallback,
        onError: renderFailure,
        render: async () => {
          if (input.streaming && input.mode === "fast") {
            // `input.key` embeds a content hash that changes every frame, so
            // only `cacheKey` (the part id) is a stable slot identity. Include
            // renderer/math/highlight scope when `cacheKey` is omitted so a mode
            // flip cannot reuse stale chunk HTMLs.
            const slot = input.cacheKey ?? `${rendererScope}:${input.math}:${input.highlight ?? "full"}`
            if (streamRender?.slot !== slot) {
              streamRender = undefined
              streamAppliedSeq = 0
            }
            const seq = ++streamSeq
            const out = await renderStreaming(input.normalized, streamRender, async (src) =>
              sanitize(
                upgradeStreamingMath(
                  await marked.parseFast(src),
                  { mode: "fast", math: input.math },
                  marked.renderMath,
                ),
              ),
            )
            // Overlapping fetches race: keep the newest completed render so a
            // stale completion cannot roll the chunk state back.
            if (seq >= streamAppliedSeq) {
              streamAppliedSeq = seq
              streamRender = { ...out.state, slot, text: input.normalized }
            }
            streamChunks = out.state.htmls
            return out.html
          }
          streamRender = undefined
          const parsed =
            input.anchored && input.mode !== "plain"
              ? await marked.parseAnchored(input.normalized, { mode: input.mode, math: input.math })
              : useAnnotated && parseAnnotated
                ? await parseAnnotated(input.normalized)
                : input.mode === "plain"
                  ? fallback(input.normalized)
                  : await (
                      input.mode === "lite"
                        ? marked.parseLite
                        : input.math === "defer" && marked.parseNoMath
                          ? marked.parseNoMath
                          : marked.parse
                    )(input.normalized)
          return upgradeStreamingMath(parsed, input, marked.renderMath)
        },
      })
      if (!live) return { html: "", fallback: false }
      const safe =
        input.mode === "plain" || (input.streaming && !rendered.fallback) ? rendered.html : sanitize(rendered.html)
      mark("parse", {
        key: input.cacheKey ?? input.key,
        mode: input.mode,
        math: input.math,
        streaming: input.streaming,
        text: input.markdown.length,
        html: safe.length,
        took: Math.round(performance.now() - time),
      })
      if (!input.streaming && key && input.hash) {
        cache.set(key, input.hash, safe, {
          streaming: input.streaming,
          fallback: rendered.fallback,
          ticket,
          source: input.normalized,
        })
      }
      return { html: safe, fallback: rendered.fallback, chunks: rendered.fallback ? undefined : streamChunks }
    },
    {
      initialValue: (() => {
        // A warm cache makes the first commit the final render. Resolving the
        // resource one tick later would still have painted the raw fallback
        // for a frame — the first-frame flash this is meant to avoid.
        const input = untrack(src)
        if (input) {
          const key = input.cacheKey ?? input.key
          if (key && input.hash) {
            const hit = cache.get(key, input.hash, input.normalized)
            if (hit !== undefined) {
              warmSource = input
              return { html: hit, fallback: false }
            }
            // A prewarm is still rendering this slot — paint empty and let the
            // resource join it rather than flashing the raw source for a frame.
            if (cache.pending(key)) return { html: "", fallback: false }
          }
        }
        return { html: isServer || local.instant ? fallback(local.text) : "", fallback: false }
      })(),
    },
  )

  let live = true
  let domMathMode: "full" | "defer" | undefined
  let info = {
    key: local.cacheKey ?? "",
    text: local.text.length,
    streaming: !!local.streaming,
  }
  const dom = createMarkdownDomController({
    active,
    getLabels: () => untrack(labels),
    getCommittedHtml: () => committedHtml,
  })

  createEffect(() => {
    info = {
      key: local.cacheKey ?? "",
      text: local.text.length,
      streaming: !!local.streaming,
    }
  })

  onMount(() => {
    if (info.streaming) {
      console.debug(`[markdown] mount key=${info.key || "none"} text=${String(info.text)}`)
    }
    setReady(true)
  })

  createEffect(
    on(
      () => [root(), local.viewport, eager(), local.anchorBlocks, active(), promoteActive()] as const,
      ([container, viewport, eager, anchored, visible, canPromote]) => {
        if (!visible || !canPromote) return
        if (!container || eager) {
          if (eager) setSeen(true)
          return
        }
        if (typeof IntersectionObserver === "undefined") {
          batch(() => {
            setSeen(true)
            if (anchored) setMathSeen(true)
          })
          return
        }
        const observer = new IntersectionObserver(
          (entries) => {
            if (!live || !active() || !promoteActive() || !container.isConnected) return
            if (!entries.some((entry) => entry.isIntersecting)) return
            if (anchored) {
              if (untrack(() => seen() && mathSeen())) return
              anchoredUpgrades.set(container, {
                viewport,
                active: () => active() && promoteActive(),
                promote: () => {
                  if (!live || !container.isConnected) return
                  console.debug(`[markdown] anchored promote key=${info.key || "none"} text=${info.text}`)
                  batch(() => {
                    setSeen(true)
                    setMathSeen(true)
                  })
                },
              })
              scheduleAnchoredUpgrade()
              return
            }
            setSeen(true)
          },
          {
            root: viewport,
            rootMargin: anchored ? "200px 0px" : "800px 0px",
          },
        )
        observer.observe(container)
        onCleanup(() => {
          observer.disconnect()
          if (anchored) cancelAnchoredUpgrade(container)
        })
      },
    ),
  )

  createEffect(
    on(
      () => [root(), local.viewport, eager(), mathMode(), local.anchorBlocks, active(), promoteActive()] as const,
      ([container, viewport, eager, math, anchored, visible, canPromote]) => {
        if (!visible || !canPromote) return
        if (anchored && !eager && math === "defer") return
        if (!container || eager || math !== "defer" || typeof IntersectionObserver === "undefined") {
          setMathSeen(true)
          return
        }
        const observer = new IntersectionObserver(
          (entries) => {
            if (!live || !active() || !promoteActive() || !container.isConnected) {
              console.debug("[markdown] skip stale math observer", {
                key: info.key,
                text: info.text,
              })
              return
            }
            if (!entries.some((entry) => entry.isIntersecting)) return
            setMathSeen(true)
          },
          {
            root: viewport,
            rootMargin: "0px 0px",
          },
        )
        observer.observe(container)
        onCleanup(() => observer.disconnect())
      },
    ),
  )

  createEffect(() => {
    const next = stage()
    const id = key()
    markImpact("stage", {
      key: id,
      stage: next,
    })
    local.onStage?.(id, next)
  })

  createEffect(
    on(
      () => [key(), local.onStage] as const,
      ([id, onStage]) => {
        onCleanup(() => onStage?.(id, undefined))
      },
    ),
  )

  let fade: ReturnType<typeof createMarkdownFade> | undefined

  createEffect(() => {
    if (fade && (!active() || !local.streaming)) {
      fade.clear()
      fade = undefined
    }
    if (!active()) return
    const container = root()
    const rendered = html()
    const content = rendered?.html
    if (!container) return
    if (isServer) return
    const loading = html.loading && (!warmSource || warmSource !== untrack(src))
    if (!html.loading) warmSource = undefined
    if (rendered?.fallback || loading) container.dataset.markdownFallback = "true"
    else delete container.dataset.markdownFallback

    markImpact("dom-effect", {
      key: local.cacheKey ?? "",
      text: local.text.length,
      html: content?.length ?? 0,
      stage: stage(),
    })

    if (committedContainer !== container) {
      committedContainer = container
      committedHtml = ""
      committedStash = undefined
      committedChunks = undefined
    }
    dom.attach(container)

    const isStreaming = local.streaming
    if (!isStreaming) committedChunks = undefined
    const updateMathVisibility = () => {
      dom.updateVisibility(container, {
        enabled: !!content && !isStreaming && !local.plain && !loading && !rendered?.fallback && stage() === "full",
        sectioned: container.dataset.markdownSectioned === "true",
        htmlLength: content?.length ?? 0,
        viewport: local.viewport,
      })
    }
    if (isStreaming || local.plain) dom.resetVisibility()

    if (!content) {
      committedChunks = undefined
      committedHtml = ""
      committedStash = undefined
      fade?.clear()
      const afterDomUpdate = container.childNodes.length
        ? beginMarkdownDomUpdate(container, local.onBeforeDomUpdate)
        : undefined
      dom.clearContent()
      delete container.dataset.markdownSectioned
      container.innerHTML = ""
      if (!html.loading) container.dataset.markdownRenderedStage = stage()
      else delete container.dataset.markdownRenderedStage
      afterDomUpdate?.()
      return
    }

    if (committedHtml === content) {
      if (
        !isStreaming &&
        !html.loading &&
        content.includes("<pre") &&
        container.querySelector('[data-code-streaming="true"]')
      ) {
        const nextLabels = untrack(labels)
        const frame = requestAnimationFrame(() => {
          if (!live || !active() || !container.isConnected) return
          updateCodeCollapse(container, false, nextLabels)
        })
        onCleanup(() => cancelAnimationFrame(frame))
      }
      if (!html.loading) container.dataset.markdownRenderedStage = stage()
      updateMathVisibility()
      return
    }

    const next = untrack(labels)
    const fileLinks = local.fileLinks !== false
    const prevHtml = committedHtml
    const chunked = local.chunked
    const upgrading = !isStreaming && domMathMode === "defer" && src()?.math === "full"
    // Virtualized timelines own their anchors and all viewport corrections.
    const pane =
      !local.onBeforeDomUpdate && (isStreaming || upgrading) && !container.closest("[data-timeline-row]")
        ? view(container)
        : null
    const reveal =
      isStreaming && prevHtml && !rendered?.fallback && container.closest('[data-component="text-part"]')
        ? (fade ??= createMarkdownFade()).capture(container)
        : undefined
    const before = isStreaming || upgrading ? snap(pane) : undefined
    const upgradeHeight = upgrading && pane ? container.offsetHeight : 0
    const upgradeBox = upgrading && pane ? container.getBoundingClientRect() : undefined
    const paneBox = upgrading && pane ? pane.getBoundingClientRect() : undefined
    const time = performance.now()
    let afterDomUpdate: (() => void) | undefined
    const beforeDomUpdate = () => {
      afterDomUpdate = beginMarkdownDomUpdate(container, local.onBeforeDomUpdate)
      dom.beforeDomMutation()
      if (local.anchorBlocks) {
        console.debug(
          `[markdown] anchored commit begin key=${local.cacheKey ?? "none"} stage=${stage()} text=${local.text.length}`,
        )
      }
    }

    if (isStreaming && prevHtml && content.length < prevHtml.length) {
      console.warn(
        `[markdown] html rollback ${JSON.stringify({
          key: local.cacheKey ?? "",
          prev: prevHtml.length,
          next: content.length,
          text: local.text.length,
          tail: clip(local.text),
        })}`,
      )
    }

    const done = (
      mode: string,
      options?: {
        tailCodeWrappers?: HTMLElement[]
        tailHasEnhancement?: boolean
      },
    ) => {
      const took = performance.now() - time
      committedHtml = content
      committedStash =
        isStreaming ||
        local.plain ||
        local.annotateLines ||
        local.anchorBlocks ||
        loading ||
        rendered?.fallback ||
        stage() !== "full"
          ? undefined
          : { key: local.cacheKey ?? key(), fileLinks }
      dom.afterDomMutation()
      if (mode === "append" && options?.tailHasEnhancement === false && dom.isEnhancedFor(prevHtml)) {
        dom.markEnhanced(content)
      } else {
        setCommittedVersion((v) => v + 1)
      }
      if (!loading) container.dataset.markdownRenderedStage = stage()
      else if (!prevHtml) delete container.dataset.markdownRenderedStage
      afterDomUpdate?.()
      reveal?.()
      updateMathVisibility()
      if (local.anchorBlocks) {
        console.debug(`[markdown] anchored commit end key=${local.cacheKey ?? "none"} stage=${stage()} mode=${mode}`)
      }

      if (took > DOM_WARN_MS) {
        console.warn("[markdown] slow dom", {
          key: local.cacheKey ?? "",
          mode,
          streaming: isStreaming,
          text: local.text.length,
          prev: prevHtml.length,
          next: content.length,
          nodes: container.childNodes.length,
          took: Math.round(took),
        })
      }

      mark("dom", {
        key: local.cacheKey ?? "",
        mode,
        streaming: isStreaming,
        upgrading,
        text: local.text.length,
        prev: prevHtml.length,
        next: content.length,
        nodes: container.childNodes.length,
        took: Math.round(took),
      })
      markImpact("dom-apply", {
        key: local.cacheKey ?? "",
        mode,
        streaming: isStreaming,
        upgrading,
        text: local.text.length,
        prev: prevHtml.length,
        next: content.length,
        nodes: container.childNodes.length,
        took: Math.round(took),
      })

      // Layout reads after the DOM write (scroll metrics for the jump
      // diagnostic, height delta for the upgrade compensation) run inside rAF
      // where the browser has already settled layout — reading them here would
      // force a synchronous reflow on every streamed frame.
      if ((isStreaming && before && pane) || (upgrading && pane && upgradeBox && paneBox && upgradeHeight)) {
        const frame = requestAnimationFrame(() => {
          if (!active() || !container.isConnected) return
          if (isStreaming && before && pane) {
            const after = snap(pane)
            if (after) {
              const jump = after.top - before.top
              const shrink = after.height - before.height
              if (jump < -24) {
                console.warn("[markdown] scroll jump", {
                  key: local.cacheKey ?? "",
                  mode,
                  jump,
                  grow: shrink,
                  htmlPrev: prevHtml.length,
                  htmlNext: content.length,
                  text: local.text.length,
                  before,
                  after,
                })
              }
            }
          }
          // Mode upgrade scroll compensation (defer → full, KaTeX rendering)
          if (upgrading && pane && upgradeBox && paneBox && upgradeHeight) {
            const delta = container.offsetHeight - upgradeHeight
            if (delta > 0 && upgradeBox.bottom <= paneBox.top) {
              pane.scrollTop += delta
            }
          }
        })
        onCleanup(() => cancelAnimationFrame(frame))
      }

      if (content.includes("<pre")) {
        if (isStreaming) {
          if (!options?.tailCodeWrappers || options.tailCodeWrappers.length > 0) {
            updateCodeCollapse(container, true, next, before?.client, options?.tailCodeWrappers)
          }
        } else {
          const frame = requestAnimationFrame(() => {
            if (!live || !active() || !container.isConnected) return
            updateCodeCollapse(container, false, next, before?.client)
          })
          onCleanup(() => cancelAnimationFrame(frame))
        }
      }

      const m = src()?.math
      domMathMode = m === "full" || m === "defer" ? m : undefined
    }

    // O(tail-chunk) incremental append path: during streaming, renderStreaming
    // already preserves unchanged leading chunk HTMLs. Parse and append only
    // the newly added/updated tail chunks instead of re-parsing the full HTML.
    const incomingChunks = rendered?.chunks
    if (isStreaming && incomingChunks && !local.annotateLines && !local.anchorBlocks) {
      const committedTotal = committedChunks ? committedChunks.nodeCounts.reduce((acc, n) => acc + n, 0) : -1
      let common = 0
      if (
        committedChunks &&
        committedChunks.fileLinks === fileLinks &&
        container.childNodes.length === committedTotal
      ) {
        while (
          common < committedChunks.htmls.length &&
          common < incomingChunks.length &&
          committedChunks.htmls[common] === incomingChunks[common]
        ) {
          common++
        }
      }
      if (common > 0 && committedChunks) {
        let keepNodes = 0
        for (let i = 0; i < common; i++) keepNodes += committedChunks.nodeCounts[i]!
        beforeDomUpdate()
        while (container.childNodes.length > keepNodes) {
          const child = container.lastChild
          if (!child) break
          container.removeChild(child)
        }
        const nextNodeCounts = committedChunks.nodeCounts.slice(0, common)
        const tailCodeWrappers: HTMLElement[] = []
        let tailHasEnhancement = false
        const temp = document.createElement("div")
        for (let i = common; i < incomingChunks.length; i++) {
          const chunkHtml = incomingChunks[i]
          if (!chunkHtml) {
            nextNodeCounts.push(0)
            continue
          }
          temp.innerHTML = chunkHtml
          prepareMarkdownDom(temp, { fileLinks })
          if (chunkHtml.includes("<pre")) {
            tailHasEnhancement = true
            for (const wrapper of temp.querySelectorAll<HTMLElement>('[data-component="markdown-code"]')) {
              tailCodeWrappers.push(wrapper)
            }
          }
          if (!tailHasEnhancement && chunkHtml.includes("katex-display")) {
            tailHasEnhancement = true
          }
          nextNodeCounts.push(temp.childNodes.length)
          while (temp.firstChild) container.appendChild(temp.firstChild)
        }
        committedChunks = { htmls: incomingChunks.slice(), nodeCounts: nextNodeCounts, fileLinks }
        done("append", { tailCodeWrappers, tailHasEnhancement })
        return
      }
      // Establish or rebuild the chunk map when replacing an initial instant
      // fallback, mounting into an empty container, or when chunk 0 changes
      // (single-paragraph growth, late link-definition arrival, fileLinks toggle).
      beforeDomUpdate()
      const nextNodeCounts: number[] = []
      const fragment = document.createDocumentFragment()
      const temp = document.createElement("div")
      for (let i = 0; i < incomingChunks.length; i++) {
        const chunkHtml = incomingChunks[i]
        if (!chunkHtml) {
          nextNodeCounts.push(0)
          continue
        }
        temp.innerHTML = chunkHtml
        prepareMarkdownDom(temp, { fileLinks })
        nextNodeCounts.push(temp.childNodes.length)
        while (temp.firstChild) fragment.appendChild(temp.firstChild)
      }
      container.replaceChildren(fragment)
      committedChunks = { htmls: incomingChunks.slice(), nodeCounts: nextNodeCounts, fileLinks }
      done("replace")
      return
    }

    committedChunks = undefined

    // Fast-append path: during streaming, if new HTML starts with the previous HTML,
    // find the common top-level node boundary and only morphdom the tail.
    if (isStreaming && prevHtml && content.startsWith(prevHtml.slice(0, Math.max(0, prevHtml.lastIndexOf("<"))))) {
      // Find how many top-level children are stable
      const existingCount = container.childNodes.length
      if (existingCount > 0) {
        const temp = document.createElement("div")
        temp.innerHTML = content
        if (local.annotateLines && !local.anchorBlocks) applyLineAnnotations(temp)
        prepareMarkdownDom(temp, { fileLinks })
        if (local.anchorBlocks) applyLineAnnotations(temp)
        const newCount = temp.childNodes.length

        // Check how many leading children are identical
        let stableCount = 0
        const limit = Math.min(existingCount, newCount)
        for (let i = 0; i < limit - 1; i++) {
          const existing = container.childNodes[i]
          const incoming = temp.childNodes[i]
          if (existing && incoming && markdownNodeEqual(existing, incoming)) {
            stableCount++
          } else {
            break
          }
        }

        if (stableCount > 0 && stableCount >= existingCount - 1) {
          beforeDomUpdate()
          // Remove unstable trailing nodes from container
          while (container.childNodes.length > stableCount) {
            const child = container.lastChild
            if (!child) break
            container.removeChild(child)
          }
          // Append all nodes from stableCount onward from temp
          while (temp.childNodes.length > stableCount) {
            const node = temp.childNodes[stableCount]
            container.appendChild(node)
          }
          done("append")
          return
        }
      }
    }

    // Fast remount path for heavy cached blocks (e.g. large KaTeX math turns):
    // reuse the stashed DocumentFragment from unmount instead of re-parsing
    // hundreds of KB of HTML synchronously during virtualized scroll.
    if (
      !isStreaming &&
      !local.plain &&
      !loading &&
      !rendered?.fallback &&
      stage() === "full" &&
      !prevHtml &&
      container.childNodes.length === 0 &&
      !local.annotateLines &&
      !local.anchorBlocks &&
      content.length >= MARKDOWN_DOM_STASH_MIN_HTML
    ) {
      const stashed = takeMarkdownDomStash(local.cacheKey ?? key(), content, fileLinks)
      if (stashed) {
        beforeDomUpdate()
        if (stashed.firstElementChild?.getAttribute("data-slot") === "markdown-section") {
          container.dataset.markdownSectioned = "true"
        } else {
          delete container.dataset.markdownSectioned
        }
        container.replaceChildren(stashed)
        done("replace")
        return
      }
    }

    // Chunked path prefers a simple replace on first mount to avoid expensive diffing.
    const temp = document.createElement("div")
    temp.innerHTML = content
    if (local.annotateLines && !local.anchorBlocks) applyLineAnnotations(temp)
    prepareMarkdownDom(temp, { fileLinks })
    if (local.anchorBlocks) applyLineAnnotations(temp)
    const sectioned =
      !isStreaming &&
      !local.plain &&
      !local.annotateLines &&
      !local.anchorBlocks &&
      !loading &&
      !rendered?.fallback &&
      stage() === "full" &&
      partitionMarkdownSections(temp, content.length)
    const wasSectioned = container.dataset.markdownSectioned === "true"

    if (
      (chunked || container.childNodes.length === 0 || sectioned !== wasSectioned) &&
      (!prevHtml || sectioned !== wasSectioned)
    ) {
      beforeDomUpdate()
      if (sectioned) container.dataset.markdownSectioned = "true"
      else delete container.dataset.markdownSectioned
      container.replaceChildren(...Array.from(temp.childNodes))
      done("replace")
      return
    }

    beforeDomUpdate()
    if (sectioned) container.dataset.markdownSectioned = "true"
    else delete container.dataset.markdownSectioned
    reconcileMarkdownDom(container, temp)
    done("morph")
  })

  createEffect(() => {
    if (!active() || !promoteActive()) return
    committedVersion()
    const container = root()
    const next = labels()
    if (!container) return
    if (isServer) return
    const content = committedContainer === container ? committedHtml : ""
    if (!content) return
    if (!dom.needsEnhancement(container, content, next)) return

    dom.scheduleEnhancement(() => {
      if (!live || !active() || !promoteActive() || !container.isConnected) return
      if (committedContainer !== container || committedHtml !== content) return
      dom.syncEnhancements(container, content, next)
    })
    onCleanup(() => dom.cancelPendingEnhancement())
  })

  onCleanup(() => {
    live = false
    fade?.clear()
    dom.dispose()
    if (info.streaming) {
      console.debug(`[markdown] cleanup key=${info.key || "none"} text=${String(info.text)}`)
    }
    if (isServer) return
    const container = committedContainer
    const stash = committedStash
    const committed = container ? committedHtml : ""
    if (
      !container ||
      !stash ||
      !committed ||
      committed.length < MARKDOWN_DOM_STASH_MIN_HTML ||
      committed.length > MARKDOWN_DOM_STASH_MAX_ENTRY_HTML ||
      !container.childNodes.length
    ) {
      return
    }
    const nodes = container.getElementsByTagName("*").length
    if (nodes > MARKDOWN_DOM_STASH_MAX_ENTRY_NODES) return
    for (const button of container.querySelectorAll('[data-slot="markdown-copy-button"][data-copied]')) {
      button.removeAttribute("data-copied")
    }
    const fragment = document.createDocumentFragment()
    while (container.firstChild) fragment.appendChild(container.firstChild)
    console.debug(`[markdown] dom-stash key=${stash.key} html=${committed.length} nodes=${nodes}`)
    putMarkdownDomStash(stash.key, {
      html: committed,
      fileLinks: stash.fileLinks,
      fragment,
      nodes,
    })
  })

  return (
    <div
      data-component="markdown"
      data-markdown-stage={stage()}
      data-file-links={local.fileLinks === false ? "false" : undefined}
      classList={{
        ...(local.classList ?? {}),
        [local.class ?? ""]: !!local.class,
      }}
      ref={setRoot}
      {...others}
    />
  )
}
