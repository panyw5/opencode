#!/usr/bin/env bun
/// <reference types="bun" />
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createRemoteGateway } from "../src/main/remote/gateway"
import { CdpClient, listTargets } from "./cdp"

const desktop = resolve(import.meta.dir, "..")
const opencode = resolve(desktop, "../opencode")
const args = process.argv.slice(2)
const fixedDeadline = args.includes("--fixed-deadline")
const timeoutHistory = args.includes("--timeout-history")
const queuedQuestion = args.includes("--queued-question")
const portArg = args.find((arg) => arg.startsWith("--cdp-port="))
const explicitPort = portArg ? Number(portArg.slice("--cdp-port=".length)) : undefined
assert(
  args.every(
    (arg) => arg === portArg || ["--keep", "--fixed-deadline", "--timeout-history", "--queued-question"].includes(arg),
  ),
  "Use --cdp-port=PORT, --fixed-deadline, --timeout-history, --queued-question and/or --keep",
)
assert(explicitPort === undefined || (Number.isInteger(explicitPort) && explicitPort >= 1024 && explicitPort <= 65535))

async function available(port: number) {
  try {
    await Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response(null, { status: 404 }) }).stop(true)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") return false
    throw error
  }
}
const port = explicitPort ?? ((await available(9222)) ? 9222 : 19222)
assert(await available(port), `CDP port ${port} is occupied; choose an unused --cdp-port=PORT`)
const endpoint = `http://127.0.0.1:${port}`
const root = await realpath(await mkdtemp(join(process.env.ACP_CDP_TMPDIR ?? tmpdir(), "opencode-acp-cdp-")))
const workspace = join(root, "workspace")
const trace = join(root, "acp.jsonl")
const profile = join(root, "profile")
const password = crypto.randomUUID()
const log = (line: string) => console.log(`[acp-cdp] ${line}`)
log(`scratch=${root} cdp=${endpoint}`)

// Do not inherit provider keys, OPENCODE_*, Electron flags, or proxy configuration.
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"),
  XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_CONFIG_HOME: join(root, "config"),
  SHELL: "/bin/sh",
  LANG: "en_US.UTF-8",
  NO_PROXY: "127.0.0.1,localhost,::1",
  GIT_CONFIG_NOSYSTEM: "1",
}
let backend: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined
let electron: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined
let build: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined
let gateway: Awaited<ReturnType<typeof createRemoteGateway>> | undefined
let client: CdpClient | undefined
let browserBridge: WebSocket | undefined
let providerCalls = 0
let backendOutput = ""
let electronOutput = ""
const provider = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => {
    providerCalls++
    return new Response("Unexpected native model request in ACP fixture", { status: 400 })
  },
})
const stop = async (child: ReturnType<typeof Bun.spawn> | undefined) => {
  if (!child || child.exitCode !== null) return
  child.kill("SIGTERM")
  await Promise.race([child.exited, Bun.sleep(3_000)])
  if (child.exitCode === null) child.kill("SIGKILL")
  await child.exited
}
const drain = async (stream: ReadableStream<Uint8Array>, append: (text: string) => void) => {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return
      append(value)
    }
  } finally {
    reader.releaseLock()
  }
}
const drains: Promise<void>[] = []
let interrupted = false
const interrupt = () => {
  interrupted = true
  // Also unblock a build or a CDP call currently awaiting a child.
  for (const child of [build, electron, backend]) if (child?.exitCode === null) child.kill("SIGTERM")
}
process.once("SIGINT", interrupt)
process.once("SIGTERM", interrupt)

async function wait<T>(description: string, check: () => Promise<T | false | undefined>, ms = 25_000): Promise<T> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (interrupted) throw new Error("Interrupted")
    if (backend?.exitCode != null || electron?.exitCode != null)
      throw new Error(`Child exited waiting for ${description}`)
    const value = await check()
    if (value !== false && value !== undefined) return value
    await Bun.sleep(80)
  }
  throw new Error(`Timed out: ${description}`)
}

type Message = {
  info: { role: string; time: { completed?: number } }
  parts: {
    type: string
    text?: string
    tool?: string
    state?: { status: string; output?: string }
  }[]
}
type Pending = { id: string; sessionID: string; expiresAt?: number; timeoutPause?: unknown }

try {
  await Promise.all(
    [workspace, profile, ...Object.values(env).filter((value) => value.startsWith(`${root}/`))].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  )
  const webRoot = join(root, "remote-web")
  log("building remote renderer into scratch directory")
  build = Bun.spawn([process.execPath, "run", "build", "--outDir", webRoot, "--sourcemap", "false"], {
    cwd: resolve(desktop, "../app"),
    env: { ...env, VITE_OPENCODE_REMOTE: "true" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const buildOutput = Promise.all([build.stdout, build.stderr].map((stream) => new Response(stream).text()))
  const [buildCode, output] = await Promise.all([build.exited, buildOutput])
  assert.equal(buildCode, 0, `Remote renderer build failed:\n${output.join("\n").slice(-6000)}`)

  const config = {
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    snapshot: false,
    model: "fixture/local",
    enabled_providers: ["fixture"],
    provider: {
      fixture: {
        npm: "@ai-sdk/openai-compatible",
        name: "Fixture",
        options: {
          baseURL: `${provider.url.origin}/v1`,
          apiKey: "fake-local-key",
        },
        models: { local: { name: "ACP fixture fallback", limit: { context: 8192, output: 1024 } } },
      },
    },
    permission: { "*": "allow", project_task_list: "ask" },
    external_agents: { codex: { enabled: true } },
    agent_channels: fixedDeadline ? { timeout_ms: 45_000 } : undefined,
    agent_backends: {
      codex: {
        type: "acp",
        command: [process.execPath, join(opencode, "test/fixture/acp-desktop-lifecycle.mjs"), trace],
        tools: ["question", "project_task_list", "gpt_pro_consult"],
      },
    },
  }
  // `serve --port 0` tries 4096 first in this checkout. Explicitly choose a fresh port.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const backendPort = probe.port
  await probe.stop(true)
  backend = Bun.spawn(
    [
      process.execPath,
      "--conditions=browser",
      join(opencode, "src/index.ts"),
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(backendPort),
    ],
    {
      cwd: workspace,
      env: {
        ...env,
        OPENCODE_DB: join(root, "sidecar.db"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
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
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  for (const stream of [backend.stdout, backend.stderr]) {
    drains.push(
      drain(stream, (text) => {
        backendOutput = (backendOutput + text).slice(-200_000)
      }),
    )
  }
  const backendUrl = await wait(
    "source backend listening",
    async () => backendOutput.match(/opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1],
  )
  assert.equal(backendUrl, `http://127.0.0.1:${backendPort}`)
  const request = async <T>(route: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${backendUrl}${route}`, {
      headers: {
        authorization: `Basic ${btoa(`opencode:${password}`)}`,
        "x-opencode-directory": encodeURIComponent(workspace),
        "content-type": "application/json",
      },
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    }).catch((error) => {
      throw new Error(`Sidecar request failed for ${route}: ${String(error)}`, { cause: error })
    })
    const text = await response.text()
    assert(response.ok, `${route}: HTTP ${response.status} ${text}`)
    return responseJson<T>(text)
  }
  const { id } = await request<{ id: string }>("/session", {
    title: "Isolated ACP lifecycle",
    channel: { kind: "acp", advisor: "codex" },
  })
  // Fake only the desktop-owned consultation executor, not the ACP MCP tool,
  // its transcript projector, the remote gateway, or the session UI.
  const consultationID = "fixture-background-consult"
  const owner = `${workspace}\n${id}`
  const ticketResponse = await fetch(`${backendUrl}/browser/bridge/ticket`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "x-opencode-ticket": "1" },
    signal: AbortSignal.timeout(5000),
  })
  assert(ticketResponse.ok, `Fixture browser bridge ticket: HTTP ${ticketResponse.status}`)
  const { ticket } = await ticketResponse.json()
  const bridge = new WebSocket(
    `${backendUrl.replace(/^http:/, "ws:")}/browser/bridge?ticket=${encodeURIComponent(ticket)}`,
  )
  browserBridge = bridge
  let consultationStarted = false
  let bridgeError: Error | undefined
  bridge.addEventListener("message", ({ data }) => {
    const frame = JSON.parse(String(data))
    if (frame.type !== "cmd") return
    const respond = (result: unknown) => bridge.send(JSON.stringify({ type: "resp", id: frame.id, ok: true, result }))
    try {
      if (frame.name === "gpt-pro") {
        assert.equal(frame.args.owner, owner)
        assert.equal(frame.args.action, "consult")
        assert.equal(frame.args.background, true)
        assert.equal(frame.args.prompt, "Fixture background consultation")
        assert.equal(consultationStarted, false)
        consultationStarted = true
        respond({
          id: consultationID,
          owner,
          phase: "generating",
          background: true,
          url: "about:blank",
          prompt: frame.args.prompt,
          revision: 0,
        })
      } else if (frame.name === "gpt-pro-notifications") {
        respond([])
      } else if (frame.name === "gpt-pro-cancel-owner") {
        assert.equal(consultationStarted, false, "Background consultation was cancelled after its starting turn")
        respond({ cancelled: 0 })
      } else throw new Error(`Unexpected browser bridge command: ${frame.name}`)
    } catch (error) {
      bridgeError = new Error(String(error))
      bridge.send(JSON.stringify({ type: "resp", id: frame.id, ok: false, error: String(error) }))
    }
  })
  await wait("fixture browser bridge connected", async () => bridge.readyState === WebSocket.OPEN)
  bridge.send(JSON.stringify({ type: "hello", client: "desktop", version: "fixture", views: [] }))
  gateway = await createRemoteGateway({
    upstream: () => ({ url: backendUrl, username: "opencode", password }),
    webRoot,
    allowHttpForTests: true,
    saveAuth: async () => {},
    log: (line) => {
      if (line.startsWith("remote-gateway ") && !line.includes("request-rejected")) log(line)
    },
  })
  gateway.setPublicOrigin(gateway.url)
  const invite = new URL((await gateway.createPairing(gateway.url)).url)
  // The exact nonce-bearing URL is required before a single CDP command is sent.
  invite.searchParams.set("fixture", crypto.randomUUID())
  const main = join(root, "electron.cjs")
  await writeFile(
    main,
    `
const { app, BrowserWindow } = require("electron")
app.setPath("userData", ${JSON.stringify(profile)})
app.setPath("sessionData", ${JSON.stringify(profile)})
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1")
app.commandLine.appendSwitch("remote-debugging-port", ${JSON.stringify(String(port))})
app.commandLine.appendSwitch("lang", "en-US")
app.commandLine.appendSwitch("no-proxy-server")
app.whenReady().then(() => {
  const window = new BrowserWindow({ show: false, width: 1280, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } })
  const origin = ${JSON.stringify(gateway.url)}
  window.webContents.session.webRequest.onBeforeRequest((details, reply) => {
    reply({ cancel: /^https?:/.test(details.url) && new URL(details.url).origin !== origin })
  })
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  return window.loadURL(${JSON.stringify(invite.href)})
}).catch((error) => { console.error(String(error)); app.exit(1) })
app.on("window-all-closed", () => app.quit())
`,
    { mode: 0o600 },
  )
  assert(await available(port), `CDP port ${port} was claimed before launch`)
  const executable: unknown = require("electron")
  assert(typeof executable === "string", "Expected the workspace Electron executable")
  electron = Bun.spawn([executable, main], {
    cwd: workspace,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  })
  drains.push(
    drain(electron.stderr, (text) => {
      electronOutput += text
    }),
  )
  // The login page strips the fragment immediately. Match networking origin, path and nonce, not the hash.
  const target = await wait("owned Electron pairing page", async () =>
    (await listTargets(endpoint).catch(() => [])).find(
      (entry) => entry.type === "page" && entry.url.split("#")[0] === invite.href.split("#")[0],
    ),
  )
  const ws = new URL(target.webSocketDebuggerUrl)
  assert.equal(ws.host, new URL(endpoint).host)
  client = await CdpClient.connect(ws.href)
  const cdp = client
  const run = <T>(expression: string) =>
    Promise.race([
      cdp.evaluate<T>(expression),
      new Promise<never>((_, reject) => {
        const timeout = setTimeout(
          () => reject(new Error(`CDP evaluation timed out: ${expression.slice(0, 100)}`)),
          5_000,
        )
        timeout.unref()
      }),
    ])
  const editor = '[data-component="prompt-input"][contenteditable="true"]'
  const submit = '[data-action="prompt-submit"]'
  const click = async (selector: string) => {
    const expression = `document.querySelector(${JSON.stringify(selector)})`
    await wait(selector, () => run<boolean>(`!!${expression}`))
    await run(`${expression}.click()`)
  }
  await click("#connect")
  await wait("paired remote renderer", () =>
    run<boolean>(`location.pathname === '/' && !!document.querySelector('#root')`),
  )
  const sessionRoute = `/${Buffer.from(workspace).toString("base64url")}/session/${id}`
  await cdp.call("Page.navigate", { url: `${gateway.url}${sessionRoute}` })
  await wait("ACP composer", () => run<boolean>(`!!document.querySelector(${JSON.stringify(editor)})`))

  const send = async (scenario: string) => {
    await wait(`composer ready for ${scenario}`, () =>
      run<boolean>(`!!document.querySelector(${JSON.stringify(editor)})`),
    )
    await run(`document.querySelector(${JSON.stringify(editor)}).focus()`)
    await cdp.call("Input.insertText", { text: `ACP_FIXTURE_${scenario}` })
    await click(`${submit}:not([disabled]):not([data-icon="stop"])`)
  }
  const messages = () => request<Message[]>(`/session/${id}/message`)
  const pending = (kind: "question" | "permission") =>
    request<Pending[]>(`/${kind}`).then((entries) => entries.find((entry) => entry.sessionID === id))
  const traceEntries = async () =>
    (await Bun.file(trace).text())
      .trim()
      .split("\n")
      .map((line) => responseJson<{ event: string; scenario: string }>(line))
  const idle = () =>
    request<Record<string, { type: string }>>("/session/status").then(
      (status) => !status[id] || status[id].type === "idle",
    )
  const reply = async (marker: string, tool?: string) => {
    await wait(`persisted ${marker}`, async () =>
      (await messages()).some(
        ({ info, parts }) =>
          info.role === "assistant" &&
          !!info.time.completed &&
          parts.some((part) => part.text === marker) &&
          (!tool || parts.some((part) => part.tool === tool && part.state?.status === "completed")),
      ),
    )
    await wait(`rendered ${marker}`, () => run<boolean>(`document.body.innerText.includes(${JSON.stringify(marker)})`))
    await wait("foreground idle", idle)
    log(`verified ${marker}${tool ? ` and completed ${tool}` : ""}`)
  }
  const dock = (kind: string) => `[data-component="dock-prompt"][data-kind="${kind}"]`
  const button = async (selector: string, pattern: string) => {
    const find = `[...document.querySelectorAll(${JSON.stringify(selector + " button")})].find(b=>b.offsetWidth && !b.disabled && ${pattern}.test(b.textContent.trim()))`
    await wait(`button ${pattern} in ${selector}`, () => run<boolean>(`!!(${find})`))
    await run(`(${find}).click()`)
  }
  if (!fixedDeadline && !timeoutHistory && !queuedQuestion) {
    await send("CHAT")
    await reply("FIXTURE REPLY CHAT")
    await send("STOP_CHAT")
    await wait("rendered running ACP reply", () =>
      run<boolean>(`document.body.innerText.includes('FIXTURE CHAT STILL RUNNING')`),
    )
    await click(`${submit}[data-icon="stop"]`)
    await wait("idle after clicking the composer Stop button", idle)
    log("verified composer Stop button")
  }
  if (!timeoutHistory && !queuedQuestion) {
    const beforeQuestion = Date.now()
    await send("QUESTION")
    const opened = await wait("pending MCP question", () => pending("question"))
    const maxSeconds = fixedDeadline ? 43 : 298
    assert.ok(
      opened.expiresAt && opened.expiresAt > beforeQuestion && opened.expiresAt <= Date.now() + maxSeconds * 1000,
    )
    const timer = `document.querySelector('[data-slot="question-countdown"]')`
    await wait("rendered time limit", () => run<boolean>(`!!${timer}`))
    const seconds = () => run<number>(`Number(${timer}.textContent.match(/\\d+/)?.[0])`)
    await cdp.call("Emulation.setFocusEmulationEnabled", { enabled: true })
    await click('[data-slot="question-option"][data-custom="true"]')
    await wait("focused answer", () => run<boolean>(`document.activeElement?.dataset.slot === 'question-custom-input'`))
    await cdp.call("Input.insertText", { text: "Review fixture" })
    const initial = await seconds()
    assert.ok(initial > 0 && initial <= maxSeconds)
    assert.ok(await run<boolean>(`${timer}.textContent.includes('Cannot pause')`))
    await wait("countdown advances during input", async () => (await seconds()) < initial, 3500)
    assert.equal(await run(`${timer}.dataset.paused`), "false")
    assert.equal(await run(`document.activeElement.value`), "Review fixture")
    const held = await pending("question")
    assert.equal(held?.expiresAt, opened.expiresAt)
    assert.equal(held?.timeoutPause, undefined)
    await cdp.call("Emulation.setFocusEmulationEnabled", { enabled: false })
    log("verified fixed ACP countdown advances while typing")
    await button(dock("question"), "/^Submit$/i")
    await reply("FIXTURE REPLY QUESTION", "question")
    assert.equal(await pending("question"), undefined)
  }
  if (queuedQuestion) {
    await send(timeoutHistory ? "QUEUED_TIMEOUT" : "QUEUED")
    await wait("active ACP turn", () => run<boolean>(`document.body.innerText.includes('FIXTURE READY FOR QUEUE')`))
    await run(`document.querySelector(${JSON.stringify(editor)}).focus()`)
    await cdp.call("Input.insertText", { text: "ACP_FIXTURE_NEXT" })
    await run(`document.querySelector(${JSON.stringify(submit)}).form.requestSubmit()`)
    await wait("queued follow-up", () =>
      run<boolean>(
        `document.body.innerText.includes('ACP_FIXTURE_NEXT') && !document.querySelector(${JSON.stringify(editor)})?.textContent`,
      ),
    )
    const status = await request<Record<string, { execution?: { queuedUserMessageIDs: string[] } }>>("/session/status")
    log(`queued before ask: ${status[id]?.execution?.queuedUserMessageIDs.length ?? "unknown"}`)
    await writeFile(`${trace}.queued`, "ready")
    await wait("pending question with a queued message", () => pending("question"))
    await wait("visible question despite queued follow-up", () => run<boolean>(`!!document.querySelector('${dock("question")}')`))
  }
  if (queuedQuestion && !timeoutHistory) {
    await button(dock("question"), "/^Review fixture/")
    await button(dock("question"), "/^Submit$/i")
    await reply("FIXTURE REPLY NEXT")
    assert.equal(await pending("question"), undefined)
    log("PASS: answered MCP question before queued follow-up ran")
  } else if (timeoutHistory) {
    if (!queuedQuestion) await send("TIMEOUT")
    await reply(queuedQuestion ? "FIXTURE READY FOR QUEUEFIXTURE QUESTION EXPIRED" : "FIXTURE QUESTION EXPIRED")
    if (queuedQuestion) await reply("FIXTURE REPLY NEXT")
    const card = '[data-tool="question"][data-tool-status="error"]'
    const trigger = `${card} [data-component="tool-trigger"]`
    const body = `${card} [data-component="question-answers"]`
    await wait("collapsed timeout", () =>
      run<boolean>(`document.querySelector('${trigger}')?.textContent.includes('Timed out')`),
    )
    assert.equal(await run(`document.querySelector('${body}') === null`), true)
    await click(trigger)
    await wait("read-only timeout details", () => run<boolean>(`!!document.querySelector('${body}')`))
    const details = await run<string>(`document.querySelector('${body}').textContent`)
    for (const text of [
      "Which fixture option?",
      "Review fixture",
      "Deterministic answer",
      "Skip fixture",
      "Unused answer",
    ])
      assert.ok(details.includes(text), text)
    assert.equal(await run(`document.querySelectorAll('${body} [data-selected="true"]').length`), 0)
    assert.equal(await pending("question"), undefined)
    await click(trigger)
    await wait("collapsed again", () => run<boolean>(`!document.querySelector('${body}')`))
    log("PASS: timeout retains the question and both options without a selection")
    assert.equal(providerCalls, 0)
  } else if (fixedDeadline) {
    assert.equal(providerCalls, 0)
    log("PASS: fixed ACP turn deadline, typed reply and MCP delivery")
  } else {
    await send("PERMISSION")
    await wait("pending MCP tool permission", () => pending("permission"))
    await button(dock("permission"), "/^Allow once$/i")
    await reply("FIXTURE REPLY PERMISSION", "project_task_list")
    assert.equal(await pending("permission"), undefined)

    // Stop with a bridge request outstanding. The dock can hide the composer;
    // use the same authenticated remote abort route as the Stop control.
    for (const kind of ["question", "permission"] as const) {
      await send(`STOP_${kind.toUpperCase()}`)
      await wait(`pending ${kind} before Stop`, () => pending(kind))
      await run(`(async()=>{
      const {csrfToken}=await fetch('/remote/api/session').then(r=>r.json());
      const response=await fetch(${JSON.stringify(`/session/${id}/abort?directory=${encodeURIComponent(workspace)}`)}, {
        method:'POST',headers:{'Content-Type':'application/json','x-opencode-csrf':csrfToken},body:JSON.stringify({mode:'full'})
      });
      if(!response.ok || await response.json() !== true) throw Error('Remote abort rejected: '+response.status);
    })()`)
      await wait(`idle with no pending ${kind}`, async () => (await idle()) && !(await pending(kind)))
      await wait(`ACP cancel for ${kind}`, async () =>
        (await traceEntries()).some((entry) => entry.event === "cancel" && entry.scenario === `stop-${kind}`),
      )
      log(`verified Stop propagated to ACP and drained ${kind}`)
    }
    await send("BACKGROUND")
    await reply("FIXTURE REPLY BACKGROUND", "gpt_pro_consult")
    assert(consultationStarted, "Expected desktop executor to have started the background consultation")
    await send("NEXT")
    await reply("FIXTURE REPLY NEXT")
    const backgroundTool = (await messages())
      .flatMap(({ parts }) => parts)
      .find((part) => part.tool === "gpt_pro_consult")
    assert(backgroundTool?.state?.output?.includes(consultationID), "Missing background owner in stored transcript")
    await wait("paired renderer still shows running background consultation after the next turn", () =>
      run<boolean>(`document.body.innerText.includes('Consulting') && document.body.innerText.includes('GPT-6 Pro')`),
    )
    if (bridgeError) throw bridgeError
    assert.deepEqual(
      (await traceEntries()).filter(({ event }) => event === "cancel").map(({ scenario }) => scenario),
      ["stop-chat", "stop-question", "stop-permission"],
      "Expected exactly one ACP cancellation for each stopped turn",
    )
    assert.equal(providerCalls, 0, "ACP scenario tried to fall back to a native provider")
    log(
      "PASS: paired Electron renderer, ACP chat, MCP question and permission, Stop and next prompt, background consultation",
    )
  }
} catch (error) {
  process.exitCode = 1
  console.error(`[acp-cdp] ${error instanceof Error ? error.stack || String(error) : String(error)}`)
  const ui = await client?.evaluate<string>("document.body.innerText.slice(-2400)").catch(() => undefined)
  if (ui) console.error(`[renderer]\n${ui}`)
} finally {
  client?.close()
  browserBridge?.close()
  await Promise.all([stop(electron), stop(build), stop(backend), gateway?.close()])
  await provider.stop(true)
  await Promise.all(drains)
  const redact = (text: string) => text.replaceAll(password, "[fixture password]")
  if (process.exitCode)
    console.error(
      `[backend]\n${redact(backendOutput)
        .split("\n")
        .filter((line) => !/^\[(workspace-routing|session\.list)/.test(line))
        .join("\n")
        .slice(-5000)}\n[electron]\n${electronOutput}`,
    )
  if (args.includes("--keep")) {
    await Promise.all([
      writeFile(join(root, "backend.log"), redact(backendOutput)),
      writeFile(join(root, "electron.log"), electronOutput),
      rm(join(root, "electron.cjs"), { force: true }),
    ])
    log(`kept diagnostics: ${root}`)
  } else await rm(root, { recursive: true, force: true })
  process.removeListener("SIGINT", interrupt)
  process.removeListener("SIGTERM", interrupt)
}

// The shapes come from the known local backend routes above.
// oxlint-disable-next-line typescript-eslint/no-unnecessary-type-parameters
function responseJson<T>(text: string): T {
  return JSON.parse(text)
}
