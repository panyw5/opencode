import type { SessionFork, SessionForkData, SessionForkCapabilities } from "@opencode-ai/sdk/v2/client"

export type ForkStrategy = NonNullable<NonNullable<SessionForkData["body"]>["strategy"]>
export type ForkAnchor = NonNullable<NonNullable<SessionForkData["body"]>["anchor"]>
export type ForkTarget = NonNullable<NonNullable<SessionForkData["body"]>["target"]>
export type FrozenForkRequest = {
  requestID: string
  strategy: ForkStrategy
  anchor: ForkAnchor
  target: ForkTarget
  expectedSnapshot: string
  seedConsent?: { previewHash: string; acceptOmissions: boolean }
}

export function isPreflightFailure(code?: string) {
  return [
    "SOURCE_BUSY",
    "SNAPSHOT_CHANGED",
    "UNSAFE_ANCHOR",
    "UNSAFE_HISTORY",
    "STRATEGY_UNAVAILABLE",
    "ANCHOR_UNSUPPORTED",
    "STRATEGY_REQUIRED",
    "TARGET_CONFIG",
    "SEED_CONSENT_REQUIRED",
    "SEED_TOO_LARGE",
    "ANCHOR_NOT_FOUND",
  ].includes(code ?? "")
}

export function supportsAnchor(capability: SessionForkCapabilities["strategies"][number], anchor: ForkAnchor) {
  return (
    capability.availability !== "unavailable" &&
    capability.anchors.includes(anchor.kind === "message" ? anchor.side : anchor.basis)
  )
}

export function forkFailure(error: unknown): { code?: string; message: string; forkID?: string } {
  if (error && typeof error === "object") {
    if ("data" in error) return forkFailure(error.data)
    if ("error" in error && error.error && typeof error.error === "object") return forkFailure(error.error)
    return {
      code: "code" in error && typeof error.code === "string" ? error.code : undefined,
      message: "message" in error && typeof error.message === "string" ? error.message : JSON.stringify(error),
      forkID: "forkID" in error && typeof error.forkID === "string" ? error.forkID : undefined,
    }
  }
  return { message: String(error) }
}

export function canRetryFork(operation: SessionFork) {
  return operation.status === "failed" && operation.error?.retryable === true && operation.remoteOutcome !== "unknown"
}
