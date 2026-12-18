import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { cliHistory, forkCliHistory } from "@/agent-backend/cli-history"
import type { cliBinding } from "@/agent-backend/cli-identity"
import { tmpdir } from "../fixture/fixture"

const codexTest = process.platform === "win32" ? test.skip : test
const claudeTest = Bun.which("node") ? test : test.skip
const signal = () => AbortSignal.timeout(6000)
const unsupported = "Cannot verify the native history at this boundary"

async function fixture(directory: string, advisor: "codex" | "claude", scenario = "normal") {
  const home = path.join(directory, "config")
  const binary = path.join(directory, advisor)
  const store = path.join(home, "fixture.json")
  const source = crypto.randomUUID()
  const cuts = [crypto.randomUUID(), crypto.randomUUID()]
  const env = {
    [advisor === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: home,
    CLI_HISTORY_SCENARIO: scenario,
  }
  const binding: ReturnType<typeof cliBinding> = {
    advisor, id: source, directory, local: { binary, home, env, model: undefined, defaults: undefined },
    verify: Effect.void, bind: () => Effect.void,
  }
  await mkdir(home)
  const shared = `
    import { randomUUID } from "node:crypto"
    import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
    import { join } from "node:path"
    const scenario = process.env.CLI_HISTORY_SCENARIO
    const home = process.env.${advisor === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"}
    const store = join(home, "fixture.json")
    const sessions = () => JSON.parse(readFileSync(store, "utf8"))
    const attempts = () => appendFileSync(join(home, "forks"), "fork\\n")
  `
  if (advisor === "codex") {
    const turns = cuts.map((id) => ({
      id, status: "completed", itemsView: "full", items: <Record<string, any>[]>[
        { type: "userMessage", content: [{ type: "text", text: "repeat", text_elements: [] }] },
        { type: "agentMessage", text: "answer", phase: "finalAnswer" },
      ],
    }))
    if (scenario.startsWith("tool")) {
      // Shapes follow codex-rs app-server-protocol v2 ThreadItem (rust-v0.174.0).
      turns.forEach((turn, i) => turn.items.splice(1, 0,
        { type: "commandExecution", id: `call_cmd_${i}`, command: "cat a.txt", cwd: directory, processId: null, source: "agent",
          status: "completed", commandActions: [], aggregatedOutput: `out-${i}`, exitCode: 0, durationMs: 1 },
        { type: "fileChange", id: `call_patch_${i}`, status: "completed",
          changes: [{ path: path.join(directory, "a.txt"), kind: { type: "update", move_path: null }, diff: `+${i}` }] },
        { type: "mcpToolCall", id: `call_mcp_${i}`, server: "docs", tool: "search", status: "failed", arguments: { q: "x" },
          result: null, error: { message: "offline" }, durationMs: 1 },
        { type: "agentMessage", text: "checking", phase: "commentary" },
      ))
      const first = turns[0].items[1]
      first.source = "unifiedExecStartup"
      if (scenario === "tool-running") first.status = "inProgress"
      if (scenario === "tool-declined") first.status = "declined"
      if (scenario === "tool-user-shell") first.source = "userShell"
      if (scenario === "tool-no-result") delete first.exitCode
      if (scenario === "tool-duplicate") turns[1].items[1].id = first.id
      if (scenario === "tool-mcp-no-result") Object.assign(turns[0].items[3], { status: "completed", error: null })
      if (scenario === "tool-dynamic") turns[0].items.splice(1, 0, { type: "dynamicToolCall", id: "call_dyn", tool: "x", arguments: {},
        status: "completed", contentItems: [], success: true, durationMs: 1 })
      if (scenario === "tool-subagent") turns[0].items.splice(1, 0, { type: "collabAgentToolCall", id: "call_sub", tool: "spawnAgent",
        status: "completed", senderThreadId: source, receiverThreadIds: [], agentsStates: {} })
    }
    if (scenario === "duplicate") turns[1].id = turns[0].id
    if (scenario === "unfinished") turns[1].status = "inProgress"
    if (scenario === "partial") turns[1].itemsView = "notLoaded"
    await writeFile(store, JSON.stringify({ [source]: turns }))
    await writeFile(binary, `#!/usr/bin/env bun
${shared}
      import { createInterface } from "node:readline"
      const thread = (id, turns) => ({ id, cwd: scenario === "cwd" ? home : process.cwd(), ephemeral: false, modelProvider: "fixture",
        status: { type: "notLoaded" }, turns })
      if (process.argv.slice(2).join(" ") !== "app-server --stdio") process.exit(1)
      let initialized = false
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line)
        if (method === "initialized") { initialized = true; continue }
        let result
        if (method === "initialize") result = { codexHome: scenario === "home" ? process.cwd() : home }
        else if (!initialized) process.exit(2)
        else if (method === "thread/read" && params.includeTurns === true) {
          if (scenario === "hang") {
            writeFileSync(join(home, "ready"), String(process.pid))
            continue
          }
          const turns = sessions()[params.threadId]
          if (!turns) process.exit(3)
          result = { thread: thread(scenario === "identity" ? randomUUID() : params.threadId, turns) }
        } else if (method === "thread/goal/get") result = { goal: scenario === "goal" ? {} : null }
        else if (method === "thread/attachment/list") result = { data: scenario === "attachment" ? [{}] : [], nextCursor: null }
        else if (method === "thread/fork" && params.sandbox === "read-only" && params.approvalPolicy === "never") {
          attempts()
          const stored = sessions()
          const source = stored[params.threadId]
          const index = source.findIndex(t => t.id === params.lastTurnId)
          if (index < 0 || params.cwd !== process.cwd() || params.modelProvider !== "fixture") process.exit(4)
          const child = scenario === "identity-reuse" ? params.threadId : randomUUID()
          const prefix = structuredClone(scenario === "ignored-cut" ? source : source.slice(0, index + 1))
          if (scenario === "different-prefix") prefix[0].items[1].text = "different answer"
          if (scenario === "tool-dropped") prefix[0].items.splice(1, 1)
          if (scenario === "tool-result-changed") prefix[0].items[1].aggregatedOutput = "changed"
          if (scenario === "tool-source-changed") prefix[0].items[1].source = "agent"
          if (scenario === "tool-leak") prefix[0].items.splice(-1, 0, source[1].items[1])
          stored[child] = prefix
          writeFileSync(store, JSON.stringify(stored))
          result = { thread: { ...thread(child, prefix), forkedFromId: params.threadId } }
        } else process.exit(5)
        console.log(JSON.stringify({ method: "fixture/notification" }))
        console.log(JSON.stringify({ id, result }))
      }
    `, { mode: 0o700 })
  } else {
    const messages = cuts.flatMap((uuid, i) => {
      const common = { session_id: source, parent_tool_use_id: null, parent_agent_id: null }
      const user = { ...common, type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: "repeat" } }
      const answer = { id: `answer-${i}`, role: "assistant", content: [{ type: "text", text: "answer" }] }
      const first = { ...common, type: "assistant", uuid: crypto.randomUUID(), message: { ...answer, stop_reason: null } }
      const last = { ...common, type: "assistant", uuid, message: { ...answer, stop_reason: scenario === "unfinished" ? null : "end_turn" } }
      if (scenario.startsWith("paired")) {
        const id = `tool-${i}`
        const call = { ...first, message: { role: "assistant", id: `use-${i}`, stop_reason: "tool_use",
          content: [{ type: "tool_use", name: "Read", input: { path: "a" }, id }] } }
        const result = { ...user, uuid: crypto.randomUUID(), message: { role: "user",
          content: [{ type: "tool_result", tool_use_id: scenario === "paired-wrong" ? "unknown" : id, content: "ok" }] } }
        return [user, call, result, last]
      }
      return [user, first, last]
    })
    if (scenario === "tool") messages[1].message.content = [{ type: "tool_use", text: "tool" }]
    if (scenario === "compaction") messages[3].type = "system"
    if (scenario === "wrong-record-session") messages[3].session_id = crypto.randomUUID()
    await writeFile(store, JSON.stringify({ [source]: messages }))
    // The production adapter resolves the SDK relative to the configured CLI.
    // This executable is a placeholder and the fixture SDK only touches its own config root.
    await writeFile(binary, "")
    const sdk = path.join(directory, "node_modules", "@anthropic-ai", "claude-agent-sdk")
    await mkdir(sdk, { recursive: true })
    await writeFile(path.join(sdk, "package.json"), '{"exports":"./sdk.mjs"}')
    await writeFile(path.join(sdk, "sdk.mjs"), `${shared}
      export async function getSessionInfo(id, { dir }) {
        if (dir !== process.cwd()) throw Error()
        if (sessions()[id]) return { sessionId: id, cwd: scenario === "cwd" ? home : dir }
      }
      export async function getSessionMessages(id, { dir, includeSystemMessages }) {
        if (dir !== process.cwd() || !includeSystemMessages) throw Error()
        return sessions()[id]
      }
      export async function forkSession(id, { dir, upToMessageId }) {
        attempts()
        const stored = sessions()
        const index = stored[id].findIndex(entry => entry.uuid === upToMessageId)
        if (dir !== process.cwd() || index < 0) throw Error()
        const sessionId = randomUUID()
        const prefix = scenario === "ignored-cut" ? stored[id] : stored[id].slice(0, index + 1)
        stored[sessionId] = prefix.map(entry => ({ ...entry, session_id: sessionId,
          uuid: scenario === "reused-uuid" ? entry.uuid : randomUUID() }))
        if (scenario === "paired-changed") stored[sessionId][2].message.content[0].content = "changed"
        writeFileSync(store, JSON.stringify(stored))
        return { sessionId }
      }
    `)
  }
  const attempts = () => readFile(path.join(home, "forks"), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error
    return ""
  })
  return { binding, cuts, attempts }
}

claudeTest("Claude cuts after the final answer and verifies tool results", async () => {
  await using dir = await tmpdir()
  const { binding, cuts } = await fixture(dir.path, "claude", "paired")
  expect(await cliHistory(binding, signal())).toEqual(cuts)
  const id = await forkCliHistory(binding, cuts[0], signal())
  expect(await cliHistory({ ...binding, id }, signal())).toHaveLength(1)
})

for (const scenario of ["paired-wrong", "paired-changed"]) {
  claudeTest(`Claude rejects ${scenario}`, async () => {
    await using dir = await tmpdir()
    const { binding, cuts } = await fixture(dir.path, "claude", scenario)
    await expect(forkCliHistory(binding, cuts[0], signal())).rejects.toThrow(unsupported)
  })
}

for (const [advisor, run] of [["codex", codexTest], ["claude", claudeTest]] as const) {
  run(`${advisor} reads ordered native cuts and can fork a fork with repeated prompts`, async () => {
    await using dir = await tmpdir()
    const { binding, cuts } = await fixture(dir.path, advisor)
    expect(await cliHistory(binding, signal())).toEqual(cuts)
    const first = await forkCliHistory(binding, cuts[0], signal())
    const child = { ...binding, id: first }
    const childCuts = await cliHistory(child, signal())
    expect(childCuts).toHaveLength(1)
    if (advisor === "claude") expect(childCuts[0]).not.toBe(cuts[0])
    const second = await forkCliHistory(child, childCuts[0], signal())
    expect(new Set([binding.id, first, second]).size).toBe(3)
    expect(await cliHistory({ ...binding, id: second }, signal())).toHaveLength(1)
    expect(await cliHistory(binding, signal())).toEqual(cuts)
  })

  run(`${advisor} rejects an unknown cut before invoking fork`, async () => {
    await using dir = await tmpdir()
    const { binding, attempts } = await fixture(dir.path, advisor)
    await expect(forkCliHistory(binding, crypto.randomUUID(), signal())).rejects.toThrow(unsupported)
    expect(await attempts()).toBe("")
  })

  run(`${advisor} rejects a fork that ignores the requested prefix`, async () => {
    await using dir = await tmpdir()
    const { binding, cuts, attempts } = await fixture(dir.path, advisor, "ignored-cut")
    await expect(forkCliHistory(binding, cuts[0], signal())).rejects.toThrow(unsupported)
    expect(await attempts()).toBe("fork\n")
    expect(await cliHistory(binding, signal())).toEqual(cuts)
  })
}

for (const scenario of ["cwd", "home", "identity", "duplicate", "unfinished", "partial", "goal", "attachment"]) {
  codexTest(`Codex rejects ${scenario} before invoking fork`, async () => {
    await using dir = await tmpdir()
    const { binding, cuts, attempts } = await fixture(dir.path, "codex", scenario)
    await expect(forkCliHistory(binding, cuts[0], signal())).rejects.toThrow(unsupported)
    expect(await attempts()).toBe("")
  })
}

for (const scenario of ["identity-reuse", "different-prefix"]) {
  codexTest(`Codex rejects a fork with ${scenario}`, async () => {
    await using dir = await tmpdir()
    const { binding, cuts } = await fixture(dir.path, "codex", scenario)
    await expect(forkCliHistory(binding, cuts[0], signal())).rejects.toThrow(unsupported)
  })
}

// Completed tool calls stay paired with their results inside the selected Codex turn.
codexTest("Codex forks a turn with completed tool calls and excludes later tools", async () => {
  await using dir = await tmpdir()
  const { binding, cuts } = await fixture(dir.path, "codex", "tool")
  expect(await cliHistory(binding, signal())).toEqual(cuts)
  const child = await forkCliHistory(binding, cuts[0], signal())
  expect(await cliHistory({ ...binding, id: child }, signal())).toHaveLength(1)
  const stored = JSON.parse(await readFile(path.join(binding.local.home, "fixture.json"), "utf8"))
  const ids = stored[child].flatMap((turn: { items: { id?: string }[] }) => turn.items.map((item) => item.id).filter(Boolean))
  expect(ids).toEqual(["call_cmd_0", "call_patch_0", "call_mcp_0"])
  expect(await cliHistory(binding, signal())).toEqual(cuts)
})

// Unfinished, declined, unpaired, duplicated or host-owned calls cannot be verified.
for (const scenario of ["tool-running", "tool-declined", "tool-user-shell", "tool-no-result", "tool-duplicate",
  "tool-mcp-no-result", "tool-dynamic", "tool-subagent"]) {
  codexTest(`Codex rejects ${scenario} before invoking fork`, async () => {
    await using dir = await tmpdir()
    const { binding, cuts, attempts } = await fixture(dir.path, "codex", scenario)
    await expect(forkCliHistory(binding, cuts[0], signal())).rejects.toThrow(unsupported)
    expect(await attempts()).toBe("")
  })
}

// The branch must carry the same calls and results, and nothing after the cut.
for (const scenario of ["tool-dropped", "tool-result-changed", "tool-source-changed", "tool-leak"]) {
  codexTest(`Codex rejects a tool branch with ${scenario}`, async () => {
    await using dir = await tmpdir()
    const { binding, cuts, attempts } = await fixture(dir.path, "codex", scenario)
    await expect(forkCliHistory(binding, cuts[0], signal())).rejects.toThrow(unsupported)
    expect(await attempts()).toBe("fork\n")
    expect(await cliHistory(binding, signal())).toEqual(cuts)
  })
}

for (const scenario of ["cwd", "wrong-record-session", "unfinished", "tool", "compaction"]) {
  claudeTest(`Claude rejects ${scenario} before invoking fork`, async () => {
    await using dir = await tmpdir()
    const { binding, cuts, attempts } = await fixture(dir.path, "claude", scenario)
    await expect(forkCliHistory(binding, cuts[0], signal())).rejects.toThrow(unsupported)
    expect(await attempts()).toBe("")
  })
}

claudeTest("Claude rejects a child that reuses the source's record UUIDs", async () => {
  await using dir = await tmpdir()
  const { binding, cuts } = await fixture(dir.path, "claude", "reused-uuid")
  await expect(forkCliHistory(binding, cuts[0], signal())).rejects.toThrow(unsupported)
})

codexTest("checks the persisted binding before reading or forking", async () => {
  await using dir = await tmpdir()
  const { binding, cuts, attempts } = await fixture(dir.path, "codex")
  const invalid = { ...binding, verify: Effect.die(new Error("changed binding")) }
  await expect(cliHistory(invalid, signal())).rejects.toThrow("changed binding")
  await expect(forkCliHistory(invalid, cuts[0], signal())).rejects.toThrow("changed binding")
  expect(await attempts()).toBe("")
})

codexTest("cancels a live history request and reaps the CLI", async () => {
  await using dir = await tmpdir()
  const { binding } = await fixture(dir.path, "codex", "hang")
  const abort = new AbortController()
  const pending = cliHistory(binding, AbortSignal.any([abort.signal, signal()]))
  let failure: unknown
  void pending.catch((error) => { failure = error })
  try {
    const marker = path.join(binding.local.home, "ready")
    const deadline = Date.now() + 3000
    let pid: number | undefined
    while (!pid) {
      if (failure) throw failure
      if (Date.now() >= deadline) throw new Error("Fixture did not receive its read request")
      try {
        pid = Number(await readFile(marker, "utf8"))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
      if (!pid) await Bun.sleep(10)
    }
    abort.abort(new Error("history cancelled"))
    await expect(pending).rejects.toThrow("history cancelled")
    expect(() => process.kill(pid, 0)).toThrow()
  } finally {
    abort.abort()
    await pending.catch(() => {})
  }
})
