import { expect, test } from "bun:test"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

const configuredBinary = process.env.OPENCODE_TEST_CLINE_BIN

test.skipIf(!configuredBinary)(
  "Cline 3.0.76 cannot resume its persisted session in headless JSON mode",
  async () => {
    const binary = configuredBinary
    if (!binary || !path.isAbsolute(binary)) throw new Error("Set OPENCODE_TEST_CLINE_BIN to an absolute path")
    await using dir = await tmpdir()
    const home = path.join(dir.path, "home")
    const cwd = path.join(dir.path, "project")
    const config = path.join(home, ".cline")
    await Promise.all([mkdir(home), mkdir(cwd)])

    const model = "local-test"
    const firstPrompt = "Respond OAK71"
    const secondPrompt = "Respond PINE82"
    const calls: { messages: unknown; tools: unknown }[] = []
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method === "GET") return Response.json({ data: [{ id: model, object: "model" }] })
        if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 })
        const { messages, tools } = (await request.json()) as { messages: unknown; tools: unknown }
        calls.push({ messages, tools })
        const chunks = [
          { delta: { role: "assistant", content: "ACK_OAK71" }, finish_reason: null },
          { delta: {}, finish_reason: "stop" },
        ].map((choice) => ({
          id: "chatcmpl-fixture",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, ...choice }],
        }))
        const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n"
        return new Response(body, { headers: { "content-type": "text/event-stream" } })
      },
    })

    const run = async (args: string[], stdin = "") => {
      const proc = Bun.spawn([binary, ...args], {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USER: "fixture",
          TMPDIR: dir.path,
          XDG_CACHE_HOME: path.join(home, "cache"),
          XDG_CONFIG_HOME: path.join(home, "config"),
          XDG_DATA_HOME: path.join(home, "share"),
          XDG_STATE_HOME: path.join(home, "state"),
          HTTP_PROXY: "http://127.0.0.1:1",
          HTTPS_PROXY: "http://127.0.0.1:1",
          NO_PROXY: "localhost,127.0.0.1",
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(8_000),
      })
      proc.stdin.end(stdin)
      const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
      return { code, stdout, stderr }
    }

    const version = await run(["--version"])
    expect(version.code).toBe(0)
    expect(version.stdout.trim()).toBe("3.0.76")
    const setup = ["--config", config, "--cwd", cwd]
    const baseURL = new URL("/v1", server.url).href
    const auth = await run(["auth", "-p", "openai", "-k", "local-fixture", "-m", model, "-b", baseURL, ...setup])
    expect(auth.code).toBe(0)
    const args = ["--json", "--plan", "--auto-approve", "false", "--timeout", "5", ...setup]

    const first = await run([...args, "--", firstPrompt])
    expect(first.code).toBe(0)
    const events = first.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(events.at(-1)).toMatchObject({ type: "run_result", finishReason: "completed", text: "ACK_OAK71" })
    expect(calls).toHaveLength(1)
    expect(JSON.stringify(calls[0].messages)).toContain(firstPrompt)
    expect(calls[0].tools).toContainEqual(
      expect.objectContaining({ function: expect.objectContaining({ name: "run_commands" }) }),
    )

    const sessions = path.join(config, "data", "sessions")
    const files = Array.from(new Bun.Glob("*/*.messages.json").scanSync({ cwd: sessions }))
    expect(files).toHaveLength(1)
    const messages = JSON.parse(await readFile(path.join(sessions, files[0]), "utf8"))
    const manifestPath = path.join(sessions, files[0].replace(/\.messages\.json$/, ".json"))
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
    expect(manifest).toMatchObject({
      session_id: messages.sessionId,
      cwd,
      status: "completed",
      exit_code: 0,
      enable_tools: true,
    })
    expect(messages.sessionId).toMatch(/^\d+_[a-z0-9]+$/)
    const start = events.find((event) => event.type === "hook_event" && event.hookEventName === "agent_start")
    expect(start?.taskId).toMatch(/^conv_/)
    expect(start.taskId).not.toBe(messages.sessionId)
    expect(first.stdout).not.toContain(messages.sessionId)

    for (const [flags, stdin] of [
      [[], secondPrompt],
      [["--id", messages.sessionId], secondPrompt],
      [["--id", messages.sessionId, "--", secondPrompt], ""],
      [["--id", start.taskId], secondPrompt],
    ] as const) {
      const attempt = await run([...args, ...flags], stdin)
      expect(attempt.code).toBe(1)
      expect(attempt.stdout).toBe("")
      expect(JSON.parse(attempt.stderr.trim())).toMatchObject({
        type: "error",
        message: expect.stringContaining("JSON output mode requires a prompt argument or piped stdin"),
      })
    }
    const noTools = await run([...args, "--no-tools"], secondPrompt)
    expect(noTools.code).toBe(1)
    expect(noTools.stderr).toContain("unknown option '--no-tools'")

    const textResume = await run([...args.slice(1), "--id", messages.sessionId], secondPrompt)
    expect(textResume.code).toBe(1)
    expect(textResume.stderr).toContain("interactive mode requires a TTY")
    expect(calls).toHaveLength(1)
  },
  60_000,
)
