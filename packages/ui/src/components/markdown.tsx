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

export function updateCodeCollapse(root: HTMLElement, streaming: boolean, labels: CopyLabels, viewportHeight?: number) {
  const wrappers = Array.from(root.querySelectorAll<HTMLElement>('[data-component="markdown-code"]'))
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
  return node.closest("[data-slot='scroll-view-viewport'],[data-slot='session-turn-content']") as HTMLElement | null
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

function mathCopyButtonPositions(wrapper: HTMLElement): CopyButtonPosition[] {
  return shouldShowMarkdownMathBottomCopy(wrapper.offsetHeight) ? copyButtonPositions : mathCopyButtonTopPositions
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

export function prepareMarkdownDom(root: HTMLElement, options: { fileLinks?: boolean } = {}) {
  wrapMarkdownBlocks(root)
  if (options.fileLinks !== false) markMarkdownFileLinks(root)
  markCodeLinks(root)
}

function updateMarkdownEnhancements(root: HTMLDivElement, labels: CopyLabels) {
  // Read every formula before inserting buttons: interleaving these operations
  // forces a separate layout for each formula in a newly mounted message.
  const math = Array.from(root.querySelectorAll<HTMLElement>('[data-component="markdown-math"]')).map((wrapper) => ({
    wrapper,
    positions: mathCopyButtonPositions(wrapper),
  }))
  for (const block of root.querySelectorAll("pre")) {
    if (block.parentElement) ensureCopyButtons(block.parentElement, labels, codeCopyButtonPositions(block))
  }
  for (const { wrapper, positions } of math) ensureCopyButtons(wrapper, labels, positions)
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

function setupCodeCopy(root: HTMLDivElement, labels: CopyLabels) {
  const timeouts = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>()

  const updateLabel = (button: HTMLButtonElement) => {
    const copied = button.getAttribute("data-copied") === "true"
    setCopyState(button, labels, copied)
  }

  const handleClick = async (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Element)) return

    const expandButton = target.closest('[data-slot="markdown-expand-button"]')
    if (expandButton instanceof HTMLButtonElement) {
      const wrapper = expandButton.closest('[data-component="markdown-code"]')
      if (!(wrapper instanceof HTMLElement)) return
      toggleCodeExpand(wrapper, expandButton, labels)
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
    await clipboard.writeText(content)
    const buttons = Array.from(wrapper?.querySelectorAll('[data-slot="markdown-copy-button"]') ?? []).filter(
      (el): el is HTMLButtonElement => el instanceof HTMLButtonElement,
    )
    for (const actionButton of buttons) {
      setCopyState(actionButton, labels, true)
      const existing = timeouts.get(actionButton)
      if (existing) clearTimeout(existing)
      const timeout = setTimeout(() => setCopyState(actionButton, labels, false), 2000)
      timeouts.set(actionButton, timeout)
    }
  }

  updateMarkdownEnhancements(root, labels)

  const buttons = Array.from(root.querySelectorAll('[data-slot="markdown-copy-button"]'))
  for (const button of buttons) {
    if (button instanceof HTMLButtonElement) updateLabel(button)
  }

  const expandButtons = Array.from(root.querySelectorAll('[data-slot="markdown-expand-button"]'))
  for (const button of expandButtons) {
    if (button instanceof HTMLButtonElement) {
      setExpandButtonState(button, labels, button.getAttribute("data-expanded") === "true")
    }
  }

  root.addEventListener("click", handleClick)

  return () => {
    root.removeEventListener("click", handleClick)
    for (const timeout of timeouts.values()) {
      clearTimeout(timeout)
    }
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

function normalize(text: string) {
  const ws = /[\t \u00A0\u200B\u3000]/

  const fix = (s: string) => {
    const strong = (m: string, pre: string, body: string, post: string) => {
      if (!pre && !post) return m
      const inner = `${pre}${body}${post}`
      const trimmed = inner.replace(new RegExp(`^(?:${ws.source})+|(?:${ws.source})+$`, "g"), "")
      if (!trimmed) return m
      return `**${trimmed}**`
    }

    const underline = (m: string, pre: string, body: string, post: string) => {
      if (!pre && !post) return m
      const inner = `${pre}${body}${post}`
      const trimmed = inner.replace(new RegExp(`^(?:${ws.source})+|(?:${ws.source})+$`, "g"), "")
      if (!trimmed) return m
      return `__${trimmed}__`
    }

    return s
      .replace(/\*\*([\t \u00A0\u200B\u3000]*)([^\n]*?)([\t \u00A0\u200B\u3000]*)\*\*/g, strong)
      .replace(/__([\t \u00A0\u200B\u3000]*)([^\n]*?)([\t \u00A0\u200B\u3000]*)__/g, underline)
  }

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

    const block = fence(i, line)
    if (block) {
      out += fix(text.slice(from, block.from))
      out += text.slice(block.from, block.to)
      i = block.to - 1
      from = block.to
      line = block.to
      continue
    }

    const inline = code(i)
    if (inline) {
      out += fix(text.slice(from, inline.from))
      out += text.slice(inline.from, inline.to)
      i = inline.to - 1
      from = inline.to
    }
  }

  out += fix(text.slice(from))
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

export function observeNearbyMath(root: HTMLElement, targets: HTMLElement[], active: () => boolean) {
  // Chromium can skip auto-visible formulas for the first paint after a tab
  // returns. Keep the last reading window eager, including during route preview.
  const boxes = targets.map((viewport) => viewport.parentElement!)
  const near = new IntersectionObserver(
    (entries) => {
      if (!active()) return
      for (const entry of entries) entry.target.toggleAttribute("data-math-nearby", entry.isIntersecting)
    },
    { root: view(root), rootMargin: "800px 0px" },
  )
  for (const box of boxes) near.observe(box)
  return () => {
    near.disconnect()
    for (const box of boxes) box.removeAttribute("data-math-nearby")
  }
}

function observeMarkdownMathVisibility(root: HTMLElement, htmlLength: number, active: () => boolean) {
  if (typeof ResizeObserver === "undefined" || typeof IntersectionObserver === "undefined" || typeof CSS === "undefined") return
  if (!CSS.supports("content-visibility", "auto") || !CSS.supports("contain-intrinsic-block-size", "auto 0px")) {
    return undefined
  }
  const targets = markdownMathVisibilityTargets(root, htmlLength)
  if (!targets.length) return
  const pending = new Set(targets)

  const releaseNearby = observeNearbyMath(root, targets, active)

  root.dataset.markdownMathVisibility = "measure"
  let frame: number | undefined
  const observer = new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) {
      if (!(target instanceof HTMLElement) || contentRect.width <= 0 || contentRect.height <= 0) continue
      observer.unobserve(target)
      pending.delete(target)
    }
    if (pending.size || frame !== undefined) return
    // Changing containment can resize the observed parent timeline row.
    // Commit after this delivery cycle, before the next layout pass.
    frame = requestAnimationFrame(() => {
      frame = undefined
      root.dataset.markdownMathVisibility = "auto"
    })
  })
  for (const viewport of pending) observer.observe(viewport)

  return () => {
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
  const normalizedSource = createMemo(() => prepareMarkdownSource(local.text, !!local.streaming))
  const normalizedHash = createMemo(() => checksum(normalizedSource()))
  const key = createMemo(() => local.cacheKey ?? (normalizedHash() || `len:${local.text.length}`))

  const src = createMemo(() => {
    if (!ready()) return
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

  const [html] = createResource(
    src,
    async (input) => {
      if (!input) return { html: "", fallback: false }
      if (isServer) return { html: fallback(input.markdown), fallback: false }

      const key = input.cacheKey ?? input.key
      if (key && input.hash) {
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

      const ticket = key && input.hash ? cache.begin(key, input.hash, input.normalized) : undefined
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
      const rendered = await renderMarkdownWithFallback({
        fallback: renderFallback,
        onError: renderFailure,
        render: async () => {
          if (input.streaming && input.mode === "fast") {
            // `input.key` embeds a content hash that changes every frame, so
            // only `cacheKey` (the part id) is a stable slot identity. Without
            // one, prefix-compare still keeps the state correct.
            const slot = input.cacheKey ?? ""
            if (streamRender?.slot !== slot) streamRender = undefined
            const out = await renderStreaming(input.normalized, streamRender, async (src) =>
              sanitize(
                upgradeStreamingMath(
                  await marked.parseFast(src),
                  { mode: "fast", math: input.math },
                  marked.renderMath,
                ),
              ),
            )
            // Overlapping fetches race: keep whichever state came from the
            // longest text so a stale completion can't roll the chunks back.
            if (!streamRender || input.normalized.length >= streamRender.text.length) {
              streamRender = { ...out.state, slot, text: input.normalized }
            }
            return out.html
          }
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
      if (key && input.hash) {
        cache.set(key, input.hash, safe, {
          streaming: input.streaming,
          fallback: rendered.fallback,
          ticket,
          source: input.normalized,
        })
      }
      return { html: safe, fallback: rendered.fallback }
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
            if (hit !== undefined) return { html: hit, fallback: false }
            // A prewarm is still rendering this slot — paint empty and let the
            // resource join it rather than flashing the raw source for a frame.
            if (cache.pending(key)) return { html: "", fallback: false }
          }
        }
        return { html: isServer || local.instant ? fallback(local.text) : "", fallback: false }
      })(),
    },
  )

  let cancelCopySetup: (() => void) | undefined
  let copyCleanup: (() => void) | undefined
  let mathVisibilityCleanup: (() => void) | undefined
  let live = true
  let domMathMode: "full" | "defer" | undefined
  let enhancedHtml: string | undefined
  let info = {
    key: local.cacheKey ?? "",
    text: local.text.length,
    streaming: !!local.streaming,
  }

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

  onCleanup(() => {
    live = false
    mathVisibilityCleanup?.()
    if (info.streaming) {
      console.debug(`[markdown] cleanup key=${info.key || "none"} text=${String(info.text)}`)
    }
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
        if (!container || eager || math !== "defer") {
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

  let fade: ReturnType<typeof createMarkdownFade> | undefined
  onCleanup(() => {
    fade?.clear()
    local.onStage?.(key(), undefined)
  })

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
    if (rendered?.fallback || html.loading) container.dataset.markdownFallback = "true"
    else delete container.dataset.markdownFallback

    markImpact("dom-effect", {
      key: local.cacheKey ?? "",
      text: local.text.length,
      html: content?.length ?? 0,
      stage: stage(),
    })

    const isStreaming = local.streaming
    const resetMathVisibility = () => {
      mathVisibilityCleanup?.()
      mathVisibilityCleanup = undefined
    }
    const updateMathVisibility = () => {
      if (!content || isStreaming || local.plain || html.loading || rendered?.fallback || stage() !== "full") return
      mathVisibilityCleanup ??= observeMarkdownMathVisibility(container, content.length, active)
    }
    if (isStreaming || local.plain) resetMathVisibility()

    if (!content) {
      fade?.clear()
      const afterDomUpdate = container.childNodes.length
        ? beginMarkdownDomUpdate(container, local.onBeforeDomUpdate)
        : undefined
      resetMathVisibility()
      container.innerHTML = ""
      delete container.dataset.html
      if (!html.loading) container.dataset.markdownRenderedStage = stage()
      else delete container.dataset.markdownRenderedStage
      afterDomUpdate?.()
      return
    }

    if (container.dataset.html === content) {
      if (!html.loading) container.dataset.markdownRenderedStage = stage()
      updateMathVisibility()
      return
    }

    const next = untrack(labels)
    const fileLinks = local.fileLinks !== false
    const prevHtml = container.dataset.html ?? ""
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
      resetMathVisibility()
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

    const done = (mode: string) => {
      const took = performance.now() - time
      container.dataset.html = content
      container.dataset.markdownRenderedStage = stage()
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

      if (isStreaming) {
        const fileLinkCount = container.querySelectorAll("a[data-file-link]").length
        const enhancementCount = container.querySelectorAll(markdownEnhancementSelector).length
        if (fileLinkCount > 0 || enhancementCount > 0) {
          console.debug(
            `[markdown] streaming stable-dom key=${local.cacheKey ?? "none"} mode=${mode} files=${fileLinkCount} enhancements=${enhancementCount} text=${local.text.length}`,
          )
        }
      }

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
          updateCodeCollapse(container, true, next, before?.client)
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

    // Chunked path prefers a simple replace on first mount to avoid expensive diffing.
    const temp = document.createElement("div")
    temp.innerHTML = content
    if (local.annotateLines && !local.anchorBlocks) applyLineAnnotations(temp)
    prepareMarkdownDom(temp, { fileLinks })
    if (local.anchorBlocks) applyLineAnnotations(temp)

    if ((chunked || container.childNodes.length === 0) && !prevHtml) {
      beforeDomUpdate()
      container.replaceChildren(...Array.from(temp.childNodes))
      done("replace")
      return
    }

    beforeDomUpdate()
    reconcileMarkdownDom(container, temp)
    done("morph")
  })

  createEffect(() => {
    if (!active() || !promoteActive()) return
    const content = html()?.html
    const container = root()
    const next = labels()
    if (!container) return
    if (isServer) return
    if (!content || !container.dataset.html) return
    if (enhancedHtml === content && labelsEqual(container, next)) return

    cancelCopySetup?.()
    const setup = () => {
      if (!live || !active() || !promoteActive() || !container.isConnected) return
      if (copyCleanup) copyCleanup()
      copyCleanup = setupCodeCopy(container, next)
      setLabels(container, next)
      enhancedHtml = content
    }
    if ("requestIdleCallback" in window) {
      const id = window.requestIdleCallback(setup, { timeout: 1_000 })
      cancelCopySetup = () => window.cancelIdleCallback(id)
    } else {
      const id = setTimeout(setup, 150)
      cancelCopySetup = () => clearTimeout(id)
    }
    onCleanup(() => cancelCopySetup?.())
  })

  onCleanup(() => {
    cancelCopySetup?.()
    if (copyCleanup) copyCleanup()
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
