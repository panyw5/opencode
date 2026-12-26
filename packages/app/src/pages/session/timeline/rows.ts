import { parseCommentNote, readCommentMetadata } from "@/utils/comment-note"
import { readSessionReference } from "@opencode-ai/ui/session-reference"
import { AssistantMessage, Part, SessionStatus, SnapshotFileDiff, UserMessage } from "@opencode-ai/sdk/v2"
import { isInjectionTextPart } from "@opencode-ai/ui/injected-prompt-model"
import { attached } from "@opencode-ai/ui/message-file"
import { groupParts, PartGroup, renderable } from "@opencode-ai/ui/message-part"
import { isDismissedQuestion } from "@opencode-ai/ui/message-question"
import { Data } from "effect"

export type SummaryDiff = SnapshotFileDiff & { file: string }
/**
 * Progress shown under a user message until its reply starts. Client phases
 * (worktree, creating, sending) come first; once the server's busy status
 * names this message it owns the phase (starting the agent, then waiting).
 */
export type UserTurnStatus = "creating-worktree" | "creating" | "sending" | "starting" | "waiting"
export type UserTurnProgress = {
  /** Client phase of a first message whose session is still being created or sent. */
  pending?: "creating-worktree" | "creating" | "sending"
  /** `execution.activeUserMessageID` of the session's busy status. */
  activeUserMessageID?: string
  /** The busy status reports an external agent process starting. */
  starting?: boolean
}

export type TimelineRowMap = {
  TurnGap: { userMessageID: string }
  CommentStrip: {
    userMessageID: string
  }
  UserMessage: {
    userMessageID: string
    anchor: boolean
    status?: UserTurnStatus
  }
  TurnDivider: {
    userMessageID: string
    label: "compaction" | "interrupted"
  }
  AssistantPart: {
    userMessageID: string
    group: PartGroup
    previousAssistantPart: boolean
    topSpacing?: boolean
  }
  ToolGroup: {
    userMessageID: string
    groups: PartGroup[]
    continuing?: boolean
    end?: number
    previousAssistantPart: boolean
    topSpacing?: boolean
  }
  Thinking: { userMessageID: string; phase: "sending" | "thinking"; reasoningHeading?: string }
  Retry: { userMessageID: string }
  DiffSummary: { userMessageID: string; diffs: SummaryDiff[] }
  Error: { userMessageID: string; text: string }
}

export namespace TimelineRow {
  export class TurnGap extends Data.TaggedClass("TurnGap")<{
    userMessageID: string
  }> {}
  export class CommentStrip extends Data.TaggedClass("CommentStrip")<{
    userMessageID: string
  }> {}
  export class UserMessage extends Data.TaggedClass("UserMessage")<{
    userMessageID: string
    anchor: boolean
    status?: UserTurnStatus
  }> {}
  export class TurnDivider extends Data.TaggedClass("TurnDivider")<{
    userMessageID: string
    label: "compaction" | "interrupted"
  }> {}
  export class AssistantPart extends Data.TaggedClass("AssistantPart")<{
    userMessageID: string
    group: PartGroup
    previousAssistantPart: boolean
    topSpacing?: boolean
  }> {}
  export class ToolGroup extends Data.TaggedClass("ToolGroup")<{
    userMessageID: string
    groups: PartGroup[]
    continuing?: boolean
    end?: number
    previousAssistantPart: boolean
    topSpacing?: boolean
  }> {}
  export class Thinking extends Data.TaggedClass("Thinking")<{
    userMessageID: string
    phase: "sending" | "thinking"
    reasoningHeading?: string
  }> {}
  export class DiffSummary extends Data.TaggedClass("DiffSummary")<{
    userMessageID: string
    diffs: SummaryDiff[]
  }> {}
  export class Error extends Data.TaggedClass("Error")<{
    userMessageID: string
    text: string
  }> {}
  export class Retry extends Data.TaggedClass("Retry")<{
    userMessageID: string
  }> {}

  export type TimelineRow =
    | TurnGap
    | CommentStrip
    | UserMessage
    | TurnDivider
    | AssistantPart
    | ToolGroup
    | Thinking
    | DiffSummary
    | Error
    | Retry

  export const key = (row: TimelineRow) => {
    switch (row._tag) {
      case "TurnGap":
        return `turn-gap:${row.userMessageID}`
      case "CommentStrip":
        return `comment-strip:${row.userMessageID}`
      case "UserMessage":
        return `user-message:${row.userMessageID}`
      case "TurnDivider":
        return `turn-divider:${row.userMessageID}:${row.label}`
      case "AssistantPart":
        return `assistant-part:${row.userMessageID}:${row.group.key}`
      case "ToolGroup":
        return `tool-group:${row.userMessageID}:${row.groups[0]?.key ?? "empty"}`
      case "Thinking":
        return `thinking:${row.userMessageID}`
      case "DiffSummary":
        return `diff-summary:${row.userMessageID}`
      case "Error":
        return `error:${row.userMessageID}`
      case "Retry":
        return `retry:${row.userMessageID}`
    }
  }

  export function equals(a: TimelineRow, b: TimelineRow) {
    if (a === b) return true
    if (a.userMessageID !== b.userMessageID) return false
    switch (a._tag) {
      case "TurnGap":
        return b._tag === "TurnGap"
      case "CommentStrip":
        return b._tag === "CommentStrip"
      case "Retry":
        return b._tag === "Retry"
      case "UserMessage":
        return b._tag === "UserMessage" && a.anchor === b.anchor && a.status === b.status
      case "TurnDivider":
        return b._tag === "TurnDivider" && a.label === b.label
      case "Thinking":
        return b._tag === "Thinking" && a.phase === b.phase && a.reasoningHeading === b.reasoningHeading
      case "Error":
        return b._tag === "Error" && a.text === b.text
      case "AssistantPart":
        return (
          b._tag === "AssistantPart" &&
          a.previousAssistantPart === b.previousAssistantPart &&
          a.topSpacing === b.topSpacing &&
          sameGroup(a.group, b.group)
        )
      case "ToolGroup":
        return (
          b._tag === "ToolGroup" &&
          a.continuing === b.continuing &&
          a.end === b.end &&
          a.previousAssistantPart === b.previousAssistantPart &&
          a.topSpacing === b.topSpacing &&
          a.groups.length === b.groups.length &&
          a.groups.every((group, index) => sameGroup(group, b.groups[index]))
        )
      case "DiffSummary":
        return (
          b._tag === "DiffSummary" &&
          a.diffs.length === b.diffs.length &&
          a.diffs.every((diff, index) => diff === b.diffs[index])
        )
    }
    const exhaustive: never = a
    return exhaustive
  }
}

function sameGroup(a: PartGroup, b: PartGroup) {
  if (a === b) return true
  if (a.key !== b.key) return false
  if (a.type === "part")
    return b.type === "part" && a.ref.messageID === b.ref.messageID && a.ref.partID === b.ref.partID
  return (
    b.type === "context" &&
    a.refs.length === b.refs.length &&
    a.refs.every((ref, index) => {
      const other = b.refs[index]
      return ref.messageID === other.messageID && ref.partID === other.partID
    })
  )
}

type GptProToolPart = Extract<Part, { type: "tool" }>

function gptProAction(part: GptProToolPart) {
  const action = part.state.input.action
  return typeof action === "string" && action ? action : "consult"
}

function gptProConsultationID(part: GptProToolPart) {
  const metadata = part.state.status === "pending" ? undefined : part.state.metadata
  const fromMetadata = metadata?.consultation_id
  if (typeof fromMetadata === "string" && fromMetadata) return fromMetadata
  const fromInput = part.state.input.consultation_id
  return typeof fromInput === "string" && fromInput ? fromInput : undefined
}

// Every gpt_pro_consult card binds to its consultation job by id, so an
// action=status poll for a job that already has a card renders the identical
// live card again. Within a turn, drop a status part once the consultation has
// a card-rendering part (consult/read/intervene/...) or an earlier visible
// status poll. Errored status calls stay: their diagnostics are not mirrored
// on the job card.
function mergeGptProStatusPolls<T extends { part: Part }>(refs: T[]) {
  const carded = new Set<string>()
  for (const ref of refs) {
    const part = ref.part
    if (part.type !== "tool" || part.tool !== "gpt_pro_consult" || gptProAction(part) === "status") continue
    const id = gptProConsultationID(part)
    if (id) carded.add(id)
  }
  const shown = new Set<string>()
  return refs.filter((ref) => {
    const part = ref.part
    if (part.type !== "tool" || part.tool !== "gpt_pro_consult" || gptProAction(part) !== "status") return true
    if (part.state.status === "error") return true
    const id = gptProConsultationID(part)
    if (!id) return true
    if (carded.has(id) || shown.has(id)) return false
    shown.add(id)
    return true
  })
}

export namespace Timeline {
  export function expandToolRows(rows: TimelineRow.TimelineRow[], expanded: (key: string) => boolean) {
    return rows.flatMap((row): TimelineRow.TimelineRow[] => {
      if (row._tag !== "ToolGroup" || !expanded(TimelineRow.key(row))) return [row]
      // Details use the same measured, budgeted virtual rows as other parts.
      // Flatten context groups too, so one large group cannot bypass virtualization.
      return [
        row,
        ...row.groups.flatMap((group) => {
          const refs = group.type === "part" ? [group.ref] : group.refs
          return refs.map(
            (ref) =>
              new TimelineRow.AssistantPart({
                userMessageID: row.userMessageID,
                group: { type: "part", key: `part:${ref.messageID}:${ref.partID}`, ref },
                previousAssistantPart: true,
                topSpacing: true,
              }),
          )
        }),
      ]
    })
  }

  export function constructMessageRows(
    userMessage: UserMessage,
    getMessageParts: (messageID: string) => Part[],
    assistantMessages: AssistantMessage[],
    index: number,
    showReasoning: boolean,
    showCustomHookParts: boolean,
    status: SessionStatus["type"],
    isActive: boolean,
    progress?: UserTurnProgress,
  ) {
    const rows: TimelineRow.TimelineRow[] = []

    const previousUserMessage = index > 0
    const userParts = getMessageParts(userMessage.id)
    const comments = userParts.flatMap((p) => MessageComment.fromPart(p) ?? [])
    const compaction = userParts.some((p) => p.type === "compaction")

    // Mirror UserMessageDisplay's render surface: a user message only occupies a
    // timeline row when something would actually be drawn for it. Synthetic
    // context parts that are neither an injection panel nor a skill template
    // render nothing, and giving them a row produces blank timeline space.
    const firstUserText = userParts.find((p): p is Extract<Part, { type: "text" }> => p.type === "text" && !p.synthetic)
    const syntheticRenderable = (p: Part): boolean => {
      if (p.type !== "text" || !p.synthetic) return false
      const kind = p.metadata?.kind
      return !!readSessionReference(p.metadata) || isInjectionTextPart(p) || kind === "skill-template"
    }
    const userMessageRenderable =
      (firstUserText !== undefined && firstUserText.text.length > 0) ||
      userParts.some(syntheticRenderable) ||
      userParts.some((p) => p.type === "file" && attached(p)) ||
      userParts.some((p) => p.type === "tool" && renderable(p, true, showCustomHookParts))
    const interruptedMessageIndex = assistantMessages.findIndex((m) => m.error?.name === "MessageAbortedError")
    const interrupted = interruptedMessageIndex !== -1
    const error = assistantMessages.find((m) => m.error && m.error.name !== "MessageAbortedError")?.error

    const assistantPartRefs = mergeGptProStatusPolls(
      assistantMessages.flatMap((message, messageIndex) =>
        getMessageParts(message.id)
          .filter((part) => renderable(part, showReasoning, showCustomHookParts))
          .map((part) => ({ messageID: message.id, messageIndex, part })),
      ),
    )
    const assistantItems =
      interrupted && !compaction
        ? [
            ...groupParts(assistantPartRefs.filter((ref) => ref.messageIndex <= interruptedMessageIndex)).map(
              (group) => ({
                type: "part" as const,
                group,
              }),
            ),
            { type: "interrupted" as const },
            ...groupParts(assistantPartRefs.filter((ref) => ref.messageIndex > interruptedMessageIndex)).map(
              (group) => ({
                type: "part" as const,
                group,
              }),
            ),
          ]
        : groupParts(assistantPartRefs).map((group) => ({ type: "part" as const, group }))
    const assistantPartByRef = new Map(
      assistantPartRefs.map((ref) => [`${ref.messageID}\n${ref.part.id}`, ref.part] as const),
    )
    const reasoningParts = assistantMessages.flatMap((message) =>
      getMessageParts(message.id).filter((part) => part.type === "reasoning" && !!part.text?.trim()),
    )
    const hasReasoning = reasoningParts.length > 0
    const awaitingReply = !error && assistantPartRefs.length === 0 && !hasReasoning
    const serverActive =
      status === "busy" && (progress?.activeUserMessageID === userMessage.id || (isActive && assistantMessages.length > 0))
    const userStatus: UserTurnStatus | undefined = !awaitingReply
      ? undefined
      : serverActive
        ? progress?.starting
          ? "starting"
          : "waiting"
        : (progress?.pending ?? (isActive && status === "busy" ? "sending" : undefined))
    const sending = !!userStatus
    if (comments.length > 0)
      rows.push(
        new TimelineRow.CommentStrip({
          userMessageID: userMessage.id,
        }),
      )

    if (userMessageRenderable)
      rows.push(
        new TimelineRow.UserMessage({
          userMessageID: userMessage.id,
          anchor: comments.length === 0,
          status: userStatus,
        }),
      )

    if (compaction) {
      rows.push(
        new TimelineRow.TurnDivider({
          userMessageID: userMessage.id,
          label: "compaction",
        }),
      )
    }

    let assistantGroupIndex = 0
    let pendingToolGroups: PartGroup[] = []
    let pendingToolPrevious = false
    const groupIsTools = (group: PartGroup) => {
      const refs = group.type === "part" ? [group.ref] : group.refs
      return refs.every((ref) => {
        const part = assistantPartByRef.get(`${ref.messageID}\n${ref.partID}`)
        // Presented artifacts are timeline content, not collapsible tool activity.
        return (
          part?.type === "tool" &&
          !isDismissedQuestion(part) &&
          part.tool !== "present_file" &&
          part.tool !== "present_diagram" &&
          part.tool !== "present_task" &&
          part.tool !== "gpt_pro_consult"
        )
      })
    }
    const flushToolGroups = (continuing = false, end?: number) => {
      if (pendingToolGroups.length === 0) return
      rows.push(
        new TimelineRow.ToolGroup({
          userMessageID: userMessage.id,
          groups: pendingToolGroups,
          continuing,
          end,
          previousAssistantPart: pendingToolPrevious,
          topSpacing: true,
        }),
      )
      assistantGroupIndex += pendingToolGroups.length
      pendingToolGroups = []
    }
    assistantItems.forEach((item) => {
      if (item.type === "interrupted") {
        flushToolGroups(false, assistantMessages[interruptedMessageIndex]?.time.completed)
        rows.push(
          new TimelineRow.TurnDivider({
            userMessageID: userMessage.id,
            label: "interrupted",
          }),
        )
        return
      }

      if (groupIsTools(item.group)) {
        if (pendingToolGroups.length === 0) pendingToolPrevious = assistantGroupIndex > 0
        pendingToolGroups.push(item.group)
        return
      }

      const ref = item.group.type === "part" ? item.group.ref : item.group.refs[0]
      const firstPart = ref ? assistantPartByRef.get(`${ref.messageID}\n${ref.partID}`) : undefined
      const boundary =
        firstPart?.type === "text" || firstPart?.type === "reasoning"
          ? firstPart.time?.start
          : firstPart?.type === "tool" && firstPart.state.status !== "pending"
            ? firstPart.state.time.start
            : undefined
      flushToolGroups(false, boundary)

      const topSpacing = assistantGroupIndex > 0 || firstPart?.type === "tool"

      rows.push(
        new TimelineRow.AssistantPart({
          userMessageID: userMessage.id,
          group: item.group,
          previousAssistantPart: assistantGroupIndex > 0,
          topSpacing,
        }),
      )
      assistantGroupIndex += 1
    })
    const hasTrailingModelResponse = () => {
      const lastGroup = pendingToolGroups.at(-1)
      const lastRef = lastGroup ? (lastGroup.type === "part" ? lastGroup.ref : lastGroup.refs.at(-1)) : undefined
      if (!lastRef) return false
      const startIndex = assistantMessages.findIndex((message) => message.id === lastRef.messageID)
      if (startIndex < 0) return false
      for (let i = startIndex; i < assistantMessages.length; i += 1) {
        const message = assistantMessages[i]!
        const parts = getMessageParts(message.id)
        const offset = i === startIndex ? parts.findIndex((part) => part.id === lastRef.partID) + 1 : 0
        if (i === startIndex && offset <= 0) continue
        for (let j = offset; j < parts.length; j += 1) {
          const part = parts[j]!
          if (part.type === "text") return true
          if (part.type === "reasoning" && !!part.text?.trim()) return true
          if (part.type === "tool" && part.tool === "question" && part.state.status === "pending") return true
        }
      }
      return false
    }
    const lastAssistant = assistantMessages.at(-1)
    const lastAssistantFinished =
      lastAssistant !== undefined &&
      typeof lastAssistant.time.completed === "number" &&
      lastAssistant.finish !== undefined &&
      lastAssistant.finish !== "tool-calls"
    // Only the trailing group can receive another tool after the model's next
    // step. A completed tool does not mean this activity group has finished,
    // unless the model has already produced a subsequent response or finished.
    const continuing =
      isActive && status !== "idle" && !error && !lastAssistantFinished && !hasTrailingModelResponse()
    flushToolGroups(continuing, continuing ? undefined : lastAssistant?.time.completed)

    if (!sending && isActive && status === "busy" && !error && (showReasoning ? assistantPartRefs.length === 0 : true)) {
      // Before the first reasoning token arrives the request is still in flight —
      // surface "Sending" rather than "Thinking" so the label matches reality.
      const heading = reasoningParts
        .map((part) => (part.type === "reasoning" ? reasoningHeading(part.text) : undefined))
        .find((value): value is string => !!value)

      rows.push(
        new TimelineRow.Thinking({
          userMessageID: userMessage.id,
          // Phase is latched again in reuseTimelineRows so a blank reasoning part
          // cannot flip the label back to "Sending" after "Thinking" has shown.
          phase: hasReasoning ? "thinking" : "sending",
          reasoningHeading: heading,
        }),
      )
    }

    if (isActive && status === "retry") rows.push(new TimelineRow.Retry({ userMessageID: userMessage.id }))

    const diffs = (userMessage.summary?.diffs ?? [])
      .reduceRight<SummaryDiff[]>((result, diff) => {
        if (!isSummaryDiff(diff)) return result
        if (result.some((item) => item.file === diff.file)) return result
        result.push(diff)
        return result
      }, [])
      .reverse()
    if (diffs.length > 0 && (status === "idle" || !isActive)) {
      rows.push(
        new TimelineRow.DiffSummary({
          userMessageID: userMessage.id,
          diffs,
        }),
      )
    }

    if (error) {
      const data = error.data?.message
      rows.push(
        new TimelineRow.Error({
          userMessageID: userMessage.id,
          text: unwrapErrorMessage(
            typeof data === "string" ? data : data === undefined || data === null ? "" : String(data),
          ),
        }),
      )
    }

    // The turn gap is turn spacing, so it only exists when the turn rendered at
    // least one row. Empty turns (fully synthetic user message with no visible
    // assistant output) must not leave a blank gap row behind.
    if (previousUserMessage && rows.length > 0) {
      rows.unshift(new TimelineRow.TurnGap({ userMessageID: userMessage.id }))
    }

    return rows
  }

  function isSummaryDiff(value: SnapshotFileDiff): value is SummaryDiff {
    return typeof value.file === "string"
  }

  function reasoningHeading(text: string) {
    const markdown = text.replace(/\r\n?/g, "\n")
    const html = markdown.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i)
    if (html?.[1]) {
      const value = cleanHeading(html[1].replace(/<[^>]+>/g, " "))
      if (value) return value
    }

    const atx = markdown.match(/^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/m)
    if (atx?.[1]) {
      const value = cleanHeading(atx[1])
      if (value) return value
    }

    const setext = markdown.match(/^([^\n]+)\n(?:=+|-+)\s*$/m)
    if (setext?.[1]) {
      const value = cleanHeading(setext[1])
      if (value) return value
    }

    const strong = markdown.match(/^\s*(?:\*\*|__)(.+?)(?:\*\*|__)\s*$/m)
    if (strong?.[1]) {
      const value = cleanHeading(strong[1])
      if (value) return value
    }
  }

  function cleanHeading(value: string) {
    return value
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_~]+/g, "")
      .trim()
  }

  function unwrapErrorMessage(message: string) {
    const text = message.replace(/^Error:\s*/, "").trim()

    const parse = (value: string) => {
      try {
        return JSON.parse(value) as unknown
      } catch {
        return undefined
      }
    }

    const read = (value: string) => {
      const first = parse(value)
      if (typeof first !== "string") return first
      return parse(first.trim())
    }

    let json = read(text)

    if (json === undefined) {
      const start = text.indexOf("{")
      const end = text.lastIndexOf("}")
      if (start !== -1 && end > start) json = read(text.slice(start, end + 1))
    }

    if (!record(json)) return message

    const err = record(json.error) ? json.error : undefined
    if (err) {
      const type = typeof err.type === "string" ? err.type : undefined
      const msg = typeof err.message === "string" ? err.message : undefined
      if (type && msg) return `${type}: ${msg}`
      if (msg) return msg
      if (type) return type
      const code = typeof err.code === "string" ? err.code : undefined
      if (code) return code
    }

    const msg = typeof json.message === "string" ? json.message : undefined
    if (msg) return msg

    const reason = typeof json.error === "string" ? json.error : undefined
    if (reason) return reason

    return message
  }

  function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value)
  }
}

export namespace MessageComment {
  export type MessageComment = {
    path: string
    comment: string
    selection?: {
      startLine: number
      endLine: number
    }
  }

  export const fromPart = (part: Part): MessageComment | undefined => {
    if (part.type !== "text" || !part.synthetic) return
    const next = readCommentMetadata(part.metadata) ?? parseCommentNote(part.text)
    if (!next) return
    return {
      path: next.path,
      comment: next.comment,
      selection: next.selection
        ? {
            startLine: next.selection.startLine,
            endLine: next.selection.endLine,
          }
        : undefined,
    }
  }
}
