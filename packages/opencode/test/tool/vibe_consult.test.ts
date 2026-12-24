import { describe, expect, test } from "bun:test"
import path from "node:path"
import { homedir } from "node:os"
import { buildVibeExecArgs, buildVibeResumeArgs, resolveTimeoutMs } from "../../src/tool/vibe_consult"
import { resolveExternalCli } from "../../src/tool/external-cli"
import { acpCommands } from "@opencode-ai/util/acp-command"

describe("vibe_consult", () => {
  test("builds read-only exec args with workdir, session id, approval policy, and framed prompt", () => {
    const args = buildVibeExecArgs({
      prompt: "Summarize src/index.ts",
      workingDirectory: "/repo",
      sessionId: "11111111-1111-4111-8111-111111111111",
      mode: "read-only",
      model: "devstral-2",
    })
    expect(args).toEqual([
      "--workdir",
      "/repo",
      "--output",
      "text",
      "--approval-policy",
      "ask",
      "--model",
      "devstral-2",
      "--session-id",
      "11111111-1111-4111-8111-111111111111",
      "-p",
      expect.stringContaining("Summarize src/index.ts"),
    ])
  })

  test("builds workspace-write resume args with accept-edits policy", () => {
    const args = buildVibeResumeArgs({
      prompt: "Apply the fix",
      workingDirectory: "/repo",
      sessionId: "11111111-1111-4111-8111-111111111111",
      mode: "workspace-write",
    })
    expect(args).toEqual([
      "--workdir",
      "/repo",
      "--output",
      "text",
      "--approval-policy",
      "accept-edits",
      "--resume",
      "11111111-1111-4111-8111-111111111111",
      "-p",
      expect.stringContaining("Apply the fix"),
    ])
  })

  test("clamps timeout_ms to valid bounds", () => {
    expect(resolveTimeoutMs(undefined)).toBe(10 * 60 * 1000)
    expect(resolveTimeoutMs(1000)).toBe(30 * 1000)
    expect(resolveTimeoutMs(99 * 60 * 1000)).toBe(30 * 60 * 1000)
  })

  test("resolves VIBE_HOME and default ACP command", () => {
    const runtime = resolveExternalCli("vibe", { enabled: true, binaryPath: process.execPath }, {})
    expect(runtime.binary).toBe(process.execPath)
    expect(runtime.home).toBe(path.join(homedir(), ".vibe"))
    expect(runtime.env).toEqual({ VIBE_HOME: path.join(homedir(), ".vibe") })
    expect(acpCommands("vibe")).toEqual([["vibe-acp"]])
  })
})
