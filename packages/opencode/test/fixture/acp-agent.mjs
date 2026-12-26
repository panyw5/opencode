import { createInterface } from "node:readline"
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

let sessionId = `acp-fixture-${process.pid}`
let turn = 0
let pendingPermission
/** A prompt left open by the "stall-*" scenarios; answered on cancel (ack) or only when the next prompt arrives (ignore). */
let stalled
/** Spec-compliant "hang": answers session/prompt only after session/cancel. */
let hanging
let authenticated = false
let mcpNames = []
let model = "fixture/default"
let prompted = false
let loaded = false
const lease = (id) => path.join(process.env.ACP_FIXTURE_LEASE_DIR, encodeURIComponent(id))
const own = (id) => {
  if (!process.env.ACP_FIXTURE_LEASE_DIR) return true
  mkdirSync(process.env.ACP_FIXTURE_LEASE_DIR, { recursive: true })
  if (existsSync(lease(id))) return readFileSync(lease(id), "utf8") === String(process.pid)
  writeFileSync(lease(id), String(process.pid), { flag: "wx" })
  return true
}
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n")
const reply = (id, result) => send({ id, result })
const update = (value, id = sessionId) => send({ method: "session/update", params: { sessionId: id, update: value } })
const text = (value) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })
const record = (value) => {
  if (process.env.ACP_FIXTURE_LOG)
    appendFileSync(process.env.ACP_FIXTURE_LOG, JSON.stringify({ ...value, pid: process.pid }) + "\n")
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line)
  record(request)
  const { id, method, params } = request
  if (!method && id === "permission") {
    text(`PERMISSION_${request.result.outcome.optionId ?? request.result.outcome.outcome}`)
    reply(pendingPermission, { stopReason: "end_turn" })
  } else if (method === "initialize") {
    if (process.env.ACP_FIXTURE_AUTH === "initialize") {
      send({ id, error: { code: -32000, message: "Authentication required" } })
      break
    }
    reply(id, {
      protocolVersion: process.env.ACP_FIXTURE_VERSION ? 999 : 1,
      agentCapabilities: {
        loadSession: process.env.ACP_FIXTURE_LOAD_SESSION === "1",
        sessionCapabilities: {
          ...(process.env.ACP_FIXTURE_CLOSE === "1" ? { close: {} } : {}),
          ...(process.env.ACP_FIXTURE_LIST_SESSIONS === "1" ? { list: {} } : {}),
          ...(process.env.ACP_FIXTURE_FORK ? { fork: process.env.ACP_FIXTURE_FORK === "null" ? null : {} } : {}),
        },
      },
      agentInfo: { name: "fixture", version: "1" },
      ...(process.env.ACP_FIXTURE_AUTH
        ? {
            authMethods: [
              {
                id: "fixture-login",
                name: "Fixture login",
                ...(process.env.ACP_FIXTURE_AUTH_KIND === "terminal" ? { type: "terminal", args: ["login"] } : {}),
                ...(process.env.ACP_FIXTURE_AUTH_KIND === "env_var"
                  ? { type: "env_var", vars: [{ name: "FIXTURE_SECRET", secret: true }] }
                  : {}),
              },
            ],
          }
        : {}),
    })
  } else if (method === "session/fork") {
    if (process.env.ACP_FIXTURE_FORK === "disconnect") process.exit(4)
    if (process.env.ACP_FIXTURE_FORK === "method-missing") {
      send({ id, error: { code: -32601, message: "Method not found" } })
      continue
    }
    const next =
      process.env.ACP_FIXTURE_FORK === "same"
        ? params.sessionId
        : process.env.ACP_FIXTURE_FORK === "empty"
          ? ""
          : `forked-${params.sessionId}`
    if (next && next !== params.sessionId) own(next)
    reply(id, { sessionId: next })
  } else if (method === "session/list") {
    reply(id, {
      nextCursor: null,
      sessions: [
        {
          sessionId: "fixture-session-1",
          cwd: params.cwd ?? process.cwd(),
          title: "Fixture session one",
          updatedAt: "2026-01-02T03:04:05Z",
        },
        {
          sessionId: "fixture-session-2",
          cwd: params.cwd ?? process.cwd(),
          title: "Fixture session two",
          updatedAt: "2026-01-01T03:04:05Z",
        },
      ],
    })
  } else if (method === "session/load") {
    if (process.env.ACP_FIXTURE_BUSY === "structured" || !own(params.sessionId)) {
      send({
        id,
        error: {
          code: -32600,
          message: "Writer lease refused",
          data: { reason: "thread_active_writer", threadId: params.sessionId },
        },
      })
      continue
    }
    if (process.env.ACP_FIXTURE_EMPTY_UNRESTORABLE === "1" && params.sessionId.startsWith("acp-fixture-")) {
      send({ id, error: { code: -32002, message: "Empty session not persisted" } })
      continue
    }
    if (process.env.ACP_FIXTURE_BUSY === "1") {
      send({
        id,
        error: {
          code: -32003,
          message: `Session '${params.sessionId}' is already open in another process (PID 4242). Close the other instance before opening it here.`,
        },
      })
      continue
    }
    loaded = true
    sessionId = params.sessionId
    mcpNames = (params.mcpServers ?? []).map((server) => server.name)
    if (process.env.ACP_FIXTURE_REPLAY === "1") {
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed question" } })
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed answer" } })
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed followup" } })
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed followup answer" } })
    }
    reply(id, {
      configOptions: [],
      models: {
        currentModelId: "fixture/default",
        availableModels: [
          { modelId: "fixture/default", name: "Default" },
          { modelId: "fixture/other", name: "Other" },
        ],
      },
      modes: {
        currentModeId: "ask",
        availableModes: [
          { id: "ask", name: "Ask" },
          { id: "code", name: "Code" },
        ],
      },
    })
  } else if (method === "session/new") {
    if (process.env.ACP_FIXTURE_AUTH && !authenticated) {
      send({ id, error: { code: -32000, message: "Authentication required" } })
      continue
    }
    own(sessionId)
    mcpNames = (params.mcpServers ?? []).map((server) => server.name)
    if (process.env.ACP_FIXTURE_CONFIG_OPTIONS) {
      const configOptions = [
          {
            id: "model",
            category: "model",
            name: "Model",
            type: "select",
            currentValue: "fixture/default",
            options: [
              {
                group: "fixture",
                name: "Fixture",
                options: [
                  { value: "fixture/default", name: "Default" },
                  { value: "fixture/other", name: "Other" },
                ],
              },
            ],
          },
      ]
      const timing = process.env.ACP_FIXTURE_CONFIG_OPTIONS
      const notification = { sessionUpdate: "config_option_update", configOptions }
      if (timing === "early") update(notification)
      reply(id, { sessionId, configOptions: timing === "1" ? configOptions : [] })
      // Outlasts the client's startup wait without blocking the request loop.
      if (timing === "slow") setTimeout(() => update(notification), 800)
      if (timing === "late") {
        await delay(50)
        update(notification, "foreign-session")
        update(notification)
      }
      continue
    }
    reply(id, {
      sessionId,
      models: {
        currentModelId: "fixture/default",
        availableModels: [
          { modelId: "fixture/default", name: "Default" },
          { modelId: "fixture/other", name: "Other" },
        ],
      },
      modes: {
        currentModeId: "ask",
        availableModes: [
          { id: "ask", name: "Ask" },
          { id: "code", name: "Code" },
        ],
      },
    })
  } else if (method === "authenticate") {
    authenticated = true
    reply(id, {})
  } else if (method === "session/set_model" || method === "session/set_mode") {
    if (params.modelId) model = params.modelId
    reply(id, {})
  } else if (method === "session/set_config_option") {
    if (params.configId === "model") model = params.value
    reply(id, { configOptions: [] })
  } else if (method === "session/cancel") {
    record({ cancelled: true })
    if (hanging !== undefined) {
      reply(hanging, { stopReason: "cancelled" })
      hanging = undefined
    }
    if (stalled?.mode === "ack") {
      const pending = stalled
      stalled = undefined
      setTimeout(() => {
        text("OLD_A_LATE")
        reply(pending.id, { stopReason: "cancelled" })
      }, 150)
    }
  } else if (method === "session/close") {
    if (process.env.ACP_FIXTURE_CLOSE_FAIL === "1") {
      send({ id, error: { code: -32603, message: "Release refused" } })
      continue
    }
    // Unsubscribe ACK need not mean the underlying writer has retired yet.
    // A disposable restore probe would strand this lease before first prompt.
    if (loaded && !prompted && process.env.ACP_FIXTURE_DEFER_RESTORE_RELEASE === "1") {
      record({ method: "fixture/deferred-release", sessionID: params.sessionId })
      reply(id, {})
      continue
    }
    if (process.env.ACP_FIXTURE_CLOSE_GATE && !prompted) {
      record({ method: "fixture/close-wait", sessionID: params.sessionId, pid: process.pid })
      while (!existsSync(path.join(process.env.ACP_FIXTURE_CLOSE_GATE, String(process.pid)))) await delay(5)
    }
    if (
      process.env.ACP_FIXTURE_LEASE_DIR &&
      existsSync(lease(params.sessionId)) &&
      readFileSync(lease(params.sessionId), "utf8") === String(process.pid)
    )
      unlinkSync(lease(params.sessionId))
    record({ method: "fixture/released", sessionID: params.sessionId, pid: process.pid })
    reply(id, {})
  } else if (method === "session/prompt") {
    prompted = true
    if (process.env.ACP_FIXTURE_PROMPT_EXIT === "1") process.exit(7)
    const prompt = params.prompt[0].text
    turn++
    if (stalled) {
      // Reproduces an agent that only finishes the cancelled prompt once the next one arrives.
      text("OLD_A_LATE")
      reply(stalled.id, { stopReason: "cancelled" })
      stalled = undefined
    }
    if (
      prompt === "stall-ack" ||
      prompt === "stall-ignore" ||
      prompt.endsWith("\n\nstall-ack") ||
      prompt.endsWith("\n\nstall-ignore")
    ) {
      stalled = { id, mode: prompt.endsWith("stall-ack") ? "ack" : "ignore" }
      text(`OLD_A_START pid=${process.pid}`)
      continue
    }
    if (prompt === "pid" || prompt.endsWith("\n\npid")) {
      text(`PID=${process.pid}`)
      reply(id, { stopReason: "end_turn" })
      continue
    }
    if (prompt === "exit") process.exit(3)
    if (prompt === "bad") {
      process.stdout.write("not-json\n")
      continue
    }
    if (prompt === "model") {
      text(`MODEL=${model}`)
      reply(id, { stopReason: "end_turn" })
      continue
    }
    if (prompt === "mcp" || prompt.endsWith("\n\nmcp")) {
      text(`MCP=${mcpNames.join(",") || "none"}`)
      reply(id, { stopReason: "end_turn" })
      continue
    }
    if (prompt === "loaded") {
      text(`SESSION=${sessionId}`)
      reply(id, { stopReason: "end_turn" })
      continue
    }
    const scenario = prompt.split("\n\n").at(-1)
    if (["fixture-acp-reauth", "fixture-acp-forbidden", "fixture-acp-unknown"].includes(scenario)) {
      const details = {
        "fixture-acp-reauth": "Cline requires re-authentication",
        "fixture-acp-forbidden": "Upstream HTTP 403 Forbidden",
        "fixture-acp-unknown": "Unexpected upstream failure",
      }[scenario]
      send({ id, error: { code: -32603, message: "Internal error", data: { details: `${details}; token=fixture-private` } } })
      continue
    }
    if (["slow-progress", "slow-foreign", "slow-metadata"].includes(scenario)) {
      for (const event of [
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } },
        { sessionUpdate: "tool_call", toolCallId: "slow-tool", title: "Slow tool", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "slow-tool", status: "completed" },
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking" } },
        { sessionUpdate: "tool_call_update", toolCallId: "slow-tool", status: "completed" },
      ]) {
        await delay(180)
        if (scenario === "slow-metadata") update({ sessionUpdate: "session_info_update", title: "Working" })
        else update(event, scenario === "slow-foreign" ? "foreign" : sessionId)
      }
      await delay(180)
      reply(id, { stopReason: "end_turn" })
      continue
    }
    if (prompt === "permission" || prompt.endsWith("\n\npermission")) {
      pendingPermission = id
      if (process.env.ACP_FIXTURE_SPARSE_PERMISSION) {
        update({
          sessionUpdate: "tool_call",
          toolCallId: "read-1",
          title: "Read fixture",
          kind: "read",
          status: "pending",
        })
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "read-1",
          locations: [{ path: process.env.ACP_FIXTURE_TARGET || "/fixture/readme.md", line: 2 }],
          rawInput: { path: "readme.md" },
        })
      }
      send({
        id: "permission",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: process.env.ACP_FIXTURE_SPARSE_PERMISSION
            ? { toolCallId: "read-1" }
            : {
                toolCallId: "read-1",
                title: "Read fixture",
                kind: process.env.ACP_FIXTURE_PERMISSION_KIND || "read",
                locations: process.env.ACP_FIXTURE_EMPTY_LOCATIONS
                  ? []
                  : [{ path: process.env.ACP_FIXTURE_TARGET || process.cwd() }],
              },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      })
      continue
    }
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } })
    if (process.env.ACP_FIXTURE_SESSION_TITLE) {
      update({ sessionUpdate: "session_info_update", title: process.env.ACP_FIXTURE_SESSION_TITLE })
    }
    if (prompt === "hang") {
      hanging = id
      continue
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FOREIGN" } }, "foreign")
    text(`ACP_REPLY_${turn}: `)
    update({
      sessionUpdate: "tool_call",
      toolCallId: "tool-1",
      title: "Read fixture",
      kind: "read",
      status: "in_progress",
    })
    update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "fixture contents" } }],
    })
    text(prompt.includes("unicode") ? "\u4f60\u597d\u2028\u4e16\u754c" : "complete")
    reply(id, { stopReason: prompt === "limit" ? "max_tokens" : "end_turn" })
  }
}
