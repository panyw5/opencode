import { Schema } from "effect"
import { managedAdvisors } from "./catalog"

const NonEmpty = Schema.String.check(Schema.isMinLength(1))

export type AcpPermissionPolicy = "deny" | "opencode"
export type AcpPermissionPolicyInput = AcpPermissionPolicy | "ask"

/** Normalizes legacy `"ask"` configs to `"opencode"` while keeping `"deny"` strict. */
export function normalizeAcpPermissionPolicy(policy?: AcpPermissionPolicyInput): AcpPermissionPolicy {
  return policy === "deny" ? "deny" : "opencode"
}

export const BackendConfig = Schema.Union([
  Schema.Struct({ type: Schema.Literal("cli-json") }),
  Schema.Struct({ type: Schema.Literal("native-rpc") }),
  Schema.Struct({
    type: Schema.Literal("acp"),
    command: Schema.mutable(Schema.NonEmptyArray(NonEmpty)),
    managed: Schema.optional(
      Schema.Struct({
        advisor: Schema.Literals(managedAdvisors),
        version: NonEmpty,
      }),
    ),
    env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    model: Schema.optional(Schema.String),
    mode: Schema.optional(NonEmpty),
    /** `"opencode"` delegates tool permission requests to OpenCode's permission rules; `"ask"` is accepted as a legacy alias. */
    permission: Schema.optional(Schema.Literals(["deny", "opencode", "ask"])),
    /** OpenCode tool ids exposed to this agent through the `opencode-tools` MCP bridge. Omitted or empty exposes nothing. */
    tools: Schema.optional(Schema.mutable(Schema.Array(NonEmpty))),
  }),
])
export type BackendConfig = typeof BackendConfig.Type
export type AcpConfig = Extract<BackendConfig, { type: "acp" }>

export const AgentBackends = Schema.Struct({
  codex: Schema.optional(BackendConfig),
  claude: Schema.optional(BackendConfig),
  grok: Schema.optional(BackendConfig),
  dsh: Schema.optional(BackendConfig),
  pi: Schema.optional(BackendConfig),
  cline: Schema.optional(BackendConfig),
  droid: Schema.optional(BackendConfig),
  qoder: Schema.optional(BackendConfig),
  antigravity: Schema.optional(BackendConfig),
  devin: Schema.optional(BackendConfig),
  kiro: Schema.optional(BackendConfig),
  vibe: Schema.optional(BackendConfig),
  codebuddy: Schema.optional(BackendConfig),
  copilot: Schema.optional(BackendConfig),
})

export const AgentChannels = Schema.Struct({
  /** MCP servers forwarded to channel agents: all configured servers, an allow list, or none. */
  mcp: Schema.optional(Schema.Union([Schema.Literal("all"), Schema.Array(NonEmpty), Schema.Literal(false)])),
  idle_timeout_ms: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  max_processes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  timeout_ms: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
}).annotate({ identifier: "AgentChannels" })
export type AgentChannels = typeof AgentChannels.Type
