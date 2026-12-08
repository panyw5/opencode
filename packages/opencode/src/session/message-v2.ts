import { BusEvent } from "@/bus/bus-event"
import { SessionID, MessageID, PartID } from "./schema"
import { NamedError } from "@opencode-ai/core/util/error"
import { APICallError, convertToModelMessages, LoadAPIKeyError, type ModelMessage, type UIMessage } from "ai"
import { LSP } from "@/lsp/lsp"
import { Snapshot } from "@/snapshot"
import { SyncEvent } from "../sync"
import { isInjectionKind, isLegacyBackgroundShellInjection } from "@opencode-ai/core/session-injection"
import { Database } from "@/storage/db"
import { NotFoundError } from "@/storage/storage"
import { and } from "drizzle-orm"
import { asc, desc } from "drizzle-orm"
import { eq } from "drizzle-orm"
import { inArray } from "drizzle-orm"
import { lt } from "drizzle-orm"
import { or } from "drizzle-orm"
import { sql } from "drizzle-orm"
import { MessageTable, PartTable, SessionTable } from "./session.sql"
import { withStreamingText } from "./streaming-text"
import * as ProviderError from "@/provider/error"
import { errorMessage } from "@/util/error"
import { isMedia } from "@/util/media"
import type { SystemError } from "bun"
import type { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { Effect, Schema, Types } from "effect"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { NonNegativeInt } from "@opencode-ai/core/schema"
import * as EffectLogger from "@opencode-ai/core/effect/logger"
import { MessageError } from "./message-error"
import { AuthError, OutputLengthError } from "./message-error"
import { CONSULT_MENTION_GUIDANCE_KIND } from "@/tool/consult-mention"
export { AuthError, OutputLengthError } from "./message-error"

const log = EffectLogger.create({ service: "session.message-v2" })

/** Error shape thrown by Bun's fetch() when gzip/br decompression fails mid-stream */
interface FetchDecompressionError extends Error {
  code: "ZlibError"
  errno: number
  path: string
}

export const SYNTHETIC_ATTACHMENT_PROMPT = "Attached media from tool result:"
export const QUESTION_ATTACHMENT_PROMPT = "Attached media from question answer:"
export { isMedia }

export const AbortedError = NamedError.create("MessageAbortedError", { message: Schema.String })
export const StructuredOutputError = NamedError.create("StructuredOutputError", {
  message: Schema.String,
  retries: NonNegativeInt,
})
export const APIError = NamedError.create("APIError", {
  message: Schema.String,
  statusCode: Schema.optional(NonNegativeInt),
  isRetryable: Schema.Boolean,
  responseHeaders: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  responseBody: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})
export type APIError = Schema.Schema.Type<typeof APIError.Schema>
export const ContextOverflowError = NamedError.create("ContextOverflowError", {
  message: Schema.String,
  responseBody: Schema.optional(Schema.String),
})

export class OutputFormatText extends Schema.Class<OutputFormatText>("OutputFormatText")({
  type: Schema.Literal("text"),
}) {}

export class OutputFormatJsonSchema extends Schema.Class<OutputFormatJsonSchema>("OutputFormatJsonSchema")({
  type: Schema.Literal("json_schema"),
  schema: Schema.Record(Schema.String, Schema.Any).annotate({ identifier: "JSONSchema" }),
  retryCount: NonNegativeInt.pipe(Schema.optional, Schema.withDecodingDefault(Effect.succeed(2))),
}) {}

export const Format = Schema.Union([OutputFormatText, OutputFormatJsonSchema]).annotate({
  discriminator: "type",
  identifier: "OutputFormat",
})
export type OutputFormat = Schema.Schema.Type<typeof Format>

const partBase = {
  id: PartID,
  sessionID: SessionID,
  messageID: MessageID,
}

export const SnapshotPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("snapshot"),
  snapshot: Schema.String,
}).annotate({ identifier: "SnapshotPart" })
export type SnapshotPart = Types.DeepMutable<Schema.Schema.Type<typeof SnapshotPart>>

export const PatchPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("patch"),
  hash: Schema.String,
  files: Schema.Array(Schema.String),
  // Transferred patches describe edits in another checkout and must not be applied here.
  historical: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "PatchPart" })
export type PatchPart = Types.DeepMutable<Schema.Schema.Type<typeof PatchPart>>

export const TextPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("text"),
  text: Schema.String,
  synthetic: Schema.optional(Schema.Boolean),
  ignored: Schema.optional(Schema.Boolean),
  time: Schema.optional(
    Schema.Struct({
      start: NonNegativeInt,
      end: Schema.optional(NonNegativeInt),
    }),
  ),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
}).annotate({ identifier: "TextPart" })
export type TextPart = Types.DeepMutable<Schema.Schema.Type<typeof TextPart>>

export const ReasoningPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("reasoning"),
  text: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: Schema.optional(NonNegativeInt),
  }),
}).annotate({ identifier: "ReasoningPart" })
export type ReasoningPart = Types.DeepMutable<Schema.Schema.Type<typeof ReasoningPart>>

const filePartSourceBase = {
  text: Schema.Struct({
    value: Schema.String,
    start: Schema.Finite,
    end: Schema.Finite,
  }).annotate({ identifier: "FilePartSourceText" }),
}

export const FileSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("file"),
  path: Schema.String,
}).annotate({ identifier: "FileSource" })

export const SymbolSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("symbol"),
  path: Schema.String,
  range: LSP.Range,
  name: Schema.String,
  kind: NonNegativeInt,
}).annotate({ identifier: "SymbolSource" })

export const ResourceSource = Schema.Struct({
  ...filePartSourceBase,
  type: Schema.Literal("resource"),
  clientName: Schema.String,
  uri: Schema.String,
}).annotate({ identifier: "ResourceSource" })

export const FilePartSource = Schema.Union([FileSource, SymbolSource, ResourceSource]).annotate({
  discriminator: "type",
  identifier: "FilePartSource",
})

export const FilePart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("file"),
  mime: Schema.String,
  filename: Schema.optional(Schema.String),
  url: Schema.String,
  source: Schema.optional(FilePartSource),
}).annotate({ identifier: "FilePart" })
export type FilePart = Types.DeepMutable<Schema.Schema.Type<typeof FilePart>>

export const AgentPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("agent"),
  name: Schema.String,
  source: Schema.optional(
    Schema.Struct({
      value: Schema.String,
      start: NonNegativeInt,
      end: NonNegativeInt,
    }),
  ),
}).annotate({ identifier: "AgentPart" })
export type AgentPart = Types.DeepMutable<Schema.Schema.Type<typeof AgentPart>>

export const CompactionPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("compaction"),
  auto: Schema.Boolean,
  overflow: Schema.optional(Schema.Boolean),
  mid_turn: Schema.optional(Schema.Boolean),
  tail_start_id: Schema.optional(MessageID),
}).annotate({ identifier: "CompactionPart" })
export type CompactionPart = Types.DeepMutable<Schema.Schema.Type<typeof CompactionPart>>

export const SubtaskPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("subtask"),
  prompt: Schema.String,
  description: Schema.String,
  agent: Schema.String,
  model: Schema.optional(
    Schema.Struct({
      providerID: ProviderID,
      modelID: ModelID,
    }),
  ),
  command: Schema.optional(Schema.String),
}).annotate({ identifier: "SubtaskPart" })
export type SubtaskPart = Types.DeepMutable<Schema.Schema.Type<typeof SubtaskPart>>

export const RetryPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("retry"),
  attempt: NonNegativeInt,
  error: APIError.EffectSchema,
  time: Schema.Struct({
    created: NonNegativeInt,
  }),
}).annotate({ identifier: "RetryPart" })
export type RetryPart = Omit<Types.DeepMutable<Schema.Schema.Type<typeof RetryPart>>, "error"> & {
  error: APIError
}

export const StepStartPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("step-start"),
  snapshot: Schema.optional(Schema.String),
}).annotate({ identifier: "StepStartPart" })
export type StepStartPart = Types.DeepMutable<Schema.Schema.Type<typeof StepStartPart>>

export const StepFinishPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("step-finish"),
  reason: Schema.String,
  snapshot: Schema.optional(Schema.String),
  cost: Schema.Finite,
  tokens: Schema.Struct({
    total: Schema.optional(Schema.Finite),
    input: Schema.Finite,
    output: Schema.Finite,
    reasoning: Schema.Finite,
    cache: Schema.Struct({
      read: Schema.Finite,
      write: Schema.Finite,
    }),
  }),
}).annotate({ identifier: "StepFinishPart" })
export type StepFinishPart = Types.DeepMutable<Schema.Schema.Type<typeof StepFinishPart>>

export const ToolStatePending = Schema.Struct({
  status: Schema.Literal("pending"),
  input: Schema.Record(Schema.String, Schema.Any),
  raw: Schema.String,
}).annotate({ identifier: "ToolStatePending" })
export type ToolStatePending = Types.DeepMutable<Schema.Schema.Type<typeof ToolStatePending>>

export const ToolStateRunning = Schema.Struct({
  status: Schema.Literal("running"),
  input: Schema.Record(Schema.String, Schema.Any),
  title: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
  }),
}).annotate({ identifier: "ToolStateRunning" })
export type ToolStateRunning = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateRunning>>

export const ToolStateCompleted = Schema.Struct({
  status: Schema.Literal("completed"),
  input: Schema.Record(Schema.String, Schema.Any),
  output: Schema.String,
  title: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.Any),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: NonNegativeInt,
    compacted: Schema.optional(NonNegativeInt),
  }),
  attachments: Schema.optional(Schema.Array(FilePart)),
}).annotate({ identifier: "ToolStateCompleted" })
export type ToolStateCompleted = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateCompleted>>

function truncateToolOutput(text: string, maxChars?: number) {
  if (!maxChars || text.length <= maxChars) return text
  const omitted = text.length - maxChars
  return `${text.slice(0, maxChars)}\n[Tool output truncated for compaction: omitted ${omitted} chars]`
}

export const ToolStateError = Schema.Struct({
  status: Schema.Literal("error"),
  input: Schema.Record(Schema.String, Schema.Any),
  error: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
  time: Schema.Struct({
    start: NonNegativeInt,
    end: NonNegativeInt,
  }),
}).annotate({ identifier: "ToolStateError" })
export type ToolStateError = Types.DeepMutable<Schema.Schema.Type<typeof ToolStateError>>

export const ToolState = Schema.Union([
  ToolStatePending,
  ToolStateRunning,
  ToolStateCompleted,
  ToolStateError,
]).annotate({
  discriminator: "status",
  identifier: "ToolState",
})
export type ToolState = ToolStatePending | ToolStateRunning | ToolStateCompleted | ToolStateError

export const ToolPart = Schema.Struct({
  ...partBase,
  type: Schema.Literal("tool"),
  callID: Schema.String,
  tool: Schema.String,
  state: ToolState,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
}).annotate({ identifier: "ToolPart" })
export type ToolPart = Omit<Types.DeepMutable<Schema.Schema.Type<typeof ToolPart>>, "state"> & {
  state: ToolState
}

const messageBase = {
  id: MessageID,
  sessionID: SessionID,
}

export const User = Schema.Struct({
  ...messageBase,
  role: Schema.Literal("user"),
  time: Schema.Struct({
    created: NonNegativeInt,
  }),
  format: Schema.optional(Format),
  summary: Schema.optional(
    Schema.Struct({
      title: Schema.optional(Schema.String),
      body: Schema.optional(Schema.String),
      diffs: Schema.Array(Snapshot.FileDiff),
    }),
  ),
  agent: Schema.String,
  model: Schema.Struct({
    providerID: ProviderID,
    modelID: ModelID,
    variant: Schema.optional(Schema.String),
  }),
  system: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
}).annotate({ identifier: "UserMessage" })
export type User = Types.DeepMutable<Schema.Schema.Type<typeof User>>

export const Part = Schema.Union([
  TextPart,
  SubtaskPart,
  ReasoningPart,
  FilePart,
  ToolPart,
  StepStartPart,
  StepFinishPart,
  SnapshotPart,
  PatchPart,
  AgentPart,
  RetryPart,
  CompactionPart,
]).annotate({ discriminator: "type", identifier: "Part" })
export type Part =
  | TextPart
  | SubtaskPart
  | ReasoningPart
  | FilePart
  | ToolPart
  | StepStartPart
  | StepFinishPart
  | SnapshotPart
  | PatchPart
  | AgentPart
  | RetryPart
  | CompactionPart

const AssistantErrorSchema = Schema.Union([
  ...MessageError.Shared,
  AbortedError.EffectSchema,
  StructuredOutputError.EffectSchema,
  ContextOverflowError.EffectSchema,
  APIError.EffectSchema,
]).annotate({ discriminator: "name" })
type AssistantError = Schema.Schema.Type<typeof AssistantErrorSchema>

// ── Prompt input schemas ─────────────────────────────────────────────────────
//
// Consumers of `SessionPrompt.PromptInput.parts` send part drafts without the
// ambient IDs (`messageID`, `sessionID`) that live on stored parts, and may
// omit `id` to let the server allocate one.  These Schema-Struct variants
// carry that shape so prompt decoding can accept drafts without stored IDs.

export const TextPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("text"),
  text: Schema.String,
  synthetic: Schema.optional(Schema.Boolean),
  ignored: Schema.optional(Schema.Boolean),
  time: Schema.optional(
    Schema.Struct({
      start: NonNegativeInt,
      end: Schema.optional(NonNegativeInt),
    }),
  ),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
}).annotate({ identifier: "TextPartInput" })
export type TextPartInput = Types.DeepMutable<Schema.Schema.Type<typeof TextPartInput>>

export const FilePartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("file"),
  mime: Schema.String,
  filename: Schema.optional(Schema.String),
  url: Schema.String,
  source: Schema.optional(FilePartSource),
}).annotate({ identifier: "FilePartInput" })
export type FilePartInput = Types.DeepMutable<Schema.Schema.Type<typeof FilePartInput>>

export const AgentPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("agent"),
  name: Schema.String,
  source: Schema.optional(
    Schema.Struct({
      value: Schema.String,
      start: NonNegativeInt,
      end: NonNegativeInt,
    }),
  ),
}).annotate({ identifier: "AgentPartInput" })
export type AgentPartInput = Types.DeepMutable<Schema.Schema.Type<typeof AgentPartInput>>

export const SubtaskPartInput = Schema.Struct({
  id: Schema.optional(PartID),
  type: Schema.Literal("subtask"),
  prompt: Schema.String,
  description: Schema.String,
  agent: Schema.String,
  model: Schema.optional(
    Schema.Struct({
      providerID: ProviderID,
      modelID: ModelID,
    }),
  ),
  command: Schema.optional(Schema.String),
}).annotate({ identifier: "SubtaskPartInput" })
export type SubtaskPartInput = Types.DeepMutable<Schema.Schema.Type<typeof SubtaskPartInput>>

export const Assistant = Schema.Struct({
  ...messageBase,
  role: Schema.Literal("assistant"),
  time: Schema.Struct({
    created: NonNegativeInt,
    completed: Schema.optional(NonNegativeInt),
  }),
  error: Schema.optional(AssistantErrorSchema),
  parentID: MessageID,
  modelID: ModelID,
  providerID: ProviderID,
  /**
   * @deprecated
   */
  mode: Schema.String,
  agent: Schema.String,
  path: Schema.Struct({
    cwd: Schema.String,
    root: Schema.String,
  }),
  summary: Schema.optional(Schema.Boolean),
  cost: Schema.Finite,
  tokens: Schema.Struct({
    total: Schema.optional(Schema.Finite),
    input: Schema.Finite,
    output: Schema.Finite,
    reasoning: Schema.Finite,
    cache: Schema.Struct({
      read: Schema.Finite,
      write: Schema.Finite,
    }),
  }),
  structured: Schema.optional(Schema.Any),
  variant: Schema.optional(Schema.String),
  finish: Schema.optional(Schema.String),
}).annotate({ identifier: "AssistantMessage" })
export type Assistant = Omit<Types.DeepMutable<Schema.Schema.Type<typeof Assistant>>, "error"> & {
  error?: AssistantError
}

export const Info = Schema.Union([User, Assistant]).annotate({ discriminator: "role", identifier: "Message" })
export type Info = User | Assistant

const UpdatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  info: Info,
})

const RemovedEventSchema = Schema.Struct({
  sessionID: SessionID,
  messageID: MessageID,
})

const PartUpdatedEventSchema = Schema.Struct({
  sessionID: SessionID,
  part: Part,
  time: NonNegativeInt,
})

const PartRemovedEventSchema = Schema.Struct({
  sessionID: SessionID,
  messageID: MessageID,
  partID: PartID,
})

export const Event = {
  Updated: SyncEvent.define({
    type: "message.updated",
    version: 1,
    aggregate: "sessionID",
    schema: UpdatedEventSchema,
  }),
  Removed: SyncEvent.define({
    type: "message.removed",
    version: 1,
    aggregate: "sessionID",
    schema: RemovedEventSchema,
  }),
  PartUpdated: SyncEvent.define({
    type: "message.part.updated",
    version: 1,
    aggregate: "sessionID",
    schema: PartUpdatedEventSchema,
  }),
  PartDelta: BusEvent.define(
    "message.part.delta",
    Schema.Struct({
      sessionID: SessionID,
      messageID: MessageID,
      partID: PartID,
      field: Schema.String,
      delta: Schema.String,
      offset: Schema.optional(Schema.Number),
    }),
    { quiet: true },
  ),
  PartRemoved: SyncEvent.define({
    type: "message.part.removed",
    version: 1,
    aggregate: "sessionID",
    schema: PartRemovedEventSchema,
  }),
}

export const WithParts = Schema.Struct({
  info: Info,
  parts: Schema.Array(Part),
})
export type WithParts = {
  info: Info
  parts: Part[]
}

export const UserIndexItem = Schema.Struct({
  ...messageBase,
  time: Schema.Struct({ created: NonNegativeInt }),
  preview: Schema.String,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(
    Schema.Struct({
      providerID: ProviderID,
      modelID: ModelID,
      variant: Schema.optional(Schema.String),
    }),
  ),
}).annotate({ identifier: "UserMessageIndexItem" })
export type UserIndexItem = {
  id: MessageID
  sessionID: SessionID
  time: { created: number }
  preview: string
  agent?: string
  model?: {
    providerID: ProviderID
    modelID: ModelID
    variant?: string
  }
}

const Cursor = Schema.Struct({
  id: MessageID,
  time: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})
type Cursor = typeof Cursor.Type

const decodeCursor = Schema.decodeUnknownSync(Cursor)

export const cursor = {
  encode(input: Cursor) {
    return Buffer.from(JSON.stringify(input)).toString("base64url")
  },
  decode(input: string) {
    return decodeCursor(JSON.parse(Buffer.from(input, "base64url").toString("utf8")))
  },
}

const info = (row: typeof MessageTable.$inferSelect) =>
  ({
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
  }) as Info

const part = (row: typeof PartTable.$inferSelect) =>
  withStreamingText({
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
    messageID: row.message_id,
  } as Part)

const older = (row: Cursor) =>
  or(lt(MessageTable.time_created, row.time), and(eq(MessageTable.time_created, row.time), lt(MessageTable.id, row.id)))

function hydrateParts(ids: MessageID[]) {
  const partByMessage = new Map<string, Part[]>()
  if (ids.length > 0) {
    const partRows = Database.use((db) =>
      db
        .select()
        .from(PartTable)
        .where(inArray(PartTable.message_id, ids))
        .orderBy(PartTable.message_id, PartTable.time_created, PartTable.id)
        .all(),
    )
    for (const row of partRows) {
      const next = part(row)
      const list = partByMessage.get(row.message_id)
      if (list) list.push(next)
      else partByMessage.set(row.message_id, [next])
    }
  }

  return partByMessage
}

function hydrate(rows: (typeof MessageTable.$inferSelect)[]) {
  const partByMessage = hydrateParts(rows.map((row) => row.id))
  return rows.map((row) => ({
    info: info(row),
    parts: partByMessage.get(row.id) ?? [],
  }))
}

function providerMeta(metadata: Record<string, any> | undefined) {
  if (!metadata) return undefined
  const { providerExecuted: _, fileChanges: _fileChanges, ...rest } = metadata
  return Object.keys(rest).length > 0 ? rest : undefined
}

function stripDataUrlPrefix(data: string): string {
  const commaIndex = data.indexOf(",")
  if (commaIndex === -1) return data
  const value = data.slice(commaIndex + 1)
  return value.startsWith("data:") ? stripDataUrlPrefix(value) : value
}

function normalizeDataUrl(data: string, mediaType: string): string {
  if (!data.startsWith("data:")) return data
  return `data:${mediaType};base64,${stripDataUrlPrefix(data)}`
}

// File-backed attachments (e.g. browser screenshots stored as file:// URLs to
// keep base64 out of the session database) are resolved to data URLs only at
// model-request time. Attachments whose file can no longer be read are dropped
// so a cleaned-up temp file never fails the request.
function resolveFileAttachments<T extends { mime: string; url: string }>(attachments: readonly T[]) {
  return Effect.forEach(attachments, (attachment): Effect.Effect<T | undefined> => {
    if (!attachment.url.startsWith("file:")) return Effect.succeed(attachment)
    return Effect.tryPromise({
      try: async () => {
        const data = await readFile(fileURLToPath(attachment.url))
        return { ...attachment, url: `data:${attachment.mime};base64,${data.toString("base64")}` }
      },
      catch: (error) => new Error(error instanceof Error ? error.message : String(error)),
    }).pipe(
      Effect.tapError((error) => log.warn("dropping unreadable file attachment", { error: error.message })),
      Effect.catch(() => Effect.succeed(undefined)),
    )
  }).pipe(Effect.map((items) => items.filter((item): item is T => item !== undefined)))
}

function toolReplayRank(part: ToolPart): number {
  switch (part.state.status) {
    case "completed":
      return 4
    case "error":
      return 3
    case "running":
      return 2
    case "pending":
      return 1
  }
  return 0
}

function dedupeReplayToolParts(parts: Part[]): Part[] {
  const best = new Map<string, ToolPart>()
  for (const part of parts) {
    if (part.type !== "tool") continue
    const current = best.get(part.callID)
    if (!current || toolReplayRank(part) >= toolReplayRank(current)) best.set(part.callID, part)
  }
  const emitted = new Set<string>()
  const result: Part[] = []
  for (const part of parts) {
    if (part.type !== "tool") {
      result.push(part)
      continue
    }
    if (emitted.has(part.callID)) continue
    emitted.add(part.callID)
    result.push(best.get(part.callID) ?? part)
  }
  return result
}

function interruptedTaskRecovery(part: ToolPart) {
  if (part.tool !== "task" || part.state.status === "pending") return
  const sessionID = part.state.metadata?.sessionId
  if (typeof sessionID !== "string" || sessionID.length === 0) return
  return [
    "A child task session was created before the tool call was interrupted.",
    `task_id: ${sessionID}`,
    "The child may still be running. Use task_list to rediscover child tasks or task_transcript with this task_id before deciding whether to resume it.",
  ].join("\n")
}

function withInterruptedTaskRecovery(part: ToolPart, text: string) {
  const recovery = interruptedTaskRecovery(part)
  if (!recovery || text.includes(recovery)) return text
  return `${text}\n\n${recovery}`
}

export const toModelMessagesEffect = Effect.fnUntraced(function* (
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number },
) {
  const result: UIMessage[] = []
  const toolNames = new Set<string>()
  type ExtractedMedia = {
    prompt: string
    attachment: { mime: string; url: string; filename?: string }
  }
  // Track media from tool results that need to be injected as user messages
  // for providers that don't support that media type in tool results.
  //
  // OpenAI-compatible APIs only support string content in tool results, so we need
  // to extract media and inject as user messages. Some SDKs only support a subset
  // of media in tool results; e.g. Bedrock supports images but not PDFs there.
  //
  // Only apply this workaround if the model actually supports that media input -
  // otherwise unsupportedParts() will turn it into a user-visible error.
  const supportsMediaInToolResult = (attachment: { mime: string }) => {
    if (model.api.npm === "@ai-sdk/anthropic") return true
    if (model.api.npm === "@ai-sdk/openai") return true
    if (model.api.npm === "@ai-sdk/amazon-bedrock") return attachment.mime.startsWith("image/")
    if (model.api.npm === "@ai-sdk/xai") return attachment.mime.startsWith("image/")
    if (model.api.npm === "@ai-sdk/google-vertex/anthropic") return true
    if (model.api.npm === "@ai-sdk/google") {
      const id = model.api.id.toLowerCase()
      return id.includes("gemini-3") && !id.includes("gemini-2")
    }
    return false
  }

  const toModelOutput = (options: { toolCallId: string; input: unknown; output: unknown }) => {
    const output = options.output
    if (typeof output === "string") {
      return { type: "text", value: output }
    }

    if (typeof output === "object") {
      const outputObject = output as {
        text: string
        attachments?: Array<{ mime: string; url: string }>
      }
      const attachments = (outputObject.attachments ?? []).filter((attachment) => {
        return attachment.url.startsWith("data:") && attachment.url.includes(",")
      })

      return {
        type: "content",
        value: [
          ...(outputObject.text ? [{ type: "text", text: outputObject.text }] : []),
          ...attachments.map((attachment) => ({
            type: "media",
            mediaType: attachment.mime,
            data: stripDataUrlPrefix(attachment.url),
          })),
        ],
      }
    }

    return { type: "json", value: output as never }
  }

  for (const msg of input) {
    if (msg.parts.length === 0) continue

    if (msg.info.role === "user") {
      const directGptProTurn = msg.parts.some((part) => part.type === "agent" && part.name === "gpt-pro")
      if (directGptProTurn) {
        const files = msg.parts.filter((part): part is FilePart => part.type === "file")
        yield* log.info("direct GPT-Pro files summarized for primary model history", {
          phase: "history-serialize",
          messageID: msg.info.id,
          count: files.length,
          partIDs: files.map((part) => part.id),
        })
      }
      const userMessage: UIMessage = {
        id: msg.info.id,
        role: "user",
        parts: [],
      }
      for (const part of msg.parts) {
        // User message parts should never be empty
        if (
          part.type === "text" &&
          !part.ignored &&
          part.text !== "" &&
          (!directGptProTurn || !part.synthetic || part.metadata?.kind === CONSULT_MENTION_GUIDANCE_KIND)
        )
          userMessage.parts.push({
            type: "text",
            text: part.text,
          })
        if (directGptProTurn && part.type === "file") {
          userMessage.parts.push({
            type: "text",
            text: `[GPT-Pro attachment: ${part.filename ?? "file"} (${part.mime})]`,
          })
          continue
        }
        // text/plain and directory files are converted into text parts, ignore them
        if (part.type === "file" && part.mime !== "text/plain" && part.mime !== "application/x-directory") {
          if (options?.stripMedia && isMedia(part.mime)) {
            userMessage.parts.push({
              type: "text",
              text: `[Attached ${part.mime}: ${part.filename ?? "file"}]`,
            })
          } else {
            userMessage.parts.push({
              type: "file",
              url: part.url,
              mediaType: part.mime,
              filename: part.filename,
            })
          }
        }

        if (part.type === "compaction") {
          userMessage.parts.push({
            type: "text",
            text: "What did we do so far?",
          })
        }
        if (part.type === "subtask") {
          userMessage.parts.push({
            type: "text",
            text: "The following tool was executed by the user",
          })
        }
      }
      if (userMessage.parts.length > 0) result.push(userMessage)
    }

    if (msg.info.role === "assistant") {
      const differentModel = `${model.providerID}/${model.id}` !== `${msg.info.providerID}/${msg.info.modelID}`
      const media: ExtractedMedia[] = []

      if (
        msg.info.error &&
        !(
          AbortedError.isInstance(msg.info.error) &&
          msg.parts.some((part) => part.type !== "step-start" && part.type !== "reasoning")
        )
      ) {
        continue
      }
      const assistantMessage: UIMessage = {
        id: msg.info.id,
        role: "assistant",
        parts: [],
      }
      // Anthropic adaptive thinking can persist assistant turns like:
      // step-start, reasoning(signature), text(""), step-start,
      // reasoning(signature). The empty text part is a structural separator,
      // but it does not carry the signature metadata itself. Dropping it shifts
      // signed thinking positions after step-start splitting/provider regrouping;
      // keeping it as "" is filtered by the AI SDK and rejected by Anthropic.
      // It is unclear whether this shape originates in our stream processing,
      // a proxy, or a lower-level library, but preserving a non-empty separator
      // here is the only safe replay point we have.
      // Use a single space so the separator survives replay without changing
      // the neighboring signed reasoning blocks.
      const reasoningInterrupted = msg.parts.some((part) => part.type === "reasoning" && part.time.end === undefined)
      const skipReasoning = msg.info.error !== undefined || reasoningInterrupted
      const hasSignedReasoning =
        !skipReasoning &&
        !differentModel &&
        msg.parts.some((part) => {
          if (part.type !== "reasoning") return false
          return part.metadata?.anthropic?.signature != null
        })
      for (const part of dedupeReplayToolParts(msg.parts)) {
        if (part.type === "text") {
          const text = part.text === "" && hasSignedReasoning ? " " : part.text
          assistantMessage.parts.push({
            type: "text",
            text,
            ...(differentModel ? {} : { providerMetadata: part.metadata }),
          })
        }
        if (part.type === "step-start")
          assistantMessage.parts.push({
            type: "step-start",
          })
        if (part.type === "tool") {
          toolNames.add(part.tool)
          if (part.state.status === "completed") {
            const outputText = part.state.time.compacted
              ? "[Old tool result content cleared]"
              : truncateToolOutput(part.state.output, options?.toolOutputMaxChars)
            const attachments =
              part.state.time.compacted || options?.stripMedia
                ? []
                : yield* resolveFileAttachments(part.state.attachments ?? [])

            // For providers that don't support media in tool results, extract media files
            // (images, PDFs) to be sent as a separate user message
            const mediaAttachments = attachments.filter((a) => isMedia(a.mime))
            const extractedMedia = mediaAttachments.filter(
              (a) => part.tool === "question" || !supportsMediaInToolResult(a),
            )
            if (extractedMedia.length > 0) {
              const prompt = part.tool === "question" ? QUESTION_ATTACHMENT_PROMPT : SYNTHETIC_ATTACHMENT_PROMPT
              media.push(...extractedMedia.map((attachment) => ({ prompt, attachment })))
            }
            const finalAttachments = attachments.filter(
              (a) => !isMedia(a.mime) || (part.tool !== "question" && supportsMediaInToolResult(a)),
            )

            const output =
              finalAttachments.length > 0
                ? {
                    text: outputText,
                    attachments: finalAttachments,
                  }
                : outputText

            assistantMessage.parts.push({
              type: ("tool-" + part.tool) as `tool-${string}`,
              state: "output-available",
              toolCallId: part.callID,
              input: part.state.input,
              output,
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
          }
          if (part.state.status === "error") {
            const interrupted = part.state.metadata?.interrupted === true
            const recovery = interrupted ? interruptedTaskRecovery(part) : undefined
            if (recovery) {
              yield* log.info("preserving interrupted task session in model output", {
                parentSessionID: part.sessionID,
                messageID: part.messageID,
                callID: part.callID,
                taskSessionID: part.state.metadata?.sessionId,
                persistedState: "error",
              })
            }
            const preserved = interrupted ? part.state.metadata?.output : undefined
            const output = typeof preserved === "string" ? withInterruptedTaskRecovery(part, preserved) : undefined
            if (typeof output === "string") {
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-available",
                toolCallId: part.callID,
                input: part.state.input,
                output,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            } else {
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-error",
                toolCallId: part.callID,
                input: part.state.input,
                errorText: interrupted ? withInterruptedTaskRecovery(part, part.state.error) : part.state.error,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            }
          }
          // Handle pending/running tool calls to prevent dangling tool_use blocks
          // Anthropic/Claude APIs require every tool_use to have a corresponding tool_result
          if (part.state.status === "pending" || part.state.status === "running") {
            const recovery = interruptedTaskRecovery(part)
            if (recovery) {
              yield* log.info("preserving active task session in interrupted model output", {
                parentSessionID: part.sessionID,
                messageID: part.messageID,
                callID: part.callID,
                taskSessionID: part.state.status === "running" ? part.state.metadata?.sessionId : undefined,
                persistedState: part.state.status,
              })
            }
            assistantMessage.parts.push({
              type: ("tool-" + part.tool) as `tool-${string}`,
              state: "output-error",
              toolCallId: part.callID,
              input: part.state.input,
              errorText: withInterruptedTaskRecovery(part, "[Tool execution was interrupted]"),
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
          }
        }
        if (part.type === "reasoning") {
          if (skipReasoning) {
            yield* log.info("skipping interrupted reasoning replay", {
              messageID: msg.info.id,
              partID: part.id,
              differentModel,
              reason: msg.info.error ? "assistant-error" : "unfinished-reasoning",
            })
            continue
          }
          if (differentModel && !part.text) continue
          if (differentModel) {
            yield* log.info("replaying reasoning without model-scoped metadata", {
              messageID: msg.info.id,
              partID: part.id,
              providerID: model.providerID,
              modelID: model.id,
            })
          }
          assistantMessage.parts.push({
            type: "reasoning",
            text: part.text,
            ...(differentModel ? {} : { providerMetadata: part.metadata }),
          })
        }
      }
      if (assistantMessage.parts.length > 0) {
        result.push(assistantMessage)
        // Inject pending media as a user message for providers that don't support
        // media (images, PDFs) in tool results
        for (let i = 0; i < media.length; ) {
          const prompt = media[i]!.prompt
          const group: ExtractedMedia[] = []
          while (i < media.length && media[i]!.prompt === prompt) {
            group.push(media[i]!)
            i++
          }
          result.push({
            id: MessageID.ascending(),
            role: "user",
            parts: [
              {
                type: "text" as const,
                text: prompt,
              },
              ...group.map(({ attachment }) => ({
                type: "file" as const,
                url: normalizeDataUrl(attachment.url, attachment.mime),
                mediaType: attachment.mime,
                filename: attachment.filename,
              })),
            ],
          })
        }
      }
    }
  }

  const tools = Object.fromEntries(Array.from(toolNames).map((toolName) => [toolName, { toModelOutput }]))

  return yield* Effect.promise(() =>
    convertToModelMessages(
      result.filter((msg) => msg.parts.some((part) => part.type !== "step-start")),
      {
        //@ts-expect-error (convertToModelMessages expects a ToolSet but only actually needs tools[name]?.toModelOutput)
        tools,
      },
    ),
  )
})

export function toModelMessages(
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number },
): Promise<ModelMessage[]> {
  return Effect.runPromise(toModelMessagesEffect(input, model, options).pipe(Effect.provide(EffectLogger.layer)))
}

export const page = Effect.fn("MessageV2.page")(function* (input: {
  sessionID: SessionID
  limit: number
  before?: string
  includeMissingParents?: boolean
}) {
  const before = input.before ? cursor.decode(input.before) : undefined
  const where = before
    ? and(eq(MessageTable.session_id, input.sessionID), older(before))
    : eq(MessageTable.session_id, input.sessionID)
  const rows = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(where)
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(input.limit + 1)
      .all(),
  )
  if (rows.length === 0) {
    const row = Database.use((db) =>
      db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, input.sessionID)).get(),
    )
    if (!row) return yield* new NotFoundError({ message: `Session not found: ${input.sessionID}` })
    return {
      items: [] as WithParts[],
      more: false,
    }
  }

  const more = rows.length > input.limit
  const slice = more ? rows.slice(0, input.limit) : rows
  const items = hydrate(slice)
  items.reverse()
  if (input.includeMissingParents) {
    const present = new Set(items.map((item) => item.info.id))
    const missingParentIDs = [
      ...new Set(
        items.flatMap((item) =>
          item.info.role === "assistant" && item.info.parentID && !present.has(item.info.parentID)
            ? [item.info.parentID]
            : [],
        ),
      ),
    ]
    if (missingParentIDs.length > 0) {
      const parentRows = Database.use((db) =>
        db
          .select()
          .from(MessageTable)
          .where(and(eq(MessageTable.session_id, input.sessionID), inArray(MessageTable.id, missingParentIDs)))
          .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
          .all(),
      )
      const parents = hydrate(parentRows).filter((item) => item.info.role === "user")
      if (parents.length > 0) items.unshift(...parents)
    }
  }
  const tail = slice.at(-1)
  return {
    items,
    more,
    cursor: more && tail ? cursor.encode({ id: tail.id, time: tail.time_created }) : undefined,
  }
})

/**
 * Removes inline media data URLs (`data:image/*`, `data:application/pdf`) from
 * completed tool part `state.attachments`. Used by HTTP pagination responses so
 * clients don't download megabytes of hidden media when paging a session;
 * full-history and single-message reads stay complete.
 *
 * Pure: never mutates the input — untouched items/parts keep their references.
 * `bytes` is the approximate payload size (data URL character count) removed.
 */
export function stripInlineMediaAttachments(items: WithParts[]): {
  items: WithParts[]
  stripped: number
  bytes: number
} {
  let stripped = 0
  let bytes = 0
  const next = items.map((item) => {
    let changed = false
    const parts = item.parts.map((part) => {
      if (part.type !== "tool") return part
      const state = part.state
      if (state.status !== "completed" || !state.attachments?.length) return part
      const keep = state.attachments.filter(
        (attachment) => !(isMedia(attachment.mime) && attachment.url.startsWith("data:")),
      )
      if (keep.length === state.attachments.length) return part
      for (const attachment of state.attachments) {
        if (isMedia(attachment.mime) && attachment.url.startsWith("data:")) {
          stripped++
          bytes += attachment.url.length
        }
      }
      changed = true
      const nextState = { ...state }
      if (keep.length > 0) nextState.attachments = keep
      else delete nextState.attachments
      return { ...part, state: nextState }
    })
    if (!changed) return item
    return { ...item, parts }
  })
  return { items: next, stripped, bytes }
}

/**
 * Lightweight navigation index for a session's user turns. This deliberately
 * bypasses the mixed-message history cursor: callers can populate navigation
 * without hydrating assistant turns or mutating timeline pagination state.
 */
export const userIndex = Effect.fn("MessageV2.userIndex")(function* (sessionID: SessionID) {
  const rows = Database.use((db) =>
    db
      .select({
        id: MessageTable.id,
        sessionID: MessageTable.session_id,
        created: MessageTable.time_created,
        agent: sql<string | null>`json_extract(${MessageTable.data}, '$.agent')`,
        providerID: sql<string | null>`json_extract(${MessageTable.data}, '$.model.providerID')`,
        modelID: sql<string | null>`json_extract(${MessageTable.data}, '$.model.modelID')`,
        variant: sql<string | null>`json_extract(${MessageTable.data}, '$.model.variant')`,
      })
      .from(MessageTable)
      .where(and(eq(MessageTable.session_id, sessionID), sql`json_extract(${MessageTable.data}, '$.role') = 'user'`))
      .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
      .all(),
  )
  if (rows.length === 0) {
    const row = Database.use((db) =>
      db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
    )
    if (!row) return yield* new NotFoundError({ message: `Session not found: ${sessionID}` })
    return [] as UserIndexItem[]
  }

  const ids = rows.map((row) => row.id)
  const previewRows = Array.from({ length: Math.ceil(ids.length / 500) }, (_, page) =>
    Database.use((db) =>
      db
        .select({
          messageID: PartTable.message_id,
          type: sql<string>`json_extract(${PartTable.data}, '$.type')`,
          text: sql<string | null>`json_extract(${PartTable.data}, '$.text')`,
          synthetic: sql<number | null>`json_extract(${PartTable.data}, '$.synthetic')`,
          ignored: sql<number | null>`json_extract(${PartTable.data}, '$.ignored')`,
          command: sql<string | null>`json_extract(${PartTable.data}, '$.command')`,
          kind: sql<string | null>`json_extract(${PartTable.data}, '$.metadata.kind')`,
          url: sql<string | null>`json_extract(${PartTable.data}, '$.url')`,
          tool: sql<string | null>`json_extract(${PartTable.data}, '$.tool')`,
          status: sql<string | null>`json_extract(${PartTable.data}, '$.state.status')`,
          commentPath: sql<string | null>`json_extract(${PartTable.data}, '$.metadata.opencodeComment.path')`,
          commentText: sql<string | null>`json_extract(${PartTable.data}, '$.metadata.opencodeComment.comment')`,
        })
        .from(PartTable)
        .where(inArray(PartTable.message_id, ids.slice(page * 500, (page + 1) * 500)))
        .orderBy(PartTable.message_id, PartTable.time_created, PartTable.id)
        .all(),
    ),
  ).flat()
  const previewByMessage = new Map<string, string>()
  const visibleMessageIDs = new Set<string>()
  const rowsByMessage = new Map<string, typeof previewRows>()
  for (const row of previewRows) {
    const parts = rowsByMessage.get(row.messageID)
    if (parts) parts.push(row)
    else rowsByMessage.set(row.messageID, [row])
  }
  for (const id of ids) {
    const parts = rowsByMessage.get(id) ?? []
    const visibleSynthetic = parts.find((row) => {
      if (row.type !== "text" || !row.synthetic) return false
      if (row.kind === "skill-template") return true
      return isInjectionKind(row.kind) || isLegacyBackgroundShellInjection(row.text ?? "")
    })
    const visibleComment = parts.find(
      (row) =>
        row.type === "text" &&
        !!row.synthetic &&
        ((typeof row.commentPath === "string" && typeof row.commentText === "string") ||
          /^The user made the following comment regarding (?:this file|line \d+|lines \d+ through \d+) of .+?: [\s\S]+$/.test(
            row.text ?? "",
          )),
    )
    const normalText = parts.find((row) => row.type === "text" && !row.synthetic && (row.text?.length ?? 0) > 0)
    const attachment = parts.find((row) => row.type === "file" && row.url?.startsWith("data:"))
    const tool = parts.find((row) => {
      if (row.type !== "tool") return false
      const name = row.tool?.trim().toLowerCase()
      if (name === "todowrite" || name === "todoread") return false
      return name !== "question" || row.status !== "pending"
    })
    if (!visibleSynthetic && !visibleComment && !normalText && !attachment && !tool) continue

    visibleMessageIDs.add(id)
    const command = parts.find((row) => row.kind === "command-invocation" && row.text?.trim())?.text?.trim()
    const subtask = parts.find((row) => row.type === "subtask" && row.command?.trim())?.command?.trim()
    const normal = parts
      .filter((row) => row.type === "text" && !row.synthetic && !row.ignored && row.text?.trim())
      .sort((a, b) => (b.text?.length ?? 0) - (a.text?.length ?? 0))[0]?.text
    const value =
      command ??
      (subtask ? `/${subtask}` : undefined) ??
      normal ??
      visibleSynthetic?.text ??
      visibleComment?.text ??
      "[attachment]"
    previewByMessage.set(id, value.replace(/\s+/g, " ").trim().slice(0, 500))
  }
  const items = rows
    .filter((row) => visibleMessageIDs.has(row.id))
    .map((row) => ({
      id: row.id,
      sessionID: row.sessionID,
      time: { created: row.created },
      preview: previewByMessage.get(row.id) ?? "[attachment]",
      agent: row.agent ?? undefined,
      model:
        row.providerID && row.modelID
          ? {
              providerID: ProviderID.make(row.providerID),
              modelID: ModelID.make(row.modelID),
              variant: row.variant ?? undefined,
            }
          : undefined,
    }))
  yield* log.info("loaded user message index", { sessionID, candidates: rows.length, count: items.length })
  return items
})

export function* stream(sessionID: SessionID) {
  const size = 50
  let before: string | undefined
  while (true) {
    const next = Effect.runSync(
      page({ sessionID, limit: size, before }).pipe(
        Effect.catchIf(NotFoundError.isInstance, () =>
          Effect.succeed({ items: [] as WithParts[], more: false, cursor: undefined }),
        ),
      ),
    )
    if (next.items.length === 0) break
    for (let i = next.items.length - 1; i >= 0; i--) {
      yield next.items[i]
    }
    if (!next.more || !next.cursor) break
    before = next.cursor
  }
}

export function parts(message_id: MessageID) {
  const rows = Database.use((db) =>
    db
      .select()
      .from(PartTable)
      .where(eq(PartTable.message_id, message_id))
      .orderBy(PartTable.time_created, PartTable.id)
      .all(),
  )
  return rows.map(part)
}

export const get = Effect.fn("MessageV2.get")(function* (input: { sessionID: SessionID; messageID: MessageID }) {
  const row = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(and(eq(MessageTable.id, input.messageID), eq(MessageTable.session_id, input.sessionID)))
      .get(),
  )
  if (!row) return yield* new NotFoundError({ message: `Message not found: ${input.messageID}` })
  return {
    info: info(row),
    parts: parts(input.messageID),
  }
})

export function filterCompacted(msgs: Iterable<WithParts>) {
  const result = [] as WithParts[]
  const completed = new Set<string>()
  let retain: MessageID | undefined
  for (const msg of msgs) {
    result.push(msg)
    if (retain) {
      if (msg.info.id === retain) break
      continue
    }
    if (msg.info.role === "user" && completed.has(msg.info.id)) {
      const part = msg.parts.find((item): item is CompactionPart => item.type === "compaction")
      if (!part) continue
      if (!part.tail_start_id) break
      retain = part.tail_start_id
      if (msg.info.id === retain) break
      continue
    }
    if (msg.info.role === "user" && completed.has(msg.info.id) && msg.parts.some((part) => part.type === "compaction"))
      break
    if (msg.info.role === "assistant" && msg.info.summary && msg.info.finish && !msg.info.error)
      completed.add(msg.info.parentID)
  }
  result.reverse()
  const compactionIndex = result.findLastIndex(
    (msg) =>
      msg.info.role === "user" &&
      msg.parts.some((item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined),
  )
  const compaction = result[compactionIndex]
  const part = compaction?.parts.find(
    (item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined,
  )
  const summaryIndex = compaction
    ? result.findIndex(
        (msg, index) =>
          index > compactionIndex &&
          msg.info.role === "assistant" &&
          msg.info.summary &&
          msg.info.parentID === compaction.info.id,
      )
    : -1
  const tailIndex = part?.tail_start_id ? result.findIndex((msg) => msg.info.id === part.tail_start_id) : -1
  if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex) {
    return [
      ...result.slice(compactionIndex, summaryIndex + 1),
      ...result.slice(tailIndex, compactionIndex),
      ...result.slice(summaryIndex + 1),
    ]
  }
  return result
}

export const filterCompactedEffect = Effect.fnUntraced(function* (sessionID: SessionID) {
  return filterCompacted(stream(sessionID))
})

// filterCompacted reorders messages for model consumption
// ([compaction-user, summary, ...retained tail..., continue-user]), so array
// position is not chronological. Message IDs are not a reliable clock either:
// the 48-bit timestamp*4096 encoding wrapped on 2026-08-14, so a later user
// message can have a smaller id than an earlier assistant. Order by
// time.created, then id. tasks are compaction/subtask/consult parts attached
// to user messages newer than the latest finished assistant.
export type ConsultTask = {
  type: "consult"
  name: "gpt-pro"
}

export type PendingTask = CompactionPart | SubtaskPart | ConsultTask

export function compareMessageInfo(
  a: { id: string; time?: { created?: number } },
  b: { id: string; time?: { created?: number } },
) {
  const createdA = a.time?.created
  const createdB = b.time?.created
  if (typeof createdA === "number" && typeof createdB === "number" && createdA !== createdB) {
    return createdA < createdB ? -1 : 1
  }
  if (a.id < b.id) return -1
  if (a.id > b.id) return 1
  return 0
}

export function latest(msgs: WithParts[]) {
  let user: User | undefined
  let assistant: Assistant | undefined
  let finished: Assistant | undefined
  for (const msg of msgs) {
    const info = msg.info
    if (info.role === "user" && (!user || compareMessageInfo(info, user) > 0)) user = info
    if (info.role === "assistant" && (!assistant || compareMessageInfo(info, assistant) > 0)) assistant = info
    if (info.role === "assistant" && info.finish && (!finished || compareMessageInfo(info, finished) > 0))
      finished = info
  }
  const tasks = msgs.flatMap((m): PendingTask[] => {
    if (finished && compareMessageInfo(m.info, finished) <= 0) return []
    return m.parts.flatMap((p): PendingTask[] => {
      if (p.type === "compaction" || p.type === "subtask") return [p]
      // Browser-based GPT-Pro is a distinct direct flow; CLI/ACP mentions are model guidance.
      if (p.type === "agent" && p.name === "gpt-pro") {
        return [{ type: "consult", name: p.name }]
      }
      return []
    })
  })
  return { user, assistant, finished, tasks }
}

export function fromError(
  e: unknown,
  ctx: { providerID: ProviderID; aborted?: boolean },
): NonNullable<Assistant["error"]> {
  switch (true) {
    case e instanceof DOMException && e.name === "AbortError":
      return new AbortedError(
        { message: e.message },
        {
          cause: e,
        },
      ).toObject()
    case OutputLengthError.isInstance(e):
      return e
    case LoadAPIKeyError.isInstance(e):
      return new AuthError(
        {
          providerID: ctx.providerID,
          message: e.message,
        },
        { cause: e },
      ).toObject()
    case (e as SystemError)?.code === "ECONNRESET":
      return new APIError(
        {
          message: "Connection reset by server",
          isRetryable: true,
          metadata: {
            code: (e as SystemError).code ?? "",
            syscall: (e as SystemError).syscall ?? "",
            message: (e as SystemError).message ?? "",
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof Error && (e as FetchDecompressionError).code === "ZlibError":
      if (ctx.aborted) {
        return new AbortedError({ message: e.message }, { cause: e }).toObject()
      }
      return new APIError(
        {
          message: "Response decompression failed",
          isRetryable: true,
          metadata: {
            code: (e as FetchDecompressionError).code,
            message: e.message,
          },
        },
        { cause: e },
      ).toObject()
    case APICallError.isInstance(e):
      const parsed = ProviderError.parseAPICallError({
        providerID: ctx.providerID,
        error: e,
      })
      if (parsed.type === "context_overflow") {
        return new ContextOverflowError(
          {
            message: parsed.message,
            responseBody: parsed.responseBody,
          },
          { cause: e },
        ).toObject()
      }

      return new APIError(
        {
          message: parsed.message,
          statusCode: parsed.statusCode,
          isRetryable: parsed.isRetryable,
          responseHeaders: parsed.responseHeaders,
          responseBody: parsed.responseBody,
          metadata: parsed.metadata,
        },
        { cause: e },
      ).toObject()
    case e instanceof Error:
      return new NamedError.Unknown({ message: errorMessage(e) }, { cause: e }).toObject()
    default:
      try {
        const parsed = ProviderError.parseStreamError(e)
        if (parsed) {
          if (parsed.type === "context_overflow") {
            return new ContextOverflowError(
              {
                message: parsed.message,
                responseBody: parsed.responseBody,
              },
              { cause: e },
            ).toObject()
          }
          return new APIError(
            {
              message: parsed.message,
              isRetryable: parsed.isRetryable,
              responseBody: parsed.responseBody,
            },
            {
              cause: e,
            },
          ).toObject()
        }
      } catch {}
      return new NamedError.Unknown({ message: JSON.stringify(e) }, { cause: e }).toObject()
  }
}

export * as MessageV2 from "./message-v2"
