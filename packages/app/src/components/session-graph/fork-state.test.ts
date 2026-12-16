import { expect, test } from "bun:test"
import type { SessionFork } from "@opencode-ai/sdk/v2/client"
import { nativeFork, nativeSeedAlternative, referenceAfterOperation, referenceForkAvailable } from "./fork-state"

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
