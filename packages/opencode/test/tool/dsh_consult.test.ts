import { describe, expect, test } from "bun:test"
import { Result, Schema } from "effect"
import {
  buildDshExecArgs,
  buildDshFollowupArgs,
  classifyDshFailure,
  formatDshHistory,
  normalizePatchSources,
  Parameters,
  resolveProfile,
  resolveTimeoutMs,
  resolveDshConsultOptions,
  assertDshPolicySupport,
} from "../../src/tool/dsh_consult"

const parse = <S extends Schema.Decoder<unknown>>(schema: S, input: unknown): S["Type"] =>
  Schema.decodeUnknownSync(schema)(input)

const accepts = (schema: Schema.Decoder<unknown>, input: unknown): boolean =>
  Result.isSuccess(Schema.decodeUnknownResult(schema)(input))

describe("tool.dsh_consult helpers", () => {
  test("saved defaults apply to omitted parameters and individual call fields replace them", () => {
    const defaults = {
      profile: "review",
      working_directory: "/repo",
      timeout_ms: 120000,
      patch: ["first", "second"],
      permission_mode: "read-only",
      approval_policy: "never" as const,
      additional_writable_roots: ["/shared"],
    }
    expect(resolveDshConsultOptions({}, defaults)).toEqual({
      profile: "review",
      workingDirectory: "/repo",
      timeoutMs: 120000,
      patchSources: ["first", "second"],
      permissionMode: "read-only",
      approvalPolicy: "never",
      additionalWritableRoots: [],
    })
    const options = resolveDshConsultOptions(
      {
        profile: "implementation",
        timeout_ms: 60000,
        working_directory: "/other",
        patch: ["replacement"],
        permission_mode: "workspace-write",
        approval_policy: "ask",
        additional_writable_roots: ["/new", "/new"],
      },
      defaults,
    )
    expect(options).toEqual({
      profile: "implementation",
      workingDirectory: "/other",
      timeoutMs: 60000,
      patchSources: ["replacement"],
      permissionMode: "workspace-write" as const,
      approvalPolicy: "ask",
      additionalWritableRoots: ["/new"],
    })
    expect(defaults.patch).toEqual(["first", "second"])
    expect(resolveDshConsultOptions({ timeout_ms: 90000 }, defaults).permissionMode).toBe("read-only")
    for (const patch of [[], ""]) {
      const cleared = resolveDshConsultOptions({ patch, additional_writable_roots: [] }, defaults)
      expect(cleared.patchSources).toEqual([])
      expect(cleared.additionalWritableRoots).toEqual([])
    }
  })

  test("defaults remain optional and invalid paths or permission values fail before launch", () => {
    const options = resolveDshConsultOptions({})
    expect(options.profile).toBe("headless")
    expect(options.timeoutMs).toBe(600000)
    expect(options.permissionMode).toBe("read-only")
    expect(resolveDshConsultOptions({}, { permission_mode: "danger-full-access" }).permissionMode).toBe("read-only")
    expect(options.approvalPolicy).toBeUndefined()
    expect(() => resolveDshConsultOptions({ working_directory: "relative" })).toThrow("absolute")
    expect(() => resolveDshConsultOptions({ additional_writable_roots: ["relative"] })).toThrow("absolute")
    expect(() => parse(Parameters, { prompt: "review", permission_mode: "danger-full-access" })).toThrow()
    expect(() => resolveDshConsultOptions({ additional_writable_roots: ["/other"] })).toThrow("workspace-write")
    for (const profile of ["../outside", "/absolute", "--help", "bad profile"]) {
      expect(() => resolveDshConsultOptions({ profile })).toThrow("profile")
    }
  })

  test("permission flags follow launcher overlays and survive native and replay follow-ups", () => {
    const policy = {
      permissionMode: "workspace-write",
      approvalPolicy: "never" as const,
      additionalWritableRoots: ["/shared one", "/shared-two"],
    }
    const prefix = [
      "--profile",
      "review",
      "--patch",
      "/tmp/patch.yml",
      "--permission-mode",
      "workspace-write",
      "--approval-policy",
      "never",
      "--add-dir",
      "/shared one",
      "--add-dir",
      "/shared-two",
    ]
    const initial = buildDshExecArgs({ prompt: "review", profile: "review", patch: ["/tmp/patch.yml"], ...policy })
    expect(initial.slice(0, prefix.length)).toEqual(prefix)
    expect(initial[prefix.length]).toBe("--")
    for (const sessionId of [undefined, "session opaque id"]) {
      const args = buildDshFollowupArgs({
        history: [],
        followup: "continue",
        profile: "review",
        patch: ["/tmp/patch.yml"],
        sessionId,
        ...policy,
      })
      expect(args.slice(0, prefix.length)).toEqual(prefix)
      expect(args).toContain("--")
      if (sessionId) expect(args.slice(-4, -1)).toEqual(["--session-id", sessionId, "--"])
      expect(args.at(-1)).toContain("Workspace-write")
      expect(args.at(-1)).toContain("continue")
    }
  })

  test("help accepts short aliases and optional values, ignoring examples", () => {
    expect(() =>
      assertDshPolicySupport("  -p, --permission-mode[=MODE]\r\n", { permissionMode: "read-only" }),
    ).not.toThrow()
    expect(() =>
      assertDshPolicySupport("Example: dsh --permission-mode read-only", { permissionMode: "read-only" }),
    ).toThrow()
  })

  test("old installed CLIs cannot silently discard requested permissions", () => {
    expect(() => assertDshPolicySupport("legacy help", {})).not.toThrow()
    for (const [flag, policy] of [
      ["--permission-mode", { permissionMode: "read-only" }],
      ["--approval-policy", { approvalPolicy: "never" as const }],
      ["--add-dir", { additionalWritableRoots: ["/shared"] }],
    ] as const) {
      expect(() => assertDshPolicySupport("legacy help", policy)).toThrow(flag)
      expect(() => assertDshPolicySupport(`${flag} <value>`, policy)).not.toThrow()
      expect(() => assertDshPolicySupport(`${flag}-unsupported`, policy)).toThrow(flag)
    }
  })
  test("buildDshExecArgs uses headless profile and frames the prompt", () => {
    const args = buildDshExecArgs({ prompt: "Review auth flow" })
    expect(args[0]).toBe("--profile")
    expect(args[1]).toBe("headless")
    expect(args[2]).toContain("Review auth flow")
    expect(args[2]).toContain("external advisor")
    expect(args[2]).toContain("Consultation request:")
  })

  test("buildDshExecArgs applies a custom profile and patches in order", () => {
    const args = buildDshExecArgs({
      prompt: "Review auth flow",
      profile: "review",
      patch: ["/tmp/p1.yml", "/tmp/p2.yml"],
    })
    expect(args[0]).toBe("--profile")
    expect(args[1]).toBe("review")
    expect(args[2]).toBe("--patch")
    expect(args[3]).toBe("/tmp/p1.yml")
    expect(args[4]).toBe("--patch")
    expect(args[5]).toBe("/tmp/p2.yml")
    expect(args[6]).toContain("Review auth flow")
  })

  test("buildDshFollowupArgs replays prior turns into a fresh headless prompt", () => {
    const args = buildDshFollowupArgs({
      history: [
        { role: "user", text: "Review auth" },
        { role: "assistant", text: "Use short-lived tokens." },
      ],
      followup: "What about refresh tokens?",
    })
    expect(args[0]).toBe("--profile")
    expect(args[1]).toBe("headless")
    expect(args[2]).toContain("Prior consultation transcript:")
    expect(args[2]).toContain("User:\nReview auth")
    expect(args[2]).toContain("Advisor:\nUse short-lived tokens.")
    expect(args[2]).toContain("New user message:")
    expect(args[2]).toContain("What about refresh tokens?")
  })

  test("buildDshFollowupArgs keeps the custom profile and patches across follow-ups", () => {
    const args = buildDshFollowupArgs({
      history: [{ role: "user", text: "Review auth" }],
      followup: "And refresh tokens?",
      profile: "review",
      patch: ["/tmp/p1.yml"],
    })
    expect(args[0]).toBe("--profile")
    expect(args[1]).toBe("review")
    expect(args[2]).toBe("--patch")
    expect(args[3]).toBe("/tmp/p1.yml")
    expect(args[4]).toContain("And refresh tokens?")
  })

  test("resolveProfile defaults to headless and trims", () => {
    expect(resolveProfile(undefined)).toBe("headless")
    expect(resolveProfile("")).toBe("headless")
    expect(resolveProfile("  ")).toBe("headless")
    expect(resolveProfile("custom")).toBe("custom")
    expect(resolveProfile("  custom  ")).toBe("custom")
  })

  test("resolveProfile rejects whitespace", () => {
    expect(() => resolveProfile("my profile")).toThrow(/whitespace/)
  })

  test("normalizePatchSources flattens string and list inputs", () => {
    expect(normalizePatchSources(undefined)).toEqual([])
    expect(normalizePatchSources("  - id: tools\n    config: {}\n")).toEqual(["- id: tools\n    config: {}"])
    expect(normalizePatchSources(["  a  ", "", "b", "  "])).toEqual(["a", "b"])
  })

  test("formatDshHistory truncates oversized transcripts from the front", () => {
    const huge = "x".repeat(30_000)
    const text = formatDshHistory([
      { role: "user", text: huge },
      { role: "assistant", text: "final answer" },
    ])
    expect(text).toContain("...(earlier turns truncated)...")
    expect(text).toContain("final answer")
    expect(text.length).toBeLessThan(30_000)
  })

  test("classifyDshFailure catches missing credentials even when exit is 0", () => {
    const err = classifyDshFailure({
      exitCode: 0,
      stdout: "",
      stderr: 'dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official"',
    })
    expect(err).toContain("no API credentials")
  })

  test("classifyDshFailure accepts successful stdout", () => {
    expect(
      classifyDshFailure({
        exitCode: 0,
        stdout: "hello from dsh\n",
        stderr: "",
      }),
    ).toBeUndefined()
  })

  test("classifyDshFailure reports non-zero exit", () => {
    expect(
      classifyDshFailure({
        exitCode: 1,
        stdout: "",
        stderr: "dsh: boom",
      }),
    ).toContain("exited with code 1")
  })

  test("resolveTimeoutMs clamps bounds", () => {
    expect(resolveTimeoutMs(undefined)).toBe(10 * 60 * 1000)
    expect(resolveTimeoutMs(100)).toBe(30 * 1000)
    expect(resolveTimeoutMs(999999999)).toBe(30 * 60 * 1000)
    expect(resolveTimeoutMs(120_000)).toBe(120_000)
  })
})

describe("tool.dsh_consult parameters", () => {
  test("accepts permission overrides and rejects invalid approval policies", () => {
    const input = {
      prompt: "review",
      permission_mode: "read-only",
      approval_policy: "never",
      additional_writable_roots: [],
    }
    expect(parse(Parameters, input)).toEqual(input)
    expect(accepts(Parameters, { prompt: "review", approval_policy: "always" })).toBe(false)
    expect(accepts(Parameters, { prompt: "review", additional_writable_roots: "/root" })).toBe(false)
  })
  test("requires prompt", () => {
    expect(accepts(Parameters, {})).toBe(false)
    expect(parse(Parameters, { prompt: "hi" })).toEqual({ prompt: "hi" })
  })

  test("accepts optional working_directory and timeout_ms", () => {
    expect(
      parse(Parameters, {
        prompt: "review",
        working_directory: "/tmp/project",
        timeout_ms: 60_000,
      }),
    ).toEqual({
      prompt: "review",
      working_directory: "/tmp/project",
      timeout_ms: 60_000,
    })
  })

  test("accepts optional profile and single patch string", () => {
    const parsed = parse(Parameters, {
      prompt: "review",
      profile: "analysis",
      patch: "- id: llm-deepseek\n  config:\n    models:\n      - id: deepseek-v4-pro\n",
    })
    expect(parsed.profile).toBe("analysis")
    expect(parsed.patch).toContain("llm-deepseek")
  })

  test("accepts patch as a list", () => {
    const parsed = parse(Parameters, {
      prompt: "review",
      patch: ["a: 1", "b: 2"],
    })
    expect(parsed.patch).toEqual(["a: 1", "b: 2"])
  })

  test("rejects a profile with whitespace", () => {
    expect(accepts(Parameters, { prompt: "hi", profile: "bad profile" })).toBe(true)
    expect(() => resolveProfile(parse(Parameters, { prompt: "hi", profile: "bad profile" }).profile)).toThrow(
      /whitespace/,
    )
  })
})
