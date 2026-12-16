// Run with Bun. Backend, model, CLI fixture, and session data are local to this run.
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const source = path.resolve(import.meta.dir, "..")
const cases = [
  { name: "deny", rule: "deny", mode: "workspace-write", runs: false },
  { name: "ask-reject", rule: "ask", reply: "reject", mode: "workspace-write", runs: false },
  { name: "ask-once", rule: "ask", reply: "once", mode: "workspace-write", runs: true },
  { name: "allow", rule: "allow", mode: "workspace-write", runs: true },
  { name: "read-only", rule: "deny", mode: "read-only", runs: true },
] as const

type Scenario = (typeof cases)[number]
type Part = { type: string; text?: string; tool?: string; state?: { status: string; output?: string; error?: string } }
type Message = { info: { role: string; time: { completed?: number } }; parts: Part[] }
type Permission = {
  id: string
  sessionID: string
  permission: string
  patterns: string[]
  metadata: { permission_mode?: string }
}

const answer = "SIDECAR_MOCK_REPLY"
const fixtureAnswer = "Initial fixture answer"
const toolName = "dsh_consult"
let modelInput: { scenario: Scenario; calls: number; result?: string } | undefined

function stream(delta: object, finish: string) {
  const chunks = [{ delta: { role: "assistant" } }, { delta }, { delta: {}, finish_reason: finish }]
  const body = chunks.map((choice) => `data: ${JSON.stringify({ id: "chatcmpl-sidecar", choices: [choice] })}\n\n`)
  return new Response(body.join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } })
}

const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const run = modelInput
    if (!run || new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 })
    const body: {
      tools?: Array<{ function?: { name: string } }>
      messages: Array<{ role: string; content: unknown }>
    } = await request.json()
    run.calls++
    if (run.calls === 1 && body.tools?.some((tool) => tool.function?.name === toolName)) {
      return stream(
        {
          tool_calls: [
            {
              index: 0,
              id: "call_sidecar_dsh",
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify({
                  prompt: "Return a fixture answer",
                  permission_mode: run.scenario.mode,
                }),
              },
            },
          ],
        },
        "tool_calls",
      )
    }
    const result = body.messages.findLast((message) => message.role === "tool")
    if (run.calls !== 2 || !result) return new Response("Unexpected model request", { status: 400 })
    run.result = JSON.stringify(result.content)
    return stream({ content: answer }, "stop")
  },
})

async function until<T>(label: string, check: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 20_000
  do {
    const result = await check()
    if (result !== undefined) return result
    await Bun.sleep(75)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${label}`)
}

const root = await realpath(await mkdtemp(path.join(tmpdir(), "opencode-dsh-sidecar-")))
const password = crypto.randomUUID()
let backend: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">> | undefined
let stdout = ""
let stderr = ""

try {
  const home = path.join(root, "home")
  const binaryPath = path.join(root, "dsh-stub.mjs")
  const fixture = await Bun.file(path.join(source, "test/tool/fixtures/dsh-consult-cli.js")).text()
  await mkdir(home)
  // Record the capability probe too so a denied call cannot start even `dsh --help`.
  await Bun.write(
    binaryPath,
    fixture
      .replace(/^#![^\n]+/, `#!${process.execPath}`)
      .replace(
        'if (args.includes("--help")) {',
        'appendFileSync(join(process.env.DSH_HOME, "starts.jsonl"), JSON.stringify(args) + "\\n")\n$&',
      ),
  )
  await chmod(binaryPath, 0o700)

  backend = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      path.join(source, "src/index.ts"),
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      "0",
      "--print-logs",
      "--log-level",
      "DEBUG",
    ],
    {
      cwd: root,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        TMPDIR: root,
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_TEST_HOME: home,
        OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(root, "managed"),
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
        OPENCODE_DISABLE_CHANNEL_DB: "1",
        OPENCODE_SERVER_PASSWORD: password,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const drain = async (stream: ReadableStream<Uint8Array>, append: (line: string) => void) => {
    const decoder = new TextDecoder()
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      append(decoder.decode(value, { stream: true }))
    }
    append(decoder.decode())
  }
  const logs = Promise.all([
    drain(backend.stdout, (text) => {
      stdout += text
    }),
    drain(backend.stderr, (text) => {
      stderr += text
    }),
  ])
  const server = backend
  const base = await until("source server", async () => {
    if (server.exitCode !== null) throw new Error(`Source server exited with ${server.exitCode}`)
    return stdout.match(/opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
  })
  console.log(`Source sidecar ${base}, PID ${server.pid}; mock model ${model.url}`)

  async function request(directory: string, endpoint: string, body?: object) {
    const headers = {
      "x-opencode-directory": directory,
      "Content-Type": "application/json",
      Authorization: `Basic ${btoa(`opencode:${password}`)}`,
    }
    const response = await fetch(base + endpoint, {
      headers,
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    }).catch((cause) => {
      throw new Error(`${endpoint}: request failed`, { cause })
    })
    if (!response.ok) throw new Error(`${endpoint}: HTTP ${response.status} ${await response.text()}`)
    return response
  }

  async function api<T>(directory: string, endpoint: string, body?: object): Promise<T> {
    return (await request(directory, endpoint, body)).json()
  }

  let failed = false
  for (const scenario of cases) {
    const directory = path.join(root, scenario.name)
    const configHome = path.join(directory, "dsh-home")
    await mkdir(configHome, { recursive: true })
    await Bun.write(
      path.join(directory, "opencode.json"),
      JSON.stringify({
        autoupdate: false,
        enabled_providers: ["sidecar-mock"],
        provider: {
          "sidecar-mock": {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: new URL("/v1", model.url).href, apiKey: "mock-key" },
            models: { fixture: { name: "Sidecar fixture", tool_call: true, limit: { context: 32000, output: 4096 } } },
          },
        },
        model: "sidecar-mock/fixture",
        small_model: "sidecar-mock/fixture",
        permission: { dsh_consult: "allow", external_consult_write: scenario.rule, "*": "allow" },
        external_agents: { dsh: { enabled: true, mode: "cli", binaryPath, configHome } },
      }),
    )

    const run: NonNullable<typeof modelInput> = { scenario, calls: 0 }
    modelInput = run
    const startsPath = path.join(configHome, "starts.jsonl")
    const logOffset = stderr.length
    const session = await api<{ id: string }>(directory, "/session", { title: scenario.name })
    const messagePath = `/session/${session.id}/message`
    const expectations: Array<() => void> = []
    const explicitlyRejected = "reply" in scenario && scenario.reply === "reject"
    let promptCount = 0

    await request(directory, `/session/${session.id}/prompt_async`, {
      agent: "build",
      parts: [{ type: "text", text: `Synthetic prompt for ${scenario.name}` }],
    })
    const messages = await until(`${scenario.name} reply`, async () => {
      const pending =
        promptCount === 0
          ? (await api<Permission[]>(directory, "/permission")).filter((item) => item.sessionID === session.id)
          : []
      for (const request of pending) {
        promptCount++
        const started = await Bun.file(startsPath).exists()
        expectations.push(() => {
          assert.equal(request.permission, "external_consult_write")
          assert.deepEqual(request.patterns, [`dsh:${directory}`])
          assert.equal(request.metadata.permission_mode, "workspace-write")
          assert.equal(started, false, "DSH started while permission was pending")
        })
        const reply = "reply" in scenario ? scenario.reply : "reject"
        console.log(
          `${scenario.name}: responding ${reply} to ${request.permission} (${request.id}), DSH started=${started}`,
        )
        assert.equal(await api(directory, `/permission/${request.id}/reply`, { reply }), true)
      }
      const messages = await api<Message[]>(directory, messagePath)
      const received = messages.some(
        ({ info, parts }) =>
          info.role === "assistant" &&
          info.time.completed &&
          parts.some(
            (part) =>
              part.text === answer || (explicitlyRejected && part.tool === toolName && part.state?.status === "error"),
          ),
      )
      if (received) return messages
      return undefined
    })
    const text = messages.flatMap((message) => message.parts).find((part) => part.text === answer)?.text
    const tool = messages.flatMap((message) => message.parts).find((part) => part.tool === toolName)
    const starts = Bun.file(startsPath)
    const invocations: string[][] = (await starts.exists())
      ? (await starts.text())
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : []
    console.log(
      `${scenario.name}: prompts=${promptCount}, starts=${invocations.length}, tool=${tool?.state?.status}, ` +
        `result=${tool?.state?.error ?? (tool?.state?.output?.includes(fixtureAnswer) ? fixtureAnswer : "missing")}, ` +
        `requests=${run.calls}, reply=${text ?? "tool result"}`,
    )

    try {
      expectations.forEach((check) => check())
      assert.equal(promptCount, scenario.rule === "ask" ? 1 : 0)
      assert.equal(run.calls, explicitlyRejected ? 1 : 2)
      const backendLog = stderr.slice(logOffset)
      assert.match(backendLog, /permission=dsh_consult .*"action":"allow".* evaluated/)
      if (scenario.mode === "workspace-write") {
        assert.match(
          backendLog,
          new RegExp(`permission=external_consult_write .*"action":"${scenario.rule}".* evaluated`),
        )
      }
      assert(
        messages.some(
          ({ info, parts }) =>
            info.role === "user" && parts.some((part) => part.text === `Synthetic prompt for ${scenario.name}`),
        ),
      )
      assert.equal(invocations.length, scenario.runs ? 2 : 0)
      if (scenario.runs) {
        assert(invocations[0]?.includes("--help"))
        const args = invocations[1] ?? []
        const mode = args.indexOf("--permission-mode")
        assert(mode >= 0)
        assert.equal(args[mode + 1], scenario.mode)
        assert.equal(tool?.state?.status, "completed")
        assert(tool?.state?.output?.includes(fixtureAnswer))
        assert(run.result?.includes(fixtureAnswer))
      } else {
        assert.equal(tool?.state?.status, "error")
        const denial = explicitlyRejected ? /rejected permission/ : /rule which prevents/
        assert.match(tool.state.error ?? "", denial)
        if (!explicitlyRejected) assert.match(run.result ?? "", denial)
        assert.doesNotMatch(backendLog, /runtime resolved advisor=dsh|starting dsh consult/)
      }
    } catch (error) {
      failed = true
      console.error(`${scenario.name}:`, error)
    } finally {
      for (const line of stderr.slice(logOffset).split("\n")) {
        if (
          /service=(tool\.(consult-permission|dsh_consult)|permission)|PermissionRejected|PermissionDenied/.test(line)
        ) {
          console.log(line)
        }
      }
    }
  }
  assert(!failed, "One or more DSH sidecar scenarios failed")
  backend.kill("SIGTERM")
  await Promise.race([backend.exited, Bun.sleep(2000)])
  if (backend.exitCode === null) backend.kill("SIGKILL")
  await logs
} catch (error) {
  console.error(
    stderr
      .split("\n")
      .filter((line) =>
        /service=(permission|tool\.(consult-permission|dsh_consult))|WARN |ERROR |permission\..*publishing/.test(line),
      )
      .slice(-45)
      .join("\n"),
  )
  throw error
} finally {
  if (backend?.exitCode === null) backend.kill("SIGKILL")
  if (backend) console.log(`Source sidecar PID ${backend.pid} stopped (exit ${await backend.exited})`)
  await model.stop(true)
  await rm(root, { recursive: true, force: true })
}
