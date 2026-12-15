import { describe, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import {
  applyClaudeJsonlLine,
  buildClaudeExecArgs,
  buildClaudeResumeArgs,
  ClaudeConsultTool,
  claudeTurnFailure,
  createClaudeLiveState,
  parseClaudeJsonl,
  resolveTimeoutMs,
  Parameters,
} from "../../src/tool/claude_consult"
import { Cause, Effect, Exit, Layer, Result, Schema } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { MessageID, SessionID } from "@/session/schema"
import { Truncate } from "@/tool/truncate"
import { ToolJsonSchema } from "../../src/tool/json-schema"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, Truncate.defaultLayer, CrossSpawnSpawner.defaultLayer))
const run = process.platform === "win32" ? it.instance.skip : it.instance

const parse = <S extends Schema.Decoder<unknown>>(schema: S, input: unknown): S["Type"] =>
  Schema.decodeUnknownSync(schema)(input)

const accepts = (schema: Schema.Decoder<unknown>, input: unknown): boolean =>
  Result.isSuccess(Schema.decodeUnknownResult(schema)(input))

run("an old Claude CLI reports its startup rejection without retrying with fewer restrictions", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const binaryPath = path.join(directory, "legacy-claude")
    const callsPath = path.join(directory, "calls.jsonl")
    yield* Effect.promise(() =>
      writeFile(
        binaryPath,
        `#!${process.execPath}
import { appendFileSync } from "node:fs"
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n")
console.error("error: unknown option '--restricted'")
process.exitCode = 1
`,
        { mode: 0o700 },
      ),
    )
    const tool = yield* (yield* ClaudeConsultTool.pipe(
      Effect.provide(
        Layer.mock(Config.Service, {
          get: () => Effect.succeed({ external_agents: { claude: { binaryPath, configHome: directory } } }),
        }),
      ),
    )).init()
    const result = yield* Effect.exit(
      tool.execute(
        { prompt: "Review this project", permission_mode: "workspace-write" },
        {
          sessionID: SessionID.make("ses_claude_legacy"),
          messageID: MessageID.make("msg_claude_legacy"),
          agent: "build",
          messages: [],
          abort: AbortSignal.timeout(10000),
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      ),
    )
    expect(Exit.isFailure(result)).toBe(true)
    if (Exit.isFailure(result)) {
      expect(Cause.pretty(result.cause)).toContain("unknown option '--restricted'")
      expect(Cause.pretty(result.cause)).toContain("Update Claude Code")
    }
    const calls = (yield* Effect.promise(() => readFile(callsPath, "utf8"))).trim().split("\n")
    expect(calls).toEqual([
      JSON.stringify(
        buildClaudeExecArgs({ prompt: "Review this project", workingDirectory: directory, mode: "workspace-write" }),
      ),
    ])
  }),
)

describe("tool.claude_consult helpers", () => {
  test("distinguishes a rejected permission value on stdout from a regular turn failure", () => {
    const rejection = "error: option '--permission-mode <mode>' argument 'dontAsk' is invalid."
    const result = { exit: { code: 1 }, stdout: rejection, stderr: "" }
    expect(claudeTurnFailure(parseClaudeJsonl(result.stdout), result)).toContain("required consultation option")

    const authError = { exit: { code: 1 }, stdout: "", stderr: "Authentication required" }
    expect(claudeTurnFailure(parseClaudeJsonl(authError.stdout), authError)).toBe(
      "Claude failed (exit 1): Authentication required",
    )
  })

  test("buildClaudeResumeArgs keeps the advisor restrictions while resuming", () => {
    const args = buildClaudeResumeArgs({ sessionId: "sess_abc", prompt: "Follow up", workingDirectory: "/tmp/project" })
    expect(args.slice(0, -1)).toEqual([
      "-p",
      "--verbose",
      "--output-format",
      "stream-json",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--safe-mode",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "Read,Grep,Glob,LS",
      "--add-dir",
      "/tmp/project",
      "--resume",
      "sess_abc",
      "--",
    ])
    expect(args.at(-1)).toMatch(/read-only[\s\S]+Follow up/i)
  })
  test("buildClaudeExecArgs forces non-interactive read-only tools", () => {
    const args = buildClaudeExecArgs({
      prompt: "Review auth flow",
      workingDirectory: "/tmp/project",
      model: "sonnet",
    })
    expect(args).toContain("-p")
    expect(args).toContain("--verbose")
    expect(args).toContain("--output-format")
    expect(args).toContain("stream-json")
    expect(args).toContain("--permission-mode")
    expect(args).toContain("dontAsk")
    expect(args).not.toContain("--no-session-persistence")
    expect(args).toContain("--safe-mode")
    expect(args).toContain("--tools")
    expect(args).toContain("Read,Grep,Glob,LS")
    expect(args).toContain("--add-dir")
    expect(args).toContain("/tmp/project")
    expect(args).toContain("--model")
    expect(args).toContain("sonnet")
    expect(args).not.toContain("--dangerously-skip-permissions")
    expect(args.at(-2)).toBe("--")
    const promptArg = args.at(-1)!
    expect(promptArg).toContain("Review auth flow")
    expect(promptArg).toContain("external advisor")
    expect(promptArg).toMatch(/read-only/i)
  })

  test("workspace write grants only file edit tools on both turns", () => {
    const mode = "workspace-write"
    const input = { prompt: "Edit a file", workingDirectory: "/repo", mode } as const
    for (const args of [buildClaudeExecArgs(input), buildClaudeResumeArgs({ ...input, sessionId: "sess_abc" })]) {
      expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,LS,Edit,Write")
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits")
      expect(args[args.indexOf("--permission-prompts") + 1]).toBe("none")
      expect(args).toContain("--restricted")
      expect(args).toContain("--strict-mcp-config")
      expect(args).not.toContain("--dangerously-skip-permissions")
      expect(args.at(-1)).toMatch(/workspace-write[\s\S]+Edit a file/i)
    }
  })

  test("buildClaudeExecArgs omits model flag when unset", () => {
    const args = buildClaudeExecArgs({
      prompt: "hello",
      workingDirectory: "/repo",
    })
    expect(args).not.toContain("--model")
  })

  test("buildClaudeExecArgs includes --verbose required by stream-json print mode", () => {
    const args = buildClaudeExecArgs({
      prompt: "hello",
      workingDirectory: "/repo",
    })
    expect(args.indexOf("--verbose")).toBeGreaterThan(args.indexOf("-p"))
    expect(args.indexOf("--verbose")).toBeLessThan(args.indexOf("--output-format"))
  })

  test("buildClaudeExecArgs puts -- before the prompt so variadic --add-dir cannot swallow it", () => {
    const args = buildClaudeExecArgs({
      prompt: "hello",
      workingDirectory: "/repo",
    })
    const addDirAt = args.indexOf("--add-dir")
    expect(addDirAt).toBeGreaterThanOrEqual(0)
    expect(args[addDirAt + 1]).toBe("/repo")
    expect(args[addDirAt + 2]).toBe("--")
    expect(args.at(-2)).toBe("--")
    expect(args.at(-1)).toContain("hello")
    expect(args.indexOf("--add-dir")).toBeLessThan(args.lastIndexOf("--"))
  })

  test("parseClaudeJsonl extracts final result and usage", () => {
    const stdout = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess_abc" }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Draft answer" }] },
      }),
      JSON.stringify({
        type: "result",
        session_id: "sess_abc",
        result: "Final answer",
        usage: { input_tokens: 10, output_tokens: 20 },
        total_cost_usd: 0.05,
        duration_ms: 1234,
      }),
    ].join("\n")

    const parsed = parseClaudeJsonl(stdout)
    expect(parsed.sessionId).toBe("sess_abc")
    expect(parsed.finalResponse).toBe("Final answer")
    expect(parsed.agentMessages).toEqual(["Draft answer", "Final answer"])
    expect(parsed.usage).toEqual({ input_tokens: 10, output_tokens: 20 })
    expect(parsed.costUsd).toBe(0.05)
    expect(parsed.durationMs).toBe(1234)
    expect(parsed.error).toBeUndefined()
  })

  test("parseClaudeJsonl captures result failure", () => {
    const stdout = [JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "auth expired" })].join(
      "\n",
    )
    const parsed = parseClaudeJsonl(stdout)
    expect(parsed.error).toBe("auth expired")
    expect(parsed.finalResponse).toBe("auth expired")
  })

  test("parseClaudeJsonl ignores non-json noise lines", () => {
    const stdout = ["not json", JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }), ""].join("\n")
    const parsed = parseClaudeJsonl(stdout)
    expect(parsed.sessionId).toBe("s1")
    expect(parsed.finalResponse).toBe("")
  })

  test("applyClaudeJsonlLine builds a live transcript stream", () => {
    const state = createClaudeLiveState()
    expect(applyClaudeJsonlLine(state, JSON.stringify({ type: "system", subtype: "init", session_id: "sess_1" }))).toBe(
      true,
    )
    expect(
      applyClaudeJsonlLine(
        state,
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { id: "tool1", type: "tool_use", name: "Read", input: { file_path: "/tmp/a" } },
              { id: "m1", type: "text", text: "done" },
            ],
          },
        }),
      ),
    ).toBe(true)
    expect(state.sessionId).toBe("sess_1")
    expect(state.preview).toBe("done")
    expect(state.transcript.some((item) => item.kind === "tool_use" && item.title === "Read")).toBe(true)
    expect(state.transcript.some((item) => item.kind === "message" && item.text === "done")).toBe(true)
  })

  test("resolveTimeoutMs clamps bounds", () => {
    expect(resolveTimeoutMs(undefined)).toBe(10 * 60 * 1000)
    expect(resolveTimeoutMs(100)).toBe(30 * 1000)
    expect(resolveTimeoutMs(999999999)).toBe(30 * 60 * 1000)
    expect(resolveTimeoutMs(120_000)).toBe(120_000)
  })
})

describe("tool.claude_consult parameters", () => {
  test("JSON schema snapshot shape", () => {
    const schema = ToolJsonSchema.fromSchema(Parameters)
    expect(schema).toMatchObject({
      type: "object",
      required: ["prompt"],
      properties: {
        permission_mode: { enum: ["read-only", "workspace-write"] },
        prompt: { type: "string" },
      },
    })
    expect(schema.properties).toHaveProperty("working_directory")
    expect(schema.properties).toHaveProperty("model")
    expect(schema.properties).toHaveProperty("timeout_ms")
  })

  test("accepts prompt-only and rejects empty object", () => {
    expect(accepts(Parameters, { prompt: "review this" })).toBe(true)
    expect(accepts(Parameters, {})).toBe(false)
    expect(parse(Parameters, { prompt: "x", model: "sonnet" }).model).toBe("sonnet")
  })
})
