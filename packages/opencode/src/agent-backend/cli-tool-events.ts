import type { AgentEvent } from "./backend"
import type { CliAdvisor } from "./cli-protocol"

type Row = Record<string, unknown>
function row(value: unknown): Row {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : {}
}
function str(value: unknown) {
  return typeof value === "string" ? value : undefined
}

export function display(value: unknown) {
  return (str(value) ?? "").slice(0, 16384)
    .replace(/((?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*)(?:Bearer\s+)?[^\s,]+/gi, "$1[redacted]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|Bearer\s+\S+)/gi, "[redacted]")
}

function output(value: unknown): string {
  if (Array.isArray(value)) return value.slice(0, 32).map(part => display(row(part).text ?? row(row(part).content).text)).join("\n").slice(0, 16384)
  const item = row(value)
  return display(item.text ?? item.output ?? item.stdout ?? value)
}

/** Observe the CLI's tool calls. Only selected display fields reach the transcript. */
export function createCliToolEvents(advisor: CliAdvisor) {
  const items = new Map<string, AgentEvent>()
  let revision = 0
  function update(raw: unknown, name: unknown, args: unknown, status: string, result?: unknown) {
    const id = str(raw)
    if (!id || id.length > 256 || (!items.has(id) && items.size >= 512)) return
    const old = items.get(id)
    if (old?.status === "completed" || old?.status === "error") return
    const input = row(args)
    const tool = str(name) ?? "Tool"
    const command = /^(bash|shell|execute|command_execution|run_command|run_terminal_command|terminal)$/i.test(tool)
    const subject = display(command ? input.command : input.file_path ?? input.path ?? input.filePath ?? input.pattern)
    const title = old?.title ?? display([tool, subject].filter(Boolean).join(" · ")).split("\n")[0].slice(0, 200)
    const text = output(result) || old?.text
    items.set(id, { id: `cli-tool:${id}`, kind: old?.kind ?? (command ? "command" : "tool_use"), title, text, status })
    revision++
  }
  function push(raw: Row) {
    // Kiro wraps ACP session updates in its stream-json envelope.
    const event = advisor === "kiro" ? (raw.type === "sessionUpdate" ? row(row(row(raw.data).update)) : {}) : raw
    const type = advisor === "kiro" ? event.sessionUpdate : event.type
    if (advisor === "codex") {
      const item = row(event.item)
      if (!str(type)?.startsWith("item.") || !["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(str(item.type) ?? "")) return
      const changes = Array.isArray(item.changes) ? item.changes.map(c => display(row(c).path)).join("\n") : undefined
      const failed = item.status === "failed" || item.error != null || (typeof item.exit_code === "number" && item.exit_code !== 0)
      update(item.id, item.tool ?? item.type, item, failed ? "error" : type === "item.completed" ? "completed" : "running", item.aggregated_output ?? changes ?? row(item.result).content ?? row(item.error).message)
      return
    }
    if (advisor === "claude" || advisor === "codebuddy") {
      if (type !== "assistant" && type !== "user") return
      const blocks = row(event.message).content
      if (!Array.isArray(blocks)) return
      for (const value of blocks) {
        const block = row(value)
        if (block.type === "tool_use") update(block.id, block.name, block.input, "running")
        if (block.type === "tool_result") update(block.tool_use_id, undefined, undefined, block.is_error ? "error" : "completed", block.content)
      }
      return
    }
    if (advisor === "copilot") {
      const data = row(event.data)
      if (type === "tool.execution_start") update(data.toolCallId, data.toolName, data.arguments, "running")
      if (type === "tool.execution_complete")
        update(data.toolCallId, undefined, undefined, data.success === false ? "error" : "completed", row(data.result).content ?? row(data.error).message)
      return
    }
    if (advisor === "pi") {
      if (type === "tool_execution_start") update(event.toolCallId, event.toolName, event.args, "running")
      if (type === "tool_execution_update") update(event.toolCallId, event.toolName, event.args, "running", row(event.partialResult).content)
      if (type === "tool_execution_end") update(event.toolCallId, event.toolName, event.args, event.isError ? "error" : "completed", row(event.result).content)
      return
    }
    if (!["tool_call", "tool", "tool_use", "tool_result", "tool_call_update", "tool_execution_phase_changed"].includes(str(type) ?? "")) return
    const payload = { ...event, ...row(event.payload) }
    const tool = row(payload.toolUse ?? payload.tool_use)
    const id = tool.id ?? payload.toolCallId ?? payload.callId ?? payload.toolUseId ?? payload.tool_use_id ?? payload.id
    const exit = row(payload.rawOutput).exit_code ?? row(payload.result).exitCode ?? payload.exitCode
    const failed = payload.isError || payload.is_error || payload.error || payload.status === "failed" || payload.status === "error" || (typeof exit === "number" && exit !== 0)
    const done = type === "tool_result" || payload.status === "completed"
    update(id, tool.name ?? payload.toolName ?? payload.tool ?? payload.name ?? payload.title,
      tool.input ?? payload.rawInput ?? payload.input, failed ? "error" : done ? "completed" : "running",
      payload.result ?? row(payload.rawOutput).output_for_prompt ?? payload.content ?? payload.output ?? payload.text)
  }
  return { push(event: Row) {
    const before = revision
    push(event)
    return revision !== before
  }, snapshot: () => [...items.values()] }
}
