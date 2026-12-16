import { expect, test } from "bun:test"
import { Schema } from "effect"
import { buildQoderExecArgs, buildQoderResumeArgs, Parameters } from "../../src/tool/qoder_consult"

test("Qoder accepts optional consult modes and rejects the CLI bypass mode", () => {
  const decode = Schema.decodeUnknownSync(Parameters)
  expect(decode({ prompt: "Review" }).permission_mode).toBeUndefined()
  expect(decode({ prompt: "Edit", permission_mode: "workspace-write" }).permission_mode).toBe("workspace-write")
  expect(() => decode({ prompt: "Edit", permission_mode: "bypass_permissions" })).toThrow()
})

test("Qoder applies tool restrictions and frames initial and resumed prompts", () => {
  const input = { prompt: "Review the change", workingDirectory: "/repo", configHome: "/qoder" }
  for (const mode of [undefined, "workspace-write"] as const) {
    const initial = buildQoderExecArgs({ ...input, mode })
    const followUp = buildQoderResumeArgs({ ...input, mode, sessionId: "session_abc" })
    expect(followUp.slice(-4, -2)).toEqual(["--resume", "session_abc"])
    for (const args of [initial, followUp]) {
      expect(args.slice(0, 9)).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--permission-mode",
        mode ? "accept_edits" : "dont_ask",
        "--config-dir",
        "/qoder",
        "--cwd",
        "/repo",
      ])
      expect(args.slice(-2)).toEqual(["--", expect.stringContaining(input.prompt)])
      expect(args.at(-1)).toContain(mode ? "Workspace-write" : "Read-only")
      expect(args).not.toContain("bypass_permissions")
      expect(args).not.toContain("--dangerously-skip-permissions")
      if (!mode) {
        expect(args.slice(9, 16)).toEqual([
          "--tools",
          "Read",
          "Grep",
          "Glob",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
        ])
      }
    }
  }
})
