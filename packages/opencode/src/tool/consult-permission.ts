import { Effect, Schema } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import type * as Tool from "./tool"

const log = Log.create({ service: "tool.consult-permission" })
const Mode = Schema.Literals(["read-only", "workspace-write"])
export type ConsultMode = typeof Mode.Type
export const ConsultModeSchema = Schema.optional(Mode).annotate({
  description:
    "Defaults to read-only for review. Request workspace-write explicitly for implementation. Follow-ups keep the same scope. Some agents rely on instructions even for read-only behavior and directory limits. ACP uses adapter policy and host approval for reported operations, not CLI sandbox flags.",
})

export function frameConsult(prompt: string, mode: ConsultMode) {
  const instruction =
    mode === "workspace-write"
      ? "Workspace-write: implement the requested changes only within the approved workspace. Respect CLI permissions and report any blocked steps."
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
