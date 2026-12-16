import { expect, test } from "bun:test"
import { Schema } from "effect"
import { buildClineExecArgs, buildClineResumeArgs, Parameters } from "@/tool/cline_consult"
import { frameConsult } from "@/tool/consult-permission"

test("Cline consult accepts only the supported permission modes", () => {
  const decode = Schema.decodeUnknownSync(Parameters)
  expect(decode({ prompt: "Review" }).permission_mode).toBeUndefined()
  expect(decode({ prompt: "Review", permission_mode: "read-only" }).permission_mode).toBe("read-only")
  expect(decode({ prompt: "Edit", permission_mode: "workspace-write" }).permission_mode).toBe("workspace-write")
  expect(() => decode({ prompt: "Edit", permission_mode: "auto-approve" })).toThrow()
})

test.each([undefined, "read-only", "workspace-write"] as const)(
  "Cline keeps auto-approval off on launch and resume with mode %s",
  (mode) => {
    const input = {
      prompt: "Review the README",
      mode,
      model: " model ",
      workingDirectory: "/workspace",
      configHome: "/cline",
    }
    const options = ["--json", "--auto-approve", "false", "--config", "/cline", "--cwd", "/workspace"]
    if (mode !== "workspace-write") options.push("--plan")
    expect(buildClineExecArgs(input)).toEqual([
      ...options,
      "--model",
      "model",
      "--",
      frameConsult(input.prompt, mode ?? "read-only"),
    ])
    expect(buildClineResumeArgs({ ...input, sessionId: "cline-session", prompt: "Follow-up" })).toEqual([
      ...options,
      "--id",
      "cline-session",
      "--model",
      "model",
      "--",
      frameConsult("Follow-up", mode ?? "read-only"),
    ])
  },
)
