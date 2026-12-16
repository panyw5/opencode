import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { zstdCompressSync } from "node:zlib"
import { entryHistory, forkEntryHistory } from "../../src/agent-backend/entry-history"

const signal = new AbortController().signal
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + "\n").join("")
const text = (text: string) => [{ type: "text", text }]
const node = process.env.ENTRY_HISTORY_NODE_BIN
const nodeBundle =
  node &&
  Bun.build({
    entrypoints: [path.resolve(import.meta.dir, "../../src/agent-backend/entry-history.ts")],
    target: "node",
  })

async function adapterFor(root: string) {
  if (!nodeBundle) return { entryHistory, forkEntryHistory }
  const file = path.join(root, "entry-history.mjs")
  const bundle = await nodeBundle
  await writeFile(file, await bundle.outputs[0].text())
  const program = `
    import { readFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const adapter = await import(pathToFileURL(process.argv[1]).href);
    const { binding, cut } = JSON.parse(readFileSync(0, "utf8"));
    const signal = new AbortController().signal;
    console.log(JSON.stringify(cut === undefined ? await adapter.entryHistory(binding, signal)
      : await adapter.forkEntryHistory(binding, cut, signal)));
  `
  async function call<T>(binding: Parameters<typeof entryHistory>[0], signal: AbortSignal, cut?: string): Promise<T> {
    const child = Bun.spawn([node!, "--input-type=module", "-e", program, file], {
      env: { ...binding.local.env, ELECTRON_RUN_AS_NODE: "1" },
      cwd: binding.directory,
      stdin: new Blob([JSON.stringify({ binding, cut })]),
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    })
    const [output, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exit !== 0) throw new Error(`Node entry history failed (${exit})\n${stderr}`)
    return JSON.parse(output)
  }
  return {
    entryHistory: (binding: Parameters<typeof entryHistory>[0], signal: AbortSignal) => call<string[]>(binding, signal),
    forkEntryHistory: (binding: Parameters<typeof entryHistory>[0], cut: string, signal: AbortSignal) =>
      call<string>(binding, signal, cut),
  }
}

async function fixture(advisor: "pi" | "dsh") {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-entry-history-")))
  const cwd = path.join(root, "project")
  const home = path.join(root, advisor)
  const id = advisor === "pi" ? randomUUID() : `session-${randomUUID()}`
  const directory = path.join(home, "sessions", `--${cwd.slice(1).replaceAll("/", "-")}--`)
  await Promise.all([mkdir(cwd), mkdir(directory, { recursive: true })])
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: process.env.PATH,
    TMPDIR: root,
    USER: "fixture",
    LANG: "en_US.UTF-8",
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    PI_CODING_AGENT_DIR: home,
    DSH_HOME: home,
    PI_SKIP_VERSION_CHECK: "1",
    NO_PROXY: "127.0.0.1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
  }
  const binding = {
    advisor,
    id,
    directory: cwd,
    local: { home, binary: path.join(root, "absent-cli"), env },
    get verify(): never {
      throw new Error("binding.verify called")
    },
    bind(): never {
      throw new Error("binding.bind called")
    },
  }
  Object.defineProperty(binding, "verify", { enumerable: false })
  return { root, cwd, directory, binding, cleanup: () => rm(root, { recursive: true, force: true }) }
}

function piMessage(id: string, parentId: string | null, role: string, body: string) {
  return {
    id,
    parentId,
    timestamp: new Date().toISOString(),
    type: "message",
    message: { role, content: text(body), ...(role === "assistant" ? { stopReason: "stop" } : {}) },
  }
}

test("Pi exposes only the final answer after matched tool results", async () => {
  const f = await fixture("pi")
  try {
    const file = path.join(f.directory, `fixture_${f.binding.id}.jsonl`)
    const result = { role: "toolResult", toolCallId: "t", toolName: "read", isError: false, content: text("ok") }
    const entries = [
      { type: "session", version: 3, id: f.binding.id, cwd: f.cwd },
      piMessage("u", null, "user", "read"),
      { type: "message", id: "c", parentId: "u", message: { role: "assistant", stopReason: "toolUse",
        content: [{ type: "toolCall", name: "read", id: "t", arguments: {} }] } },
      { type: "message", id: "r", parentId: "c", message: result },
      piMessage("a", "r", "assistant", "done"),
    ]
    await writeFile(file, jsonl(entries))
    expect(await entryHistory(f.binding, signal)).toEqual(["a"])
    result.toolName = "different"
    await writeFile(file, jsonl(entries))
    await expect(entryHistory(f.binding, signal)).rejects.toThrow()
  } finally {
    await f.cleanup()
  }
})

test("Pi walks its active ancestry and ignores an abandoned branch with identical prompts", async () => {
  const f = await fixture("pi")
  try {
    const file = path.join(f.directory, `fixture_${f.binding.id}.jsonl`)
    const header = { type: "session", version: 3, id: f.binding.id, cwd: f.cwd }
    const entries = [
      piMessage("u1", null, "user", "repeat"),
      piMessage("a1", "u1", "assistant", "one"),
      piMessage("abandoned", "a1", "user", "repeat"),
      piMessage("abandoned-a", "abandoned", "assistant", "other"),
      piMessage("u2", "a1", "user", "repeat"),
      piMessage("a2", "u2", "assistant", "two"),
      piMessage("pending", "a2", "user", "repeat"),
    ]
    await writeFile(file, jsonl([header, ...entries]))
    expect(await entryHistory(f.binding, signal)).toEqual(["a1", "a2"])
    await expect(forkEntryHistory(f.binding, "abandoned-a", signal)).rejects.toThrow("unknown Pi cut")
    await expect(forkEntryHistory(f.binding, "a1", signal)).rejects.toThrow()
    expect(await readdir(f.directory)).toEqual([path.basename(file)])
    await expect(entryHistory({ ...f.binding, directory: f.root }, signal)).rejects.toThrow("original directory")
    await writeFile(file, jsonl([header, ...entries, piMessage("a2", "pending", "assistant", "duplicate")]))
    await expect(entryHistory(f.binding, signal)).rejects.toThrow("entry ancestry")
    await writeFile(file, jsonl([header, ...entries, { type: "compaction", id: "c", parentId: "pending" }]))
    await expect(entryHistory(f.binding, signal)).rejects.toThrow("unsupported Pi entry")
  } finally {
    await f.cleanup()
  }
})

test("DSH forks completed v4 turns with stable IDs and omits original runtime state", async () => {
  const f = await fixture("dsh")
  try {
    const header = {
      type: "session",
      version: 4,
      cwd: f.cwd,
      id: f.binding.id,
      createdAt: 1,
      isSeeded: false,
      delegationDepth: 0,
    }
    const filename = "session.v4.jsonl.zstd"
    const session = path.join(f.directory, f.binding.id)
    await mkdir(session)
    const payload = (turn: number) => [
      { type: "agent/inbox/spliced", data: { inserted: ["do not copy"] } },
      { type: "turn/start", data: { turn } },
      { type: "step/start", data: { turn, step: 1 } },
      ...(turn === 1
        ? [
            {
              type: "system/message",
              surfaceOp: "append",
              data: {
                turn,
                step: 1,
                message: {
                  id: "system",
                  role: "system",
                  source: { kind: "system-prompt" },
                  content: text("original runtime context"),
                },
              },
            },
          ]
        : []),
      {
        type: "user/message",
        surfaceOp: "append",
        data: { id: `u${turn}`, role: "user", content: text("repeat"), source: { kind: "user" } },
      },
      {
        type: "assistant/message",
        surfaceOp: "append",
        data: {
          turn,
          step: 1,
          message: {
            id: `a${turn}`,
            role: "assistant",
            content: text(`reply ${turn}`),
            source: { kind: "model", provider: "test", model: "test", runtime: "do not copy" },
          },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      },
      { type: "step/end", data: { turn, step: 1 } },
      { type: "turn/end", data: { turn, reason: { kind: "completed" } } },
    ]
    const call = { turn: 1, step: 1, callId: "t", name: "read", arguments: "{}" }
    const step = { turn: 1, step: 1 }
    const complete = payload(1).map(event => event.type === "assistant/message" || event.type === "step/end"
      ? { ...event, data: { ...event.data, step: 2 } } : event)
    const rows = [...complete.slice(0, -3),
      { type: "assistant/message", surfaceOp: "append", data: { ...step, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        message: { id: "tool-step", role: "assistant", source: { kind: "model", model: "test", provider: "test" },
          content: [{ type: "tool-call", id: "t", name: "read", arguments: "{}" }] } } },
      { type: "tool/call", data: call },
      { type: "job/registered", data: { private: "do not copy" } },
      { type: "tool/result", surfaceOp: "append", data: { ...step, message: { id: "result", role: "tool", toolCallId: "t",
        isError: false, source: { kind: "tool", callId: "t" }, content: text("tool output") } } },
      { type: "step/end", data: step }, { type: "step/start", data: { turn: 1, step: 2 } },
      ...complete.slice(-3), ...payload(2)].map((event, seq) => ({ ...event, seq, time: seq }))
    const encode = (objects: unknown[]) => zstdCompressSync(Buffer.from(jsonl(objects)))
    const original = Buffer.concat([encode([header]), encode(rows)])
    const file = path.join(session, filename)
    await writeFile(file, original)
    expect(await entryHistory(f.binding, signal)).toEqual(["a1", "a2"])
    const child = await forkEntryHistory(f.binding, "a1", signal)
    const grandchild = await forkEntryHistory({ ...f.binding, id: child }, "a1", signal)
    expect(new Set([f.binding.id, child, grandchild]).size).toBe(3)
    expect(await entryHistory({ ...f.binding, id: child }, signal)).toEqual(["a1"])
    expect(await entryHistory({ ...f.binding, id: grandchild }, signal)).toEqual(["a1"])
    expect(await readFile(file)).toEqual(original)
    expect(await readdir(f.directory)).toHaveLength(3)
    await expect(forkEntryHistory({ ...f.binding, id: child }, "a2", signal)).rejects.toThrow("unknown DSH cut")
    await expect(entryHistory(f.binding, AbortSignal.abort())).rejects.toThrow()
    await writeFile(file, encode([header, ...rows]))
    await expect(entryHistory(f.binding, signal)).rejects.toThrow("its own frame")
    await writeFile(file, Buffer.concat([encode([{ ...header, cwd: f.root }]), encode(rows)]))
    await expect(entryHistory(f.binding, signal)).rejects.toThrow("working directory differs")
    await writeFile(
      file,
      Buffer.concat([
        encode([header]),
        encode(rows.filter((r) => r.type !== "system/message").map((r, seq) => ({ ...r, seq }))),
      ]),
    )
    await expect(entryHistory(f.binding, signal)).rejects.toThrow("missing first surface head")
    await writeFile(file, Buffer.concat([encode([header]), encode(rows.slice(0, -1))]))
    expect(await entryHistory(f.binding, signal)).toEqual(["a1"])
    await writeFile(
      file,
      Buffer.concat([
        encode([header]),
        encode([...rows, { type: "tool/result", data: {}, seq: rows.length, time: 100 }]),
      ]),
    )
    await expect(entryHistory(f.binding, signal)).rejects.toThrow("unsupported DSH event")
  } finally {
    await f.cleanup()
  }
})

for (const [advisor, binary] of [
  ["pi", process.env.ENTRY_HISTORY_PI_BIN],
  ["dsh", process.env.ENTRY_HISTORY_DSH_BIN],
] as const) {
  test.skipIf(!binary)(
    `${advisor} resumes a nested fork and its source in separate vendor processes`,
    async () => {
      const f = await fixture(advisor)
      const calls: { users: string[]; answers: string[] }[] = []
      const prompts = ["FIRST_713", "SECOND_682", "CHILD_393", "SOURCE_458", "SURVIVED_942"]
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          if (request.method === "GET") return Response.json({ data: [{ id: "local-test", object: "model" }] })
          const body = (await request.json()) as {
            model: string
            stream: boolean
            messages: { role: string; content: unknown }[]
          }
          const users = (body.messages ?? [])
            .filter((m) => m.role === "user")
            .flatMap((m) => prompts.filter((prompt) => JSON.stringify(m.content).includes(prompt)))
          const answers = (body.messages ?? [])
            .filter((m) => m.role === "assistant")
            .flatMap((m) => prompts.filter((prompt) => JSON.stringify(m.content).includes(`ACK_${prompt}`)))
          const answer = `ACK_${users.at(-1) ?? "other"}`
          if (body.stream && users.length) calls.push({ users, answers })
          const model = body.model
          if (new URL(request.url).pathname.endsWith("/messages")) {
            const message = {
              id: "msg_fixture",
              type: "message",
              role: "assistant",
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 20, output_tokens: 1 },
            }
            if (!body.stream) return Response.json({ ...message, content: text(answer), stop_reason: "end_turn" })
            const events = [
              { type: "message_start", message },
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
              { type: "content_block_stop", index: 0 },
              {
                type: "message_delta",
                delta: { stop_reason: "end_turn", stop_sequence: null },
                usage: { output_tokens: 8 },
              },
              { type: "message_stop" },
            ]
            return new Response(
              events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
              { headers: { "content-type": "text/event-stream" } },
            )
          }
          const chunk = (delta: unknown, reason: string | null) => ({
            id: "chatcmpl-fixture",
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason: reason }],
          })
          return new Response(
            `data: ${JSON.stringify(chunk({ role: "assistant", content: answer }, null))}\n\n` +
              `data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
        },
      })
      try {
        const url = new URL("/v1", server.url).href
        const env = f.binding.local.env
        Object.assign(env, { DEEPSEEK_API_KEY: "fixture", DEEPSEEK_BASE_URL: url, DEEPSEEK_API_BASE: url })
        f.binding.local.binary = binary!
        if (advisor === "pi") {
          await writeFile(
            path.join(f.binding.local.home, "models.json"),
            JSON.stringify({
              providers: {
                fixture: {
                  baseUrl: url,
                  api: "openai-completions",
                  apiKey: "fixture",
                  models: [{ id: "local-test", name: "Local", contextWindow: 128000, maxTokens: 4096 }],
                },
              },
            }),
          )
        }
        async function send(prompt: string, id?: string) {
          const start =
            advisor === "pi"
              ? [
                  "--mode",
                  "json",
                  "-p",
                  "--model",
                  "fixture/local-test",
                  "--no-tools",
                  "--no-extensions",
                  "--no-mcp",
                  "--no-skills",
                  "--no-context-files",
                  "--no-prompt-templates",
                  "--no-approve",
                  ...(id ? ["--session-id", id] : []),
                ]
              : [
                  "--profile",
                  "headless",
                  "--json",
                  "--permission-mode",
                  "read-only",
                  "--approval-policy",
                  "never",
                  ...(id ? ["--session-id", id] : []),
                ]
          const child = Bun.spawn([binary!, ...start, prompt], {
            cwd: f.cwd,
            env,
            stdout: "pipe",
            stderr: "pipe",
            signal: AbortSignal.timeout(15_000),
          })
          const [stdout, stderr, exit] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ])
          if (exit !== 0 || !stdout.includes(`ACK_${prompt}`))
            throw new Error(`${advisor} fixture failed (${exit})\n${stderr}\n${stdout}`)
          const events = stdout
            .split("\n")
            .filter((line) => line.startsWith("{"))
            .map((line) => JSON.parse(line))
          const session = events.find((event) => event.type === "session")
          return (session?.id ?? session?.sessionId) as string
        }
        const { entryHistory, forkEntryHistory } = await adapterFor(f.root)
        const id = await send(prompts[0])
        expect(id).toBeTruthy()
        expect(await send(prompts[1], id)).toBe(id)
        const binding = { ...f.binding, id }
        const cuts = await entryHistory(binding, signal)
        expect(cuts).toHaveLength(2)
        const child = await forkEntryHistory(binding, cuts[0], signal)
        expect(await entryHistory({ ...binding, id: child }, signal)).toEqual(cuts.slice(0, 1))
        const grandchild = await forkEntryHistory({ ...binding, id: child }, cuts[0], signal)
        expect(new Set([id, child, grandchild]).size).toBe(3)
        expect(await send(prompts[2], grandchild)).toBe(grandchild)
        expect(calls.at(-1)).toEqual({ users: [prompts[0], prompts[2]], answers: [prompts[0]] })
        const continued = { ...binding, id: grandchild }
        const continuedCuts = await entryHistory(continued, signal)
        expect(continuedCuts).toHaveLength(2)
        expect(continuedCuts[0]).toBe(cuts[0])
        const tip = await forkEntryHistory(continued, continuedCuts[1], signal)
        expect(await entryHistory({ ...binding, id: tip }, signal)).toEqual(continuedCuts)
        expect(await send(prompts[3], id)).toBe(id)
        expect(calls.at(-1)).toEqual({ users: [prompts[0], prompts[1], prompts[3]], answers: prompts.slice(0, 2) })
        const removed = new Set([id, child])
        for (const entry of await readdir(f.directory)) {
          if (removed.has(entry) || [...removed].some((native) => entry.endsWith(`_${native}.jsonl`)))
            await rm(path.join(f.directory, entry), { recursive: true })
        }
        expect(await send(prompts[4], grandchild)).toBe(grandchild)
        expect(calls.at(-1)).toEqual({ users: [prompts[0], prompts[2], prompts[4]], answers: [prompts[0], prompts[2]] })
        expect(await entryHistory(continued, signal)).toHaveLength(3)
      } finally {
        server.stop(true)
        await f.cleanup()
      }
    },
    50_000,
  )
}
