import type { AssistantMessage, Message, Part, SessionStatus, UserMessage } from "@opencode-ai/sdk/v2"
import { sessionActivity } from "@opencode-ai/ui/session-activity"
import { createEffect, createMemo, createSignal, mapArray, onCleanup, untrack, type Accessor } from "solid-js"
import { Timeline, TimelineRow, type UserTurnProgress } from "./rows"
import { messageAnchorRowIndices } from "./message-anchor"
import {
  advanceStickyActiveMessageID,
  displayStatusForThinking,
  latchThinkingPhase,
  THINKING_STATUS_STICKY_MS,
} from "./sticky-status"

const emptyAssistantMessages: AssistantMessage[] = []

export function createTimelineProjection(input: {
  messages: Accessor<Message[]>
  userMessages: Accessor<UserMessage[]>
  parts: (messageID: string) => Part[]
  status: Accessor<SessionStatus | undefined>
  showReasoningSummaries: Accessor<boolean>
  showCustomHookParts: Accessor<boolean>
  toolGroupExpanded?: (key: string) => boolean
  /** Client phase of a first message still being created or sent (see pending-session). */
  pendingPhase?: (messageID: string) => UserTurnProgress["pending"]
}) {
  const messageByID = createMemo(() => new Map(input.messages().map((message) => [message.id, message] as const)))
  const assistantMessagesByParent = createMemo(() => {
    const result = new Map<string, AssistantMessage[]>()
    input.messages().forEach((message) => {
      if (message.role !== "assistant") return
      const messages = result.get(message.parentID)
      if (messages) {
        messages.push(message)
        return
      }
      result.set(message.parentID, [message])
    })
    return result
  })
  const activity = createMemo(() => sessionActivity(input.status(), input.messages()))
  const queuedMessageIDs = createMemo(() => new Set(activity().queuedUserMessageIDs))
  const rawActiveMessageID = () => activity().activeUserMessageID
  const immediate = () => input.status()?.type === "idle" || input.status()?.execution !== undefined

  // Legacy message and status updates can briefly disagree after an optimistic send.
  const [stickyActiveMessageID, setStickyActiveMessageID] = createSignal<string | undefined>()
  let stickyClearAt: number | undefined
  let stickyTimer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    if (immediate()) {
      if (stickyTimer !== undefined) clearTimeout(stickyTimer)
      stickyTimer = undefined
      stickyClearAt = undefined
      setStickyActiveMessageID(undefined)
      return
    }
    const next = rawActiveMessageID()
    // Do not track stickyActiveMessageID — writing it here would re-enter the effect.
    const previous = untrack(() => stickyActiveMessageID())
    const advanced = advanceStickyActiveMessageID({
      previous,
      next,
      now: Date.now(),
      clearAt: stickyClearAt,
      stickyMs: THINKING_STATUS_STICKY_MS,
    })
    stickyClearAt = advanced.clearAt
    if (advanced.id !== previous) setStickyActiveMessageID(advanced.id)

    if (stickyTimer !== undefined) {
      clearTimeout(stickyTimer)
      stickyTimer = undefined
    }
    if (advanced.clearAt === undefined) return
    const delay = Math.max(0, advanced.clearAt - Date.now())
    stickyTimer = setTimeout(() => {
      stickyTimer = undefined
      const settled = advanceStickyActiveMessageID({
        previous: stickyActiveMessageID(),
        next: rawActiveMessageID(),
        now: Date.now(),
        clearAt: stickyClearAt,
        stickyMs: THINKING_STATUS_STICKY_MS,
      })
      stickyClearAt = settled.clearAt
      setStickyActiveMessageID(settled.id)
    }, delay)
  })
  onCleanup(() => {
    if (stickyTimer === undefined) return
    clearTimeout(stickyTimer)
    stickyTimer = undefined
  })

  const activeMessageID = createMemo(() => rawActiveMessageID() ?? (immediate() ? undefined : stickyActiveMessageID()))

  const thinkingStatus = createMemo(() =>
    displayStatusForThinking({
      status: activity().running ? (input.status()?.type === "retry" ? "retry" : "busy") : "idle",
      stickyActive: !immediate() && !!stickyActiveMessageID(),
    }),
  )

  const busyProgress = createMemo(
    () => {
      const status = input.status()
      if (status?.type !== "busy") return {}
      return { activeUserMessageID: status.execution?.activeUserMessageID, starting: status.phase === "starting" }
    },
    undefined,
    { equals: (a, b) => a.activeUserMessageID === b.activeUserMessageID && a.starting === b.starting },
  )
  const messageRowMemos = createMemo(
    mapArray(input.userMessages, (userMessage, indexAccessor) =>
      createMemo((previous: TimelineRow.TimelineRow[] | undefined) =>
        reuseTimelineRows(
          previous,
          Timeline.constructMessageRows(
            userMessage,
            input.parts,
            assistantMessagesByParent().get(userMessage.id) ?? emptyAssistantMessages,
            indexAccessor(),
            input.showReasoningSummaries(),
            input.showCustomHookParts(),
            thinkingStatus(),
            activeMessageID() === userMessage.id,
            { ...busyProgress(), pending: input.pendingPhase?.(userMessage.id) },
          ),
        ),
      ),
    ),
  )
  const rows = createMemo((previous: TimelineRow.TimelineRow[] | undefined) =>
    reuseTimelineRows(
      previous,
      Timeline.expandToolRows(
        messageRowMemos().flatMap((memo) => memo()),
        input.toolGroupExpanded ?? (() => false),
      ),
    ),
  )
  const rowByKey = createMemo(() => new Map(rows().map((row) => [TimelineRow.key(row), row] as const)))
  const messageRowIndex = createMemo(() => {
    const indices = messageAnchorRowIndices(rows())
    rows().forEach((row, index) => {
      if (row._tag !== "AssistantPart" || row.group.type !== "part") return
      const { messageID, partID } = row.group.ref
      if (indices.has(messageID)) return
      const part = input.parts(messageID).find((p) => p.id === partID)
      if (part?.type === "text" || part?.type === "file") indices.set(messageID, index)
    })
    return indices
  })
  const messageLastRowIndex = createMemo(() => {
    const result = new Map<string, number>()
    rows().forEach((row, index) => {
      if ("userMessageID" in row) result.set(row.userMessageID, index)
    })
    return result
  })
  const activeAssistantRowIndex = createMemo(() => {
    const userID = activeMessageID()
    const execution = input.status()?.execution
    const assistantID = execution ? activity().activeAssistantMessageID : undefined
    if (execution ? !assistantID : !userID) return undefined

    const index = rows().findLastIndex((row) => {
      if (userID && row.userMessageID !== userID) return false
      const groups = row._tag === "AssistantPart" ? [row.group] : row._tag === "ToolGroup" ? row.groups : []
      if (!assistantID) return groups.length > 0
      return groups.some((group) =>
        group.type === "part"
          ? group.ref.messageID === assistantID
          : group.refs.some((ref) => ref.messageID === assistantID),
      )
    })
    return index >= 0 ? index : undefined
  })

  return {
    activeMessageID,
    assistantMessagesByParent,
    queuedMessageIDs,
    activeAssistantRowIndex,
    messageByID,
    messageRowIndex,
    messageLastRowIndex,
    rowByKey,
    rows,
  }
}

export function reuseTimelineRows(previous: TimelineRow.TimelineRow[] | undefined, rows: TimelineRow.TimelineRow[]) {
  if (!previous?.length) return rows
  const byKey = new Map(previous.map((row) => [TimelineRow.key(row), row] as const))
  const next = rows.map((row) => {
    const existing = byKey.get(TimelineRow.key(row))
    if (!existing) return row
    if (existing._tag === "Thinking" && row._tag === "Thinking") {
      const phase = latchThinkingPhase(existing.phase, row.phase)
      const reasoningHeading =
        phase === "thinking" ? (row.reasoningHeading ?? existing.reasoningHeading) : row.reasoningHeading
      const latched = new TimelineRow.Thinking({
        userMessageID: row.userMessageID,
        phase,
        reasoningHeading,
      })
      return TimelineRow.equals(existing, latched) ? existing : latched
    }
    return TimelineRow.equals(existing, row) ? existing : row
  })
  if (previous.length === next.length && previous.every((row, index) => row === next[index])) return previous
  return next
}
