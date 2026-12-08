import { describe, expect, test } from "bun:test"
import { ToolExposure } from "@/agent-backend/tool-exposure"
import { McpServers } from "@/agent-backend/mcp-servers"

describe("tool exposure", () => {
  test("only listed ids are exposable and shell-like tools never are", () => {
    for (const id of ["bash", "edit", "write", "apply_patch", "task"]) expect(ToolExposure.isExposable(id)).toBe(false)
    for (const id of ["present_file", "present_diagram", "present_task", "task_list", "codex_consult"])
      expect(ToolExposure.isExposable(id)).toBe(true)
  })

  test("allowedTools drops unknown ids, deduplicates and defaults to nothing", () => {
    expect(ToolExposure.allowedTools({ selected: undefined, nested: false })).toEqual([])
    expect(
      ToolExposure.allowedTools({ selected: ["present_file", "bash", "present_file", "task_list"], nested: false }),
    ).toEqual(["present_file", "task_list"])
  })

  test("consult tools are withheld when nested", () => {
    const selected = ["present_file", "codex_consult", "gpt_pro_consult", "question"]
    expect(ToolExposure.allowedTools({ selected, nested: false })).toEqual(selected)
    expect(ToolExposure.allowedTools({ selected, nested: true })).toEqual(["present_file", "question"])
  })

  test("every exposable id belongs to exactly one group", () => {
    const ids = ToolExposure.EXPOSABLE_TOOLS.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe("opencode-tools MCP entry", () => {
  const target = { advisor: "claude", sessionID: "ses_1", directory: "/tmp/work", tools: ["present_file"] }

  test("is omitted without selected tools or a known server address", () => {
    McpServers.setBridgeBaseUrl(new URL("http://0.0.0.0:4096"))
    expect(McpServers.acpMcpServers({ servers: undefined, bridge: { ...target, tools: [] } })).toEqual([])
    expect(McpServers.acpMcpServers({ servers: undefined, bridge: { ...target, tools: undefined } })).toEqual([])
    expect(McpServers.acpMcpServers({ servers: undefined })).toEqual([])
  })

  test("is added ahead of configured servers, survives allow=false and points at loopback", () => {
    McpServers.setBridgeBaseUrl(new URL("http://0.0.0.0:4096"))
    const servers = McpServers.acpMcpServers({
      servers: { docs: { type: "local", command: ["docs-mcp"] } },
      allow: false,
      bridge: { ...target, depth: 1 },
    })
    expect(servers.map((item) => item.name)).toEqual(["opencode-tools"])
    const bridge = servers[0] as { args: string[]; env: Array<{ name: string; value: string }> }
    expect(bridge.args.at(-1)).toBe("agent-tools-bridge")
    const env = Object.fromEntries(bridge.env.map((item) => [item.name, item.value]))
    expect(env).toMatchObject({
      OPENCODE_BRIDGE_URL: "http://127.0.0.1:4096",
      OPENCODE_BRIDGE_ADVISOR: "claude",
      OPENCODE_BRIDGE_SESSION: "ses_1",
      OPENCODE_BRIDGE_DIRECTORY: "/tmp/work",
      OPENCODE_BRIDGE_DEPTH: "1",
    })
    const both = McpServers.acpMcpServers({
      servers: { docs: { type: "local", command: ["docs-mcp"] } },
      bridge: target,
    })
    expect(both.map((item) => item.name)).toEqual(["opencode-tools", "docs"])
  })
})
