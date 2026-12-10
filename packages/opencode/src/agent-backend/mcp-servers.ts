import type { AgentCapabilities, McpServer } from "@agentclientprotocol/sdk"
import * as Log from "@opencode-ai/core/util/log"
import type { ConfigMCP } from "@/config/mcp"
import { MathSpawn } from "@/math/spawn"
import { BRIDGE_ENV } from "./tool-bridge-env"
import { BRIDGE_SERVER_NAME } from "./tool-exposure"

const log = Log.create({ service: "agent-backend.mcp" })

export type McpConfig = Record<string, ConfigMCP.Info | { enabled: boolean }>

let bridgeBaseUrl: string | undefined

/** Called once the sidecar knows where it listens; the stdio bridge connects back to this origin. */
export function setBridgeBaseUrl(url: URL) {
  const host =
    url.hostname === "0.0.0.0" || url.hostname === "::" || url.hostname === "[::]" ? "127.0.0.1" : url.hostname
  bridgeBaseUrl = `${url.protocol}//${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${url.port}`
  log.info(`bridge base url set url=${bridgeBaseUrl}`)
}

export type BridgeTarget = {
  advisor: string
  sessionID: string
  directory: string
  /** Nesting level: 0 for a user-facing session, +1 for every consultation started through the bridge. */
  depth?: number
  /** Saved `agent_backends.<advisor>.tools`; empty or missing means the bridge is not offered. */
  tools: readonly string[] | undefined
  /** Channel connection token, forwarded by the bridge with every tools/call. */
  connection?: string
}

/** The `opencode-tools` stdio MCP server that proxies selected OpenCode tools back into this sidecar. */
export function bridgeMcpServer(target: BridgeTarget | undefined): McpServer | undefined {
  if (!target?.tools?.length) return undefined
  if (!bridgeBaseUrl) {
    log.warn(`bridge skipped advisor=${target.advisor} reason=no-base-url`)
    return undefined
  }
  try {
    const [command, ...args] = MathSpawn.selfArgv(["agent-tools-bridge"])
    const env: Array<{ name: string; value: string }> = [
      { name: BRIDGE_ENV.url, value: bridgeBaseUrl },
      { name: BRIDGE_ENV.advisor, value: target.advisor },
      { name: BRIDGE_ENV.session, value: target.sessionID },
      { name: BRIDGE_ENV.directory, value: target.directory },
      { name: BRIDGE_ENV.depth, value: String(target.depth ?? 0) },
      ...(target.connection ? [{ name: BRIDGE_ENV.connection, value: target.connection }] : []),
    ]
    const password = process.env["OPENCODE_SERVER_PASSWORD"]
    if (password) {
      env.push({ name: BRIDGE_ENV.password, value: password })
      env.push({ name: BRIDGE_ENV.username, value: process.env["OPENCODE_SERVER_USERNAME"] || "opencode" })
    }
    log.info(
      `bridge offered advisor=${target.advisor} session=${target.sessionID} tools=${target.tools.length} command=${command}`,
    )
    return { name: BRIDGE_SERVER_NAME, command, args, env }
  } catch (error) {
    log.warn(`bridge skipped advisor=${target.advisor} reason=${String(error)}`)
    return undefined
  }
}

/**
 * Translate OpenCode MCP configuration into ACP `mcpServers`.
 * OAuth-protected remote servers are skipped: ACP has no client-side OAuth flow.
 */
export function acpMcpServers(input: {
  servers: McpConfig | undefined
  allow?: "all" | string[] | false
  capabilities?: AgentCapabilities | null
  bridge?: BridgeTarget
}): McpServer[] {
  const allow = input.allow ?? "all"
  const bridge = bridgeMcpServer(input.bridge)
  if (allow === false || !input.servers) return bridge ? [bridge] : []
  const allowed = allow === "all" ? undefined : new Set(allow)
  const out: McpServer[] = bridge ? [bridge] : []
  const skipped: string[] = []
  for (const [name, value] of Object.entries(input.servers)) {
    if (allowed && !allowed.has(name)) continue
    if (!("type" in value)) {
      skipped.push(`${name}:legacy`)
      continue
    }
    if (value.enabled === false) {
      skipped.push(`${name}:disabled`)
      continue
    }
    if (value.type === "local") {
      const [command, ...args] = value.command
      if (!command) {
        skipped.push(`${name}:empty-command`)
        continue
      }
      out.push({
        name,
        command,
        args,
        env: Object.entries(value.environment ?? {}).map(([key, val]) => ({ name: key, value: val })),
      })
      continue
    }
    if (value.oauth) {
      skipped.push(`${name}:oauth`)
      continue
    }
    const type = input.capabilities?.mcpCapabilities?.http
      ? ("http" as const)
      : input.capabilities?.mcpCapabilities?.sse
        ? ("sse" as const)
        : undefined
    if (!type) {
      skipped.push(`${name}:transport`)
      continue
    }
    out.push({
      name,
      type,
      url: value.url,
      headers: Object.entries(value.headers ?? {}).map(([key, val]) => ({ name: key, value: val })),
    })
  }
  log.info(
    `exposed count=${out.length} names=${out.map((item) => item.name).join(",") || "none"} skipped=${skipped.join(",") || "none"}`,
  )
  return out
}

export * as McpServers from "./mcp-servers"
