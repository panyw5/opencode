import { RequestError } from "@agentclientprotocol/sdk"
import { AcpAuthenticationRequired } from "./acp-client"
import type { Advisor } from "@/session/external-schema"

export class AcpChannelError extends Error {
  constructor(
    readonly advisor: Advisor,
    readonly stage: "start" | "prompt",
    readonly reason: "authentication" | "access_denied" | "adapter_error",
    readonly rpcCode?: number,
  ) {
    super(
      reason === "authentication"
        ? `Authentication is required for ${advisor}. Sign in on the backend machine, then retry.`
        : reason === "access_denied"
          ? `${advisor} denied access. Check account and model permissions on the backend machine, then retry.`
          : `${advisor} ACP failed ${stage === "start" ? "while starting the session" : "while processing the message"}. Check the adapter configuration and backend logs, then retry.`,
    )
    this.name = "AcpChannelError"
  }

  static from(advisor: Advisor, stage: AcpChannelError["stage"], error: unknown) {
    const rpc = error instanceof RequestError ? error : undefined
    const data = rpc?.data
    const details =
      typeof data === "object" && data !== null && "details" in data && typeof data.details === "string"
        ? data.details.slice(0, 2048)
        : ""
    const text = `${rpc?.message.slice(0, 2048) ?? ""}\n${details}`
    const authentication =
      error instanceof AcpAuthenticationRequired ||
      rpc?.code === -32000 ||
      /re[- ]?authenticat|authentication (?:is )?required|(?:please|must) (?:log|sign) in|\b(?:http|status(?: code)?)[: ]+401\b/i.test(text)
    const reason = authentication
      ? "authentication"
      : /\b(?:http|status(?: code)?)[: ]+403\b|\bforbidden\b/i.test(text)
        ? "access_denied"
        : "adapter_error"
    // Never copy vendor messages, stderr, RPC data, or the original cause into this error.
    return new AcpChannelError(advisor, stage, reason, rpc?.code)
  }
}
