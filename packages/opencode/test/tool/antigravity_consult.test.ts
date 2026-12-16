import { expect, test } from "bun:test"
import { Schema } from "effect"
import { buildAntigravityExecArgs, buildAntigravityResumeArgs, Parameters } from "../../src/tool/antigravity_consult"

test("Antigravity accepts optional consult modes and rejects the CLI bypass mode", () => {
  const decode = Schema.decodeUnknownSync(Parameters)
  expect(decode({ prompt: "Review" }).permission_mode).toBeUndefined()
  expect(decode({ prompt: "Edit", permission_mode: "workspace-write" }).permission_mode).toBe("workspace-write")
  expect(() => decode({ prompt: "Edit", permission_mode: "dangerously-skip-permissions" })).toThrow()
})

test("Antigravity pins the CLI approval policy for initial and resumed turns", () => {
  const input = { prompt: "Review the change" }
  for (const mode of [undefined, "workspace-write"] as const) {
    const initial = buildAntigravityExecArgs({ ...input, mode })
    const followUp = buildAntigravityResumeArgs({ ...input, mode, sessionId: "session_abc" })
    expect(followUp.slice(-2)).toEqual(["--conversation", "session_abc"])
    for (const args of [initial, followUp]) {
      expect(args.slice(0, 9)).toEqual([
        "-p",
        expect.stringContaining(input.prompt),
        "--output-format",
        "stream-json",
        "--mode",
        mode ? "accept-edits" : "plan",
        "--sandbox",
        "--settings",
        '{"toolPermission":"request-review"}',
      ])
      expect(args[1]).toContain(mode ? "Workspace-write" : "Read-only")
      expect(args).not.toContain("--dangerously-skip-permissions")
    }
  }
})
