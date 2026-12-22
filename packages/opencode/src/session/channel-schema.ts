import { Schema } from "effect"
import { Advisor } from "./external-schema"

/**
 * Session-level external agent binding. Native IDs belong to one transport.
 */
export const SessionChannel = Schema.Struct({
  kind: Schema.Literals(["acp", "cli"]),
  advisor: Advisor,
  /** Optional account/profile identifier (e.g. Antigravity multi-account profile id). */
  profileID: Schema.optional(Schema.String),
  /** ACP-side model id. The external agent owns model selection. */
  model: Schema.optional(Schema.String),
  /** ACP session mode or the explicit CLI permission mode. Legacy CLI sessions are restricted. */
  mode: Schema.optional(Schema.String),
  /** Agent-side session id used to resume with session/load. */
  acpSessionID: Schema.optional(Schema.String),
  cliSessionID: Schema.optional(Schema.String),
}).annotate({ identifier: "SessionChannel" })
export type SessionChannel = Schema.Schema.Type<typeof SessionChannel>

export const ChannelOption = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
})

/** A slash command the ACP agent advertises via available_commands_update. */
export const ChannelCommand = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  /** Placeholder text the agent suggests for the command argument. */
  hint: Schema.optional(Schema.String),
}).annotate({ identifier: "ChannelCommand" })

export const ChannelOptions = Schema.Struct({
  advisor: Advisor,
  model: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
  models: Schema.Array(ChannelOption),
  modes: Schema.Array(ChannelOption),
  commands: Schema.Array(ChannelCommand),
  /** Both ACP session/list and session/load are required for importing a session. */
  sessionImport: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "ChannelOptions" })
export type ChannelOptions = Schema.Schema.Type<typeof ChannelOptions>

export const ChannelUpdateInput = Schema.Struct({
  model: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
}).annotate({ identifier: "ChannelUpdateInput" })
export type ChannelUpdateInput = Schema.Schema.Type<typeof ChannelUpdateInput>

/** An existing agent-side session returned by ACP session/list. */
export const AgentSession = Schema.Struct({
  id: Schema.String,
  title: Schema.optional(Schema.String),
  cwd: Schema.String,
  updated: Schema.optional(Schema.String),
}).annotate({ identifier: "AgentSession" })
export type AgentSession = Schema.Schema.Type<typeof AgentSession>

export const AgentSessionList = Schema.Struct({
  /** False when the agent does not advertise the ACP session/list capability. */
  supported: Schema.Boolean,
  /** Whether the agent advertises session/load — required to actually attach a listed session. */
  loadable: Schema.Boolean,
  sessions: Schema.Array(AgentSession),
}).annotate({ identifier: "AgentSessionList" })
export type AgentSessionList = Schema.Schema.Type<typeof AgentSessionList>

/** One replayed message from an agent session history preview. */
export const AgentSessionPreviewMessage = Schema.Struct({
  /** Transcript item kind: user, message, reasoning or tool. */
  kind: Schema.String,
  text: Schema.String,
}).annotate({ identifier: "AgentSessionPreviewMessage" })
export type AgentSessionPreviewMessage = Schema.Schema.Type<typeof AgentSessionPreviewMessage>

export const AgentSessionPreview = Schema.Struct({
  /** False when the agent does not advertise the ACP session/load capability. */
  supported: Schema.Boolean,
  /** The first replayed transcript messages, already truncated. */
  messages: Schema.Array(AgentSessionPreviewMessage),
  /**
   * Set when the agent lists the session but session/load rejects it (e.g. the
   * conversation lives in a different app data store it cannot open). Value is
   * the upstream reason; the session cannot be attached at all.
   */
  unavailable: Schema.optional(Schema.String),
}).annotate({ identifier: "AgentSessionPreview" })
export type AgentSessionPreview = Schema.Schema.Type<typeof AgentSessionPreview>

/** One rate-limit window, credit pool, or balance entry for an ACP agent account. */
export const AgentQuotaWindow = Schema.Struct({
  /** Stable identifier (e.g. "primary", "five_hour", "gemini-weekly", "plan", "balance"). */
  id: Schema.String,
  /** Human-readable label shown in the quota tooltip. */
  label: Schema.String,
  /** Remaining capacity percentage in [0, 100]. */
  remainingPercent: Schema.Number,
  /** Consumed capacity percentage in [0, 100]. */
  usedPercent: Schema.Number,
  /** Optional ISO-8601 reset timestamp. */
  resetAt: Schema.optional(Schema.String),
  /** Optional formatted detail (e.g. credits remaining or currency balance). */
  detail: Schema.optional(Schema.String),
}).annotate({ identifier: "AgentQuotaWindow" })
export type AgentQuotaWindow = Schema.Schema.Type<typeof AgentQuotaWindow>

/** Account-level quota or balance snapshot for an external ACP agent. */
export const AgentQuota = Schema.Struct({
  advisor: Advisor,
  /** True when live quota or balance data was retrieved for this account. */
  available: Schema.Boolean,
  /** Overall health state controlling the status ring color. */
  status: Schema.Literals(["ok", "warning", "critical", "unknown"]),
  /** Primary remaining capacity percentage in [0, 100] driving the ring fill. */
  remainingPercent: Schema.optional(Schema.Number),
  /** Subscription plan or billing tier label when reported by the provider. */
  plan: Schema.optional(Schema.String),
  /** Short primary summary (e.g. "59%" or "¥10.29"). */
  summary: Schema.optional(Schema.String),
  /** Per-window / per-pool breakdown displayed in the hover card. */
  windows: Schema.Array(AgentQuotaWindow),
  /** Epoch milliseconds when this snapshot was collected. */
  checkedAt: Schema.Number,
  /** Diagnostic reason when quota is unavailable. */
  reason: Schema.optional(Schema.String),
}).annotate({ identifier: "AgentQuota" })
export type AgentQuota = Schema.Schema.Type<typeof AgentQuota>
