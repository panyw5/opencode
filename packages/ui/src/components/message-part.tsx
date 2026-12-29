import {
  Component,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Index,
  Match,
  on,
  Show,
  Switch,
  onMount,
  onCleanup,
  untrack,
  useContext,
  type JSX,
} from "solid-js"
import { createStore } from "solid-js/store"
import { A, useLocation } from "@solidjs/router"
import stripAnsi from "strip-ansi"
import { Dynamic } from "solid-js/web"
import {
  AssistantMessage,
  AgentPart,
  FilePart,
  Message as MessageType,
  Part as PartType,
  ReasoningPart,
  TextPart,
  ToolPart,
  UserMessage,
  Todo,
  QuestionAnswer,
  type QuestionPrompt,
} from "@opencode-ai/sdk/v2"
import { useData } from "../context"
import { useFileComponent } from "../context/file"
import { useDialog } from "../context/dialog"
import { type UiI18n, useI18n } from "../context/i18n"
import { Dialog } from "./dialog"
import { BasicTool, GenericTool } from "./basic-tool"
import { GptProTool } from "./gpt-pro-tool"
import { McpCodeModeTool } from "./mcp-code-mode-tool"
import { Accordion } from "./accordion"
import { StickyAccordionHeader } from "./sticky-accordion-header"
import { Card } from "./card"
import { Collapsible } from "./collapsible"
import { FileIcon } from "./file-icon"
import { Icon } from "./icon"
import { ToolErrorCard } from "./tool-error-card"
import { PresentationCard } from "./presentation-card"
import { DiagramCard } from "./diagram-card"
import { PresentedTaskCard, readPresentedTask } from "./task-card"
import { Checkbox } from "./checkbox"
import { DiffChanges } from "./diff-changes"
import { Markdown, MarkdownActive } from "./markdown"
import type { MarkdownStage } from "./markdown"
import {
  arriveLiveTextPacer,
  createLiveTextPacer,
  frameLiveTextPacer,
  resetLiveTextPacer,
  safeLiveTextEnd,
} from "./live-text-pacer"
import { AttachmentImagePreview } from "./attachment-image-preview"
import { getDirectory as _getDirectory, getFilename } from "@opencode-ai/core/util/path"
import { base64Encode, checksum } from "@opencode-ai/core/util/encode"
import { readSessionReference } from "./session-reference"
import { Tooltip } from "./tooltip"
import { IconButton } from "./icon-button"
import { Button } from "./button"
import { TextField } from "./text-field"
import { showToast } from "./toast"
import { TextShimmer } from "./text-shimmer"
import { AnimatedCountList } from "./tool-count-summary"
import { ToolStatusTitle } from "./tool-status-title"
import { previousTodoList, todoSnapshot } from "./message-todo"
import { animate } from "motion"
import {
  attached,
  clampAttachmentCarouselOffset,
  kind,
  lineReferences,
  sessionAttachmentImages,
  USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE,
} from "./message-file"
import { SessionAttachmentImagePreview } from "./session-attachment-image-preview"
import { ExternalConsultStatusPanel } from "./external-consult-status-panel"
import { externalConsultAdvisors, externalConsultPermission } from "./external-consult-status"
export { isExternalConsultTool } from "./external-consult-status"
import { patchFiles } from "./apply-patch-file"
import { text as diffText } from "./session-diff"
import { skillText } from "./message-skill"
import { hasVisibleText } from "./message-part-text"
import { formatUserMessageMarkdown } from "./user-message-markdown"
import { reasoningElapsedMs } from "./reasoning-time"
import { isDismissedQuestion, isTimedOutQuestion, questionHistory } from "./message-question"
import { InjectedPromptFromParts, splitMathInitializationPrompt } from "./injected-prompt"
import { hookName, isCustomHookTool, normalizeTool } from "./tool-meta"
export { normalizeTool } from "./tool-meta"
import {
  groupParts as groupOrderedParts,
  orderTextReasoningSegments,
  reasoningPartStreaming,
  type PartGroup,
} from "./message-part-order"
import { activeStreamingAssistantMessageID } from "./message-part-stream"
import {
  isTaskResume,
  resolveTaskChildSessionId,
  taskChildSessions,
  taskElapsedBounds,
  taskElapsedSeconds,
  taskSessionBadge,
  taskSessionIndex,
} from "./message-task-session"
import { working as sessionWorking } from "./session-activity"
import { createAutoScroll } from "../hooks"
export type { PartGroup } from "./message-part-order"

type ProviderSummary = {
  id?: string
  name?: string
  models?: Record<string, { name?: string } | undefined>
}

type QuestionHandoff = {
  requestID: string
  sessionID: string
  messageID?: string
  callID?: string
  answers: QuestionAnswer[]
  createdAt: number
}

type QuestionHandoffGlobal = {
  latest?: QuestionHandoff
  byRequest: Record<string, QuestionHandoff | undefined>
  byTool?: Record<string, QuestionHandoff | undefined>
}

const QUESTION_HANDOFF_EVENT = "opencode:question-handoff"
const QUESTION_HANDOFF_MAX_AGE_MS = 30_000

function questionHandoffNow() {
  if (typeof performance === "undefined") return Date.now()
  return performance.now()
}

function questionHandoffGlobal(): QuestionHandoffGlobal | undefined {
  if (typeof window === "undefined") return undefined
  const global = (window as Window & { __opencodeQuestionHandoff?: QuestionHandoffGlobal }).__opencodeQuestionHandoff
  if (global) global.byTool ??= {}
  return global
}

function questionHandoffToolKey(input: { sessionID: string; messageID?: string; callID?: string }): string | undefined {
  if (!input.messageID && !input.callID) return undefined
  return `${input.sessionID}\n${input.messageID ?? ""}\n${input.callID ?? ""}`
}

function cleanupQuestionHandoffs(global: QuestionHandoffGlobal): void {
  const now = questionHandoffNow()
  for (const [requestID, handoff] of Object.entries(global.byRequest)) {
    if (!handoff || now - handoff.createdAt <= QUESTION_HANDOFF_MAX_AGE_MS) continue
    delete global.byRequest[requestID]
    const key = questionHandoffToolKey(handoff)
    if (key) delete global.byTool?.[key]
    if (global.latest?.requestID === requestID) global.latest = undefined
  }
}

function questionHandoffForPart(part: ToolPart): QuestionHandoff | undefined {
  const global = questionHandoffGlobal()
  if (!global) return undefined
  cleanupQuestionHandoffs(global)

  const key = questionHandoffToolKey(part)
  const direct = key ? global.byTool?.[key] : undefined
  if (direct) return direct

  const candidates = Object.values(global.byRequest).filter((handoff): handoff is QuestionHandoff => {
    if (!handoff) return false
    if (!handoff.messageID && !handoff.callID) return false
    if (handoff.sessionID !== part.sessionID) return false
    if (handoff.messageID && handoff.messageID !== part.messageID) return false
    if (handoff.callID && handoff.callID !== part.callID) return false
    return true
  })

  return candidates.at(-1)
}

function providerByID(all: unknown, providerID: string): ProviderSummary | undefined {
  if (!all) return undefined
  if (all instanceof Map) return all.get(providerID) as ProviderSummary | undefined
  if (Array.isArray(all)) {
    return all.find((item): item is ProviderSummary => {
      if (!item || typeof item !== "object") return false
      return (item as ProviderSummary).id === providerID
    })
  }
  const get = (all as { get?: unknown }).get
  if (typeof get === "function") return get.call(all, providerID) as ProviderSummary | undefined
  return undefined
}

function ShellSubmessage(props: { text: string; animate?: boolean }) {
  let widthRef: HTMLSpanElement | undefined
  let valueRef: HTMLSpanElement | undefined

  onMount(() => {
    if (!props.animate) return
    requestAnimationFrame(() => {
      if (widthRef) {
        animate(widthRef, { width: "auto" }, { type: "spring", visualDuration: 0.25, bounce: 0 })
      }
      if (valueRef) {
        animate(valueRef, { opacity: 1, filter: "blur(0px)" }, { duration: 0.32, ease: [0.16, 1, 0.3, 1] })
      }
    })
  })

  return (
    <span data-component="shell-submessage">
      <span ref={widthRef} data-slot="shell-submessage-width" style={{ width: props.animate ? "0px" : undefined }}>
        <span data-slot="basic-tool-tool-subtitle">
          <span
            ref={valueRef}
            data-slot="shell-submessage-value"
            style={props.animate ? { opacity: 0, filter: "blur(2px)" } : undefined}
          >
            {props.text}
          </span>
        </span>
      </span>
    </span>
  )
}

interface Diagnostic {
  range: {
    start: { line: number; character: number }
    end: { line: number; character: number }
  }
  message: string
  severity?: number
}

function formatQuestionPart(part: string | { type: "image"; url: string; mime: string; filename?: string }) {
  if (typeof part === "string") return part
  return part.filename ? `[image: ${part.filename}]` : "[image]"
}

function getDiagnostics(
  diagnosticsByFile: Record<string, Diagnostic[]> | undefined,
  filePath: string | undefined,
): Diagnostic[] {
  if (!diagnosticsByFile || !filePath) return []
  const diagnostics = diagnosticsByFile[filePath] ?? []
  return diagnostics.filter((d) => d.severity === 1).slice(0, 3)
}

function DiagnosticsDisplay(props: { diagnostics: Diagnostic[] }): JSX.Element {
  const i18n = useI18n()
  return (
    <Show when={props.diagnostics.length > 0}>
      <div data-component="diagnostics">
        <For each={props.diagnostics}>
          {(diagnostic) => (
            <div data-slot="diagnostic">
              <span data-slot="diagnostic-label">{i18n.t("ui.messagePart.diagnostic.error")}</span>
              <span data-slot="diagnostic-location">
                [{diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}]
              </span>
              <span data-slot="diagnostic-message">{diagnostic.message}</span>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}

export interface MessageProps {
  message: MessageType
  parts: PartType[]
  animate?: boolean
  queued?: boolean
  /** Translated progress shown in the meta line until the reply starts (e.g. "Sending", "Starting Kiro"). */
  status?: string
  onSendQueued?: () => void
  onEditQueued?: () => void
  onCancelQueued?: () => void
  actions?: UserActions
  showAssistantCopyPartID?: string | null
  assistantCopyText?: string
  interrupted?: boolean
  showReasoningSummaries?: boolean
  showCustomHookParts?: boolean
  markdownEager?: boolean
  markdownViewport?: HTMLDivElement
  markdownHighlight?: "full" | "defer"
  markdownMath?: "full" | "defer"
  markdownStage?: MarkdownStage
  onMarkdownStage?: (key: string, stage: MarkdownStage | undefined) => void
  onBackgroundShell?: (input: {
    sessionID: string
    messageID?: string
    callID?: string
    jobId?: string
    command: string
    cwd?: string
    description?: string
  }) => Promise<void> | void
  onBackgroundTask?: (input: {
    sessionID: string
    messageID?: string
    callID?: string
    childSessionID?: string
    description?: string
  }) => Promise<void> | void
}

export type SessionAction = (input: { sessionID: string; messageID: string }) => Promise<void> | void

export type UserActions = {
  fork?: SessionAction
  forkAfter?: SessionAction
  revert?: SessionAction
}

export interface MessagePartProps {
  part: PartType
  message: MessageType
  hideDetails?: boolean
  defaultOpen?: boolean
  showAssistantCopyPartID?: string | null
  assistantCopyText?: string
  turnDurationMs?: number
  markdownEager?: boolean
  markdownViewport?: HTMLDivElement
  markdownHighlight?: "full" | "defer"
  markdownMath?: "full" | "defer"
  markdownStage?: MarkdownStage
  onMarkdownStage?: (key: string, stage: MarkdownStage | undefined) => void
  onBackgroundShell?: MessageProps["onBackgroundShell"]
  onBackgroundTask?: MessageProps["onBackgroundTask"]
}

export type PartComponent = Component<MessagePartProps>

export const PART_MAPPING: Record<string, PartComponent | undefined> = {}

const LIVE_TEXT_MIN_CHARS = 2
const LIVE_TEXT_MAX_CHARS = 48

function nextLiveText(current: string, target: string) {
  if (!target.startsWith(current)) return target
  if (current.length >= target.length) return target

  const remaining = target.length - current.length
  const size = Math.max(
    LIVE_TEXT_MIN_CHARS,
    Math.min(LIVE_TEXT_MAX_CHARS, Math.ceil(remaining / 5), remaining > 160 ? 32 : 12),
  )
  let end = Math.min(target.length, current.length + size)

  // Avoid leaving a single punctuation/whitespace character stranded for the
  // next paint; it reads as smoother without waiting for fixed-size chunks.
  while (end < target.length && end - current.length < LIVE_TEXT_MAX_CHARS) {
    const char = target[end]
    if (!char || !/[\s.,;:!?)}\]'"`]/.test(char)) break
    end += 1
  }

  return target.slice(0, end)
}

function createLiveValue(getValue: () => string, enabled: () => boolean) {
  const [value, setValue] = createSignal(getValue())
  let rafId: number | undefined
  let target = getValue()
  let paused = !untrack(enabled)

  const cancel = () => {
    if (rafId === undefined) return
    cancelAnimationFrame(rafId)
    rafId = undefined
  }

  const step = () => {
    rafId = undefined
    if (!enabled()) return
    const current = untrack(value)
    const next = nextLiveText(current, target)
    if (next !== current) setValue(next)
    if (next !== target) schedule()
  }

  const schedule = () => {
    if (rafId !== undefined || !enabled()) return
    rafId = requestAnimationFrame(() => {
      step()
    })
  }

  createEffect(() => {
    if (!enabled()) {
      paused = true
      cancel()
      return
    }
    target = getValue()
    const current = untrack(value)
    if (paused || target.length < current.length || !target.startsWith(current)) {
      paused = false
      cancel()
      if (target !== current) setValue(target)
      return
    }
    if (target !== current) schedule()
  })

  onCleanup(cancel)

  return value
}

/** Like createLiveValue, but reveals at the measured arrival rate (see live-text-pacer.ts). */
function createPacedValue(getValue: () => string, enabled: () => boolean, label: string) {
  const [value, setValue] = createSignal(getValue())
  const pacer = createLiveTextPacer(untrack(value).length)
  let rafId: number | undefined
  let target = getValue()
  let paused = !untrack(enabled)
  let arrivals = 0
  let peak = 0

  const cancel = () => {
    if (rafId === undefined) return
    cancelAnimationFrame(rafId)
    rafId = undefined
  }

  const step = (now: number) => {
    rafId = undefined
    if (!enabled()) return
    const end = safeLiveTextEnd(target, frameLiveTextPacer(pacer, now, target.length))
    pacer.shown = end
    if (end !== untrack(value).length) setValue(target.slice(0, end))
    if (end < target.length) schedule()
    else pacer.frame = undefined
  }

  const schedule = () => {
    if (rafId !== undefined || !enabled()) return
    rafId = requestAnimationFrame(step)
  }

  createEffect(() => {
    if (!enabled()) {
      if (!paused && arrivals > 0)
        console.debug(
          `[live-text] paced stop ${label} arrivals=${arrivals} interval=${Math.round(pacer.interval)}ms peakBacklog=${peak} flushed=${target.length - pacer.shown}`,
        )
      paused = true
      cancel()
      return
    }
    target = getValue()
    const current = untrack(value)
    if (paused || target.length < current.length || !target.startsWith(current)) {
      if (paused) console.debug(`[live-text] paced start ${label} chars=${target.length}`)
      else console.debug(`[live-text] paced reset ${label} shown=${current.length} target=${target.length}`)
      paused = false
      arrivals = 0
      peak = 0
      cancel()
      resetLiveTextPacer(pacer, target.length)
      if (target !== current) setValue(target)
      return
    }
    if (target === current) return
    arriveLiveTextPacer(pacer, performance.now(), target.length)
    arrivals += 1
    peak = Math.max(peak, target.length - current.length)
    schedule()
  })

  onCleanup(cancel)

  return value
}

function createLiveText(getValue: () => string, active: () => boolean, paced?: { on: () => boolean; label: string }) {
  const markdownActive = useContext(MarkdownActive)
  const enabled = createMemo(() => active() && markdownActive())
  // The session list can load after the part mounts, so the mode is reactive;
  // the memo owns the chosen value and disposes it when the mode flips.
  // Construction reads the text; untrack it so only the mode re-creates the value.
  const source = createMemo(() => {
    const on = !!paced?.on()
    return untrack(() =>
      on ? createPacedValue(getValue, enabled, paced!.label) : createLiveValue(getValue, enabled),
    )
  })
  const live = () => source()()

  return createMemo((prev?: string) => {
    if (!markdownActive()) return prev ?? untrack(live)
    if (active()) return live()
    return getValue()
  })
}

function clip(text: string, size = 40) {
  return JSON.stringify(text.slice(-size))
}

function relativizeProjectPath(path: string, directory?: string) {
  if (!path) return ""
  if (!directory) return path
  if (directory === "/") return path
  if (directory === "\\") return path
  if (path === directory) return ""

  const separator = directory.includes("\\") ? "\\" : "/"
  const prefix = directory.endsWith(separator) ? directory : directory + separator
  if (!path.startsWith(prefix)) return path
  return path.slice(directory.length)
}

function getDirectory(path: string | undefined) {
  const data = useData()
  return relativizeProjectPath(_getDirectory(path), data.directory)
}

import type { IconProps } from "./icon"

export type ToolInfo = {
  icon: IconProps["name"]
  title: string
  subtitle?: string
}

function text(value: unknown) {
  if (typeof value !== "string") return
  const next = value.trim()
  if (!next) return
  return next
}

// OpenClaw tool payloads commonly use path/file_path while built-in tools use filePath.
function file(input: Record<string, unknown>) {
  return text(input.filePath) ?? text(input.file_path) ?? text(input.path)
}

// OpenClaw exec payloads commonly use cmd while built-in bash uses command.
function cmd(input: Record<string, unknown>, metadata?: Record<string, unknown>) {
  return text(input.command) ?? text(input.cmd) ?? text(metadata?.command) ?? text(metadata?.cmd)
}

function hookType(input: Record<string, any>, metadata: Record<string, any>) {
  const keys = ["hook_type", "hookType", "stage", "phase", "event_type", "eventType"]
  for (const src of [metadata, input]) {
    for (const key of keys) {
      const value = text(src?.[key])
      if (value) return value
    }
  }

  const desc = text(input.description) ?? text(metadata.description)
  if (!desc) return
  const phase = /\bbefore\b/i.test(desc) ? "before" : /\bafter\b/i.test(desc) ? "after" : ""
  const event = desc.match(/([a-z]+(?:\.[a-z_]+)+(?:\.(?:before|after))?)/i)?.[1]
  if (phase && event) return `${phase} ${event}`
  if (phase) return phase
  if (event) return event
}

function agentTitle(i18n: UiI18n, type?: string) {
  if (!type) return i18n.t("ui.tool.agent.default")
  return i18n.t("ui.tool.agent", { type })
}

function externalKindIcon(tool: string): IconProps["name"] {
  if (tool === "external_command") return "console"
  if (tool === "external_plan" || tool === "external_todo") return "checklist"
  if (tool === "external_file_change") return "code-lines"
  if (tool === "external_web_search") return "window-cursor"
  return "brain"
}

export function getToolInfo(tool: string, input: any = {}, metadata: any = {}): ToolInfo {
  const i18n = useI18n()
  if (tool === "execute" && metadata.codemode === true) {
    return { icon: "console", title: metadata.codemodeScope === "query" ? "Code Mode" : "MCP Code Mode" }
  }
  if (tool.startsWith("external_") && metadata.external === true) {
    return { icon: externalKindIcon(tool), title: text(metadata.title) ?? tool.slice(9) }
  }
  switch (tool) {
    case "read":
      return {
        icon: "glasses",
        title: i18n.t("ui.tool.read"),
        subtitle: file(input) ? getFilename(file(input)!) : undefined,
      }
    case "list":
      return {
        icon: "bullet-list",
        title: i18n.t("ui.tool.list"),
        subtitle: input.path ? getFilename(input.path) : undefined,
      }
    case "glob":
      return {
        icon: "magnifying-glass-menu",
        title: i18n.t("ui.tool.glob"),
        subtitle: input.pattern,
      }
    case "grep":
      return {
        icon: "magnifying-glass-menu",
        title: i18n.t("ui.tool.grep"),
        subtitle: input.pattern,
      }
    case "webfetch":
      return {
        icon: "window-cursor",
        title: i18n.t("ui.tool.webfetch"),
        subtitle: input.url,
      }
    case "websearch":
      return {
        icon: "window-cursor",
        title: i18n.t("ui.tool.websearch"),
        subtitle: input.query,
      }
    case "codesearch":
      return {
        icon: "code",
        title: i18n.t("ui.tool.codesearch"),
        subtitle: input.query,
      }
    case "task": {
      const type =
        typeof input.subagent_type === "string" && input.subagent_type
          ? input.subagent_type[0]!.toUpperCase() + input.subagent_type.slice(1)
          : undefined
      return {
        icon: "task",
        title: agentTitle(i18n, type),
        subtitle: input.description,
      }
    }
    case "gpt_pro_consult":
      return { icon: "brain", title: "GPT-6 Pro (Chat)", subtitle: text(metadata.preview) ?? text(input.prompt) }
    case "codex_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.codex"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.thread_id),
      }
    case "claude_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.claude"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "grok_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.grok"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "dsh_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.dsh"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.profile),
      }
    case "pi_consult":
      return { icon: "brain", title: i18n.t("ui.tool.pi"), subtitle: text(input.prompt) ?? text(metadata.session_id) }
    case "cline_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.cline"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "droid_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.droid"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "qoder_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.qoder"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "antigravity_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.antigravity"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "devin_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.devin"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "kiro_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.kiro"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "vibe_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.vibe"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "codebuddy_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.codebuddy"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "copilot_consult":
      return {
        icon: "brain",
        title: i18n.t("ui.tool.copilot"),
        subtitle: text(metadata.preview) ?? text(input.prompt) ?? text(metadata.session_id),
      }
    case "bash":
    case "hook":
    case "exec":
      const hook = hookName(input, metadata)
      const type = hookType(input, metadata)
      return {
        icon: "console",
        title: hook ?? (tool === "exec" ? "Exec" : i18n.t("ui.tool.shell")),
        subtitle: hook ? type : (text(input.description) ?? text(metadata.description) ?? cmd(input, metadata)),
      }
    case "edit":
      return {
        icon: "code-lines",
        title: i18n.t("ui.messagePart.title.edit"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "write":
      return {
        icon: "code-lines",
        title: i18n.t("ui.messagePart.title.write"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "apply_patch":
      return {
        icon: "pencil-line",
        title: i18n.t("ui.tool.patch"),
        subtitle: input.files?.length
          ? `${input.files.length} ${i18n.t(input.files.length > 1 ? "ui.common.file.other" : "ui.common.file.one")}`
          : undefined,
      }
    case "todowrite":
      return {
        icon: "checklist",
        title: i18n.t("ui.tool.todos"),
      }
    case "present_task":
      return {
        icon: "checklist",
        title: i18n.t("ui.tool.presentTask"),
        subtitle: text(input.taskID),
      }
    case "question":
      return {
        icon: "bubble-5",
        title: i18n.t("ui.tool.questions"),
      }
    case "skill":
      return {
        icon: "brain",
        title: input.name || i18n.t("ui.tool.skill"),
      }
    default:
      return {
        icon: "mcp",
        title: tool,
      }
  }
}

function urls(text: string | undefined) {
  if (!text) return []
  const seen = new Set<string>()
  return [...text.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)]
    .map((item) => item[0].replace(/[),.;:!?]+$/g, ""))
    .filter((item) => {
      if (seen.has(item)) return false
      seen.add(item)
      return true
    })
}

function sessionLink(id: string | undefined, path: string, href?: (id: string) => string | undefined) {
  if (!id) return

  const direct = href?.(id)
  if (direct) return direct

  const idx = path.indexOf("/session")
  if (idx === -1) return
  return `${path.slice(0, idx)}/session/${id}`
}
const CONTEXT_GROUP_TOOLS = new Set(["read", "glob", "grep", "list"])
const HIDDEN_TOOLS = new Set(["todoread"])
function toolName(part: { tool: string }) {
  return normalizeTool(part.tool)
}

/** True when the session is driven by an external agent channel (ACP or CLI). */
function useExternalChannel(sessionID: () => string) {
  const data = useData()
  return createMemo(() => !!data.store.session?.find((session) => session.id === sessionID())?.channel)
}

function isGenericAgentMessage(message: MessageType) {
  return "agent" in message && message.agent === "genericagent"
}

type GenericAgentTextSegment =
  | { type: "text"; text: string }
  | { type: "tool"; tool: string; input: Record<string, unknown>; output: string }

function parseGenericAgentToolInput(input: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(input)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    return { input }
  }
  return { input }
}

// Matches both GenericAgent tool-call serialisations emitted by agent_loop.py:
//   verbose=True  →  "🛠️ Tool: `name`  📥 args:\n````text\n{json}\n````\n`````\n{output}\n`````"
//   verbose=False →  "🛠️ name(compact_args)" on a single line (default in the
//                    opencode bridge_shim, which forces agent.verbose=False)
// The compact form has no trailing output block (the underlying tool's yields
// are exhausted by agent_loop without being forwarded to the UI).
const GENERIC_AGENT_TOOL_PATTERN =
  /🛠️\s+(?:Tool:\s*`([^`]+)`\s*📥\s*args:[ \t]*\n`{4}text\n([\s\S]*?)\n`{4}[ \t]*(?:\n`{5}\n([\s\S]*?)\n`{5})?|([\w]+)\(([^\n]*)\)[ \t]*$)/gm

function parseGenericAgentCompactArgs(name: string, raw: string): Record<string, unknown> {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return {}
  // _compact_tool_args truncates long payloads with a literal "..." suffix and
  // emits bare strings (not JSON) for a couple of special tools. Try JSON first
  // then fall back to a synthesised shape so the tool card still renders.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // fall through to heuristics below
    }
  }
  if (name === "update_working_checkpoint") return { key_info: trimmed }
  if (name === "ask_user") return { question: trimmed }
  return { input: trimmed }
}

function parseGenericAgentToolText(text: string): GenericAgentTextSegment[] {
  const segments: GenericAgentTextSegment[] = []
  let cursor = 0

  for (const match of text.matchAll(GENERIC_AGENT_TOOL_PATTERN)) {
    const start = match.index ?? 0
    const before = text
      .slice(cursor, start)
      .replace(/\n{3,}/g, "\n\n")
      .trim()
    if (before) segments.push({ type: "text", text: before })

    if (match[1] !== undefined) {
      // verbose form
      segments.push({
        type: "tool",
        tool: match[1] || "tool",
        input: parseGenericAgentToolInput(match[2] || "{}"),
        output: match[3] || "",
      })
    } else {
      // compact form
      const tool = match[4] || "tool"
      segments.push({
        type: "tool",
        tool,
        input: parseGenericAgentCompactArgs(tool, match[5] || ""),
        output: "",
      })
    }
    cursor = start + match[0].length
  }

  const rest = text
    .slice(cursor)
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (rest) segments.push({ type: "text", text: rest })
  return segments
}

function customPart(part: ToolPart) {
  const metadata = part.state.status === "pending" ? {} : (part.state.metadata ?? {})
  const input = part.state.input ?? {}
  return isCustomHookTool(part.tool, input, metadata)
}

function list<T>(value: T[] | undefined | null, fallback: T[]) {
  if (Array.isArray(value)) return value
  return fallback
}

function same<T>(a: readonly T[] | undefined, b: readonly T[] | undefined) {
  if (a === b) return true
  if (!a || !b) return false
  if (a.length !== b.length) return false
  return a.every((x, i) => x === b[i])
}

export function groupParts(parts: { messageID: string; part: PartType }[]) {
  return groupOrderedParts(parts, isContextGroupTool)
}

function index<T extends { id: string }>(items: readonly T[]) {
  return new Map(items.map((item) => [item.id, item] as const))
}

export function renderable(part: PartType, showReasoningSummaries = true, showCustomHookParts = true) {
  if (part.type === "tool") {
    const tool = toolName(part)
    if (HIDDEN_TOOLS.has(tool)) return false
    if (!showCustomHookParts && customPart(part)) return false
    if (tool === "question") return part.state.status !== "pending"
    return true
  }
  if (part.type === "text") return hasVisibleText(part.text)
  if (part.type === "reasoning") return showReasoningSummaries && hasVisibleText(part.text)
  return !!PART_MAPPING[part.type]
}

function toolDefaultOpen(tool: string, shell = false, edit = false) {
  const name = normalizeTool(tool)
  if (name === "bash") return shell
  if (name === "edit" || name === "write" || name === "apply_patch") return edit
}

function partDefaultOpen(part: PartType, shell = false, edit = false) {
  if (part.type !== "tool") return
  return toolDefaultOpen(part.tool, shell, edit)
}

export function AssistantParts(props: {
  messages: AssistantMessage[]
  showAssistantCopyPartID?: string | null
  assistantCopyText?: string
  turnDurationMs?: number
  working?: boolean
  showReasoningSummaries?: boolean
  showCustomHookParts?: boolean
  shellToolDefaultOpen?: boolean
  editToolDefaultOpen?: boolean
  markdownEager?: boolean
  markdownViewport?: HTMLDivElement
  markdownHighlight?: "full" | "defer"
  markdownMath?: "full" | "defer"
  markdownStage?: MarkdownStage
  onMarkdownStage?: (key: string, stage: MarkdownStage | undefined) => void
  onBackgroundShell?: MessageProps["onBackgroundShell"]
  onBackgroundTask?: MessageProps["onBackgroundTask"]
}) {
  const data = useData()
  const emptyParts: PartType[] = []

  const grouped = createMemo(() => {
    const keys: string[] = []
    const items: Record<
      string,
      { type: "part"; part: PartType; message: AssistantMessage } | { type: "context"; parts: ToolPart[] }
    > = {}
    const push = (
      key: string,
      item: { type: "part"; part: PartType; message: AssistantMessage } | { type: "context"; parts: ToolPart[] },
    ) => {
      keys.push(key)
      items[key] = item
    }

    let ctx: ToolPart[] = []
    let ctxKey = ""

    const flush = () => {
      if (ctx.length === 0) return
      push(ctxKey, { type: "context", parts: ctx })
      ctx = []
      ctxKey = ""
    }

    for (const message of props.messages) {
      const parts = orderTextReasoningSegments(
        questionHistory(list(data.store.part?.[message.id], emptyParts)).filter((part) =>
          renderable(part, props.showReasoningSummaries ?? true, props.showCustomHookParts ?? true),
        ),
        (part) => part,
      )

      for (const part of parts) {
        if (isContextGroupTool(part)) {
          if (ctx.length === 0) ctxKey = `context:${part.id}`
          ctx.push(part)
          continue
        }
        flush()
        push(`part:${message.id}:${part.id}`, { type: "part", part, message })
      }
    }

    flush()

    return { keys, items }
  })

  const last = createMemo(() => grouped()?.keys.at(-1))

  return (
    <For each={grouped()?.keys ?? []}>
      {(key) => {
        const item = createMemo(() => grouped().items[key])
        const ctx = createMemo(() => {
          const value = item()
          if (!value) return
          if (value.type !== "context") return
          return value
        })
        const part = createMemo(() => {
          const value = item()
          if (!value) return
          if (value.type !== "part") return
          return value
        })
        const tail = createMemo(() => last() === key)
        return (
          <>
            <Show when={ctx()}>
              {(entry) => <ContextToolGroup parts={entry().parts} busy={props.working && tail()} />}
            </Show>
            <Show when={part()}>
              {(entry) => (
                <Part
                  part={entry().part}
                  message={entry().message}
                  showAssistantCopyPartID={props.showAssistantCopyPartID}
                  assistantCopyText={props.assistantCopyText}
                  turnDurationMs={props.turnDurationMs}
                  defaultOpen={partDefaultOpen(entry().part, props.shellToolDefaultOpen, props.editToolDefaultOpen)}
                  markdownEager={props.markdownEager}
                  markdownViewport={props.markdownViewport}
                  markdownHighlight={props.markdownHighlight}
                  markdownMath={props.markdownMath}
                  markdownStage={props.markdownStage}
                  onMarkdownStage={props.onMarkdownStage}
                  onBackgroundShell={props.onBackgroundShell}
                  onBackgroundTask={props.onBackgroundTask}
                />
              )}
            </Show>
          </>
        )
      }}
    </For>
  )
}

function isContextGroupTool(part: PartType): part is ToolPart {
  return part.type === "tool" && CONTEXT_GROUP_TOOLS.has(toolName(part))
}

function contextToolDetail(part: ToolPart): string | undefined {
  const metadata = part.state.status === "pending" ? {} : (part.state.metadata ?? {})
  const info = getToolInfo(toolName(part), part.state.input ?? {}, metadata)
  if (info.subtitle) return info.subtitle
  if (part.state.status === "error") return part.state.error
  if ((part.state.status === "running" || part.state.status === "completed") && part.state.title)
    return part.state.title
  const description = part.state.input?.description
  if (typeof description === "string") return description
  return undefined
}

function contextToolTrigger(part: ToolPart, i18n: ReturnType<typeof useI18n>) {
  const data = useData()
  const input = (part.state.input ?? {}) as Record<string, unknown>
  const path = typeof input.path === "string" ? input.path : "/"
  const filePath = file(input)
  const pattern = typeof input.pattern === "string" ? input.pattern : undefined
  const include = typeof input.include === "string" ? input.include : undefined
  const offset = typeof input.offset === "number" ? input.offset : undefined
  const limit = typeof input.limit === "number" ? input.limit : undefined

  switch (toolName(part)) {
    case "read": {
      const args: string[] = []
      if (offset !== undefined) args.push("offset=" + offset)
      if (limit !== undefined) args.push("limit=" + limit)
      const subtitle = filePath ? relativizeProjectPath(filePath, data.directory) || filePath : ""
      return {
        title: i18n.t("ui.tool.read"),
        subtitle,
        args,
      }
    }
    case "list":
      return {
        title: i18n.t("ui.tool.list"),
        subtitle: getDirectory(path),
      }
    case "glob":
      return {
        title: i18n.t("ui.tool.glob"),
        subtitle: getDirectory(path),
        args: pattern ? ["pattern=" + pattern] : [],
      }
    case "grep": {
      const args: string[] = []
      if (pattern) args.push("pattern=" + pattern)
      if (include) args.push("include=" + include)
      return {
        title: i18n.t("ui.tool.grep"),
        subtitle: getDirectory(path),
        args,
      }
    }
    default: {
      const info = getToolInfo(toolName(part), input)
      return {
        title: info.title,
        subtitle: info.subtitle || contextToolDetail(part),
        args: [],
      }
    }
  }
}

function contextToolSummary(parts: ToolPart[], i18n: ReturnType<typeof useI18n>) {
  const read = parts.filter((part) => part.tool === "read").length
  const search = parts.filter((part) => part.tool === "glob" || part.tool === "grep").length
  const list = parts.filter((part) => part.tool === "list").length
  return [
    read
      ? i18n.t(read === 1 ? "ui.messagePart.context.read.one" : "ui.messagePart.context.read.other", { count: read })
      : undefined,
    search
      ? i18n.t(search === 1 ? "ui.messagePart.context.search.one" : "ui.messagePart.context.search.other", {
          count: search,
        })
      : undefined,
    list
      ? i18n.t(list === 1 ? "ui.messagePart.context.list.one" : "ui.messagePart.context.list.other", { count: list })
      : undefined,
  ].filter((value): value is string => !!value)
}

// Returns a disposer that restores the previous component, but only while this
// registration is still the active one for the type.
export function registerPartComponent(type: string, component: PartComponent) {
  const previous = PART_MAPPING[type]
  PART_MAPPING[type] = component
  return () => {
    if (PART_MAPPING[type] !== component) return
    if (previous) PART_MAPPING[type] = previous
    else delete PART_MAPPING[type]
  }
}

export function Message(props: MessageProps) {
  return (
    <Switch>
      <Match when={props.message.role === "user" && props.message}>
        {(userMessage) => (
          <UserMessageDisplay
            message={userMessage() as UserMessage}
            parts={props.parts}
            animate={props.animate}
            queued={props.queued}
            status={props.status}
            onSendQueued={props.onSendQueued}
            onEditQueued={props.onEditQueued}
            onCancelQueued={props.onCancelQueued}
            actions={props.actions}
            interrupted={props.interrupted}
            showCustomHookParts={props.showCustomHookParts}
            markdownEager={props.markdownEager}
            markdownViewport={props.markdownViewport}
            markdownHighlight={props.markdownHighlight}
            markdownMath={props.markdownMath}
            markdownStage={props.markdownStage}
            onMarkdownStage={props.onMarkdownStage}
            onBackgroundShell={props.onBackgroundShell}
            onBackgroundTask={props.onBackgroundTask}
          />
        )}
      </Match>
      <Match when={props.message.role === "assistant" && props.message}>
        {(assistantMessage) => (
          <AssistantMessageDisplay
            message={assistantMessage() as AssistantMessage}
            parts={props.parts}
            showAssistantCopyPartID={props.showAssistantCopyPartID}
            assistantCopyText={props.assistantCopyText}
            showReasoningSummaries={props.showReasoningSummaries}
            showCustomHookParts={props.showCustomHookParts}
            markdownEager={props.markdownEager}
            markdownHighlight={props.markdownHighlight}
            markdownMath={props.markdownMath}
            markdownStage={props.markdownStage}
            onMarkdownStage={props.onMarkdownStage}
            onBackgroundShell={props.onBackgroundShell}
            onBackgroundTask={props.onBackgroundTask}
          />
        )}
      </Match>
    </Switch>
  )
}

export function AssistantMessageDisplay(props: {
  message: AssistantMessage
  parts: PartType[]
  showAssistantCopyPartID?: string | null
  assistantCopyText?: string
  showReasoningSummaries?: boolean
  showCustomHookParts?: boolean
  markdownEager?: boolean
  markdownHighlight?: "full" | "defer"
  markdownMath?: "full" | "defer"
  markdownStage?: MarkdownStage
  onMarkdownStage?: (key: string, stage: MarkdownStage | undefined) => void
  onBackgroundShell?: MessageProps["onBackgroundShell"]
  onBackgroundTask?: MessageProps["onBackgroundTask"]
}) {
  const grouped = createMemo(() => {
    const keys: string[] = []
    const items: Record<string, { type: "part"; part: PartType } | { type: "context"; parts: ToolPart[] }> = {}
    const push = (key: string, item: { type: "part"; part: PartType } | { type: "context"; parts: ToolPart[] }) => {
      keys.push(key)
      items[key] = item
    }

    const parts = orderTextReasoningSegments(
      questionHistory(props.parts).filter((part) =>
        renderable(part, props.showReasoningSummaries ?? true, props.showCustomHookParts ?? true),
      ),
      (part) => part,
    )
    let start = -1

    const flush = (end: number) => {
      if (start < 0) return
      const first = parts[start]
      const last = parts[end]
      if (!first || !last) {
        start = -1
        return
      }
      push(`context:${first.id}`, {
        type: "context",
        parts: parts.slice(start, end + 1).filter((part): part is ToolPart => isContextGroupTool(part)),
      })
      start = -1
    }

    parts.forEach((part, index) => {
      if (isContextGroupTool(part)) {
        if (start < 0) start = index
        return
      }

      flush(index - 1)
      push(`part:${part.id}`, { type: "part", part })
    })

    flush(parts.length - 1)

    return { keys, items }
  })

  return (
    <For each={grouped()?.keys ?? []}>
      {(key) => {
        const item = createMemo(() => grouped()?.items[key])
        const ctx = createMemo(() => {
          const value = item()
          if (!value) return
          if (value.type !== "context") return
          return value
        })
        const part = createMemo(() => {
          const value = item()
          if (!value) return
          if (value.type !== "part") return
          return value
        })
        return (
          <>
            <Show when={ctx()}>{(entry) => <ContextToolGroup parts={entry().parts} />}</Show>
            <Show when={part()}>
              {(entry) => (
                <Part
                  part={entry().part}
                  message={props.message}
                  showAssistantCopyPartID={props.showAssistantCopyPartID}
                  assistantCopyText={props.assistantCopyText}
                  markdownEager={props.markdownEager}
                  markdownMath={props.markdownMath}
                  markdownStage={props.markdownStage}
                  onMarkdownStage={props.onMarkdownStage}
                  onBackgroundShell={props.onBackgroundShell}
                  onBackgroundTask={props.onBackgroundTask}
                />
              )}
            </Show>
          </>
        )
      }}
    </For>
  )
}

function ContextToolGroup(props: { parts: ToolPart[]; busy?: boolean }) {
  const i18n = useI18n()
  const [open, setOpen] = createSignal(false)
  const pending = createMemo(
    () =>
      !!props.busy || props.parts.some((part) => part.state.status === "pending" || part.state.status === "running"),
  )
  const summary = createMemo(() => contextToolSummary(props.parts, i18n))
  const details = createMemo(() => summary().join(", "))

  return (
    <Collapsible open={open()} onOpenChange={setOpen} class="tool-collapsible">
      <Collapsible.Trigger>
        <div data-component="context-tool-group-trigger">
          <Show when={!pending()}>
            <div data-slot="context-tool-group-indicator">
              <Icon name="eye" size="small" />
            </div>
          </Show>
          <Show
            when={pending()}
            fallback={
              <span data-slot="context-tool-group-title">
                <span data-slot="context-tool-group-label">{i18n.t("ui.sessionTurn.status.gatheredContext")}</span>
                <Show when={details().length}>
                  <span data-slot="context-tool-group-summary">{details()}</span>
                </Show>
              </span>
            }
          >
            <span data-slot="context-tool-group-title">
              <span data-slot="context-tool-group-label">
                <TextShimmer text={i18n.t("ui.sessionTurn.status.gatheringContext")} />
              </span>
              <Show when={details().length}>
                <span data-slot="context-tool-group-summary">{details()}</span>
              </Show>
            </span>
          </Show>
          <Collapsible.Arrow />
        </div>
      </Collapsible.Trigger>
      <Collapsible.Content>
        <div data-component="context-tool-group-list">
          <For each={props.parts}>
            {(part) => {
              const trigger = contextToolTrigger(part, i18n)
              const running = part.state.status === "pending" || part.state.status === "running"
              return (
                <div data-slot="context-tool-group-item">
                  <div data-component="tool-trigger">
                    <div data-slot="basic-tool-tool-trigger-content">
                      <div data-slot="basic-tool-tool-info">
                        <div data-slot="basic-tool-tool-info-structured">
                          <div data-slot="basic-tool-tool-info-main">
                            <span data-slot="basic-tool-tool-title" class="tool-read">
                              <Show when={running} fallback={trigger.title}>
                                <TextShimmer text={trigger.title} />
                              </Show>
                            </span>
                            <Show when={!running && trigger.subtitle}>
                              <span data-slot="basic-tool-tool-subtitle">{trigger.subtitle}</span>
                            </Show>
                            <Show when={!running && trigger.args?.length}>
                              <For each={trigger.args}>
                                {(arg) => <span data-slot="basic-tool-tool-arg">{arg}</span>}
                              </For>
                            </Show>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )
            }}
          </For>
        </div>
      </Collapsible.Content>
    </Collapsible>
  )
}

function LazyAction(props: { children: JSX.Element; size?: "small" | "normal" }) {
  const [mounted, setMounted] = createSignal(false)
  const mount = () => setMounted(true)

  return (
    <span data-component="lazy-action" data-mounted={mounted() ? "true" : undefined} onPointerEnter={mount}>
      <Show
        when={mounted()}
        fallback={<span data-slot="lazy-action-placeholder" data-size={props.size ?? "normal"} aria-hidden="true" />}
      >
        {props.children}
      </Show>
    </span>
  )
}

const USER_MESSAGE_PREVIEW_LENGTH = 1000

/**
 * The exact (text, cacheKey) the user-bubble <Markdown> mounts with. Anything
 * pre-rendering a not-yet-mounted user message (e.g. an optimistic first
 * prompt) must warm this slot — sharing the helper keeps the two in lockstep.
 */
export function userMessageMarkdownInput(input: {
  parts?: readonly { type: string; id: string; text?: string; synthetic?: boolean }[]
  expanded?: boolean
}): { text: string; cacheKey: string } | undefined {
  const part = input.parts?.find((p) => p.type === "text" && !p.synthetic)
  if (!part) return
  const full = splitMathInitializationPrompt(part.text ?? "")?.problem ?? part.text ?? ""
  const shown =
    !input.expanded && full.length > USER_MESSAGE_PREVIEW_LENGTH ? full.slice(0, USER_MESSAGE_PREVIEW_LENGTH) : full
  return {
    text: formatUserMessageMarkdown(shown),
    cacheKey: input.expanded ? part.id : `${part.id}:preview`,
  }
}

function MessageTimestamp(props: { value: string }) {
  const i18n = useI18n()
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.value)
      showToast(i18n.t("ui.message.copied"))
    } catch (error) {
      showToast({ variant: "error", title: i18n.t("ui.message.copy"), description: String(error) })
    }
  }

  return (
    <button
      type="button"
      data-slot="message-timestamp"
      class="cursor-pointer hover:underline focus-visible:underline active:opacity-70"
      title={i18n.t("ui.message.copy")}
      aria-label={`${i18n.t("ui.message.copy")} ${props.value}`}
      onClick={copy}
    >
      {props.value}
    </button>
  )
}

export function UserMessageDisplay(props: {
  message: UserMessage
  parts: PartType[]
  animate?: boolean
  queued?: boolean
  /** Translated progress shown in the meta line until the reply starts (e.g. "Sending", "Starting Kiro"). */
  status?: string
  onSendQueued?: () => void
  onEditQueued?: () => void
  onCancelQueued?: () => void
  actions?: UserActions
  interrupted?: boolean
  showCustomHookParts?: boolean
  markdownEager?: boolean
  markdownViewport?: HTMLDivElement
  markdownHighlight?: "full" | "defer"
  markdownMath?: "full" | "defer"
  markdownStage?: MarkdownStage
  onMarkdownStage?: (key: string, stage: MarkdownStage | undefined) => void
  onBackgroundShell?: MessageProps["onBackgroundShell"]
  onBackgroundTask?: MessageProps["onBackgroundTask"]
}) {
  const data = useData()
  const dialog = useDialog()
  const i18n = useI18n()
  const [state, setState] = createStore({
    copied: false,
    busy: undefined as "fork" | "revert" | undefined,
    flushing: false,
  })
  const [expanded, setExpanded] = createSignal(false)
  const copied = () => state.copied
  const busy = () => state.busy

  const textPart = createMemo(
    () => props.parts?.find((p) => p.type === "text" && !(p as TextPart).synthetic) as TextPart | undefined,
  )

  const text = createMemo(() => {
    const value = textPart()?.text || ""
    return splitMathInitializationPrompt(value)?.problem ?? value
  })

  const isLongMessage = createMemo(() => text().length > USER_MESSAGE_PREVIEW_LENGTH)

  const markdownInput = createMemo(() => userMessageMarkdownInput({ parts: props.parts, expanded: expanded() }))

  const skillTemplatePart = createMemo(() => skillText(props.parts))
  const sessionReferences = createMemo(() =>
    props.parts.flatMap((part) => (part.type === "text" ? (readSessionReference(part.metadata) ?? []) : [])),
  )

  const files = createMemo(() => (props.parts?.filter((p) => p.type === "file") as FilePart[]) ?? [])

  const attachments = createMemo(() => files().filter(attached))
  const imageAttachments = createMemo(() => attachments().filter((file) => kind(file) === "image"))
  const fileAttachments = createMemo(() => attachments().filter((file) => kind(file) === "file"))
  const [imageOffset, setImageOffset] = createSignal(0)
  const clampedImageOffset = createMemo(() => clampAttachmentCarouselOffset(imageOffset(), imageAttachments().length))
  const hasImageCarousel = createMemo(() => imageAttachments().length > USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE)
  const visibleImageAttachments = createMemo(() => {
    const list = imageAttachments()
    if (!hasImageCarousel()) return list
    const start = clampedImageOffset()
    return list.slice(start, start + USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE)
  })
  const canStepImagePrev = createMemo(() => clampedImageOffset() > 0)
  const canStepImageNext = createMemo(
    () => clampedImageOffset() + USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE < imageAttachments().length,
  )
  const stepImageCarousel = (delta: number) => {
    const total = imageAttachments().length
    const prev = clampedImageOffset()
    const next = clampAttachmentCarouselOffset(prev + delta, total)
    if (next === prev) return
    setImageOffset(next)
    console.debug(
      `[user-message-attachments] carousel step message=${props.message.id} delta=${delta} offset=${next} total=${total}`,
    )
  }

  const references = createMemo(() => {
    const items = lineReferences(files())
    if (items.length) console.debug(`[line-reference] render message=${props.message.id} count=${items.length}`)
    return items
  })

  const agents = createMemo(() => (props.parts?.filter((p) => p.type === "agent") as AgentPart[]) ?? [])
  const hooks = createMemo(() =>
    props.parts.filter(
      (part): part is ToolPart => part.type === "tool" && renderable(part, true, props.showCustomHookParts ?? true),
    ),
  )

  const model = createMemo(() => {
    const providerID = props.message.model?.providerID
    const modelID = props.message.model?.modelID
    if (!providerID || !modelID) return ""
    const match = providerByID(data.store.provider?.all, providerID)
    return match?.models?.[modelID]?.name ?? modelID
  })
  const timefmt = createMemo(() => new Intl.DateTimeFormat(i18n.locale(), { dateStyle: "medium", timeStyle: "short" }))

  const provider = createMemo(() => {
    const providerID = props.message.model?.providerID
    if (!providerID) return ""
    const match = providerByID(data.store.provider?.all, providerID)
    return match?.name ?? providerID
  })

  const agent = createMemo(() => {
    const a = props.message.agent
    if (!a) return ""
    return a[0]?.toUpperCase() + a.slice(1)
  })

  const stamp = createMemo(() => {
    const created = props.message.time?.created
    if (typeof created !== "number") return ""
    return timefmt().format(created)
  })

  const metaTail = () => stamp() || props.interrupted
  const openImagePreview = (file: FilePart, filename: string) => {
    const { sessionID, id } = props.message
    const extras = sessionAttachmentImages(props.parts, i18n.t("ui.message.attachment.alt"))
    console.debug(`[image-preview] sent thumbnail clicked message=${id} filename=${filename}`)
    dialog.show(() => (
      <SessionAttachmentImagePreview sessionID={sessionID} selected={{ id: file.id, src: file.url, filename }} extras={extras} />
    ))
  }

  const handleCopy = async () => {
    const content = text()
    if (!content) return
    await navigator.clipboard.writeText(content)
    setState("copied", true)
    setTimeout(() => setState("copied", false), 2000)
  }

  const run = (kind: "fork" | "revert") => {
    const act = kind === "fork" ? props.actions?.fork : props.actions?.revert
    if (!act || busy()) return
    setState("busy", kind)
    void Promise.resolve()
      .then(() =>
        act({
          sessionID: props.message.sessionID,
          messageID: props.message.id,
        }),
      )
      .finally(() => {
        if (busy() === kind) setState("busy", undefined)
      })
  }

  return (
    <div
      data-component="user-message"
      data-queued={props.queued ? "" : undefined}
      data-sending={props.status ? "" : undefined}
      aria-busy={props.queued || !!props.status}
    >
      <Show when={sessionReferences().length}>
        <div data-slot="user-message-session-references">
          <For each={sessionReferences()}>
            {(item) => (
              <A
                data-component="sent-session-reference"
                href={`/${base64Encode(item.directory)}/session/${item.sessionID}`}
                title={item.directory}
              >
                <div data-slot="session-reference-title">
                  <div data-slot="session-reference-icon">
                    <Icon name="speech-bubble" size="small" />
                  </div>
                  <span>{item.title || getFilename(item.directory)}</span>
                  <Icon name="arrow-right" size="small" />
                </div>
                <div data-slot="session-reference-meta">{getFilename(item.directory)}</div>
                <Show when={item.summary}>
                  <div data-slot="session-reference-summary" title={item.summary}>
                    {item.summary}
                  </div>
                </Show>
              </A>
            )}
          </For>
        </div>
      </Show>
      <Show when={references().length}>
        <div data-slot="user-message-line-references">
          <For each={references()}>
            {({ file, range }) => {
              const name = file.filename ?? getFilename(file.url.split("?")[0])
              return (
                <div data-slot="user-message-attachment" data-type="reference" title={name + range}>
                  <FileIcon node={{ path: name, type: "file" }} />
                  <span data-slot="user-message-attachment-name">{name}</span>
                  <span>{range}</span>
                </div>
              )
            }}
          </For>
        </div>
      </Show>
      <Show when={attachments().length > 0}>
        <div data-slot="user-message-attachments">
          <Show when={imageAttachments().length > 0}>
            <div data-slot="user-message-image-carousel" data-overflow={hasImageCarousel() ? "true" : undefined}>
              <div data-slot="user-message-image-carousel-row">
                <Show when={hasImageCarousel()}>
                  <button
                    type="button"
                    data-slot="user-message-attachment-nav"
                    data-direction="previous"
                    aria-label={i18n.t("ui.imagePreview.previous")}
                    title={i18n.t("ui.imagePreview.previous")}
                    disabled={!canStepImagePrev()}
                    onClick={() => stepImageCarousel(-1)}
                  >
                    <Icon name="chevron-left" size="small" />
                  </button>
                </Show>
                <div data-slot="user-message-image-list">
                  <For each={visibleImageAttachments()}>
                    {(file) => {
                      const name = file.filename ?? i18n.t("ui.message.attachment.alt")
                      return (
                        <div
                          data-slot="user-message-attachment"
                          data-type="image"
                          data-clickable="true"
                          title={name}
                          onClick={() => openImagePreview(file, name)}
                        >
                          <img data-slot="user-message-attachment-image" src={file.url} alt={name} />
                        </div>
                      )
                    }}
                  </For>
                </div>
                <Show when={hasImageCarousel()}>
                  <button
                    type="button"
                    data-slot="user-message-attachment-nav"
                    data-direction="next"
                    aria-label={i18n.t("ui.imagePreview.next")}
                    title={i18n.t("ui.imagePreview.next")}
                    disabled={!canStepImageNext()}
                    onClick={() => stepImageCarousel(1)}
                  >
                    <Icon name="chevron-right" size="small" />
                  </button>
                </Show>
              </div>
              <Show when={hasImageCarousel()}>
                <div data-slot="user-message-image-carousel-counter">
                  {clampedImageOffset() + 1}–
                  {Math.min(clampedImageOffset() + USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE, imageAttachments().length)} /{" "}
                  {imageAttachments().length}
                </div>
              </Show>
            </div>
          </Show>
          <Show when={fileAttachments().length > 0}>
            <div data-slot="user-message-file-attachments">
              <For each={fileAttachments()}>
                {(file) => {
                  const name = file.filename ?? i18n.t("ui.message.attachment.alt")
                  return (
                    <div data-slot="user-message-attachment" data-type="file" title={name}>
                      <div data-slot="user-message-attachment-file">
                        <FileIcon node={{ path: name, type: "file" }} />
                        <span data-slot="user-message-attachment-name">{name}</span>
                      </div>
                    </div>
                  )
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={text()}>
        <>
          <div data-slot="user-message-body">
            <div
              data-slot="user-message-text"
              data-part-id={textPart()?.id}
              data-animate={props.animate ? "" : undefined}
            >
              <Show when={props.queued}>
                <span data-slot="user-message-queued-badge" aria-hidden="true">
                  <Icon name="clock" size="small" />
                </span>
              </Show>
              <Markdown
                text={markdownInput()?.text ?? ""}
                cacheKey={markdownInput()?.cacheKey}
                instant
                stage={props.markdownStage}
                onStage={props.onMarkdownStage}
                eager={props.markdownEager}
                viewport={props.markdownViewport}
                highlight={props.markdownHighlight}
                math={props.markdownMath}
              />
              <Show when={isLongMessage()}>
                <div data-slot="user-message-expand-wrapper">
                  <button
                    data-slot="user-message-expand-button"
                    class="text-13-regular"
                    onClick={() => setExpanded(!expanded())}
                    onMouseDown={(e) => e.preventDefault()}
                  >
                    {expanded() ? i18n.t("ui.message.showLess") : i18n.t("ui.message.showMore")}
                  </button>
                </div>
              </Show>
            </div>
          </div>
          <div data-slot="user-message-meta-bar">
            <Show when={agent() || provider() || model() || metaTail() || props.queued || props.status}>
              <span data-slot="user-message-meta-wrap">
                <Show when={agent()}>
                  <span data-slot="user-message-meta-agent" class="text-12-regular cursor-default">
                    {agent()}
                  </span>
                </Show>
                <Show when={agent() && (provider() || model())}>
                  <span data-slot="user-message-meta-sep" class="text-12-regular cursor-default">
                    {"\u00A0\u00B7\u00A0"}
                  </span>
                </Show>
                <Show when={provider()}>
                  <span data-slot="user-message-meta-provider" class="text-12-regular cursor-default">
                    {provider()}
                  </span>
                </Show>
                <Show when={provider() && model()}>
                  <span data-slot="user-message-meta-sep" class="text-12-regular cursor-default">
                    {"\u00A0\u00B7\u00A0"}
                  </span>
                </Show>
                <Show when={model()}>
                  <span data-slot="user-message-meta-model" class="text-12-regular cursor-default">
                    {model()}
                  </span>
                </Show>
                <Show when={(agent() || provider() || model()) && metaTail()}>
                  <span data-slot="user-message-meta-sep" class="text-12-regular cursor-default">
                    {"\u00A0\u00B7\u00A0"}
                  </span>
                </Show>
                <Show when={metaTail()}>
                  <span data-slot="user-message-meta-tail" class="text-12-regular cursor-default">
                    <Show when={stamp()}>
                      <MessageTimestamp value={stamp()} />
                    </Show>
                    <Show when={props.interrupted}>
                      {stamp() && "\u00A0\u00B7\u00A0"}
                      {i18n.t("ui.message.interrupted")}
                    </Show>
                  </span>
                </Show>
                <Show when={props.queued}>
                  <Show when={agent() || provider() || model() || metaTail()}>
                    <span data-slot="user-message-meta-sep" class="text-12-regular cursor-default">
                      {"\u00A0\u00B7\u00A0"}
                    </span>
                  </Show>
                  <span data-slot="user-message-queued" class="text-12-regular cursor-default" role="status">
                    {i18n.t("ui.message.queued")}
                  </span>
                  <Show when={props.onSendQueued}>
                    <button
                      data-slot="user-message-queued-send"
                      class="text-12-medium"
                      disabled={state.flushing}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (state.flushing) return
                        setState("flushing", true)
                        props.onSendQueued?.()
                      }}
                    >
                      {i18n.t("ui.message.sendQueuedNow")}
                    </button>
                  </Show>
                  <Show when={props.onEditQueued}>
                    <button
                      data-slot="user-message-queued-edit"
                      class="text-12-medium"
                      disabled={state.flushing}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (state.flushing) return
                        props.onEditQueued?.()
                      }}
                    >
                      {i18n.t("ui.message.editQueued")}
                    </button>
                  </Show>
                  <Show when={props.onCancelQueued}>
                    <button
                      data-slot="user-message-queued-cancel"
                      class="text-12-medium"
                      disabled={state.flushing}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (state.flushing) return
                        props.onCancelQueued?.()
                      }}
                    >
                      {i18n.t("ui.message.cancelQueued")}
                    </button>
                  </Show>
                </Show>
                <Show when={props.status}>
                  <Show when={agent() || provider() || model() || metaTail() || props.queued}>
                    <span data-slot="user-message-meta-sep" class="text-12-regular cursor-default">
                      {"\u00A0\u00B7\u00A0"}
                    </span>
                  </Show>
                  <span data-slot="user-message-sending" class="text-12-regular cursor-default" role="status">
                    {props.status}
                  </span>
                </Show>
              </span>
            </Show>
            <div data-slot="user-message-copy-wrapper" data-interrupted={props.interrupted ? "" : undefined}>
              <Show when={props.actions?.fork}>
                <Tooltip value={i18n.t("ui.message.forkMessage")} placement="top" gutter={4} lazyMount>
                  <IconButton
                    icon="fork"
                    size="normal"
                    variant="ghost"
                    disabled={!!busy()}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(event) => {
                      event.stopPropagation()
                      run("fork")
                    }}
                    aria-label={i18n.t("ui.message.forkMessage")}
                  />
                </Tooltip>
              </Show>
              <Show when={props.actions?.revert}>
                <Tooltip value={i18n.t("ui.message.revertMessage")} placement="top" gutter={4} lazyMount>
                  <IconButton
                    icon="reset"
                    size="normal"
                    variant="ghost"
                    disabled={!!busy()}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(event) => {
                      event.stopPropagation()
                      run("revert")
                    }}
                    aria-label={i18n.t("ui.message.revertMessage")}
                  />
                </Tooltip>
              </Show>
              <Tooltip
                value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copyMessage")}
                placement="top"
                gutter={4}
                lazyMount
              >
                <IconButton
                  icon={copied() ? "check" : "copy"}
                  size="normal"
                  variant="ghost"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation()
                    handleCopy()
                  }}
                  aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copyMessage")}
                />
              </Tooltip>
            </div>
          </div>
        </>
      </Show>
      <InjectedPromptFromParts
        parts={props.parts}
        cacheKey={`injection:${props.message.id}`}
        markdownStage={props.markdownStage}
        onMarkdownStage={props.onMarkdownStage}
        markdownEager={props.markdownEager}
        markdownViewport={props.markdownViewport}
        markdownHighlight={props.markdownHighlight}
        markdownMath={props.markdownMath}
      />
      <Show when={skillTemplatePart()}>
        <BasicTool
          icon="console"
          hasDetails={!!skillTemplatePart()?.text}
          trigger={{
            title: "Skill",
          }}
        >
          <div data-slot="user-message-skill-content">
            <Markdown
              text={skillTemplatePart()!.text}
              stage={props.markdownStage}
              onStage={props.onMarkdownStage}
              eager={props.markdownEager}
              viewport={props.markdownViewport}
              highlight={props.markdownHighlight}
              math={props.markdownMath}
            />
          </div>
        </BasicTool>
      </Show>
      <Show when={hooks().length > 0}>
        <div data-slot="user-message-hooks">
          <For each={hooks()}>
            {(part) => (
              <Part
                part={part}
                message={props.message}
                markdownEager={props.markdownEager}
                markdownViewport={props.markdownViewport}
                markdownHighlight={props.markdownHighlight}
                markdownMath={props.markdownMath}
                markdownStage={props.markdownStage}
                onMarkdownStage={props.onMarkdownStage}
                onBackgroundShell={props.onBackgroundShell}
                onBackgroundTask={props.onBackgroundTask}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

export function Part(props: MessagePartProps) {
  const component = createMemo(() => PART_MAPPING[props.part.type])
  return (
    <Show when={component()}>
      <Dynamic
        component={component()}
        part={props.part}
        message={props.message}
        hideDetails={props.hideDetails}
        defaultOpen={props.defaultOpen}
        showAssistantCopyPartID={props.showAssistantCopyPartID}
        assistantCopyText={props.assistantCopyText}
        turnDurationMs={props.turnDurationMs}
        markdownEager={props.markdownEager}
        markdownViewport={props.markdownViewport}
        markdownHighlight={props.markdownHighlight}
        markdownMath={props.markdownMath}
        markdownStage={props.markdownStage}
        onMarkdownStage={props.onMarkdownStage}
        onBackgroundShell={props.onBackgroundShell}
        onBackgroundTask={props.onBackgroundTask}
      />
    </Show>
  )
}

export interface ToolProps {
  input: Record<string, any>
  metadata: Record<string, any>
  part?: ToolPart
  tool: string
  output?: string
  status?: string
  hideDetails?: boolean
  defaultOpen?: boolean
  forceOpen?: boolean
  locked?: boolean
  markdownEager?: boolean
  markdownViewport?: HTMLDivElement
  markdownStage?: MarkdownStage
  onMarkdownStage?: (key: string, stage: MarkdownStage | undefined) => void
  questionHandoff?: QuestionHandoff
  onBackgroundShell?: MessageProps["onBackgroundShell"]
  onBackgroundTask?: MessageProps["onBackgroundTask"]
}

export type ToolComponent = Component<ToolProps>

const state: Record<
  string,
  {
    name: string
    render?: ToolComponent
  }
> = {}
const builtinTools = new Set<string>()

export function registerBuiltinTool(input: { name: string; render?: ToolComponent }) {
  builtinTools.add(input.name)
  return registerTool(input)
}

// A contribution may replace its own placeholder, but never a renderer that
// the host registered at module initialization.
export function isBuiltinToolRenderer(name: string) {
  return builtinTools.has(name)
}

// Bumped on every register/dispose below. Registrations happen after parts are
// already mounted (an extension activating late, a contribution being disposed
// on hot reload), so mounted tool parts must re-read the registry reactively.
const [registryVersion, setRegistryVersion] = createSignal(0)

// Returns a disposer that restores the previous entry, but only while this
// registration is still the active one for the tool name.
export function registerTool(input: { name: string; render?: ToolComponent }) {
  const entry = { name: input.name, render: input.render }
  const previous = state[input.name]
  state[input.name] = entry
  setRegistryVersion((v) => v + 1)
  return () => {
    if (state[input.name] !== entry) return
    if (previous) state[input.name] = previous
    else delete state[input.name]
    setRegistryVersion((v) => v + 1)
  }
}

export function getTool(name: string) {
  return state[name]?.render
}

export const ToolRegistry = {
  register: registerTool,
  render: getTool,
  // Reactive read of registry mutations: call it inside a memo/effect to
  // re-run whenever any tool renderer registers or disposes.
  version: () => registryVersion(),
}

function ToolFileAccordion(props: { path: string; actions?: JSX.Element; children: JSX.Element }) {
  const value = createMemo(() => props.path || "tool-file")

  return (
    <Accordion multiple data-scope="apply-patch" style={{ "--sticky-accordion-offset": "40px" }} defaultValue={[]}>
      <Accordion.Item value={value()}>
        <StickyAccordionHeader>
          <Accordion.Trigger>
            <div data-slot="apply-patch-trigger-content">
              <div data-slot="apply-patch-file-info">
                <FileIcon node={{ path: props.path, type: "file" }} />
                <div data-slot="apply-patch-file-name-container">
                  <Show when={props.path.includes("/")}>
                    <span data-slot="apply-patch-directory">{`\u202A${getDirectory(props.path)}\u202C`}</span>
                  </Show>
                  <span data-slot="apply-patch-filename">{getFilename(props.path)}</span>
                </div>
              </div>
              <div data-slot="apply-patch-trigger-actions">
                {props.actions}
                <Icon name="chevron-grabber-vertical" size="small" />
              </div>
            </div>
          </Accordion.Trigger>
        </StickyAccordionHeader>
        <Accordion.Content>{props.children}</Accordion.Content>
      </Accordion.Item>
    </Accordion>
  )
}

PART_MAPPING["tool"] = function ToolPartDisplay(props) {
  const data = useData()
  const loc = useLocation()
  const part = () => props.part as ToolPart
  const tool = toolName(part())
  if (tool === "todoread") return null

  const [handoffVersion, setHandoffVersion] = createSignal(0)
  onMount(() => {
    if (tool !== "question") return
    const refresh = () => setHandoffVersion((value) => value + 1)
    window.addEventListener(QUESTION_HANDOFF_EVENT, refresh)
    onCleanup(() => window.removeEventListener(QUESTION_HANDOFF_EVENT, refresh))
  })
  const hideQuestion = createMemo(() => tool === "question" && part().state.status === "pending")
  const questionHandoff = createMemo(() => {
    handoffVersion()
    return tool === "question" ? questionHandoffForPart(part()) : undefined
  })
  const dismissedQuestion = createMemo(() => isDismissedQuestion(part()))

  const emptyMetadata: Record<string, any> = {}

  const input = () => part().state.input
  const partMetadata = () => {
    const state = part().state
    if (state.status === "pending") return emptyMetadata
    if ("metadata" in state && state.metadata) return state.metadata
    return emptyMetadata
  }
  const taskId = createMemo(() => {
    if (part().tool !== "task") return undefined
    return resolveTaskChildSessionId({
      metadata: partMetadata(),
      tool: part(),
      input: input(),
      sessions: taskChildSessions(data.taskLookup, part().sessionID),
    })
  })
  const taskHref = createMemo(() => {
    if (part().tool !== "task") return undefined
    return sessionLink(taskId(), loc.pathname, data.sessionHref)
  })
  const taskSubtitle = createMemo(() => {
    if (part().tool !== "task") return undefined
    const value = input().description
    if (typeof value === "string" && value) return value
    return taskId()
  })

  // Memo over the registry version: a placeholder (GenericTool) mounted before
  // an extension activates must swap to the contributed renderer, and a
  // disposed contribution must fall back — without remounting the whole part.
  const render = createMemo(() => {
    ToolRegistry.version()
    return ToolRegistry.render(tool) ?? GenericTool
  })

  return (
    <Show when={!hideQuestion()}>
      <div
        data-component="tool-part-wrapper"
        data-tool={tool}
        data-tool-status={part().state.status}
        data-session-id={part().sessionID}
        data-question-handoff={questionHandoff() ? "answer" : undefined}
      >
        <Switch>
          <Match when={part().state.status === "error" && !dismissedQuestion()}>
            {(() => {
              const state = part().state
              if (state.status !== "error") return null
              if (tool === "gpt_pro_consult") {
                return (
                  <GptProTool
                    status="error"
                    input={input()}
                    metadata={partMetadata()}
                    error={state.error}
                    part={part()}
                  />
                )
              }
              if (tool === "present_file") {
                return (
                  <PresentationCard
                    sessionID={part().sessionID}
                    input={input()}
                    metadata={partMetadata()}
                    status="error"
                    error={state.error}
                  />
                )
              }
              if (tool === "present_diagram") {
                return (
                  <DiagramCard
                    sessionID={part().sessionID}
                    partID={part().id}
                    input={input()}
                    metadata={partMetadata()}
                    status="error"
                    error={state.error}
                  />
                )
              }
              return (
                <ToolErrorCard
                  tool={part().tool}
                  error={state.error}
                  defaultOpen={props.defaultOpen}
                  subtitle={taskSubtitle()}
                  href={taskHref()}
                  part={part()}
                  onHrefClick={() => {
                    const id = taskId()
                    if (!id) return
                    data.navigateToSession?.(id)
                  }}
                />
              )
            })()}
          </Match>
          <Match when={true}>
            <Show
              when={tool !== "present_file" && tool !== "present_diagram"}
              fallback={
                <Switch>
                  <Match when={tool === "present_file"}>
                    <PresentationCard
                      sessionID={part().sessionID}
                      input={input()}
                      metadata={partMetadata()}
                      status={part().state.status}
                    />
                  </Match>
                  <Match when={tool === "present_diagram"}>
                    <DiagramCard
                      sessionID={part().sessionID}
                      partID={part().id}
                      input={input()}
                      metadata={partMetadata()}
                      status={part().state.status}
                    />
                  </Match>
                </Switch>
              }
            >
              <Dynamic
                component={render()}
                input={input()}
                tool={part().tool}
                part={part()}
                metadata={partMetadata()}
                // @ts-expect-error
                output={part().state.output}
                status={part().state.status}
                hideDetails={props.hideDetails}
                defaultOpen={props.defaultOpen}
                markdownEager={props.markdownEager}
                markdownViewport={props.markdownViewport}
                markdownStage={props.markdownStage}
                onMarkdownStage={props.onMarkdownStage}
                questionHandoff={questionHandoff()}
                onBackgroundShell={props.onBackgroundShell}
                onBackgroundTask={props.onBackgroundTask}
              />
            </Show>
          </Match>
        </Switch>
      </div>
    </Show>
  )
}

export function MessageDivider(props: { label: string }) {
  return (
    <div data-component="compaction-part">
      <div data-slot="compaction-part-divider">
        <span data-slot="compaction-part-line" />
        <span data-slot="compaction-part-label" class="text-12-regular text-text-weak">
          {props.label}
        </span>
        <span data-slot="compaction-part-line" />
      </div>
    </div>
  )
}

PART_MAPPING["compaction"] = function CompactionPartDisplay() {
  const i18n = useI18n()
  return <MessageDivider label={i18n.t("ui.messagePart.compaction")} />
}

PART_MAPPING["text"] = function TextPartDisplay(props) {
  const data = useData()
  const i18n = useI18n()
  const numfmt = createMemo(() => new Intl.NumberFormat(i18n.locale()))
  const timefmt = createMemo(() => new Intl.DateTimeFormat(i18n.locale(), { dateStyle: "medium", timeStyle: "short" }))
  const part = props.part as TextPart
  const interrupted = createMemo(
    () =>
      props.message.role === "assistant" && (props.message as AssistantMessage).error?.name === "MessageAbortedError",
  )

  const model = createMemo(() => {
    if (props.message.role !== "assistant") return ""
    const message = props.message as AssistantMessage
    const match = providerByID(data.store.provider?.all, message.providerID)
    return match?.models?.[message.modelID]?.name ?? message.modelID
  })

  const provider = createMemo(() => {
    if (props.message.role !== "assistant") return ""
    const message = props.message as AssistantMessage
    const match = providerByID(data.store.provider?.all, message.providerID)
    return match?.name ?? message.providerID
  })

  const duration = createMemo(() => {
    if (props.message.role !== "assistant") return ""
    const message = props.message as AssistantMessage
    const completed = message.time.completed
    const ms =
      typeof props.turnDurationMs === "number"
        ? props.turnDurationMs
        : typeof completed === "number"
          ? completed - message.time.created
          : -1
    if (!(ms >= 0)) return ""
    const total = Math.round(ms / 1000)
    if (total < 60) return i18n.t("ui.message.duration.seconds", { count: numfmt().format(total) })
    const minutes = Math.floor(total / 60)
    const seconds = total % 60
    return i18n.t("ui.message.duration.minutesSeconds", {
      minutes: numfmt().format(minutes),
      seconds: numfmt().format(seconds),
    })
  })

  const timestamp = createMemo(() => {
    if (props.message.role !== "assistant") return ""
    const created = props.message.time.created
    if (typeof created !== "number") return ""
    return timefmt().format(created)
  })

  const meta = createMemo(() => {
    if (props.message.role !== "assistant") return ""
    const agent = (props.message as AssistantMessage).agent
    const items = [
      agent ? agent[0]?.toUpperCase() + agent.slice(1) : "",
      provider(),
      model(),
    ]
    return items.filter((x) => !!x).join(" \u00B7 ")
  })

  const displayText = () => (part.text ?? "").trim()
  const streaming = createMemo(() => {
    if (props.message.role !== "assistant") return false
    return typeof (props.message as AssistantMessage).time.completed !== "number"
  })
  const isLastTextPart = createMemo(() => {
    const last = (data.store.part?.[props.message.id] ?? [])
      .filter((item): item is TextPart => item?.type === "text" && hasVisibleText(item.text))
      .at(-1)
    return last?.id === part.id
  })
  const activeStreaming = createMemo(() => {
    if (!streaming()) return false
    const messages = data.store.message?.[props.message.sessionID]
    const active = activeStreamingAssistantMessageID(messages)
    return !messages || active === undefined || active === props.message.id
  })
  const end = createMemo(() => {
    const parts = data.store.part?.[props.message.id] ?? []
    const index = parts.findIndex((item) => item.id === part.id)
    if (index < 0) return true
    for (let i = index + 1; i < parts.length; i++) {
      const next = parts[i]
      if (!next) continue
      if (!renderable(next)) continue
      return false
    }
    return true
  })
  const liveText = createMemo(() => streaming() && activeStreaming() && isLastTextPart())
  const external = useExternalChannel(() => props.message.sessionID)
  const renderText = createLiveText(displayText, liveText, { on: external, label: `text part=${part.id}` })
  let prev = displayText().length
  let last = isLastTextPart()
  let live = streaming()

  createEffect(() => {
    const len = displayText().length
    if (len < prev) {
      console.warn(
        `[text-part] text rollback msg=${props.message.id} part=${part.id} prev=${prev} next=${len} tail=${clip(displayText())}`,
      )
    }

    prev = len
    last = isLastTextPart()
    live = streaming()
  })

  const body = createMemo(() => renderText())
  const genericAgentSegments = createMemo(() => {
    if (!isGenericAgentMessage(props.message)) return []
    return parseGenericAgentToolText(body())
  })
  const hasGenericAgentToolSegments = createMemo(() =>
    genericAgentSegments().some((segment) => segment.type === "tool"),
  )
  const liveMarkdown = createMemo(() => liveText() && end())
  const showCopy = createMemo(() => {
    if (props.message.role !== "assistant") return isLastTextPart()
    if (props.showAssistantCopyPartID === null) return false
    if (typeof props.showAssistantCopyPartID === "string") return props.showAssistantCopyPartID === part.id
    return isLastTextPart()
  })
  const [copied, setCopied] = createSignal(false)

  const handleCopy = async () => {
    const content = props.assistantCopyText?.trim() ? props.assistantCopyText : displayText()
    if (!content) return
    console.debug(
      `[assistant-copy] part=${part.id} chars=${content.length} turn=${props.assistantCopyText?.trim() ? "full" : "part"}`,
    )
    await navigator.clipboard.writeText(content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <Show when={body()}>
      <div data-component="text-part" data-part-id={part.id}>
        <div data-slot="text-part-body">
          <Show
            when={hasGenericAgentToolSegments()}
            fallback={
              <Markdown
                text={body()}
                cacheKey={liveMarkdown() ? `${part.id}:stream` : part.id}
                stage={props.markdownStage}
                onStage={props.onMarkdownStage}
                streaming={liveMarkdown()}
                instant={liveMarkdown()}
                eager={props.markdownEager}
                viewport={props.markdownViewport}
                highlight={props.markdownHighlight}
                math={props.markdownMath}
              />
            }
          >
            <For each={genericAgentSegments()}>
              {(segment, index) => (
                <Switch>
                  <Match when={segment.type === "text" ? segment.text : undefined}>
                    {(text) => (
                      <Markdown
                        text={text()}
                        cacheKey={`${part.id}:ga-text:${index()}`}
                        stage={props.markdownStage}
                        onStage={props.onMarkdownStage}
                        eager={props.markdownEager}
                        viewport={props.markdownViewport}
                        highlight={props.markdownHighlight}
                        math={props.markdownMath}
                      />
                    )}
                  </Match>
                  <Match when={segment.type === "tool" ? segment : undefined}>
                    {(tool) => (
                      <GenericTool
                        tool={tool().tool}
                        input={tool().input}
                        output={tool().output}
                        status="completed"
                        hideDetails={props.hideDetails}
                      />
                    )}
                  </Match>
                </Switch>
              )}
            </For>
          </Show>
        </div>
        <Show when={showCopy()}>
          <div data-slot="text-part-copy-wrapper" data-interrupted={interrupted() ? "" : undefined}>
            <Tooltip
              value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copyResponse")}
              placement="top"
              gutter={4}
              lazyMount
            >
              <IconButton
                icon={copied() ? "check" : "copy"}
                size="normal"
                variant="ghost"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleCopy}
                aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copyResponse")}
              />
            </Tooltip>
            <Show when={props.message.role === "assistant" && (meta() || timestamp() || duration() || interrupted())}>
              <span data-slot="text-part-meta" class="text-12-regular text-text-weak cursor-default">
                {meta()}
                <Show when={timestamp()}>
                  {meta() && " · "}
                  <MessageTimestamp value={timestamp()} />
                </Show>
                <Show when={duration()}>
                  {(meta() || timestamp()) && " · "}
                  {duration()}
                </Show>
                <Show when={interrupted()}>
                  {(meta() || timestamp() || duration()) && " · "}
                  {i18n.t("ui.message.interrupted")}
                </Show>
              </span>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  )
}

PART_MAPPING["reasoning"] = function ReasoningPartDisplay(props) {
  const i18n = useI18n()
  const part = props.part as ReasoningPart
  const text = () => part.text.trim()
  const external = useExternalChannel(() => props.message.sessionID)
  const [open, setOpen] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  const streaming = createMemo(() => {
    if (props.message.role !== "assistant") return false
    return reasoningPartStreaming(part, props.message as AssistantMessage)
  })
  createEffect(
    on(streaming, (active) => {
      if (!active) return
      setNow(Date.now())
      const tick = () => {
        if (typeof document !== "undefined" && document.hidden) return
        setNow(Date.now())
      }
      const timer = setInterval(tick, 100)
      const onVisibility = () => {
        if (!document.hidden) setNow(Date.now())
      }
      document.addEventListener("visibilitychange", onVisibility)
      onCleanup(() => {
        clearInterval(timer)
        document.removeEventListener("visibilitychange", onVisibility)
      })
    }),
  )
  const elapsedLabel = createMemo(() => {
    if (props.message.role !== "assistant") return ""
    const ms = reasoningElapsedMs(part, props.message as AssistantMessage, now())
    if (ms === undefined) return ""
    const seconds = ms / 1000
    if (seconds < 60) return i18n.t("ui.message.duration.seconds", { count: seconds.toFixed(1) })
    return i18n.t("ui.message.duration.minutesSeconds", {
      minutes: Math.floor(seconds / 60),
      seconds: (seconds % 60).toFixed(1),
    })
  })
  const title = createMemo(() =>
    streaming() ? i18n.t("ui.messagePart.reasoning.thinking") : i18n.t("ui.messagePart.reasoning.thought"),
  )

  const previewText = createMemo(() => {
    const content = text()
    if (!content) return ""
    const lines = content.split("\n")
    return lines.slice(-3).join("\n")
  })

  createEffect(
    on(streaming, (now, prev) => {
      if (prev === true && now === false) {
        setOpen(false)
      }
    }),
  )

  return (
    <Show when={text()}>
      <Collapsible open={open()} onOpenChange={setOpen} variant="ghost" class="reasoning-collapsible">
        <Collapsible.Trigger>
          <div data-component="reasoning-trigger" data-streaming={streaming()}>
            <div data-slot="reasoning-trigger-title">
              <Icon name="lightbulb" size="small" />
              <span data-slot="reasoning-trigger-label" data-shimmer={streaming() ? "true" : "false"}>
                <TextShimmer text={title()} active={streaming()} />
              </span>
              <Show when={!streaming()}>
                <Icon name="circle-check" size="small" />
              </Show>
            </div>
            <Show when={elapsedLabel()}>{(value) => <span data-slot="reasoning-trigger-time">{value()}</span>}</Show>
            <Collapsible.Arrow />
          </div>
        </Collapsible.Trigger>
        <Show when={streaming() && !open()}>
          <div data-component="reasoning-part" data-mode="preview">
            <div data-slot="reasoning-preview">{previewText()}</div>
          </div>
        </Show>
        <Collapsible.Content>
          <Show when={open()}>
            {(() => {
              const liveReasoningText = createLiveText(text, () => streaming() && open(), {
                on: external,
                label: `reasoning part=${part.id}`,
              })
              return (
                <div data-component="reasoning-part" data-mode="full">
                  <Markdown
                    text={liveReasoningText()}
                    cacheKey={part.id}
                    stage={props.markdownStage}
                    onStage={props.onMarkdownStage}
                    streaming={streaming()}
                    eager={props.markdownEager}
                    viewport={props.markdownViewport}
                    highlight={props.markdownHighlight}
                    math={props.markdownMath ?? (streaming() ? "defer" : "full")}
                  />
                </div>
              )
            })()}
          </Show>
        </Collapsible.Content>
      </Collapsible>
    </Show>
  )
}

registerBuiltinTool({ name: "execute", render: McpCodeModeTool })

registerBuiltinTool({
  name: "read",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const args: string[] = []
    if (props.input.offset) args.push("offset=" + props.input.offset)
    if (props.input.limit) args.push("limit=" + props.input.limit)
    const loaded = createMemo(() => {
      if (props.status !== "completed") return []
      const value = props.metadata.loaded
      if (!value || !Array.isArray(value)) return []
      return value.filter((p): p is string => typeof p === "string")
    })
    const path = createMemo(() => {
      const value = file(props.input) ?? ""
      if (!value) return ""
      return relativizeProjectPath(value, data.directory) || value
    })
    return (
      <>
        <BasicTool
          {...props}
          hasDetails={false}
          icon="glasses"
          trigger={{
            title: i18n.t("ui.tool.read"),
            titleClass: "tool-read",
            subtitle: path(),
            args,
          }}
        />
        <For each={loaded()}>
          {(filepath) => (
            <div data-component="tool-loaded-file">
              <Icon name="enter" size="small" />
              <span>
                {i18n.t("ui.tool.loaded")} {relativizeProjectPath(filepath, data.directory)}
              </span>
            </div>
          )}
        </For>
      </>
    )
  },
})

function ShellTool(props: ToolProps & { title: string }) {
  const i18n = useI18n()
  const running = createMemo(() => props.status === "pending" || props.status === "running")
  const backgroundRunning = createMemo(() => props.metadata.background === true && props.metadata.status === "running")
  const hook = createMemo(() => hookName(props.input ?? {}, props.metadata ?? {}))
  const type = createMemo(() => hookType(props.input ?? {}, props.metadata ?? {}))
  const line = createMemo(() => cmd(props.input ?? {}, props.metadata ?? {}) ?? "")
  const output = createMemo(() => props.output || props.metadata.output || "")
  const subtitle = createMemo(() => {
    if (hook()) return type()
    return text(props.input.description) ?? text(props.metadata.description) ?? line()
  })
  // The command sits under the header; skip it when the header subtitle already shows the same text.
  const command = createMemo(() => (line() && line() !== subtitle() ? line() : ""))
  // External agents (e.g. Kiro) prefix tool output with an "Output:" label; the output box already implies it.
  const body = createMemo(() => stripAnsi(output()).replace(/^\s*Output:[ \t]*\r?\n/, ""))
  const hasBody = createMemo(() => !!command() || body().length > 0)
  const [copied, setCopied] = createSignal(false)
  const [backgrounding, setBackgrounding] = createSignal(false)

  const handleCopy = async () => {
    const value = body()
    if (!value) return
    await navigator.clipboard.writeText(value)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const canBackground = createMemo(
    () => props.tool === "bash" && running() && !hook() && !!line() && typeof props.metadata.jobId === "string",
  )

  const handleBackground = async (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (!canBackground() || backgrounding()) {
      console.warn("[background-shell] ignored tool-card request", {
        canBackground: canBackground(),
        backgrounding: backgrounding(),
        hasHandler: !!props.onBackgroundShell,
        jobId: props.metadata.jobId,
      })
      return
    }
    const command = line()
    if (!command) return
    setBackgrounding(true)
    try {
      if (!props.onBackgroundShell) {
        throw new Error("Background shell handler is not available")
      }
      console.info("[background-shell] tool-card request", {
        sessionID: props.part?.sessionID,
        messageID: props.part?.messageID,
        callID: props.part?.callID,
        jobId: props.metadata.jobId,
        command,
      })
      await props.onBackgroundShell({
        sessionID: props.part?.sessionID ?? "",
        messageID: props.part?.messageID,
        callID: props.part?.callID,
        jobId: typeof props.metadata.jobId === "string" ? props.metadata.jobId : undefined,
        command,
        cwd: typeof props.input.workdir === "string" ? props.input.workdir : undefined,
        description: text(props.input.description) ?? text(props.metadata.description),
      })
      console.info("[background-shell] tool-card request completed", {
        sessionID: props.part?.sessionID,
        jobId: props.metadata.jobId,
      })
    } catch (err) {
      console.error("[background-shell] tool-card request failed", {
        sessionID: props.part?.sessionID,
        jobId: props.metadata.jobId,
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setBackgrounding(false)
    }
  }

  return (
    <BasicTool
      {...props}
      hasDetails={hasBody()}
      showPendingMeta
      showPendingDetails={hasBody()}
      forceOpen={false}
      icon="console"
      trigger={
        <div data-slot="basic-tool-tool-info-structured">
          <div data-slot="basic-tool-tool-info-main">
            <span data-slot="basic-tool-tool-title" class={hook() ? "hook-name" : "tool-exec"}>
              <TextShimmer text={hook() ?? props.title} active={running()} />
            </span>
            <Show when={subtitle()}>
              <span data-slot="basic-tool-tool-subtitle" classList={{ "hook-type": !!hook() }}>
                {subtitle()}
              </span>
            </Show>
            <Show when={running() && !hook()}>
              <span data-slot="basic-tool-tool-arg">
                <ToolStatusTitle
                  active
                  activeText={i18n.t("ui.tool.shell.running")}
                  doneText={i18n.t("ui.tool.shell.ran")}
                />
              </span>
            </Show>
            <Show when={backgroundRunning() && !hook()}>
              <span data-slot="basic-tool-tool-arg">{i18n.t("ui.tool.shell.backgroundRunning")}</span>
            </Show>
          </div>
          <Show when={canBackground()}>
            <div data-component="tool-action">
              <button
                type="button"
                class="h-6 rounded-md border border-border-weak-base px-2 text-11-medium text-text-weak hover:text-text-strong disabled:opacity-60"
                disabled={backgrounding()}
                onMouseDown={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                }}
                onClick={handleBackground}
              >
                {backgrounding() ? "设置中" : "设为背景 shell"}
              </button>
            </div>
          </Show>
        </div>
      }
    >
      <Show when={command()}>
        <pre data-component="bash-command">
          <code>
            <span data-slot="bash-prompt">$ </span>
            {command()}
          </code>
        </pre>
      </Show>
      <Show when={body()}>
        <div data-component="bash-output">
          <div data-slot="bash-copy">
            <LazyAction size="small">
              <Tooltip
                value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                placement="top"
                gutter={4}
                lazyMount
              >
                <IconButton
                  icon={copied() ? "check" : "copy"}
                  size="small"
                  variant="secondary"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleCopy}
                  aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                />
              </Tooltip>
            </LazyAction>
          </div>
          <div data-slot="bash-scroll" data-scrollable>
            <pre data-slot="bash-pre">
              <code>{body()}</code>
            </pre>
          </div>
        </div>
      </Show>
    </BasicTool>
  )
}

registerBuiltinTool({
  name: "list",
  render(props) {
    const i18n = useI18n()
    return (
      <BasicTool
        {...props}
        hasDetails={!!props.output}
        icon="bullet-list"
        trigger={{
          title: i18n.t("ui.tool.list"),
          titleClass: "tool-read",
          subtitle: getDirectory(props.input.path || "/"),
        }}
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown
                text={output()}
                eager={props.markdownEager}
                viewport={props.markdownViewport}
                stage={props.markdownStage}
                onStage={props.onMarkdownStage}
              />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

registerBuiltinTool({
  name: "glob",
  render(props) {
    const i18n = useI18n()
    return (
      <BasicTool
        {...props}
        hasDetails={!!props.output}
        icon="magnifying-glass-menu"
        trigger={{
          title: i18n.t("ui.tool.glob"),
          titleClass: "tool-read",
          subtitle: getDirectory(props.input.path || "/"),
          args: props.input.pattern ? ["pattern=" + props.input.pattern] : [],
        }}
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown
                text={output()}
                eager={props.markdownEager}
                viewport={props.markdownViewport}
                stage={props.markdownStage}
                onStage={props.onMarkdownStage}
              />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

registerBuiltinTool({
  name: "grep",
  render(props) {
    const i18n = useI18n()
    const args: string[] = []
    if (props.input.pattern) args.push("pattern=" + props.input.pattern)
    if (props.input.include) args.push("include=" + props.input.include)
    return (
      <BasicTool
        {...props}
        hasDetails={!!props.output}
        icon="magnifying-glass-menu"
        trigger={{
          title: i18n.t("ui.tool.grep"),
          titleClass: "tool-read",
          subtitle: getDirectory(props.input.path || "/"),
          args,
        }}
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown
                text={output()}
                fileLinks={false}
                eager={props.markdownEager}
                viewport={props.markdownViewport}
                stage={props.markdownStage}
                onStage={props.onMarkdownStage}
              />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

registerBuiltinTool({
  name: "webfetch",
  render(props) {
    const i18n = useI18n()
    const pending = createMemo(() => props.status === "pending" || props.status === "running")
    const url = createMemo(() => {
      const value = props.input.url
      if (typeof value !== "string") return ""
      return value
    })
    return (
      <BasicTool
        {...props}
        hideDetails
        icon="window-cursor"
        trigger={
          <div data-slot="basic-tool-tool-info-structured">
            <div data-slot="basic-tool-tool-info-main">
              <span data-slot="basic-tool-tool-title" class="tool-read">
                <Show when={pending()} fallback={i18n.t("ui.tool.webfetch")}>
                  <TextShimmer text={i18n.t("ui.tool.webfetch")} />
                </Show>
              </span>
              <Show when={!pending() && url()}>
                <a
                  data-slot="basic-tool-tool-subtitle"
                  class="clickable subagent-link"
                  href={url()}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(event) => event.stopPropagation()}
                >
                  {url()}
                </a>
              </Show>
            </div>
            <Show when={!pending() && url()}>
              <div data-component="tool-action">
                <Icon name="square-arrow-top-right" size="small" />
              </div>
            </Show>
          </div>
        }
      />
    )
  },
})

registerBuiltinTool({
  name: "task",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const loc = useLocation()

    const childSessionId = createMemo(() =>
      resolveTaskChildSessionId({
        metadata: props.metadata,
        tool: props.part,
        input: props.input,
        sessions: taskChildSessions(data.taskLookup, props.part?.sessionID),
      }),
    )
    const pending = createMemo(() => props.status === "pending" || props.status === "running")
    const backgroundRunning = createMemo(() => props.metadata?.background === true && pending())
    const canBackground = createMemo(
      () => pending() && props.metadata?.background !== true && !!props.part?.sessionID && !!props.onBackgroundTask,
    )
    const [backgrounding, setBackgrounding] = createSignal(false)
    const childMessages = createMemo(() => {
      const sessionId = childSessionId()
      if (!sessionId) return []
      return data.store.message?.[sessionId] ?? []
    })
    const childParts = createMemo(() => childMessages().flatMap((message) => data.store.part?.[message.id] ?? []))
    const childStatus = createMemo(() => {
      const sessionId = childSessionId()
      if (!sessionId) return undefined
      return data.store.session_status?.[sessionId]
    })
    const childLive = createMemo(() => sessionWorking(childStatus(), childMessages()))
    const childSession = createMemo(() => {
      const sessionId = childSessionId()
      if (!sessionId) return undefined
      return data.taskLookup.byID.get(sessionId)
    })
    const childLastCompleted = createMemo(() => {
      let latest: number | undefined
      for (const message of childMessages()) {
        if (message.role !== "assistant") continue
        const completed = message.time.completed
        if (typeof completed !== "number") continue
        latest = latest === undefined ? completed : Math.max(latest, completed)
      }
      return latest
    })
    // Background task tools complete the parent part almost immediately; prefer the
    // child session span so the duration badge keeps counting and settles correctly.
    const taskTime = createMemo(() => {
      const state = props.part?.state
      const toolStatus = state?.status
      const toolStart =
        state && toolStatus !== "pending" && typeof state.time.start === "number" ? state.time.start : undefined
      const toolEnd =
        state &&
        toolStatus !== "pending" &&
        toolStatus !== "running" &&
        "time" in state &&
        typeof state.time.end === "number"
          ? state.time.end
          : undefined
      return taskElapsedBounds({
        toolStatus,
        toolStart,
        toolEnd,
        background: props.metadata?.background === true,
        childCreated: childSession()?.time.created,
        childCompleted: childLastCompleted(),
        childUpdated: childSession()?.time.updated,
        childLive: childLive(),
      })
    })
    const [taskNow, setTaskNow] = createSignal(Date.now())
    createEffect(
      on(
        () => [taskTime()?.start, taskTime()?.end] as const,
        ([start, end]) => {
          if (typeof start !== "number" || typeof end === "number") return
          const update = () => setTaskNow(Date.now())
          update()
          const timer = setInterval(update, 1000)
          onCleanup(() => clearInterval(timer))
        },
      ),
    )
    const taskElapsed = createMemo(() =>
      taskElapsedSeconds({
        start: taskTime()?.start,
        end: taskTime()?.end,
        now: taskNow(),
      }),
    )
    // Memoized and read by the collapsed trigger: shared hasVisibleText keeps
    // the zero-width-char semantics without ad-hoc trim logic per render.
    const hasOutput = createMemo(() => hasVisibleText(props.output))
    const outputPreview = createMemo(() =>
      props.output
        ?.trim()
        .split("\n")
        .find((line) => line.trim())
        ?.trim(),
    )
    const type = createMemo(() => {
      const raw = props.input.subagent_type
      if (typeof raw !== "string" || !raw) return undefined
      return raw[0]!.toUpperCase() + raw.slice(1)
    })
    const sessionIndex = createMemo(() =>
      taskSessionIndex({
        childSessionId: childSessionId(),
        parentSessionId: props.part?.sessionID,
        sessions: taskChildSessions(data.taskLookup, props.part?.sessionID),
      }),
    )
    const resume = createMemo(() => isTaskResume(props.input as Record<string, unknown>))
    const badge = createMemo(() => taskSessionBadge(sessionIndex(), resume()))
    const agentName = createMemo(() => agentTitle(i18n, type()))
    const subtitle = createMemo(() => {
      const value = props.input.description
      if (typeof value === "string" && value) return value
      return childSessionId()
    })
    const href = createMemo(() => sessionLink(childSessionId(), loc.pathname, data.sessionHref))
    const childStats = createMemo(() => {
      const parts = childParts()
      const toolParts = parts.filter((part): part is ToolPart => part.type === "tool")
      const outputParts = parts.filter(
        (part) =>
          (part.type === "text" || part.type === "reasoning") &&
          typeof part.text === "string" &&
          part.text.trim().length > 0,
      )
      const runningTools = toolParts.filter(
        (part) => part.state.status === "pending" || part.state.status === "running",
      )
      const errorTools = toolParts.filter((part) => part.state.status === "error")
      return {
        messages: childMessages().length,
        tools: toolParts.length,
        outputs: outputParts.length,
        runningTools: runningTools.length,
        errorTools: errorTools.length,
      }
    })
    // Primary status = child lifecycle only. Tool-level failures (e.g. READ not found)
    // are a secondary metric and must not hijack the status while the agent is still busy.
    const statusLabel = createMemo(() => {
      const sessionId = childSessionId()
      if (!sessionId) {
        if (pending()) return "starting"
        if (props.status === "error") return "error"
        if (hasOutput()) return "no session"
        return "no session"
      }
      const stats = childStats()
      if (childStatus()?.type === "retry") return "retrying"
      if (childLive()) {
        if (stats.outputs > 0) return "streaming"
        if (stats.tools > 0) return "using tools"
        return "running"
      }
      // Hard failures only after the session is no longer busy/retrying.
      const last = childMessages().at(-1)
      if (last?.role === "assistant" && last.error !== undefined) return "error"
      if (props.status === "error") return "error"
      if (stats.outputs > 0) return "complete"
      if (stats.tools > 0) return "tools complete"
      if (stats.messages > 0) return "started"
      return "created"
    })
    const statItems = createMemo(() => {
      const stats = childStats()
      const elapsed = taskElapsed()
      const status = statusLabel()
      return [
        { label: status, kind: status === "error" ? "error" : "status" },
        ...(elapsed === undefined
          ? []
          : [{ label: i18n.t("ui.message.duration.seconds", { count: elapsed }), kind: "time" }]),
        ...(stats.errorTools > 0 ? [{ label: `${stats.errorTools} error`, kind: "error" }] : []),
        { label: `${stats.messages} msg`, kind: "message" },
        { label: `${stats.tools} tool`, kind: "tool" },
        ...(stats.runningTools > 0 ? [{ label: `${stats.runningTools} running`, kind: "running" }] : []),
      ]
    })
    const missingSessionDetail = createMemo(() => {
      if (childSessionId()) return undefined
      if (pending()) return undefined
      if (props.status === "error") return undefined
      if (!hasOutput()) return undefined
      return outputPreview() ?? "Task finished without creating a subagent session."
    })

    const handleLinkClick = (e: MouseEvent) => {
      // Always preventDefault: a same-origin <a> default navigation reloads
      // the entire document in the desktop webview, which re-triggers the
      // startup shell. If SPA navigation is unavailable, we'd rather no-op
      // than full-reload.
      e.stopPropagation()
      e.preventDefault()
      if (e.button !== 0) return
      const sessionId = childSessionId()
      if (!sessionId) return
      data.navigateToSession?.(sessionId)
    }

    const handleBackground = async (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (!canBackground() || backgrounding()) {
        console.warn("[background-task] ignored tool-card request", {
          canBackground: canBackground(),
          backgrounding: backgrounding(),
          hasHandler: !!props.onBackgroundTask,
          sessionID: props.part?.sessionID,
        })
        return
      }
      setBackgrounding(true)
      try {
        if (!props.onBackgroundTask) throw new Error("Background task handler is not available")
        console.info("[background-task] tool-card request", {
          sessionID: props.part?.sessionID,
          messageID: props.part?.messageID,
          callID: props.part?.callID,
          childSessionID: childSessionId(),
        })
        await props.onBackgroundTask({
          sessionID: props.part?.sessionID ?? "",
          messageID: props.part?.messageID,
          callID: props.part?.callID,
          childSessionID: childSessionId(),
          description: typeof props.input.description === "string" ? props.input.description : undefined,
        })
        console.info("[background-task] tool-card request completed", {
          sessionID: props.part?.sessionID,
          childSessionID: childSessionId(),
        })
      } catch (err) {
        console.error("[background-task] tool-card request failed", {
          sessionID: props.part?.sessionID,
          childSessionID: childSessionId(),
          error: err instanceof Error ? err.message : String(err),
        })
      } finally {
        setBackgrounding(false)
      }
    }

    const trigger = () => (
      <div data-slot="basic-tool-tool-info-structured">
        <div data-slot="basic-tool-tool-info-main">
          <span data-slot="basic-tool-tool-title" class="capitalize agent-title">
            <Show when={badge()}>
              {(mark) => (
                <span data-slot="task-session-badge" data-resume={resume() ? "true" : undefined}>
                  {mark()}
                </span>
              )}
            </Show>
            <Show when={pending()} fallback={<span data-slot="task-session-agent">{agentName()}</span>}>
              <TextShimmer text={agentName()} />
            </Show>
          </span>
          <Show when={subtitle()}>
            <Switch>
              <Match when={href()}>
                <a
                  data-slot="basic-tool-tool-subtitle"
                  class="clickable subagent-link"
                  href={href()!}
                  onClick={handleLinkClick}
                >
                  {subtitle()}
                </a>
              </Match>
              <Match when={true}>
                <span data-slot="basic-tool-tool-subtitle">{subtitle()}</span>
              </Match>
            </Switch>
          </Show>
          <Show when={backgroundRunning()}>
            <span data-slot="basic-tool-tool-arg">{i18n.t("ui.tool.task.backgroundRunning")}</span>
          </Show>
          <For each={statItems()}>
            {(item, index) => (
              <span
                data-slot="subagent-task-stat"
                data-kind={item.kind}
                data-primary={index() === 0 && item.kind !== "error" ? "true" : undefined}
              >
                {item.label}
              </span>
            )}
          </For>
        </div>
        <Show when={canBackground()}>
          <div data-slot="basic-tool-tool-action" data-component="tool-action">
            <button
              type="button"
              data-testid="task-tool-background"
              class="h-6 rounded-md border border-border-weak-base px-2 text-11-medium text-text-weak hover:text-text-strong disabled:opacity-60"
              disabled={backgrounding()}
              onMouseDown={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onClick={handleBackground}
            >
              {backgrounding() ? i18n.t("ui.tool.task.backgrounding") : i18n.t("ui.tool.task.background")}
            </button>
          </div>
        </Show>
      </div>
    )

    return (
      <BasicTool
        {...props}
        hasDetails={hasOutput()}
        hideArrow
        hideDetails={!hasOutput()}
        icon="task"
        trigger={trigger()}
      >
        <Show when={hasOutput()}>
          <div data-component="tool-output" data-kind="subagent-task" data-scrollable>
            <Show when={missingSessionDetail()}>
              {(detail) => <div data-slot="subagent-task-warning">{detail()}</div>}
            </Show>
            <pre>
              <code>{props.output}</code>
            </pre>
          </div>
        </Show>
      </BasicTool>
    )
  },
})

registerBuiltinTool({
  name: "skill",
  render(props) {
    const i18n = useI18n()
    const pending = createMemo(() => props.status === "pending" || props.status === "running")
    const name = createMemo(() => {
      const fromMeta = props.metadata?.name
      if (typeof fromMeta === "string" && fromMeta.trim()) return fromMeta.trim()
      const fromInput = props.input?.name
      if (typeof fromInput === "string" && fromInput.trim()) return fromInput.trim()
      return ""
    })

    return (
      <BasicTool
        {...props}
        hasDetails={!!props.output && !pending()}
        icon="console"
        trigger={{
          title: pending() ? "Skill" : `Skill: /${name()}`,
          subtitle: pending() ? undefined : i18n.t("ui.tool.loaded"),
        }}
      >
        <Show when={props.output && !pending()}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown
                text={String(output())}
                eager={props.markdownEager}
                viewport={props.markdownViewport}
                stage={props.markdownStage}
                onStage={props.onMarkdownStage}
              />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

registerBuiltinTool({
  name: "bash",
  render(props) {
    const i18n = useI18n()
    return <ShellTool {...props} title={i18n.t("ui.tool.shell")} />
  },
})

registerBuiltinTool({
  name: "exec",
  render(props) {
    return <ShellTool {...props} title="Exec" />
  },
})

registerBuiltinTool({
  name: "hook",
  render(props) {
    const i18n = useI18n()
    const hook = createMemo(() => hookName(props.input ?? {}, props.metadata ?? {}))
    const type = createMemo(() => hookType(props.input ?? {}, props.metadata ?? {}))
    return (
      <BasicTool
        {...props}
        hasDetails={!!props.output}
        icon="console"
        trigger={{
          title: hook() ?? i18n.t("ui.tool.shell"),
          titleClass: hook() ? "hook-name" : "tool-exec",
          subtitle: hook() ? type() : (props.input.description ?? props.metadata.description),
          subtitleClass: hook() ? "hook-type" : undefined,
        }}
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown
                text={String(output())}
                eager={props.markdownEager}
                viewport={props.markdownViewport}
                stage={props.markdownStage}
                onStage={props.onMarkdownStage}
              />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

registerBuiltinTool({
  name: "edit",
  render(props) {
    const i18n = useI18n()
    const fileComponent = useFileComponent()
    const diagnostics = createMemo(() => getDiagnostics(props.metadata.diagnostics, props.input.filePath))
    const path = createMemo(() => props.metadata?.filediff?.file || props.input.filePath || "")
    const filename = () => getFilename(props.input.filePath ?? "")
    const pending = () => props.status === "pending" || props.status === "running"
    return (
      <div data-component="edit-tool">
        <BasicTool
          {...props}
          hasDetails={!!path() || diagnostics().length > 0}
          icon="code-lines"
          defer
          trigger={
            <div data-component="edit-trigger">
              <div data-slot="message-part-title-area">
                <div data-slot="message-part-title">
                  <span data-slot="message-part-title-text">
                    <Show when={pending()} fallback={i18n.t("ui.messagePart.title.edit")}>
                      <TextShimmer text={i18n.t("ui.messagePart.title.edit")} />
                    </Show>
                  </span>
                  <Show when={!pending()}>
                    <span data-slot="message-part-title-filename">{filename()}</span>
                  </Show>
                </div>
                <Show when={!pending() && props.input.filePath?.includes("/")}>
                  <div data-slot="message-part-path">
                    <span data-slot="message-part-directory">{getDirectory(props.input.filePath!)}</span>
                  </div>
                </Show>
              </div>
              <div data-slot="message-part-actions">
                <Show when={!pending() && props.metadata.filediff}>
                  <DiffChanges changes={props.metadata.filediff} />
                </Show>
              </div>
            </div>
          }
        >
          <Show when={path()}>
            <ToolFileAccordion
              path={path()}
              actions={
                <Show when={!pending() && props.metadata.filediff}>{(diff) => <DiffChanges changes={diff()} />}</Show>
              }
            >
              <div data-component="edit-content">
                <Dynamic
                  component={fileComponent}
                  mode="diff"
                  before={{
                    name: props.metadata?.filediff?.file || props.input.filePath,
                    contents: props.metadata?.filediff?.before || props.input.oldString,
                  }}
                  after={{
                    name: props.metadata?.filediff?.file || props.input.filePath,
                    contents: props.metadata?.filediff?.after || props.input.newString,
                  }}
                />
              </div>
            </ToolFileAccordion>
          </Show>
          <DiagnosticsDisplay diagnostics={diagnostics()} />
        </BasicTool>
      </div>
    )
  },
})

registerBuiltinTool({
  name: "write",
  render(props) {
    const i18n = useI18n()
    const fileComponent = useFileComponent()
    const diagnostics = createMemo(() => getDiagnostics(props.metadata.diagnostics, props.input.filePath))
    const path = createMemo(() => props.input.filePath || "")
    const filename = () => getFilename(props.input.filePath ?? "")
    const pending = () => props.status === "pending" || props.status === "running"
    return (
      <div data-component="write-tool">
        <BasicTool
          {...props}
          hasDetails={(!!props.input.content && !!path()) || diagnostics().length > 0}
          icon="code-lines"
          defer
          trigger={
            <div data-component="write-trigger">
              <div data-slot="message-part-title-area">
                <div data-slot="message-part-title">
                  <span data-slot="message-part-title-text">
                    <Show when={pending()} fallback={i18n.t("ui.messagePart.title.write")}>
                      <TextShimmer text={i18n.t("ui.messagePart.title.write")} />
                    </Show>
                  </span>
                  <Show when={!pending()}>
                    <span data-slot="message-part-title-filename">{filename()}</span>
                  </Show>
                </div>
                <Show when={!pending() && props.input.filePath?.includes("/")}>
                  <div data-slot="message-part-path">
                    <span data-slot="message-part-directory">{getDirectory(props.input.filePath!)}</span>
                  </div>
                </Show>
              </div>
              <div data-slot="message-part-actions">{/* <DiffChanges diff={diff} /> */}</div>
            </div>
          }
        >
          <Show when={props.input.content && path()}>
            <ToolFileAccordion path={path()}>
              <div data-component="write-content">
                <Dynamic
                  component={fileComponent}
                  mode="text"
                  file={{
                    name: props.input.filePath,
                    contents: props.input.content,
                    cacheKey: checksum(props.input.content),
                  }}
                  overflow="scroll"
                />
              </div>
            </ToolFileAccordion>
          </Show>
          <DiagnosticsDisplay diagnostics={diagnostics()} />
        </BasicTool>
      </div>
    )
  },
})

registerBuiltinTool({
  name: "apply_patch",
  render(props) {
    const i18n = useI18n()
    const fileComponent = useFileComponent()
    const files = createMemo(() => patchFiles(props.metadata.files))
    const pending = createMemo(() => props.status === "pending" || props.status === "running")
    const single = createMemo(() => {
      const list = files()
      if (list.length !== 1) return
      return list[0]
    })
    const [expanded, setExpanded] = createSignal<string[]>([])

    const subtitle = createMemo(() => {
      const count = files().length
      if (count === 0) return ""
      return `${count} ${i18n.t(count > 1 ? "ui.common.file.other" : "ui.common.file.one")}`
    })

    return (
      <Show
        when={single()}
        fallback={
          <div data-component="apply-patch-tool">
            <BasicTool
              {...props}
              hasDetails={files().length > 0}
              icon="pencil-line"
              defer
              trigger={{
                title: i18n.t("ui.tool.patch"),
                titleClass: "tool-edit",
                subtitle: subtitle(),
              }}
            >
              <Show when={files().length > 0}>
                <Accordion
                  multiple
                  data-scope="apply-patch"
                  style={{ "--sticky-accordion-offset": "40px" }}
                  value={expanded()}
                  onChange={(value) => setExpanded(Array.isArray(value) ? value : value ? [value] : [])}
                >
                  <For each={files()}>
                    {(file) => {
                      const active = createMemo(() => expanded().includes(file.filePath))
                      const [visible, setVisible] = createSignal(false)

                      createEffect(() => {
                        if (!active()) {
                          setVisible(false)
                          return
                        }

                        requestAnimationFrame(() => {
                          if (!active()) return
                          setVisible(true)
                        })
                      })

                      return (
                        <Accordion.Item value={file.filePath} data-type={file.type}>
                          <StickyAccordionHeader>
                            <Accordion.Trigger>
                              <div data-slot="apply-patch-trigger-content">
                                <div data-slot="apply-patch-file-info">
                                  <FileIcon node={{ path: file.relativePath, type: "file" }} />
                                  <div data-slot="apply-patch-file-name-container">
                                    <Show when={file.relativePath.includes("/")}>
                                      <span data-slot="apply-patch-directory">{`\u202A${getDirectory(file.relativePath)}\u202C`}</span>
                                    </Show>
                                    <span data-slot="apply-patch-filename">{getFilename(file.relativePath)}</span>
                                  </div>
                                </div>
                                <div data-slot="apply-patch-trigger-actions">
                                  <Switch>
                                    <Match when={file.type === "add"}>
                                      <span data-slot="apply-patch-change" data-type="added">
                                        {i18n.t("ui.patch.action.created")}
                                      </span>
                                    </Match>
                                    <Match when={file.type === "delete"}>
                                      <span data-slot="apply-patch-change" data-type="removed">
                                        {i18n.t("ui.patch.action.deleted")}
                                      </span>
                                    </Match>
                                    <Match when={file.type === "move"}>
                                      <span data-slot="apply-patch-change" data-type="modified">
                                        {i18n.t("ui.patch.action.moved")}
                                      </span>
                                    </Match>
                                    <Match when={true}>
                                      <DiffChanges changes={{ additions: file.additions, deletions: file.deletions }} />
                                    </Match>
                                  </Switch>
                                  <Icon name="chevron-grabber-vertical" size="small" />
                                </div>
                              </div>
                            </Accordion.Trigger>
                          </StickyAccordionHeader>
                          <Accordion.Content>
                            <Show when={visible()}>
                              <div data-component="apply-patch-file-diff">
                                <Dynamic
                                  component={fileComponent}
                                  mode="diff"
                                  before={{ name: file.filePath, contents: diffText(file.view, "deletions") }}
                                  after={{
                                    name: file.movePath ?? file.filePath,
                                    contents: diffText(file.view, "additions"),
                                  }}
                                />
                              </div>
                            </Show>
                          </Accordion.Content>
                        </Accordion.Item>
                      )
                    }}
                  </For>
                </Accordion>
              </Show>
            </BasicTool>
          </div>
        }
      >
        {(file) => (
          <div data-component="apply-patch-tool">
            <BasicTool
              {...props}
              hasDetails
              icon="pencil-line"
              defer
              trigger={
                <div data-component="edit-trigger">
                  <div data-slot="message-part-title-area">
                    <div data-slot="message-part-title">
                      <span data-slot="message-part-title-text">
                        <Show when={pending()} fallback={i18n.t("ui.tool.patch")}>
                          <TextShimmer text={i18n.t("ui.tool.patch")} />
                        </Show>
                      </span>
                      <Show when={!pending()}>
                        <span data-slot="message-part-title-filename">{getFilename(file().relativePath)}</span>
                      </Show>
                    </div>
                    <Show when={!pending() && file().relativePath.includes("/")}>
                      <div data-slot="message-part-path">
                        <span data-slot="message-part-directory">{getDirectory(file().relativePath)}</span>
                      </div>
                    </Show>
                  </div>
                  <div data-slot="message-part-actions">
                    <Show when={!pending()}>
                      <DiffChanges changes={{ additions: file().additions, deletions: file().deletions }} />
                    </Show>
                  </div>
                </div>
              }
            >
              <ToolFileAccordion
                path={file().relativePath}
                actions={
                  <Switch>
                    <Match when={file().type === "add"}>
                      <span data-slot="apply-patch-change" data-type="added">
                        {i18n.t("ui.patch.action.created")}
                      </span>
                    </Match>
                    <Match when={file().type === "delete"}>
                      <span data-slot="apply-patch-change" data-type="removed">
                        {i18n.t("ui.patch.action.deleted")}
                      </span>
                    </Match>
                    <Match when={file().type === "move"}>
                      <span data-slot="apply-patch-change" data-type="modified">
                        {i18n.t("ui.patch.action.moved")}
                      </span>
                    </Match>
                    <Match when={true}>
                      <DiffChanges changes={{ additions: file().additions, deletions: file().deletions }} />
                    </Match>
                  </Switch>
                }
              >
                <div data-component="apply-patch-file-diff">
                  <Dynamic
                    component={fileComponent}
                    mode="diff"
                    before={{ name: file().filePath, contents: diffText(file().view, "deletions") }}
                    after={{
                      name: file().movePath ?? file().filePath,
                      contents: diffText(file().view, "additions"),
                    }}
                  />
                </div>
              </ToolFileAccordion>
            </BasicTool>
          </div>
        )}
      </Show>
    )
  },
})

registerBuiltinTool({
  name: "todowrite",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const todos = createMemo(() => {
      const meta = props.metadata?.todos
      if (Array.isArray(meta)) return meta

      const input = props.input.todos
      if (Array.isArray(input)) return input

      return []
    })
    const previous = createMemo(() => {
      const part = props.part
      if (!part) return undefined
      return previousTodoList(data.store.message[part.sessionID] ?? [], data.store.part, part)
    })
    const snapshot = createMemo(() => {
      const before = previous()
      const current = todos()
      const rows = todoSnapshot(before, current)
      console.debug(
        `[todowrite] snapshot part=${props.part?.id ?? "none"} previous=${before?.length ?? "none"} current=${current.length} visible=${rows.length} changed=${rows.filter((row) => row.change).length} gaps=${rows.reduce((count, row) => count + Number(!!row.gapBefore) + Number(!!row.gapAfter), 0)}`,
      )
      return rows
    })

    const subtitle = createMemo(() => {
      const list = todos()
      if (list.length === 0) return ""
      return `${list.filter((t: Todo) => t.status === "completed").length}/${list.length}`
    })

    return (
      <BasicTool
        {...props}
        hasDetails={todos().length > 0}
        defaultOpen
        icon="checklist"
        trigger={{
          title: i18n.t("ui.tool.todos"),
          titleClass: "tool-interact",
          subtitle: subtitle(),
        }}
      >
        <Show when={snapshot().length}>
          <div data-component="todos">
            <For each={snapshot()}>
              {(row) => (
                <>
                  <Show when={row.gapBefore}>
                    <span data-slot="message-part-todo-gap">{"\u22ee"}</span>
                  </Show>
                  <div data-slot="message-part-todo-row" data-change={row.change}>
                    <Checkbox readOnly checked={row.todo.status === "completed"}>
                      <span
                        data-slot="message-part-todo-content"
                        data-completed={row.todo.status === "completed" ? "completed" : undefined}
                      >
                        {row.todo.content}
                      </span>
                    </Checkbox>
                  </div>
                  <Show when={row.gapAfter}>
                    <span data-slot="message-part-todo-gap">{"\u22ee"}</span>
                  </Show>
                </>
              )}
            </For>
          </div>
        </Show>
      </BasicTool>
    )
  },
})

registerBuiltinTool({
  name: "present_task",
  render(props) {
    // Old messages and deleted tasks can carry a payload the card cannot read;
    // those fall back to the plain tool row rather than rendering an empty card.
    const task = createMemo(() => readPresentedTask(props.metadata))
    return (
      <Show
        when={task()}
        fallback={
          <GenericTool
            tool={props.tool}
            part={props.part}
            input={props.input}
            output={props.output}
            status={props.status}
            hideDetails={props.hideDetails}
          />
        }
      >
        <PresentedTaskCard
          sessionID={props.part?.sessionID ?? ""}
          status={props.status}
          input={props.input}
          metadata={props.metadata}
        />
      </Show>
    )
  },
})

registerBuiltinTool({
  name: "question",
  render(props) {
    const i18n = useI18n()
    const dialog = useDialog()
    const questions = createMemo(() => (props.input.questions ?? []) as QuestionPrompt[])
    const metadataAnswers = createMemo(() => (props.metadata.answers ?? []) as QuestionAnswer[])
    const handoffAnswers = createMemo(() => props.questionHandoff?.answers ?? [])
    const optimistic = createMemo(() => metadataAnswers().length === 0 && handoffAnswers().length > 0)
    const timedOut = createMemo(() => !!props.part && isTimedOutQuestion(props.part))
    const answers = createMemo(() => (timedOut() ? [] : metadataAnswers().length > 0 ? metadataAnswers() : handoffAnswers()))
    const completed = createMemo(() => answers().length > 0)
    const dismissed = createMemo(() => !!props.part && isDismissedQuestion(props.part))

    const subtitle = createMemo(() => {
      const count = questions().length
      if (count === 0) return ""
      if (timedOut()) return i18n.t("ui.messagePart.questions.timedOut")
      if (dismissed()) return i18n.t("ui.messagePart.questions.dismissed")
      if (completed()) return i18n.t("ui.question.subtitle.answered", { count })
      return `${count} ${i18n.t(count > 1 ? "ui.common.question.other" : "ui.common.question.one")}`
    })

    return (
      <BasicTool
        {...props}
        hasDetails={completed() || dismissed()}
        defaultOpen={dismissed() ? false : props.defaultOpen}
        showPendingDetails={optimistic()}
        showPendingMeta={optimistic()}
        icon="bubble-5"
        trigger={{
          title: i18n.t("ui.tool.questions"),
          titleClass: "tool-interact",
          subtitle: subtitle(),
        }}
      >
        <Show when={completed() || dismissed()}>
          <div data-component="question-answers">
            <For each={questions()}>
              {(q, i) => {
                const answer = () => answers()[i()] ?? []
                const textParts = () => answer().filter((part) => typeof part === "string")
                const selected = (label: string) => textParts().includes(label)
                const imageParts = () =>
                  answer().filter(
                    (part): part is { type: "image"; url: string; mime: string; filename?: string } =>
                      typeof part !== "string" && part.type === "image",
                  )
                const [answerCopied, setAnswerCopied] = createSignal(false)
                let answerCopiedTimeout: ReturnType<typeof setTimeout> | undefined
                const answerText = () => textParts().join(", ")
                const copyAnswer = async (event: MouseEvent) => {
                  event.stopPropagation()
                  const value = answerText()
                  if (!value) return
                  await navigator.clipboard.writeText(value)
                  setAnswerCopied(true)
                  if (answerCopiedTimeout) clearTimeout(answerCopiedTimeout)
                  answerCopiedTimeout = setTimeout(() => setAnswerCopied(false), 2000)
                }
                onCleanup(() => {
                  if (answerCopiedTimeout) clearTimeout(answerCopiedTimeout)
                })

                return (
                  <div data-slot="question-answer-item">
                    <div data-slot="question-text">{q.question}</div>
                    <Show when={q.options?.length}>
                      <div data-slot="question-options-summary">
                        <For each={q.options}>
                          {(option) => {
                            const [copied, setCopied] = createSignal(false)
                            let copiedTimeout: ReturnType<typeof setTimeout> | undefined
                            const copyText = () =>
                              option.description ? `${option.label}\n${option.description}` : option.label
                            const copyOption = async (event: MouseEvent) => {
                              event.stopPropagation()
                              const value = copyText()
                              if (!value) return
                              await navigator.clipboard.writeText(value)
                              setCopied(true)
                              if (copiedTimeout) clearTimeout(copiedTimeout)
                              copiedTimeout = setTimeout(() => setCopied(false), 2000)
                            }
                            onCleanup(() => {
                              if (copiedTimeout) clearTimeout(copiedTimeout)
                            })

                            return (
                              <div data-slot="question-option-summary" data-selected={selected(option.label)}>
                                <div data-slot="question-option-summary-main">
                                  <span data-slot="question-option-summary-title">
                                    <span data-slot="question-option-summary-label">{option.label}</span>
                                    <Show when={selected(option.label)}>
                                      <Icon name="check" size="small" />
                                    </Show>
                                  </span>
                                  <span data-slot="question-option-summary-actions">
                                    <Tooltip
                                      value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                                      placement="top"
                                      gutter={4}
                                      lazyMount
                                    >
                                      <IconButton
                                        icon={copied() ? "check" : "copy"}
                                        size="small"
                                        variant="secondary"
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={copyOption}
                                        aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                                      />
                                    </Tooltip>
                                  </span>
                                </div>
                                <Show when={option.description}>
                                  <div data-slot="question-option-summary-description">{option.description}</div>
                                </Show>
                              </div>
                            )
                          }}
                        </For>
                      </div>
                    </Show>
                    <div data-slot="answer-content">
                      <Show when={textParts().length > 0}>
                        <div data-slot="answer-summary">
                          <div data-slot="answer-summary-main">
                            <span data-slot="answer-marker">❱</span>
                            <span data-slot="answer-text">{answerText()}</span>
                          </div>
                          <span data-slot="answer-summary-actions">
                            <Tooltip
                              value={answerCopied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                              placement="top"
                              gutter={4}
                              lazyMount
                            >
                              <IconButton
                                icon={answerCopied() ? "check" : "copy"}
                                size="small"
                                variant="secondary"
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={copyAnswer}
                                aria-label={answerCopied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                              />
                            </Tooltip>
                          </span>
                        </div>
                      </Show>
                      <Show when={imageParts().length > 0}>
                        <div data-slot="answer-images">
                          <For each={imageParts()}>
                            {(image) => (
                              <button
                                type="button"
                                data-slot="answer-image-button"
                                onClick={() =>
                                  dialog.show(() => (
                                    <AttachmentImagePreview
                                      src={image.url}
                                      filename={image.filename ?? i18n.t("ui.message.attachment.alt")}
                                    />
                                  ))
                                }
                              >
                                <img
                                  src={image.url}
                                  alt={image.filename ?? i18n.t("ui.message.attachment.alt")}
                                  data-slot="answer-image-thumbnail"
                                />
                                <Show when={image.filename}>
                                  <span data-slot="answer-image-filename">{image.filename}</span>
                                </Show>
                              </button>
                            )}
                          </For>
                        </div>
                      </Show>
                      <Show when={answer().length === 0}>
                        <div data-slot="answer-text">{i18n.t("ui.question.answer.none")}</div>
                      </Show>
                    </div>
                  </div>
                )
              }}
            </For>
          </div>
        </Show>
      </BasicTool>
    )
  },
})

registerBuiltinTool({
  name: "skill",
  render(props) {
    const i18n = useI18n()
    const title = createMemo(() => props.input.name || i18n.t("ui.tool.skill"))
    const running = createMemo(() => props.status === "pending" || props.status === "running")

    const titleContent = () => <TextShimmer text={title()} active={running()} />

    const trigger = () => (
      <div data-slot="basic-tool-tool-info-structured">
        <div data-slot="basic-tool-tool-info-main">
          <span data-slot="basic-tool-tool-title" class="capitalize agent-title">
            {titleContent()}
          </span>
        </div>
      </div>
    )

    return <BasicTool icon="models" status={props.status} trigger={trigger()} hideDetails part={props.part} />
  },
})

registerBuiltinTool({
  name: "gpt_pro_consult",
  render(props) {
    return <GptProTool {...props} />
  },
})

for (const kind of [
  "command",
  "tool",
  "plan",
  "tool_use",
  "tool_result",
  "mcp",
  "web_search",
  "file_change",
  "todo",
  "status",
  "error",
]) {
  registerBuiltinTool({
    name: `external_${kind}`,
    render(props) {
      const i18n = useI18n()
      const icon = externalKindIcon(`external_${kind}`)
      const title = createMemo(() => text(props.metadata.title) ?? kind)
      const output = () => props.output || (typeof props.metadata.output === "string" ? props.metadata.output : "")
      return (
        <Show
          when={kind === "command" && !!text(props.metadata.title)}
          fallback={
            <BasicTool
              icon={icon}
              status={props.status}
              defaultOpen={props.defaultOpen}
              showPendingMeta
              showPendingDetails
              part={props.part}
              trigger={{ title: title() }}
              hasDetails={!!output()}
            >
              <Show when={output()}>
                <div data-component="tool-output" data-scrollable>
                  <pre>{output()}</pre>
                </div>
              </Show>
            </BasicTool>
          }
        >
          <ShellTool {...props} title={i18n.t("ui.tool.shell")} input={{ ...props.input, command: title() }} />
        </Show>
      )
    },
  })
}

for (const advisor of externalConsultAdvisors) {
  registerBuiltinTool({
    name: `${advisor}_consult`,
    render(props) {
      const data = useData()
      const i18n = useI18n()
      const actionLabels =
        advisor === "kiro" ||
        advisor === "devin" ||
        advisor === "antigravity" ||
        advisor === "vibe" ||
        advisor === "codebuddy" ||
        advisor === "copilot"
          ? "codex"
          : advisor
      const [requesting, setRequesting] = createSignal(false)
      const [expanded, setExpanded] = createSignal(false)
      const running = () => props.status === "pending" || props.status === "running"
      const childID = () => text(props.metadata.externalSessionID)
      const starting = () => running() && !childID()
      const permission = createMemo(() => {
        const part = props.part
        if (!starting() || !part) return undefined
        return externalConsultPermission(
          part,
          data.getPermissionRequests?.(part.sessionID),
          data.store.part[part.messageID],
        )
      })
      const statusID = createUniqueId()
      const viewLabel = () => i18n.t(starting() ? "ui.tool.advisor.starting.view" : `ui.tool.${actionLabels}.view`)
      const prompt = () => (typeof props.input.prompt === "string" ? props.input.prompt : "")
      const report = (error: unknown) =>
        showToast({
          variant: "error",
          title: i18n.t("ui.tool.advisor.intervention.failed"),
          description: error instanceof Error ? error.message : String(error),
        })
      const open = async (event: MouseEvent) => {
        event.stopPropagation()
        event.preventDefault()
        if (requesting()) return
        if (starting()) {
          console.debug(
            `[external-consult] startup status part=${props.part?.id} expanded=${!expanded()} request=${permission()?.id ?? "none"}`,
          )
          setExpanded(!expanded())
          return
        }
        const id = childID()
        if (id && data.navigateToSession) {
          data.navigateToSession(id)
          return
        }
        if (!props.part || !data.openExternalSession) return
        setRequesting(true)
        try {
          await data.openExternalSession(props.part)
        } catch (error) {
          report(error)
        } finally {
          setRequesting(false)
        }
      }
      const stop = (event: MouseEvent) => {
        event.stopPropagation()
        event.preventDefault()
        const id = childID()
        if (id) void Promise.resolve(data.abortSession?.(id)).catch(report)
      }
      const card = (
        <BasicTool
          icon="brain"
          status={props.status}
          hideDetails
          staticTrigger
          showPendingMeta
          part={props.part}
          trigger={
            <div data-slot="basic-tool-tool-info-structured">
              <div data-slot="basic-tool-tool-info-main">
                <span data-slot="basic-tool-tool-title">
                  <TextShimmer text={i18n.t(`ui.tool.${advisor}`)} active={running()} />
                </span>
                <span data-slot="basic-tool-tool-subtitle">
                  {starting()
                    ? i18n.t(permission() ? "ui.tool.advisor.waiting" : "ui.tool.advisor.starting")
                    : running()
                      ? i18n.t(`ui.tool.${actionLabels}.running`)
                      : prompt()
                          .split("\n")
                          .find((line) => line.trim())
                          ?.slice(0, 100)}
                </span>
              </div>
              <span data-slot="basic-tool-tool-action" data-component="tool-action">
                <Tooltip value={viewLabel()} placement="top" gutter={4}>
                  <IconButton
                    icon="eye"
                    size="large"
                    variant="ghost"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={open}
                    disabled={requesting()}
                    data-action="external-consult-view"
                    aria-label={viewLabel()}
                    aria-expanded={starting() ? expanded() : undefined}
                    aria-controls={starting() && expanded() ? statusID : undefined}
                  />
                </Tooltip>
                <Show when={running() && childID() && data.abortSession}>
                  <Tooltip value={i18n.t(`ui.tool.${actionLabels}.stop`)} placement="top" gutter={4} lazyMount>
                    <IconButton
                      icon="stop"
                      size="large"
                      variant="ghost"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={stop}
                      aria-label={i18n.t(`ui.tool.${actionLabels}.stop`)}
                    />
                  </Tooltip>
                </Show>
              </span>
            </div>
          }
        />
      )
      return (
        <>
          {card}
          <Show when={starting() && expanded()}>
            <ExternalConsultStatusPanel
              id={statusID}
              request={permission()}
              focusPermissionRequest={data.focusPermissionRequest}
            />
          </Show>
        </>
      )
    },
  })
}
