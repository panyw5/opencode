/**
 * Environment contract between the sidecar (which writes it into the ACP
 * `mcpServers` entry) and the stdio bridge process spawned by the external agent.
 */
export const BRIDGE_ENV = {
  url: "OPENCODE_BRIDGE_URL",
  advisor: "OPENCODE_BRIDGE_ADVISOR",
  session: "OPENCODE_BRIDGE_SESSION",
  directory: "OPENCODE_BRIDGE_DIRECTORY",
  depth: "OPENCODE_BRIDGE_DEPTH",
  /** Per agent process token; lets the sidecar refuse calls from a retired connection. */
  connection: "OPENCODE_BRIDGE_CONNECTION",
  username: "OPENCODE_BRIDGE_USERNAME",
  password: "OPENCODE_BRIDGE_PASSWORD",
} as const
