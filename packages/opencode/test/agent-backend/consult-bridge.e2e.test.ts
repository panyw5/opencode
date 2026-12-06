import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test("an ACP session agent sends a curated consult prompt through the real MCP bridge", async () => {
  const fixture = path.resolve(import.meta.dir, "../fixture")
  const advisorLog = "advisor-acp.jsonl"
  await using workspace = await tmpdir({
    config: {
      permission: { "*": "allow" },
      external_agents: { codex: { enabled: true }, claude: { enabled: true } },
      agent_backends: {
        codex: {
          type: "acp",
          command: [process.execPath, path.join(fixture, "acp-consult-bridge.mjs")],
          tools: ["claude_consult"],
        },
        claude: {
          type: "acp",
          command: [process.execPath, path.join(fixture, "acp-agent.mjs")],
          env: { ACP_FIXTURE_LOG: advisorLog },
        },
      },
    },
  })
  const password = crypto.randomUUID()
  const server = Bun.spawn(
    [process.execPath, "--conditions=browser", path.resolve(import.meta.dir, "../../src/index.ts"), "serve", "--port", "0"],
    {
      cwd: workspace.path,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        OPENCODE_CLI_PATH: "",
        OPENCODE_CONFIG_CONTENT: "{}",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_SERVER_PASSWORD: password,
        XDG_CONFIG_HOME: path.join(workspace.path, "config"),
        XDG_DATA_HOME: path.join(workspace.path, "data"),
        XDG_CACHE_HOME: path.join(workspace.path, "cache"),
        XDG_STATE_HOME: path.join(workspace.path, "state"),
      },
    },
  )
  const diagnostics = new Response(server.stderr).text()
  const output = server.stdout.pipeThrough(new TextDecoderStream()).getReader()
  const timeout = setTimeout(() => server.kill(), 25_000)
  try {
    let startup = ""
    let url: string | undefined
    while (!url) {
      const chunk = await output.read()
      if (chunk.done) throw new Error(`Sidecar did not start: ${startup}\n${await diagnostics}`)
      startup += chunk.value
      url = startup.match(/opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
    }
    const request = async (route: string, body?: unknown) => {
      const response = await fetch(`${url}${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          "content-type": "application/json",
          "x-opencode-directory": encodeURIComponent(workspace.path),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`${route}: HTTP ${response.status} ${text}`)
      return JSON.parse(text)
    }
    const { id } = await request("/session", { title: "ACP bridge test", channel: { kind: "acp", advisor: "codex" } })
    const result = await request(`/session/${id}/message`, {
      parts: [
        { type: "text", text: "@claude Suggest a README title. ACP_PARENT_ONLY_MARKER" },
        { type: "agent", name: "claude", source: { value: "@claude", start: 0, end: 7 } },
      ],
    })
    expect(result.parts).toContainEqual(expect.objectContaining({ type: "text", text: "ACP_BRIDGE_CONSULT_OK" }))
    expect(result.parts).toContainEqual(expect.objectContaining({
      type: "tool",
      tool: "claude_consult",
      state: expect.objectContaining({ status: "completed" }),
    }))
    const children = await request(`/session/${id}/children`)
    expect(children).toEqual([expect.objectContaining({ external: expect.objectContaining({ advisor: "claude" }) })])
    const trace = await Bun.file(path.join(workspace.path, advisorLog)).text()
    const requests: { method?: string; params?: { prompt?: { type: string; text?: string }[] } }[] = trace
      .trim().split("\n").map((line) => JSON.parse(line))
    const prompts = requests.filter((entry) => entry.method === "session/prompt")
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.params?.prompt).toEqual([{
      type: "text",
      text: "You are an external advisor consulted by OpenCode. Do not modify files.\n\nSuggest a concise title for the fixture README.",
    }])
    expect(trace).not.toContain("ACP_PARENT_ONLY_MARKER")
  } finally {
    clearTimeout(timeout)
    server.kill()
    await output.cancel()
    await server.exited
    await diagnostics
  }
}, 30_000)
