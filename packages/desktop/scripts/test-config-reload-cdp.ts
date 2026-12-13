#!/usr/bin/env bun
/// <reference types="bun" />
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { CdpClient, listTargets } from "./cdp"
import { prepareMcpIpc, prepareMcpRenderer, exerciseMcpPage, mcpSteps } from "./config-mcp-fixture"

// With no flags, retain the direct-backend reload/patch regression.
const ui = process.argv.includes("--mcp-ui")
const acpHome = process.argv.includes("--acp-home")
const home = acpHome || process.argv.includes("--home-recent")
assert(!(home && ui), "Run --home-recent separately from --mcp-ui")
const desktop = resolve(import.meta.dir, "..")
const root = await realpath(await mkdtemp(join(tmpdir(), "opencode-config-reload-cdp-")))
const workspace = join(root, "project")
const profile = join(root, "profile")
const configPath = join(workspace, "opencode.json")
const globalRoot = join(root, "config", "opencode")
const globalPath = join(globalRoot, "opencode.json")
const instructionPaths = ["before.md", "after-reload.md", "after-patch.md"]
const markers = ["FIXTURE_INSTRUCTIONS_BEFORE", "FIXTURE_INSTRUCTIONS_RELOADED", "FIXTURE_INSTRUCTIONS_PATCHED"]
const turns = ui
  ? ["Fixture baseline", ...mcpSteps.map(({ scope, action }) => `Fixture ${scope} ${action}`)]
  : ["Fixture prompt one", "Fixture prompt two", "Fixture prompt three"]
if (acpHome) turns[0] = "permission"
const log = (text: string) => console.log(`[config-reload-cdp] ${text}`)
const password = crypto.randomUUID()
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_STATE_HOME: join(root, "state"),
  SHELL: "/bin/sh",
  LANG: "en_US.UTF-8",
  NO_PROXY: "127.0.0.1,localhost,::1",
  GIT_CONFIG_NOSYSTEM: "1",
}

const children: ReturnType<typeof spawn>[] = []
const controller = new AbortController()
const interrupt = () => {
  controller.abort()
  for (const { child } of children) if (child.exitCode === null) child.kill("SIGTERM")
}
process.once("SIGINT", interrupt)
process.once("SIGTERM", interrupt)

function spawn(label: string, argv: string[], cwd: string, extra: Record<string, string> = {}) {
  const child = Bun.spawn(argv, { cwd, env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const job = { child, label, output: "", drains: [] as Promise<void>[] }
  children.push(job)
  job.drains = [child.stdout, child.stderr].map(async (stream) => {
    for await (const chunk of stream.pipeThrough(new TextDecoderStream()))
      job.output = (job.output + chunk).slice(-16000)
  })
  return job
}

async function wait<T>(label: string, check: () => T | undefined | false | Promise<T | undefined | false>) {
  const deadline = Date.now() + 35_000
  while (Date.now() < deadline) {
    controller.signal.throwIfAborted()
    for (const { child, label } of children) {
      if (child.exitCode !== null && (label !== "renderer build" || child.exitCode !== 0)) {
        throw new Error(`${label} exited (${child.exitCode})`)
      }
    }
    const value = await check()
    if (value !== undefined && value !== false) return value
    await Bun.sleep(80)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

type ModelMessage = { role: string; content: unknown }
type SessionMessage = {
  info: {
    id: string
    sessionID: string
    role: string
    parentID?: string
    time: { completed?: number }
    error?: unknown
  }
  parts: { type: string; text?: string }[]
}
type Event = { directory?: string; payload: { type: string; properties: { sessionID?: string } } }
let provider: ReturnType<typeof Bun.serve> | undefined
let renderer: ReturnType<typeof Bun.serve> | undefined
let cdp: CdpClient | undefined
let eventReader: Promise<void> | undefined
let ptySocket: WebSocket | undefined
const snapshots: { turn: number; messages: ModelMessage[]; tools: string[] }[] = []
const unexpected: string[] = []
const reply = (turn: number) => `Fixture completion ${turn + 1}`

async function test() {
  await Promise.all(
    [profile, workspace, globalRoot, ...Object.values(env).filter((value) => value.startsWith(`${root}/`))].map(
      (path) => mkdir(path, { recursive: true }),
    ),
  )
  const git = Bun.spawnSync(["git", "init", "--quiet"], { cwd: workspace, env })
  assert.equal(git.exitCode, 0, git.stderr.toString())
  const firstResponse = Promise.withResolvers<void>()
  const stops = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const step = Promise.withResolvers<void>()
  let stepRequests = 0
  provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      const input: {
        model?: string
        messages?: ModelMessage[]
        tools?: { function?: { name: string } }[]
      } | null = await request.json().catch(() => null)
      const last = input?.messages?.findLast(
        (entry) => entry.role === "user" && !JSON.stringify(entry.content)?.includes("<system-reminder>"),
      )
      const marker = [...stops.keys()].find((key) => JSON.stringify(last?.content)?.includes(key))
      const chunk = (delta: object, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({
          id: `chatcmpl-fixture-${marker ?? turn}`,
          object: "chat.completion.chunk",
          model: "local",
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`
      if (marker) {
        stops.get(marker)?.resolve()
        if (marker === "STOP_FIXTURE_step") {
          if (++stepRequests > 1) return new Response("unexpected continuation", { status: 400 })
          await step.promise
          const call = {
            index: 0,
            id: "call_step",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ filePath: configPath }) },
          }
          return new Response(
            chunk({ role: "assistant", tool_calls: [call] }) + chunk({}, "tool_calls") + "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": waiting for owner cancellation\n\n"))
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      const turn = turns.findIndex((text) => last?.content === text || JSON.stringify(last?.content)?.includes(text))
      if (path !== "/v1/chat/completions" || input?.model !== "local" || !input.messages || turn < 0) {
        unexpected.push(`${request.method} ${path}, model=${input?.model}, last user=${JSON.stringify(last?.content)}`)
        return new Response("Unexpected fixture model request", { status: 400 })
      }
      snapshots.push({
        turn,
        messages: input.messages,
        tools: (input.tools ?? []).flatMap((tool) => tool.function?.name ?? []),
      })
      if (!ui && turn === 0) await firstResponse.promise
      return new Response(chunk({ role: "assistant", content: reply(turn) }) + chunk({}, "stop") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  const config = {
    ...(acpHome
      ? {
          external_agents: { antigravity: { enabled: true } },
          agent_backends: {
            antigravity: {
              type: "acp",
              command: [process.execPath, resolve(desktop, "../opencode/test/fixture/acp-agent.mjs")],
              env: { ACP_FIXTURE_SPARSE_PERMISSION: "true" },
              permission: "ask",
            },
          },
        }
      : {}),
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    snapshot: false,
    formatter: false,
    lsp: false,
    model: "fixture/local",
    enabled_providers: ["fixture"],
    permission: { "*": "deny", read: "allow", fixture_reload_marker: "allow", "qa_*": "allow" },
    provider: {
      fixture: {
        npm: "@ai-sdk/openai-compatible",
        name: "Fixture",
        options: { baseURL: `${provider.url.origin}/v1`, apiKey: "fixture-key" },
        models: { local: { name: "Fixture", limit: { context: 32768, output: 1024 } } },
      },
    },
  }
  const mcpFixture = join(root, "mcp.mjs")
  await writeFile(
    mcpFixture,
    `import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  const result = request.method === "initialize"
    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
    : { tools: [{ name: process.argv[2] || "reload_marker", inputSchema: { type: "object", properties: {} } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
}`,
  )
  const instructions = (turn: number) => [instructionPaths[turn]]
  const save = (turn: number) =>
    writeFile(
      configPath,
      JSON.stringify({
        ...config,
        instructions: instructions(turn),
        ...(turn === 1
          ? { mcp: { fixture: { type: "local", command: [process.execPath, mcpFixture], codemode: false } } }
          : {}),
      }),
    )
  await Promise.all([
    save(0),
    ...(ui ? [writeFile(globalPath, JSON.stringify({ $schema: config.$schema, share: "disabled" }))] : []),
    ...instructionPaths.map((path, i) => writeFile(join(workspace, path), `${markers[i]}\n`)),
  ])

  const webRoot = join(root, "renderer")
  const appRoot = resolve(desktop, "../app")
  const viteConfig = ui ? await prepareMcpRenderer(root, appRoot, workspace) : undefined
  const ipc = ui ? await prepareMcpIpc(root, workspace, globalRoot, [globalPath, configPath]) : undefined
  log("Building the renderer into scratch storage")
  const build = spawn(
    "renderer build",
    [
      process.execPath,
      "run",
      "build",
      "--outDir",
      webRoot,
      "--sourcemap",
      "false",
      ...(viteConfig ? ["--config", viteConfig] : []),
    ],
    appRoot,
  )
  // `serve --port 0` can prefer 4096; don't let it touch a shared endpoint.
  const startBackend = async (label: string) => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
    const port = probe.port
    await probe.stop(true)
    const base = `http://127.0.0.1:${port}`
    const backend = spawn(
      label,
      [
        process.execPath,
        "--conditions=browser",
        resolve(desktop, "../opencode/src/index.ts"),
        "--print-logs",
        "serve",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      workspace,
      {
        OPENCODE_DB: join(root, "fixture.db"),
        npm_config_offline: "true",
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
        OPENCODE_DISABLE_EMBEDDED_WEB_UI: "true",
        OPENCODE_DISABLE_EXTENSIONS: "true",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
        OPENCODE_CLIENT: "desktop",
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_SERVER_PASSWORD: password,
      },
    )
    await wait("owned source backend", () => backend.output.includes(`opencode server listening on ${base}`))
    return base
  }
  const base = await startBackend("source backend")
  const shared = home || process.argv.includes("--shared-db")
  const observer = shared ? await startBackend("observer backend") : undefined
  const headers = {
    Authorization: `Basic ${btoa(`opencode:${password}`)}`,
    "x-opencode-directory": encodeURIComponent(workspace),
    connection: "close",
  }
  const request = async (
    path: string,
    method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
    body?: object,
    endpoint = base,
  ) => {
    const response = await fetch(endpoint + path, {
      keepalive: false,
      method,
      headers: body ? { ...headers, "content-type": "application/json" } : headers,
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    }).catch((error) => {
      throw new Error(`${method} ${path}: ${String(error)}`)
    })
    const text = await response.text()
    assert(response.ok, `${method} ${path}: HTTP ${response.status} ${text.slice(0, 800)}`)
    return response.status === 204 ? undefined : JSON.parse(text)
  }
  const response = await fetch(`${base}/global/event`, {
    keepalive: false,
    headers,
    signal: controller.signal,
  })
  assert(response.ok && response.body && response.headers.get("content-type")?.includes("text/event-stream"))
  const events: Event[] = []
  let eventError: unknown
  eventReader = (async () => {
    let buffer = ""
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk
      for (let offset = buffer.indexOf("\n"); offset >= 0; offset = buffer.indexOf("\n")) {
        const line = buffer.slice(0, offset)
        buffer = buffer.slice(offset + 1)
        if (line.startsWith("data:")) events.push(JSON.parse(line.slice(5)))
      }
    }
    if (!controller.signal.aborted) throw new Error("Global event stream ended unexpectedly")
  })().catch((error) => {
    if (!controller.signal.aborted) eventError = error
  })
  const observe = (predicate: (event: Event) => boolean) => {
    if (eventError) throw eventError
    return events.some(predicate)
  }
  await wait("global event stream connected", () => observe(({ payload }) => payload.type === "server.connected"))
  const { id }: { id: string } = await request("/session", "POST", {
    title: "Config hot reload fixture",
    ...(acpHome ? { channel: { kind: "acp", advisor: "antigravity" } } : {}),
  })
  if (ui) await request(`/project/open?directory=${encodeURIComponent(workspace)}`, "POST")
  assert.deepEqual((await request("/config")).instructions, instructions(0))
  await wait("renderer build", () => build.child.exitCode === 0)

  const history = `/session/${id}/message`
  const active = async () => {
    assert.equal((await request("/session/status"))[id]?.type, "busy")
    const rows: SessionMessage[] = await request(history)
    const assistant = rows.find(({ info }) => info.role === "assistant")
    assert(assistant && !assistant.info.time.completed && !assistant.info.error)
    return assistant.info.id
  }
  const endpoint = home ? observer : base
  assert(endpoint)
  let original: string | undefined
  let preview = false
  let approval: string | undefined
  if (home) {
    assert.notEqual(endpoint, base)
    await request(`/session/${id}/prompt_async`, "POST", {
      ...(acpHome ? {} : { model: { providerID: "fixture", modelID: "local" } }),
      parts: [{ type: "text", text: turns[0] }],
    })
    if (acpHome) {
      approval = await wait(
        "ACP permission",
        async () => (await request("/permission")).find((item: { sessionID: string }) => item.sessionID === id)?.id,
      )
      await wait("ACP tool persisted", async () =>
        (await request(history)).some(
          (row: SessionMessage) => row.info.role === "assistant" && row.parts.some((part) => part.type === "tool"),
        ),
      )
    } else await wait("A model request in flight", () => snapshots.length > 0)
    original = await active()
    log(`A ${base} busy session=${id} assistant=${original}, opening home on B ${observer}`)
  }

  // Serve the genuine web renderer and its SDK requests on one owned loopback origin.
  // Config mutations below use the authenticated backend directly, not desktop IPC.
  renderer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const path = url.pathname
      if (request.method === "GET" && request.headers.get("accept")?.includes("text/html")) {
        return new Response(Bun.file(join(webRoot, "index.html")))
      }
      if (request.method === "GET" && /^(\/assets\/[^/]+|\/favicon[^/]*)$/.test(path)) {
        const file = Bun.file(join(webRoot, path))
        return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 })
      }
      const forwarded = new Headers(request.headers)
      forwarded.set("authorization", headers.Authorization)
      forwarded.delete("host")
      forwarded.set("connection", "close")
      forwarded.set("accept-encoding", "identity")
      const result = await fetch(endpoint + path + url.search, {
        keepalive: false,
        method: request.method,
        headers: forwarded,
        body: request.body ? await request.arrayBuffer() : undefined,
        signal: controller.signal,
      }).catch((error) => {
        if (!controller.signal.aborted) log(`Renderer request failed: ${request.method} ${path}: ${String(error)}`)
        throw error
      })
      if (home && request.method === "GET" && path === history && url.searchParams.get("limit") === "20") {
        log(`Home → B ${endpoint} GET ${path}${url.search} HTTP ${result.status}`)
        const rows: SessionMessage[] = await result.clone().json()
        preview = result.ok && rows.some(({ info }) => info.id === original && !info.time.completed && !info.error)
      }
      return new Response(result.body, {
        status: result.status,
        headers: { "content-type": result.headers.get("content-type") ?? "application/json" },
      })
    },
  })
  const route = home ? "/" : `/${Buffer.from(workspace).toString("base64url")}/session/${id}`
  const entryUrl = new URL(route, renderer.url)
  entryUrl.searchParams.set("fixture", crypto.randomUUID())
  const main = join(root, "electron.cjs")
  await writeFile(
    main,
    `
const { app, BrowserWindow, ipcMain } = require("electron")
app.setPath("userData", ${JSON.stringify(profile)})
app.setPath("sessionData", ${JSON.stringify(profile)})
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1")
app.commandLine.appendSwitch("remote-debugging-port", "0")
app.commandLine.appendSwitch("no-proxy-server")
app.whenReady().then(() => {
  const window = new BrowserWindow({ show: false, width: 1280, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false,
      ${ipc ? `preload: ${JSON.stringify(ipc.preload)}` : ""} } })
  const origin = ${JSON.stringify(renderer.url.origin)}
  ${ipc?.handlers ?? ""}
  window.webContents.session.webRequest.onBeforeRequest((details, reply) => {
    const requestOrigin = new URL(details.url).origin.replace(/^ws/, "http")
    reply({ cancel: /^(https?|wss?):/.test(details.url) && requestOrigin !== origin })
  })
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  window.webContents.on("console-message", (event) => {
    if (event.level === "warning" || event.level === "error" || event.message.startsWith("[config-mcp]")) console.error(event.message)
  })
  return window.loadURL(${JSON.stringify(entryUrl.href)})
}).catch((error) => { console.error(String(error)); app.exit(1) })
app.on("window-all-closed", () => app.quit())
`,
  )
  const executable: unknown = require("electron")
  assert(typeof executable === "string", "Expected the workspace Electron executable")
  const electron = spawn("Electron", [executable, main], workspace)
  const cdpHost = await wait(
    "Electron-assigned CDP port",
    () => electron.output.match(/DevTools listening on ws:\/\/(127\.0\.0\.1:\d+)\//)?.[1],
  )
  log(`Owned Electron CDP endpoint: ${cdpHost}`)
  const target = await wait("nonce-bearing renderer page", async () =>
    (await listTargets(`http://${cdpHost}`).catch(() => [])).find(
      (entry) => entry.type === "page" && entry.url === entryUrl.href,
    ),
  )
  assert.equal(new URL(target.webSocketDebuggerUrl).host, cdpHost)
  const client = (cdp = await CdpClient.connect(target.webSocketDebuggerUrl))
  const run = <T>(expression: string) => {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      void client
        .evaluate<T>(expression)
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort))
    })
  }
  if (home) {
    await wait(
      "B preview and rendered recent session",
      () =>
        preview &&
        run<boolean>(`location.pathname === '/' &&
      [...document.querySelectorAll('section[aria-labelledby="home-recent-sessions"] .home-card-description')]
        .some(node => node.innerText.trim() === ${JSON.stringify(turns[0])})`),
    )
    assert.equal(await active(), original)
    const received = (type: string) =>
      observe(({ payload }) => payload.type === type && payload.properties.sessionID === id)
    assert(!received("session.idle"))
    log(`CDP confirmed home-recent preview while A remained busy, releasing ${original}`)
    if (acpHome) await request(`/permission/${approval}/reply`, "POST", { reply: "once" }, endpoint)
    else firstResponse.resolve()
    await wait("A idle after preview", () => received("session.idle"))
    assert(!received("session.error"))
    const rows: SessionMessage[] = await request(history)
    const assistants = rows.filter(({ info }) => info.role === "assistant")
    assert.equal(assistants.length, 1)
    const [{ info, parts }] = assistants
    assert.equal(info.id, original)
    assert(info.time.completed && !info.error)
    assert(parts.some((part) => part.type === "text" && part.text === (acpHome ? "PERMISSION_allow" : reply(0))))
    assert.equal(snapshots.length, acpHome ? 0 : 1)
    assert.deepEqual(unexpected, [])
    log(`PASS: home-recent on B, A completed original assistant=${original} session=${id} without abort`)
    return
  }
  const editor = 'document.querySelector(\'[data-component="prompt-input"][contenteditable="true"]\')'
  await wait("session editor", () => run<boolean>(`location.pathname === ${JSON.stringify(route)} && !!${editor}`))
  const documentToken = crypto.randomUUID()
  await run(`window.fixtureDocumentToken = ${JSON.stringify(documentToken)}`)

  const send = async (turn: number) => {
    // Use the same async endpoint as the composer, from the live renderer.
    // The standalone renderer can display this session but lacks the desktop agent selection state.
    log(`Submitting turn ${turn + 1} via renderer session API`)
    const prompt = { model: { providerID: "fixture", modelID: "local" }, parts: [{ type: "text", text: turns[turn] }] }
    await run(`(async () => {
        const response = await fetch(${JSON.stringify(`/session/${id}/prompt_async?directory=${encodeURIComponent(workspace)}`)}, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: ${JSON.stringify(JSON.stringify(prompt))}
        })
        if (!response.ok) throw new Error('prompt_async: HTTP ' + response.status + ' ' + await response.text())
    })()`)
    await wait(`rendered reply ${turn + 1}`, () =>
      run<boolean>(`document.body.innerText.includes(${JSON.stringify(reply(turn))})`),
    )
    const messages: SessionMessage[] = await request(`/session/${id}/message`)
    const user = messages.find(
      (message) => message.info.role === "user" && message.parts.some((part) => part.text === turns[turn]),
    )
    assert(user)
    await wait(
      `session idle after turn ${turn + 1}`,
      () =>
        events.filter((event) => event.payload.type === "session.idle" && event.payload.properties.sessionID === id)
          .length >=
        turn + 1,
    )
    const persisted: SessionMessage[] = await request(`/session/${id}/message`)
    assert(
      persisted.some(
        ({ info, parts }) =>
          info.sessionID === id &&
          info.role === "assistant" &&
          info.parentID === user.info.id &&
          !!info.time.completed &&
          parts.some((part) => part.type === "text" && part.text === reply(turn)),
      ),
    )
    const matches = snapshots.filter((entry) => entry.turn === turn)
    assert.equal(matches.length, 1, `Expected exactly one model input for turn ${turn + 1}`)
    const modelInput = matches[0].messages
    const system = JSON.stringify(modelInput.filter((entry) => entry.role === "system"))
    const reminder = modelInput.findLast(
      ({ role, content }) =>
        role === "user" &&
        typeof content === "string" &&
        content.startsWith("<system-reminder>") &&
        content.includes(markers[turn]),
    )?.content
    const current = turn ? String(reminder ?? "") : system
    if (!ui || turn === 0)
      for (const [i, marker] of markers.entries())
        assert.equal(current.includes(marker), i === turn, `Turn ${turn + 1}: ${marker}`)
    if (turn) {
      if (!ui)
        assert(
          current.includes(`${instructionPaths[turn - 1]} no longer apply`),
          "Expected explicit retirement of previous instructions",
        )
      assert(
        modelInput.some(
          ({ role, content }) => role === "assistant" && JSON.stringify(content).includes(reply(turn - 1)),
        ),
      )
    }
    assert.equal(await run("window.fixtureDocumentToken"), documentToken, "Renderer document was reloaded")
    assert.equal(await run("location.pathname"), route, "Renderer left the original session")
    log(
      ui
        ? `Turn ${turn + 1}: reply rendered and persisted in ${id}`
        : `Turn ${turn + 1}: model input carries ${markers[turn]}${turn ? " and retires the previous instructions" : ""}`,
    )
  }

  const terminal: { id: string; pid: number } = await request("/pty", "POST", { command: "/bin/sh" })
  assert(terminal.pid > 0)
  if (ui) {
    const ptyPath = `/pty/${terminal.id}`
    const socket = (ptySocket = new WebSocket(
      `${base.replace(/^http/, "ws")}${ptyPath}/connect?directory=${encodeURIComponent(workspace)}`,
      { headers: { Authorization: headers.Authorization } },
    ))
    let output = ""
    let disconnected = false
    socket.addEventListener("message", ({ data }) => {
      if (typeof data === "string") output += data
    })
    socket.addEventListener("close", () => {
      disconnected = true
    })
    socket.addEventListener("error", () => {
      disconnected = true
    })
    const checkPty = async (turn: number) => {
      assert.equal((await request(ptyPath)).pid, terminal.pid, "Config UI replaced the terminal process")
      assert(!disconnected && socket.readyState === WebSocket.OPEN, "Config UI disconnected the original PTY socket")
      // Split the marker so matching it requires real shell output, not input echo.
      socket.send(`printf '%s%s\\n' PTY_FIXTURE_ ${turn}_OK\n`)
      await wait(`PTY output after turn ${turn + 1}`, () => {
        assert(!disconnected, "Original PTY socket closed")
        return output.includes(`PTY_FIXTURE_${turn}_OK`)
      })
    }
    const checkDisposal = () =>
      assert(
        !observe(({ payload }) => ["global.disposed", "server.instance.disposed"].includes(payload.type)),
        "Config UI disposed an instance",
      )
    await wait("original PTY WebSocket", () => {
      assert(!disconnected, "Could not connect to the fixture PTY")
      return socket.readyState === WebSocket.OPEN
    })
    await exerciseMcpPage({
      run,
      wait,
      client,
      request,
      workspace,
      globalRoot,
      configPath,
      globalPath,
      route,
      mcpFixture,
      log,
      async verify(turn, tool) {
        await send(turn)
        assert.deepEqual(
          snapshots[turn].tools.filter((name) => name.startsWith("qa_")),
          tool ? [tool] : [],
        )
        await checkPty(turn)
        checkDisposal()
      },
    })
    assert.deepEqual(
      snapshots.map(({ turn }) => turn),
      turns.map((_, i) => i),
    )
    assert.deepEqual(unexpected, [])
    checkDisposal()
    socket.close()
    await request(ptyPath, "DELETE")
    log(`PASS: project and global MCP create/edit/delete, same session (${id}), no disposal, original PTY responsive`)
  } else {
    const firstTurn = send(0).then(
      () => undefined,
      (error: unknown) => ({ error }),
    )
    try {
      await wait("first model request in flight", () => snapshots.some(({ turn }) => turn === 0))
      if (observer) {
        const read = (path: string) => request(path, "GET", undefined, observer)
        assert.equal((await read("/session/status"))[id]?.type, "busy")
        const history = await read(`/session/${id}/message?limit=20`)
        const assistant = history.find((item: SessionMessage) => item.info.role === "assistant")
        assert(assistant && !assistant.info.time.completed && !assistant.info.error)
        const overview = await read(`/session/${id}/overview?limit=20`)
        assert.deepEqual(overview.messages, history)
        log("PASS: second backend sees the active native turn and unchanged history")
      }
      await save(1)
      const reloaded = await request("/config/reload", "POST")
      assert.deepEqual(reloaded.instructions, instructions(1))
      const mcp = await request("/mcp")
      assert.equal(mcp.fixture?.status, "connected", JSON.stringify(mcp.fixture))
      const current: { pid: number } = await request(`/pty/${terminal.id}`)
      assert.equal(current.pid, terminal.pid, "Reload replaced the terminal process")
    } finally {
      firstResponse.resolve()
    }
    const firstResult = await firstTurn
    if (firstResult) throw firstResult.error
    await send(1)
    const patched = await request("/config", "PATCH", { instructions: instructions(2), mcp: {} })
    assert.deepEqual(patched.instructions, instructions(2))
    assert.deepEqual((await Bun.file(configPath).json()).instructions, instructions(2))
    await send(2)
    const current: { pid: number } = await request(`/pty/${terminal.id}`)
    assert.equal(current.pid, terminal.pid, "Saving project configuration replaced the terminal process")
    await request(`/pty/${terminal.id}`, "DELETE")
    assert.deepEqual(
      snapshots.map(({ turn }) => turn),
      [0, 1, 2],
    )
    assert.deepEqual(
      snapshots.map(({ tools }) => tools.includes("fixture_reload_marker")),
      [false, true, false],
    )
    assert.deepEqual(unexpected, [])
    assert(
      !observe(
        ({ directory, payload }) =>
          payload.type === "global.disposed" ||
          (directory === workspace && payload.type === "server.instance.disposed"),
      ),
      "Config mutation disposed the instance",
    )
    log(`PASS: both scoped mutations updated instructions in the same session (${id}) without disposal`)
    if (observer) {
      for (const mode of ["pause", "full", "step"]) {
        const marker = `STOP_FIXTURE_${mode}`
        const started = Promise.withResolvers<void>()
        stops.set(marker, started)
        const chat = await request("/session", "POST", { title: marker })
        const route = `/session/${chat.id}`
        await run(
          `fetch(${JSON.stringify(`${route}/prompt_async?directory=${encodeURIComponent(workspace)}`)}, {method:'POST', headers:{'content-type':'application/json'},body:JSON.stringify({model:{providerID:'fixture',modelID:'local'},parts:[{type:'text',text:${JSON.stringify(marker)}}]})}).then(r=>{if(!r.ok)throw Error(String(r.status))})`,
        )
        await Promise.race([
          started.promise,
          Bun.sleep(15000).then(() => {
            throw Error("native model request missing")
          }),
        ])
        const localStatus = async () => (await request("/session/status"))[chat.id]
        await request(`${route}/stop-after-step`, "POST", {}, observer)
        await wait("remote step latch", async () => (await localStatus())?.stopAfterStep)
        if (mode === "step") {
          step.resolve()
          await wait("step boundary", async () => ((await localStatus()) ? undefined : true))
          const rows: SessionMessage[] = await request(`${route}/message`)
          const tool = rows.flatMap((row) => row.parts).find((part) => part.type === "tool")
          assert(tool && JSON.stringify(tool).includes('"abortSource":"stop-after-step"'), JSON.stringify(tool))
          assert.equal(stepRequests, 1)
          log("PASS: remote stop-after-step blocked the next tool and prevented another model call")
          continue
        }
        await request(`${route}/stop-after-step`, "DELETE", undefined, observer)
        await wait("remote step latch cleared", async () => ((await localStatus())?.stopAfterStep ? undefined : true))
        await request(`${route}/abort`, "POST", { mode }, observer)
        await wait("remote stop completion", async () =>
          (await request("/session/status", "GET", undefined, observer))[chat.id] ? undefined : true,
        )
        const messages = await request(`${route}/message`)
        assert(
          messages.some(
            (row: { info: { role: string; error?: { name: string } } }) =>
              row.info.role === "assistant" && row.info.error?.name === "MessageAbortedError",
          ),
        )
        log(`PASS: remote arm, disarm and ${mode} on native run`)
      }
    }
  }
}

try {
  await test()
} catch (error) {
  process.exitCode = 1
  const redact = (text: string) => text.replaceAll(password, "[fixture password]")
  console.error(redact(error instanceof Error ? error.stack || error.toString() : String(error)))
  if (cdp && !controller.signal.aborted) {
    const view = await Promise.race([
      cdp.evaluate<string>("document.body.innerText.slice(-2400)").catch(() => undefined),
      Bun.sleep(1000).then(() => undefined),
    ])
    if (view) console.error(`[renderer]\n${view}`)
  }
  if (unexpected.length) console.error(`Unexpected provider requests: ${unexpected.join("; ")}`)
  for (const job of children) {
    if (job.label !== "renderer build" || job.child.exitCode !== 0)
      console.error(`[${job.label}]\n${redact(job.output.slice(-4500))}`)
  }
} finally {
  ptySocket?.close()
  cdp?.close()
  controller.abort()
  await Promise.all([
    Promise.race([Promise.all([eventReader, renderer?.stop(true), provider?.stop(true)]), Bun.sleep(2000)]),
    ...children.map(async ({ child, drains }) => {
      if (child.exitCode === null) {
        child.kill("SIGTERM")
        await Promise.race([child.exited, Bun.sleep(3000)])
        if (child.exitCode === null) child.kill("SIGKILL")
      }
      await child.exited
      await Promise.all(drains)
    }),
  ])
  await rm(root, { recursive: true, force: true })
  process.removeListener("SIGINT", interrupt)
  process.removeListener("SIGTERM", interrupt)
}
// Bun can keep a cancelled SSE socket referenced even after its owned servers stop.
process.exit(process.exitCode ?? 0)
