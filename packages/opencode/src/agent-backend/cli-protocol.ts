import path from "node:path"

import { cliAdvisors, cliMode, type CliAdvisor } from "@opencode-ai/util/cli-capabilities"
import { builders } from "./cli-builders"
import { droid } from "./cli-droid"
import { kiro } from "./cli-kiro"
import { vibe } from "./cli-vibe"
import { copilot } from "./cli-copilot"
export { cliAdvisors, type CliAdvisor }

export type CommandInput = { advisor: CliAdvisor; cwd: string; prompt: string; sessionID?: string; forkFrom?: string; model?: string; mode?: string; stdin?: boolean; transcript?: string }
type Snapshot = { sessionID?: string; text: string; completed: boolean; error?: string }

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const dshID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

export function validID(advisor: CliAdvisor, id: string) {
  if (advisor === "grok") return builders.grok.validID(id)
  if (advisor === "droid") return droid.validID(id)
  if (advisor === "kiro") return kiro.validID(id)
  if (advisor === "vibe") return vibe.validID(id)
  return id.length <= 160 && id === id.trim() && (advisor === "dsh" ? dshID : uuid).test(id)
}

/** Build literal argv. The caller runs the process in cwd without a shell. */
export function cliCommand({ advisor, cwd, prompt, sessionID, forkFrom, model, mode: requested, stdin, transcript }: CommandInput): string[] {
  const mode = cliMode(advisor, requested)
  if (!cliAdvisors.includes(advisor)) throw new Error("Unsupported CLI advisor")
  if (!path.isAbsolute(cwd) || cwd.includes("\0")) throw new Error("CLI cwd must be an absolute path")
  if (!prompt.trim() || prompt.includes("\0")) throw new Error("Invalid CLI prompt")
  if (model !== undefined && (model !== model.trim() || !/^[\w][\w./:@+-]{0,199}$/.test(model)))
    throw new Error("Invalid CLI model")
  if (sessionID !== undefined && !validID(advisor, sessionID)) throw new Error(`Invalid ${advisor} session ID`)
  if (forkFrom !== undefined && (sessionID !== undefined || (advisor !== "grok" && advisor !== "droid") || !validID(advisor, forkFrom)))
    throw new Error("Invalid CLI fork source")

  switch (advisor) {
    case "grok":
      return [...builders.grok.command({ advisor, cwd, prompt, sessionID, model, mode }), ...(forkFrom ? [`--resume=${forkFrom}`, "--fork-session"] : [])]
    case "kiro":
      return kiro.command({ advisor, cwd, prompt, sessionID, model, mode })
    case "vibe":
      return vibe.command({ advisor, cwd, prompt, sessionID, model, mode, stdin })
    case "copilot":
      return copilot.command({ advisor, cwd, prompt, sessionID, model, mode, stdin })
    case "codebuddy": {
      // CodeBuddy Code's print mode follows Claude Code's stream-json protocol.
      const args = ["codebuddy", "-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages"]
      if (mode === "restricted") args.push("--permission-mode", "dontAsk", "--strict-mcp-config", "--tools", "")
      if (mode === "workspace-write") args.push("--permission-mode", "acceptEdits", "--strict-mcp-config", "--tools", "Read,Glob,Grep,Edit,Write")
      if (mode === "full-access") args.push("--permission-mode", "bypassPermissions")
      if (sessionID) args.push("--resume", sessionID)
      if (model) args.push("--model", model)
      return stdin ? args : [...args, "--", prompt]
    }
    case "droid":
      return [...droid.command({ advisor, cwd, prompt, sessionID, model, mode }), ...(forkFrom ? ["--fork", forkFrom] : [])]
    case "codex": {
      if (!stdin && prompt === "-") throw new Error("Codex reserves '-' for stdin")
      // The exec-level flags also apply to resume.
      const args = ["codex", "exec"]
      if (mode !== "vendor-default") args.push("--sandbox", mode === "full-access" ? "danger-full-access" : mode === "workspace-write" ? mode : "read-only")
      args.push("--skip-git-repo-check", "-C", cwd)
      if (mode !== "vendor-default") args.push("-c", 'approval_policy="never"')
      if (mode === "workspace-write") args.push("-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.writable_roots=[]")
      if (sessionID) args.push("resume")
      args.push("--json")
      if (model) args.push("-m", model)
      return [...args, "--", ...(sessionID ? [sessionID] : []), stdin ? "-" : prompt]
    }
    case "claude": {
      const args = ["claude", "-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages"]
      if (mode === "restricted") args.push("--permission-mode", "dontAsk", "--safe-mode", "--strict-mcp-config", "--tools", "")
      if (mode === "workspace-write") args.push("--permission-mode", "acceptEdits", "--permission-prompts", "none", "--restricted", "--safe-mode", "--strict-mcp-config", "--tools", "Read,Glob,Grep,Edit,Write")
      if (mode === "ask") args.push("--input-format", "stream-json", "--permission-mode", "manual", "--permission-prompt-tool", "stdio", "--safe-mode", "--strict-mcp-config")
      if (mode === "full-access") args.push("--dangerously-skip-permissions")
      if (sessionID) args.push("--resume", sessionID)
      if (model) args.push("--model", model)
      return stdin ? args : [...args, "--", prompt]
    }
    case "pi": {
      // Pi interprets @file as an attachment even after the option separator.
      if (!stdin && prompt.startsWith("@")) throw new Error("Pi reserves prompts beginning with '@' for attachments")
      const args = ["pi", "--mode", "json", "-p"]
      if (mode === "restricted") args.push("--no-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-approve")
      if (mode === "full-access") args.push("--approve")
      if (stdin && sessionID && !transcript) throw new Error("Pi resume needs a verified transcript")
      if (sessionID) args.push("--session", transcript ?? sessionID)
      if (model) args.push("--model", model)
      return stdin ? args : [...args, "--", prompt]
    }
    case "dsh": {
      if (model) throw new Error("DSH headless does not accept a model override")
      if (!stdin && prompt === "-") throw new Error("DSH reserves '-' for stdin")
      const args = ["dsh", "--profile", "headless"]
      if (mode !== "vendor-default") args.push("--permission-mode", mode === "full-access" ? "danger-full-access" : mode === "workspace-write" ? mode : "read-only", "--approval-policy", "never")
      args.push("--json")
      if (sessionID) args.push("--session-id", sessionID)
      return [...args, "--", stdin ? "-" : prompt]
    }
  }
}

type Event = Record<string, unknown>
type Apply = (event: Event) => void

function record(value: unknown): Event | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Event) : undefined
}

function string(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function errorMessage(value: unknown) {
  return string(value) || string(record(value)?.message) || undefined
}

export class ParserState {
  sessionID?: string
  warning?: string
  failure?: string
  completed = false
  readonly parts = new Map<string, string>()

  constructor(
    private advisor: CliAdvisor,
    private expected?: string,
  ) {}

  identify(value: unknown) {
    if (typeof value !== "string" || !validID(this.advisor, value)) return this.fail("Invalid CLI session identity")
    const expected = this.expected ?? this.sessionID
    if (expected && value !== expected) return this.fail("Unexpected CLI session identity")
    this.sessionID = value
  }

  append(key: string, delta: string) {
    this.parts.set(key, (this.parts.get(key) ?? "") + delta)
  }

  fail(error: string) {
    this.failure ??= error
    this.completed = false
  }

  succeed() {
    if (this.failure) return
    if (!this.sessionID) return this.fail("CLI finished without reporting a session ID")
    this.completed = true
    this.warning = undefined
  }

  snapshot(): Snapshot {
    const error = this.failure ?? this.warning
    return {
      ...(this.sessionID ? { sessionID: this.sessionID } : {}),
      text: Array.from(this.parts.values())
        .filter((text) => text.length > 0)
        .join("\n\n"),
      completed: this.completed && !error,
      ...(error ? { error } : {}),
    }
  }
}

function codex(state: ParserState): Apply {
  return (event) => {
    switch (event.type) {
      case "thread.started":
        return state.identify(event.thread_id)
      case "turn.completed":
        return state.succeed()
      case "turn.failed":
        return state.fail(errorMessage(event.error) ?? "Codex turn failed")
      case "error":
        // Codex also emits this during stream reconnection.
        state.warning = errorMessage(event.message) ?? errorMessage(event.error) ?? "Codex stream error"
        return
      case "item.started":
      case "item.updated":
      case "item.completed": {
        const item = record(event.item)
        if (item?.type === "agent_message" && typeof item.id === "string" && typeof item.text === "string")
          state.parts.set(item.id, item.text)
        if (item?.type === "error" && event.type === "item.completed")
          state.warning = errorMessage(item.message) ?? "Codex item error"
      }
    }
  }
}

function claude(state: ParserState): Apply {
  let current: string | undefined
  const streamed = new Set<string>()
  return (event) => {
    if (event.session_id !== undefined) state.identify(event.session_id)
    if (event.type === "stream_event") {
      const update = record(event.event)
      if (update?.type === "message_start") current = string(record(update.message)?.id)
      if (update?.type === "message_stop") current = undefined
      if (!current || typeof update?.index !== "number") return
      const key = `${current}:${update.index}`
      const block = record(update.content_block)
      const delta = record(update.delta)
      if (update.type === "content_block_start" && block?.type === "text" && typeof block.text === "string") {
        streamed.add(current)
        state.parts.set(key, block.text)
      }
      if (update.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
        streamed.add(current)
        state.append(key, delta.text)
      }
      return
    }
    if (event.type === "assistant") {
      const message = record(event.message)
      const id = string(message?.id) ?? string(event.uuid)
      if (id && !streamed.has(id)) putTextBlocks(state, `${id}:${string(event.uuid) ?? ""}:`, message?.content)
      return
    }
    if (event.type === "result") {
      if (event.subtype !== "success" || event.is_error === true) {
        const errors = Array.isArray(event.errors) ? event.errors.filter((item) => typeof item === "string") : []
        return state.fail(
          errors.join("\n") || errorMessage(event.result) || `Claude result: ${string(event.subtype) ?? "error"}`,
        )
      }
      if (!state.snapshot().text && typeof event.result === "string") state.parts.set("result", event.result)
      return state.succeed()
    }
    if (event.type === "error")
      state.fail(errorMessage(event.message) ?? errorMessage(event.error) ?? "Claude stream error")
  }
}

function putTextBlocks(state: ParserState, prefix: string, content: unknown) {
  if (!Array.isArray(content)) return
  for (const [index, raw] of content.entries()) {
    const block = record(raw)
    if (block?.type === "text" && typeof block.text === "string") state.parts.set(`${prefix}${index}`, block.text)
  }
}

function pi(state: ParserState): Apply {
  let messageCount = 0
  let active: string | undefined
  return (event) => {
    if (event.type === "session") return state.identify(event.id)
    const message = record(event.message)
    if (event.type === "message_start" && message?.role === "assistant") active = `message:${++messageCount}:`
    if (event.type === "message_update" && active) {
      const update = record(event.assistantMessageEvent)
      if (typeof update?.contentIndex !== "number") return
      const key = `${active}${update.contentIndex}`
      if (update.type === "text_delta" && typeof update.delta === "string") state.append(key, update.delta)
      if (update.type === "text_end" && typeof update.content === "string") state.parts.set(key, update.content)
    }
    if (event.type === "message_end" && message?.role === "assistant") {
      const prefix = active ?? `message:${++messageCount}:`
      for (const key of state.parts.keys()) if (key.startsWith(prefix)) state.parts.delete(key)
      if (message.stopReason !== "error" && message.stopReason !== "aborted")
        putTextBlocks(state, prefix, message.content)
      active = undefined
    }
    if (event.type === "auto_retry_end" && event.success === false)
      return state.fail(errorMessage(event.finalError) ?? "Pi retries exhausted")
    if (event.type === "agent_settled" && event.aborted === true) return state.fail("Pi run aborted")
    if (event.type !== "agent_end" || event.willRetry === true) return
    const messages = Array.isArray(event.messages) ? event.messages : []
    const last = messages.map(record).findLast((item) => item?.role === "assistant")
    if (last?.stopReason === "stop") {
      if (!messageCount) putTextBlocks(state, "final:", last.content)
      return state.succeed()
    }
    const reason = string(last?.stopReason) ?? "no assistant reply"
    state.fail(errorMessage(last?.errorMessage) ?? `Pi response ended: ${reason}`)
  }
}

function dshReason(reason?: Event) {
  const detail = errorMessage(reason?.error)
  const code = string(record(reason?.error)?.code)
  if (detail) return code ? `${code}: ${detail}` : detail
  return `DSH turn ended: ${string(reason?.kind) ?? "no terminal turn"}`
}

function dsh(state: ParserState): Apply {
  let step = 0
  let lastText: string | undefined
  return (event) => {
    if (event.type === "session") return state.identify(event.sessionId)
    if (event.type === "status") {
      if (event.phase === "step_start") step++
      if (event.phase === "turn_start") state.warning = undefined
      if (event.phase === "turn_end") {
        const reason = record(event.reason)
        state.warning = reason?.kind === "completed" ? undefined : dshReason(reason)
      }
    }
    if (event.type === "text" && typeof event.text === "string") {
      lastText = `step:${step}`
      state.append(lastText, event.text)
    }
    if (event.type === "error") return state.fail(errorMessage(event.message) ?? "DSH run failed")
    if (event.type !== "final") return
    const reason = record(event.reason)
    if (reason?.kind !== "completed") return state.fail(reason ? dshReason(reason) : (state.warning ?? dshReason()))
    if (!state.sessionID) return state.fail("DSH final arrived without a session event")
    state.identify(event.sessionId)
    // The final event carries the lossless version of the last streamed message.
    if (typeof event.text === "string" && event.text) state.parts.set(lastText ?? "final", event.text)
    state.succeed()
  }
}

const adapters = {
  codex,
  claude,
  pi,
  dsh,
  grok: builders.grok.parse,
  droid: droid.parse,
  kiro: kiro.parse,
  vibe: vibe.parse,
  codebuddy: claude,
  copilot: copilot.parse,
}

export function cliInput(advisor: CliAdvisor, text: string) {
  return advisor === "grok" ? builders.grok.encode(text) : text
}

export function createCliParser(advisor: CliAdvisor, options?: { sessionID?: string }) {
  if (!cliAdvisors.includes(advisor)) throw new Error("Unsupported CLI advisor")
  const state = new ParserState(advisor, options?.sessionID)
  const apply = adapters[advisor](state)
  return {
    push(line: string) {
      let event: Event | undefined
      try {
        event = record(JSON.parse(line))
      } catch {
        return
      }
      if (event) apply(event)
      return event
    },
    snapshot: () => state.snapshot(),
  }
}

export * as CliProtocol from "./cli-protocol"
