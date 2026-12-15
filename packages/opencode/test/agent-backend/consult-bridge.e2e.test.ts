import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test.each(["codex", "kiro"] as const)("%s can consult and ask the user through the real MCP bridge", async (advisor) => {
  const fixture = path.resolve(import.meta.dir, "../fixture")
  const advisorLog = "advisor-acp.jsonl"
  await using workspace = await tmpdir({
    config: {
      permission: { "*": "allow" },
      external_agents: { [advisor]: { enabled: true }, claude: { enabled: true } },
      agent_backends: {
        [advisor]: {
          type: "acp",
          command: [process.execPath, path.join(fixture, "acp-consult-bridge.mjs")],
          tools: ["claude_consult", "question", "task_list", "task_transcript"],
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
        OPENCODE_CLIENT: "desktop",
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
  const timeout = setTimeout(() => server.kill("SIGKILL"), 25_000)
  try {
    let startup = ""
    let url: string | undefined
    while (!url) {
      const chunk = await output.read()
      if (chunk.done) throw new Error(`Sidecar did not start: ${startup}\n${await diagnostics}`)
      startup += chunk.value
      url = startup.match(/opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
    }
    const request = async (route: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
      const response = await fetch(`${url}${route}`, {
        method,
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
    const { id } = await request("/session", { title: "ACP bridge test", channel: { kind: "acp", advisor } })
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
      text: expect.stringMatching(/Read-only: Do not modify files\.[\s\S]*Suggest a concise title for the fixture README\.$/),
    }])
    expect(trace).not.toContain("ACP_PARENT_ONLY_MARKER")

    const catalog = await request("/agent-backend/tools")
    expect(catalog).toContainEqual(expect.objectContaining({ id: "question", group: "interaction" }))
    for (const action of ["reply", "reject"] as const) {
      const turn = request(`/session/${id}/message`, {
        parts: [{ type: "text", text: action === "reply" ? "ACP_QUESTION_FIXTURE" : "ACP_QUESTION_FIXTURE_REJECT" }],
      })
      try {
        let pending: { id: string; sessionID: string; questions: unknown[]; expiresAt: number } | undefined
        await Promise.race([
          turn.then(() => { throw new Error("ACP turn ended without waiting for the user") }),
          (async () => {
            const deadline = Date.now() + 5_000
            while (Date.now() < deadline) {
              pending = (await request("/question")).find((item: { sessionID: string }) => item.sessionID === id)
              if (pending) return
              await Bun.sleep(30)
            }
            throw new Error("ACP question was never registered")
          })(),
        ])
        if (!pending) throw new Error("Missing pending question")
        expect(pending.questions).toContainEqual(expect.objectContaining({ question: "Which check should run next?" }))
        if (advisor === "codex") {
          const fixed = await request(`/question/${pending.id}/focus`, { focused: true })
          expect(fixed.fixedDeadline).toBe(true)
          expect(fixed.timeoutPause).toBeUndefined()
          expect(fixed.expiresAt).toBe(pending.expiresAt)
        } else if (action === "reply") {
          const paused = await request(`/question/${pending.id}/focus`, { focused: true })
          expect(paused.timeoutPause?.remaining).toBeGreaterThan(0)
          expect(paused.expiresAt).toBeGreaterThan(pending.expiresAt)
          // Cross the original deadline with the same MCP call still pending.
          await Bun.sleep(Math.max(0, pending.expiresAt - Date.now()) + 100)
          expect(await request("/question")).toContainEqual(expect.objectContaining({ id: pending.id }))
        }
        await request(
          `/question/${pending.id}/${action}`,
          action === "reply" ? { answers: [["Review changes"]] } : undefined,
          "POST",
        )
        const answer = await turn
        expect(answer.parts).toContainEqual(expect.objectContaining({ type: "text", text: "ACP_BRIDGE_QUESTION_OK" }))
        expect(answer.parts).toContainEqual(expect.objectContaining({
          type: "tool",
          tool: "question",
          state: action === "reply"
            ? expect.objectContaining({
                status: "completed",
                metadata: expect.objectContaining({ answers: [["Review changes"]] }),
              })
            : expect.objectContaining({ status: "error" }),
        }))
        expect(await request("/question")).toEqual([])
      } finally {
        void turn.catch(() => {})
      }
    }

    // A channel session's bridge call outside an open turn is refused before
    // any tool runs or any message is written.
    const before = await request(`/session/${id}/message`)
    for (const [name, args] of [
      ["task_list", {}],
      ["task_transcript", { task_id: "ses_missing" }],
    ] as const) {
      const call = await request("/agent-backend/bridge/call", {
        advisor,
        sessionID: id,
        name,
        arguments: args,
      })
      expect(call.isError).toBe(true)
      expect(call.text).toContain("turn has ended")
    }
    expect(await request(`/session/${id}/message`)).toHaveLength(before.length)
  } finally {
    clearTimeout(timeout)
    server.kill("SIGKILL")
    await output.cancel()
    await server.exited
    await diagnostics
  }
}, 30_000)
