import { describe, expect, test } from "bun:test"
import { cliAdvisors, cliCapabilities, forksOnFirstInput, supportsCliHistory } from "@opencode-ai/util/cli-capabilities"

describe("independent CLI assistant registration", () => {
  test("registers Kiro as a text channel without native history forks", () => {
    expect(cliCapabilities.kiro).toMatchObject({ create: true, resume: true, fork: false, forkAtMessage: false, tools: "disabled" })
    expect(cliAdvisors).toContain("kiro")
  })

  test("omits Devin while print mode lacks a native identity receipt", () => {
    expect(cliCapabilities.devin.create).toBe(false)
  })

  test("omits Antigravity while tool disabling is only available over ACP", () => {
    expect(cliCapabilities.antigravity.create).toBe(false)
  })

  test("message cuts and deferred tail forks are independent capabilities", () => {
    expect(cliAdvisors.filter(supportsCliHistory)).toEqual(["codex", "claude", "pi", "dsh", "grok", "droid"])
    expect(cliAdvisors.filter(forksOnFirstInput)).toEqual(["grok", "droid"])
  })
})
