import { Effect, Schema } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import type * as Tool from "./tool"

const log = Log.create({ service: "tool.consult-permission" })
const Mode = Schema.Literals(["ask", "read-only", "workspace-write"])
export type ConsultMode = typeof Mode.Type
export const ConsultModeSchema = Schema.optional(Mode).annotate({
  description:
    "Evaluate the advisor's required operations before calling. Under ACP, defaults to ask: workspace read/search and execute/edit operations surface to the host UI for user approval rather than being auto-denied. Pass read-only explicitly when you want to enforce strict read-only restrictions (under ACP, read-only permits only read/search and automatically denies execute, edits, MCP, and bridged tools without prompting). Pass workspace-write explicitly to pre-authorize workspace edits before launch. Follow-ups keep the same scope. Non-ACP CLI backends default to read-only and use their own sandbox/trust flags or prompt instructions.",
})

export function frameConsult(prompt: string, mode: ConsultMode) {
  const instruction =
    mode === "workspace-write"
      ? "Workspace-write: implement the requested changes only within the approved workspace. Respect CLI permissions and report any blocked steps."
      : mode === "ask"
        ? "Ask mode: stay within the workspace, respect host permission approvals for commands or file changes, and report any blocked steps."
        : "Read-only: Do not modify files. Avoid commands with side effects. Report findings and recommendations."
  return `You are an external advisor consulted by OpenCode. ${instruction}\n\nConsultation request:\n\n${prompt}`
}

export const askConsult = Effect.fn("Consult.ask")(function* (
  ctx: Pick<Tool.Context, "ask">,
  advisor: string,
  cwd: string,
  mode: ConsultMode,
  enforcement: "sandbox" | "tools" | "prompt" | "preset",
  details: Record<string, unknown>,
  additionalRoots: readonly string[] = [],
) {
  // Permission requests are encoded as JSON, including while awaiting a remote reply.
  const metadata = {
    ...Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined)),
    advisor,
    working_directory: cwd,
    permission_mode: mode,
    enforcement,
  }
  log.info("checking consultation", { advisor, mode, enforcement })
  yield* ctx.ask({ permission: `${advisor}_consult`, patterns: [cwd], always: ["*"], metadata })
  if (mode === "workspace-write") {
    // A saved wildcard for the tool authorizes invoking it, never granting write access.
    const patterns = [cwd, ...additionalRoots].map((root) => `${advisor}:${root}`)
    log.info("checking workspace write", { advisor, enforcement, roots: patterns.length })
    yield* ctx.ask({
      permission: "external_consult_write",
      patterns,
      always: patterns.some((pattern) => /[?*]/.test(pattern)) ? [] : patterns,
      metadata,
    })
  }
  log.info("consultation approved", { advisor, mode, enforcement })
})
