import { Effect, Semaphore } from "effect"
import type { AgentEvent } from "@/agent-backend/backend"
import type { BackgroundShell } from "@/background/shell"
import type { ModelID, ProviderID } from "@/provider/schema"
import { MessageV2 } from "./message-v2"
import { MessageID, PartID } from "./schema"
import type { Session } from "./session"
import type { SessionStatus } from "./status"

export type TranscriptItem = AgentEvent

/**
 * Writes an external agent transcript into an OpenCode session as ordinary
 * user/assistant messages and parts. Used both by consult child sessions and by
 * session-level channels.
 */
export function makeTranscriptProjector(input: {
  sessions: Session.Interface
  statuses: SessionStatus.Interface
  backgroundShells?: BackgroundShell.Interface
  session: Session.Info
  agent: string
  model: { providerID: ProviderID; modelID: ModelID }
  initialText: string
  initialTimestamp?: number
  initialMessageID?: MessageID
  /** Set false when the caller already wrote the user message for this turn. */
  writeInitialUser?: boolean
  /** `turns` starts a new user turn for transcript user items (consult); `ignore` keeps the caller's user turns. */
  userItems?: "turns" | "ignore"
  finalIdle?: boolean
  live?: boolean
  onBusyStatus?: (input: { activeUserMessageID: MessageID; activeAssistantMessageID: MessageID }) => Effect.Effect<void>
}) {
  const { sessions, statuses, backgroundShells, session, agent, model } = input
  const userItems = input.userItems ?? "turns"
  const finalIdle = input.finalIdle ?? true
  const lock = Semaphore.makeUnsafe(1)
  const pending = new Map<string, TranscriptItem>()
  const written = new Map<string, string>()
  const parts = new Map<string, { id: PartID; messageID: MessageID; start: number; end?: number }>()
  const observedShells = new Set<string>()
  const assistants: MessageV2.Assistant[] = []
  let userID: MessageID
  let assistant: MessageV2.Assistant
  let initialized = false
  let finalized = false

  const turn = (text: string, messageID?: MessageID, writeUser = true, timestamp = Date.now()) =>
    Effect.gen(function* () {
      if (assistant) {
        assistant.time.completed = Math.max(assistant.time.created, timestamp)
        yield* sessions.updateMessage(assistant)
      }
      userID = messageID ?? MessageID.ascending()
      if (writeUser) {
        yield* sessions.updateMessage({
          id: userID,
          sessionID: session.id,
          role: "user",
          agent,
          model,
          time: { created: timestamp },
        })
        yield* sessions.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: userID,
          type: "text",
          text,
        })
      }
      assistant = {
        id: MessageID.ascending(),
        sessionID: session.id,
        role: "assistant",
        parentID: userID,
        agent,
        mode: agent,
        ...model,
        path: { cwd: session.directory, root: session.directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: timestamp },
      }
      assistants.push(assistant)
      yield* sessions.updateMessage(assistant)
      if (input.live) {
        if (input.onBusyStatus) {
          yield* input.onBusyStatus({ activeUserMessageID: userID, activeAssistantMessageID: assistant.id })
        } else {
          yield* statuses.set(session.id, { type: "busy" }, {
            activeUserMessageID: userID,
            activeAssistantMessageID: assistant.id,
            queuedUserMessageIDs: [],
          })
        }
      }
    })

  const apply = (items: readonly TranscriptItem[], final = false, error?: string) =>
    lock.withPermit(
      Effect.gen(function* () {
        if (finalized && !final) return
        if (!initialized) {
          yield* turn(
            input.initialText,
            input.initialMessageID,
            input.writeInitialUser !== false,
            input.initialTimestamp,
          )
          initialized = true
        }
        for (const item of items) pending.set(item.id, { ...pending.get(item.id), ...item })
        // Streaming chunk kinds carry no explicit end signal — only the latest
        // transcript entry can still be open, so anything followed by a newer
        // item is closed by position.
        const lastKey = [...pending.keys()].at(-1)
        for (const [key, item] of pending) {
          const streamingChunk = item.kind === "message" || item.kind === "reasoning" || item.kind === "thinking"
          const closed =
            final || item.status === "completed" || item.status === "error" || (streamingChunk && key !== lastKey)
          const backgrounded =
            item.kind === "command" &&
            !final &&
            (item.status === "running" || item.status === "pending") &&
            key !== lastKey
          const signature = JSON.stringify([item, final, closed, backgrounded])
          if (written.get(key) === signature) continue
          if (item.kind === "user") {
            if (userItems === "ignore" || written.has(key) || key === "user:initial") {
              written.set(key, signature)
              continue
            }
            yield* turn(item.text ?? "", undefined, true, item.timestamp)
            written.set(key, signature)
            continue
          }
          // Calls routed through the opencode-tools MCP bridge are already recorded as real
          // tool parts by the host, so the agent's generic echo of them is not repeated.
          // Errors stay visible because they may never have reached the host.
          if (
            item.kind !== "message" &&
            item.kind !== "reasoning" &&
            item.kind !== "thinking" &&
            item.status !== "error" &&
            /opencode[-_]tools/i.test(item.title ?? "")
          ) {
            written.set(key, signature)
            continue
          }
          const ref = parts.get(key) ?? {
            id: PartID.ascending(),
            messageID: assistant.id,
            start: item.timestamp ?? Date.now(),
          }
          // The first close timestamp wins — later flushes (incl. final) must not
          // push the end past when the chunk was actually superseded.
          if (closed && ref.end === undefined) ref.end = item.timestamp ?? Date.now()
          parts.set(key, ref)
          const base = { id: ref.id, sessionID: session.id, messageID: ref.messageID }
          const time = {
            start: ref.start,
            ...(ref.end !== undefined ? { end: ref.end } : {}),
          }
          const completedText =
            item.kind === "status" &&
            item.title === "Turn completed" &&
            item.text?.trim() &&
            !/^in=\d+\s+out=\d+/.test(item.text.trim())
          const duplicateText =
            completedText &&
            [...pending.values()].some((other) => other.kind === "message" && other.text?.trim() === item.text?.trim())
          if (duplicateText) {
            written.set(key, signature)
            continue
          }
          if (item.kind === "message" || completedText) {
            yield* sessions.updatePart({
              ...base,
              type: "text",
              text: item.text ?? "",
              time,
              metadata: { externalEvent: key },
            })
          } else if (item.kind === "reasoning" || item.kind === "thinking") {
            yield* sessions.updatePart({ ...base, type: "reasoning", text: item.text ?? "", time })
          } else {
            // These are observed external events, never locally executable tools.
            // Agent titles can carry multi-line payloads (e.g. agy puts the whole
            // command body in the tool title) — keep the display line short.
            const title = (item.title ?? item.kind).split("\n", 1)[0].slice(0, 160)
            const open = item.status === "running" || item.status === "pending"
            const running = !final && open
            // The agent never confirmed this call before the turn ended (Stop,
            // timeout, crash), or reported it failed: never show it completed.
            const unconfirmed = final && open
            const failed = unconfirmed || item.status === "error"
            const metadata = { external: true, title, status: item.status }
            const end = ref.end ?? Date.now()
            yield* sessions.updatePart({
              ...base,
              type: "tool",
              callID: `external:${key}`,
              tool: `external_${item.kind}`,
              state: running
                ? {
                    status: "running",
                    input: {},
                    title,
                    metadata: { ...metadata, output: item.text ?? "" },
                    time: { start: ref.start },
                  }
                : failed
                  ? {
                      status: "error",
                      input: {},
                      error: unconfirmed
                        ? "The turn ended before the agent confirmed this tool call"
                        : item.text || (session.channel?.kind === "cli" ? title : "Tool call failed"),
                      metadata: { ...metadata, ...(unconfirmed ? { unconfirmed: true } : {}), output: item.text ?? "" },
                      time: { start: ref.start, end },
                    }
                  : {
                      status: "completed",
                      input: {},
                      title,
                      output: item.text ?? "",
                      metadata,
                      time: { start: ref.start, end },
                    },
            })
            if (backgroundShells && item.kind === "command") {
              if (backgrounded) observedShells.add(key)
              if (observedShells.has(key)) {
                yield* backgroundShells.upsertObserved({
                  id: `ext:${ref.id}`,
                  sessionID: session.id,
                  messageID: ref.messageID,
                  callID: `external:${key}`,
                  command: title,
                  cwd: session.directory,
                  description: title,
                  status: running ? "running" : failed ? "error" : "completed",
                  startedAt: ref.start,
                  ...(running ? {} : { endedAt: end }),
                  outputTail: item.text ?? "",
                })
              }
            }
          }
          written.set(key, signature)
        }
        if (final) {
          finalized = true
          for (const msg of assistants) {
            msg.time.completed ??= Date.now()
            msg.finish = "stop"
            if (msg === assistant && error) msg.error = { name: "UnknownError", data: { message: error } }
            yield* sessions.updateMessage(msg)
          }
          if (finalIdle) yield* statuses.set(session.id, { type: "idle" })
        }
      }),
    )

  /**
   * Message that receives parts for the turn in progress; creates the turn first
   * when no transcript event has been projected yet. Lets host-executed tool
   * calls (the opencode-tools MCP bridge) land inside the agent's own reply.
   */
  const ensureAssistant = () =>
    lock.withPermit(
      Effect.gen(function* () {
        if (!initialized) {
          yield* turn(
            input.initialText,
            input.initialMessageID,
            input.writeInitialUser !== false,
            input.initialTimestamp,
          )
          initialized = true
        }
        return assistant.id
      }),
    )
  return { apply, ensureAssistant }
}

export * as TranscriptProjector from "./transcript-projector"
