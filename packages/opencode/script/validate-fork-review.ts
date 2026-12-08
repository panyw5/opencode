import { mkdir } from "node:fs/promises"
import path from "node:path"

// Credential-free local UI/sidecar harness. Never opens an installed profile.
const root = process.env.FORK_REVIEW_ROOT ?? "/private/tmp/opencode-fork-r3"
if (!root.startsWith("/private/tmp/")) throw new Error("Use an isolated /private/tmp root")
const mode = process.argv[2]
if (mode === "desktop") {
  const child = Bun.spawn(["bun", "run", "electron-vite", "dev"], {
    cwd: path.resolve(import.meta.dirname, "../../desktop"),
    env: {
      ...process.env,
      HOME: path.join(root, "home"),
      OPENCODE_TEST_HOME: path.join(root, "home"),
      OPENCODE_TEST_ONBOARDING: "1",
      OPENCODE_CONFIG: path.join(root, "config/opencode/opencode.json"),
      OPENCODE_MODELS_PATH: path.resolve(import.meta.dirname, "../test/tool/fixtures/models-api.json"),
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_PORT: "4298",
      OPENCODE_RENDERER_PORT: "5199",
      OPENCODE_CDP_PORT: "9222",
      ELECTRON_EXEC_PATH:
        "/Users/lelouch/apps/opencode/packages/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    },
    stdout: "inherit",
    stderr: "inherit",
  })
  console.log(`FORK_REVIEW_DEV_CHILD pid=${child.pid}`)
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => child.kill(signal))
  process.exitCode = await child.exited
} else if (mode === "llm") {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 4299,
    async fetch(request) {
      const body = (await request.json()) as { messages?: unknown[] }
      console.log(`FIXTURE_LLM request=${request.method} messages=${body.messages?.length ?? 0}`)
      const chunk = (delta: unknown, finish_reason: string | null = null) =>
        `data: ${JSON.stringify({ id: "chatcmpl-fork-fixture", object: "chat.completion.chunk", created: 1, model: "fork-test", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      return new Response(
        chunk({ role: "assistant" }) + chunk({ content: "silver-47" }) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  console.log(`FIXTURE_LLM_READY ${server.url}`)
} else if (mode === "server") {
  for (const name of ["home", "project", "config/opencode", "data", "cache", "state"])
    await mkdir(path.join(root, name), { recursive: true })
  const config = path.join(root, "config/opencode/opencode.json")
  await Bun.write(
    config,
    JSON.stringify({
      plugin: [],
      formatter: false,
      lsp: false,
      model: "fixture/fork-test",
      small_model: "fixture/fork-test",
      provider: {
        fixture: {
          npm: "@ai-sdk/openai-compatible",
          name: "Local fork fixture",
          options: { baseURL: "http://127.0.0.1:4299/v1", apiKey: "fixture" },
          models: { "fork-test": { name: "Fork fixture", limit: { context: 32000, output: 1024 } } },
        },
      },
    }),
  )
  Object.assign(process.env, {
    HOME: path.join(root, "home"),
    OPENCODE_TEST_HOME: path.join(root, "home"),
    OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(root, "managed"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
    OPENCODE_CONFIG: config,
    OPENCODE_MODELS_PATH: path.resolve(import.meta.dirname, "../test/tool/fixtures/models-api.json"),
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
  })
  process.chdir(path.join(root, "project"))
  const { Log } = await import("@opencode-ai/core/util/log")
  await Log.init({ print: true, level: "DEBUG" })
  const { Server } = await import("../src/server/server")
  const server = await Server.listen({ hostname: "127.0.0.1", port: 4199 })
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      void server.stop(true).finally(() => process.exit(0))
    })
  console.log(`FORK_REVIEW_SERVER_READY ${server.url}`)
} else throw new Error("Choose server, desktop or llm")
