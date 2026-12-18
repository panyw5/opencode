import { describe, expect, test } from "bun:test"
import { fitViewport, graphSessionHref, zoomViewport, type GraphNode } from "./model"
import { supportsAnchor, forkFailure, canRetryFork, nativeSeedAlternative } from "./fork-state"
import type { SessionFork } from "@opencode-ai/sdk/v2/client"
import { en, zh, zht } from "@/i18n/session-graph"

const node = (id: string): GraphNode => ({
  id,
  kind: "native",
  access: "live",
  directory: "/repo",
  title: id,
  runtime: "idle",
  openable: true,
  unexpanded: { incoming: 0, outgoing: 0 },
  capabilities: { strategies: [], warnings: [], revalidateOnCreate: true },
})

test("an ACP restoration failure offers only an explicit new native seed, never an unknown-outcome downgrade", () => {
  expect(
    forkFailure(
      new Error("restore failed", {
        cause: {
          body: { code: "ACP_EMPTY_SESSION_UNRESTORABLE", message: "restore failed", forkID: "fork_sdk" },
          status: 409,
        },
      }),
    ),
  ).toEqual({ code: "ACP_EMPTY_SESSION_UNRESTORABLE", message: "restore failed", forkID: "fork_sdk" })
  const operation = {
    status: "failed",
    targetBackend: { backend: "acp" },
    error: { code: "ACP_EMPTY_SESSION_UNRESTORABLE" },
  } as SessionFork
  expect(nativeSeedAlternative(operation)).toBe(true)
  expect(nativeSeedAlternative({ ...operation, error: { ...operation.error!, code: "ACP_RESTORE_FAILED" } })).toBe(true)
  expect(nativeSeedAlternative({ ...operation, error: { ...operation.error!, code: "REMOTE_OUTCOME_UNKNOWN" } })).toBe(
    false,
  )
  expect(nativeSeedAlternative({ ...operation, status: "ready" })).toBe(false)
})

test("known ACP activation and release failures allow explicit same-operation retry, never a native-seed substitute", () => {
  for (const code of ["ACP_ACTIVATION_BUSY", "ACP_RELEASE_UNCONFIRMED"]) {
    const operation = {
      status: "failed",
      targetBackend: { backend: "acp" },
      remoteOutcome: "known",
      error: { code, message: "fixture", retryable: true },
    } as SessionFork
    expect(canRetryFork(operation)).toBe(true)
    expect(nativeSeedAlternative(operation)).toBe(false)
    expect(canRetryFork({ ...operation, remoteOutcome: "unknown" })).toBe(false)
    expect(canRetryFork({ ...operation, status: "ready" })).toBe(false)
    expect(canRetryFork({ ...operation, error: { ...operation.error!, retryable: false } })).toBe(false)
    expect(
      forkFailure({ cause: { body: { code, message: "fixture", forkID: "fork_existing" }, status: 409 } }),
    ).toEqual({
      code,
      message: "fixture",
      forkID: "fork_existing",
    })
  }
})

describe("fork map viewport and navigation", () => {
  test("zoom preserves the pivot and clamps; fit handles narrow viewports", () => {
    const view = { x: 20, y: 30, zoom: 1 }
    const next = zoomViewport(view, 2, { x: 100, y: 100 })
    expect((100 - next.x) / next.zoom).toBe(80)
    expect(zoomViewport(view, 100, { x: 0, y: 0 }).zoom).toBe(2.5)
    expect(fitViewport({ width: 900, height: 600 }, { width: 360, height: 400 }).zoom).toBeGreaterThan(0)
  })
  test("navigation uses actual directory and refuses deleted/restricted nodes", () => {
    expect(graphSessionHref(node("a"), encodeURIComponent, "msg_x")).toBe("/%2Frepo/session/a#message-msg_x")
    for (const access of ["deleted", "restricted", "missing"] as const)
      expect(graphSessionHref({ ...node("a"), access }, encodeURIComponent)).toBeUndefined()
  })
})

test("fork form never turns check-required into negotiated support or accepts ACP historical anchors", () => {
  const capability = {
    strategy: "acp-native" as const,
    availability: "check-required" as const,
    anchors: ["agent-tail"] as const,
    restart: "check-required" as const,
  }
  expect(
    supportsAnchor(
      { ...capability, anchors: [...capability.anchors] },
      { kind: "message", store: "legacy", messageID: "m", side: "before" },
    ),
  ).toBe(false)
  expect(
    supportsAnchor({ ...capability, anchors: [...capability.anchors] }, { kind: "end", basis: "agent-tail" }),
  ).toBe(true)
  expect(
    supportsAnchor(
      { ...capability, anchors: [...capability.anchors], availability: "unavailable" },
      { kind: "end", basis: "agent-tail" },
    ),
  ).toBe(false)
  const operation = { status: "failed", remoteOutcome: "unknown", error: { retryable: true } } as SessionFork
  expect(canRetryFork(operation)).toBe(false)
  expect(canRetryFork({ ...operation, remoteOutcome: "known" })).toBe(true)
  expect(forkFailure({ data: { code: "ACP_UNSUPPORTED", message: "unsupported", forkID: "fork_x" } })).toEqual({
    code: "ACP_UNSUPPORTED",
    message: "unsupported",
    forkID: "fork_x",
  })
})

test("graph English and Chinese dictionaries cover the same keys", () => {
  for (const locale of [zh, zht]) {
    expect(Object.keys(locale).sort()).toEqual(Object.keys(en).sort())
    for (const key of Object.keys(en) as (keyof typeof en)[]) expect(locale[key].trim()).not.toBe("")
  }
})
