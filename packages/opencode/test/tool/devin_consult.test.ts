import { expect, test } from "bun:test"
import { Schema } from "effect"
import { buildDevinExecArgs, buildDevinResumeArgs, Parameters } from "@/tool/devin_consult"
import { frameConsult } from "@/tool/consult-permission"

test("Devin consult accepts only the supported permission modes", () => {
  const decode = Schema.decodeUnknownSync(Parameters)
  expect(decode({ prompt: "Review" }).permission_mode).toBeUndefined()
  expect(decode({ prompt: "Review", permission_mode: "read-only" }).permission_mode).toBe("read-only")
  expect(decode({ prompt: "Edit", permission_mode: "workspace-write" }).permission_mode).toBe("workspace-write")
  expect(() => decode({ prompt: "Edit", permission_mode: "dangerous" })).toThrow()
})

test.each([undefined, "read-only", "workspace-write"] as const)(
  "Devin keeps normal approval and workspace trust on launch and resume with mode %s",
  (mode) => {
    const input = { prompt: "Review the README", mode, model: " model ", configPath: "/devin/config.json" }
    const options = ["--permission-mode", "normal", "--respect-workspace-trust", "true", "--config", input.configPath]
    expect(buildDevinExecArgs(input)).toEqual([
      ...options,
      "--model",
      "model",
      "-p",
      frameConsult(input.prompt, mode ?? "read-only"),
    ])
    expect(buildDevinResumeArgs({ ...input, sessionId: "devin-session", prompt: "Follow-up" })).toEqual([
      ...options,
      "--model",
      "model",
      "-r",
      "devin-session",
      "-p",
      frameConsult("Follow-up", mode ?? "read-only"),
    ])
  },
)
