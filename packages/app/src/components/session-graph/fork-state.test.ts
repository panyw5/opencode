import { expect, test } from "bun:test"
import type { SessionFork } from "@opencode-ai/sdk/v2/client"
import {
  nativeFork,
  nativeSeedAlternative,
  referenceAfterOperation,
  referenceForkAvailable,
  supportsAnchor,
  supportsForkMap,
  supportsNativeHistoryFork,
} from "./fork-state"
import { enabledCliAdvisors, cliModes } from "@opencode-ai/util/cli-capabilities"

test("fork choices respect disabled advisors, permissions and history stores", () => {
  expect(enabledCliAdvisors({ pi: { enabled: false }, external_agents: { grok: { enabled: false } } })).toEqual([])
  expect(
    enabledCliAdvisors(
      { external_agents: { codex: { enabled: true }, grok: { enabled: false }, pi: { enabled: true } } },
      { grok: { enabled: true }, droid: { enabled: false }, kiro: { enabled: true }, pi: { enabled: false } },
    ),
  ).toEqual(["codex", "pi", "kiro"])
  expect(cliModes("grok")).not.toContain("workspace-write")
  expect(cliModes("claude")).toContain("ask")
  const capability = { availability: "check-required", restart: "check-required", anchors: ["after"], reason: "test" } as const
  const anchor = { kind: "message", side: "after", store: "v2", messageID: "message" } as const
  expect(supportsAnchor({ ...capability, strategy: "cli-native", anchors: ["after"] }, anchor)).toBe(false)
  expect(supportsAnchor({ ...capability, strategy: "context-seed", anchors: ["after"] }, anchor)).toBe(true)
})

test("native forks retain the adapter and model and use restricted permissions for CLI", () => {
  expect(nativeFork(undefined)).toEqual({ strategy: "native-copy", target: { backend: "native" } })
  const cli = nativeFork({ kind: "cli", advisor: "pi", model: "model", mode: "full-access", cliSessionID: "source" })
  expect(cli).toEqual({ strategy: "cli-native", target: { backend: "cli", advisor: "pi", model: "model" } })
  expect(cli.target).not.toHaveProperty("mode")
  expect(nativeFork({ kind: "acp", advisor: "pi", model: "model", mode: "mode", acpSessionID: "source" })).toEqual({
    strategy: "acp-native",
    target: { backend: "acp", advisor: "pi", model: "model", mode: "mode" },
  })
})

test("reference is offered for known unsupported forks with no remote outcome in doubt", () => {
  expect(referenceForkAvailable("ANCHOR_UNSUPPORTED")).toBe(true)
  expect(referenceForkAvailable("STRATEGY_UNAVAILABLE")).toBe(true)
  for (const code of [undefined, "SOURCE_BUSY", "SNAPSHOT_CHANGED", "REMOTE_OUTCOME_UNKNOWN", "FORK_FAILED"]) {
    expect(referenceForkAvailable(code)).toBe(false)
  }
  const operation = {
    status: "failed",
    remoteOutcome: "not-requested",
    targetBackend: { backend: "acp" },
    error: { code: "FORK_UNSUPPORTED", message: "unsupported", retryable: false },
  } as SessionFork
  expect(referenceAfterOperation(operation)).toBe(true)
  expect(referenceAfterOperation({ ...operation, remoteOutcome: undefined })).toBe(true)
  expect(referenceAfterOperation({ ...operation, remoteOutcome: "known" })).toBe(true)
  expect(referenceAfterOperation({ ...operation, remoteOutcome: "unknown" })).toBe(false)
  expect(referenceAfterOperation({ ...operation, remoteSessionID: "remote" })).toBe(false)
  expect(referenceAfterOperation({ ...operation, status: "preparing" })).toBe(false)
  expect(
    nativeSeedAlternative({
      ...operation,
      remoteOutcome: "unknown",
      error: { ...operation.error!, code: "ACP_RESTORE_FAILED" },
    }),
  ).toBe(false)
})

test("supportsNativeHistoryFork hides fork actions on unsupported channels", () => {
  expect(supportsNativeHistoryFork(undefined)).toBe(false)
  expect(supportsNativeHistoryFork({})).toBe(true)
  expect(supportsNativeHistoryFork({ external: { advisor: "codex" } as never })).toBe(false)
  expect(supportsNativeHistoryFork({ channel: { kind: "cli", advisor: "codex" } })).toBe(true)
  expect(supportsNativeHistoryFork({ channel: { kind: "cli", advisor: "claude" } })).toBe(true)
  expect(supportsNativeHistoryFork({ channel: { kind: "cli", advisor: "kiro" } })).toBe(false)
  expect(supportsNativeHistoryFork({ channel: { kind: "acp", advisor: "codex" } })).toBe(true)
  expect(supportsNativeHistoryFork({ channel: { kind: "acp", advisor: "kiro" } })).toBe(false)
  expect(supportsNativeHistoryFork({ channel: { kind: "acp", advisor: "antigravity" } })).toBe(false)
})

test("supportsForkMap opens the view-only map for standalone channels but not consult sessions", () => {
  expect(supportsForkMap(undefined)).toBe(false)
  expect(supportsForkMap({})).toBe(true)
  expect(supportsForkMap({ external: { advisor: "kiro" } as never })).toBe(false)
  expect(supportsForkMap({ channel: { kind: "acp", advisor: "kiro" } } as never)).toBe(true)
  expect(supportsForkMap({ channel: { kind: "cli", advisor: "kiro" } } as never)).toBe(true)
})
