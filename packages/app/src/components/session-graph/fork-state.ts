import type { Session, SessionFork, SessionForkData, SessionForkCapabilities } from "@opencode-ai/sdk/v2/client"
import { supportsAcpHistory, supportsCliHistory } from "@opencode-ai/util/cli-capabilities"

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

export function supportsNativeHistoryFork(session?: Pick<Session, "channel" | "external">): boolean {
  if (!session || session.external) return false
  if (!session.channel) return true
  if (session.channel.kind === "cli") return supportsCliHistory(session.channel.advisor)
  return supportsAcpHistory(session.channel.advisor)
}

// The fork map doubles as a read-only timeline with quick Q&A, so standalone ACP/CLI sessions get it
// even without native fork; fork actions inside the map stay gated per bubble. Consult sessions stay excluded.
export function supportsForkMap(session?: Pick<Session, "external">): boolean {
  return !!session && !session.external
}

export function nativeFork(channel: Session["channel"]): { strategy: ForkStrategy; target: ForkTarget } {
  if (!channel) return { strategy: "native-copy", target: { backend: "native" } }
  if (channel.kind === "cli") {
    return { strategy: "cli-native", target: { backend: "cli", advisor: channel.advisor, model: channel.model } }
  }
  return {
    strategy: "acp-native",
    target: { backend: "acp", advisor: channel.advisor, model: channel.model, mode: channel.mode },
  }
}

export function referenceForkAvailable(code?: string) {
  return [
    "ANCHOR_UNSUPPORTED",
    "STRATEGY_UNAVAILABLE",
    "STRATEGY_REQUIRED",
    "ADAPTER_UNAVAILABLE",
    "RESTORE_UNSUPPORTED",
    "FORK_UNSUPPORTED",
    "FORK_METHOD_UNAVAILABLE",
  ].includes(code ?? "")
}

export function referenceAfterOperation(operation: SessionFork) {
  return (
    operation.status === "failed" &&
    operation.remoteOutcome !== "unknown" &&
    !operation.remoteSessionID &&
    referenceForkAvailable(operation.error?.code)
  )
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
    (anchor.kind !== "message" || anchor.store !== "v2" || capability.strategy === "context-seed") &&
    capability.anchors.includes(anchor.kind === "message" ? anchor.side : anchor.basis)
  )
}

export function forkFailure(error: unknown, depth = 0): { code?: string; message: string; forkID?: string } {
  if (depth > 8) return { message: "Invalid nested server error" }
  if (error && typeof error === "object") {
    if ("cause" in error && error.cause && typeof error.cause === "object" && "body" in error.cause)
      return forkFailure(error.cause.body, depth + 1)
    if ("data" in error) return forkFailure(error.data, depth + 1)
    if ("error" in error && error.error && typeof error.error === "object") return forkFailure(error.error, depth + 1)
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

export function nativeSeedAlternative(operation?: SessionFork) {
  return (
    operation?.status === "failed" &&
    operation.remoteOutcome !== "unknown" &&
    operation.targetBackend.backend === "acp" &&
    ["ACP_EMPTY_SESSION_UNRESTORABLE", "ACP_RESTORE_FAILED", "RESTORE_UNSUPPORTED"].includes(
      operation.error?.code ?? "",
    )
  )
}
