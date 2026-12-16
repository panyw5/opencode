import { randomUUID } from "node:crypto"
import { ulid } from "ulid"
import * as Log from "@opencode-ai/core/util/log"
import type * as Tool from "@/tool/tool"

const log = Log.create({ service: "agent-backend.delegation" })

/**
 * One external delegation (a single `<advisor>_consult` execution, ACP or CLI).
 * The id is minted by the server per execution and attached to every permission
 * request the delegation raises, so clients can scope approvals to exactly one run.
 */
export type Delegation = { id: string; advisor: string }

type Binding = { delegation: Delegation; sessionID: string }

// Bridge process tokens -> the delegation that spawned the bridge. Tokens are
// random, never reused, and removed when the delegation ends.
const bindings = new Map<string, Binding>()

export function create(advisor: string): Delegation {
  const delegation = { id: `dlg_${ulid()}`, advisor }
  log.info("delegation created", delegation)
  return delegation
}

/** Ad-hoc id for bridge calls that cannot be traced to a live delegation. It never matches a grant. */
export function unbound(advisor: string): Delegation {
  const delegation = { id: `dlg_unbound_${ulid()}`, advisor }
  log.warn("unbound delegation", delegation)
  return delegation
}

export function bind(delegation: Delegation, sessionID: string) {
  const token = `dbt_${randomUUID()}`
  bindings.set(token, { delegation, sessionID })
  log.info("bridge token bound", { delegation: delegation.id, sessionID })
  return {
    token,
    release() {
      if (!bindings.delete(token)) return
      log.info("bridge token released", { delegation: delegation.id, sessionID })
    },
  }
}

export function resolve(token: string | undefined, sessionID: string) {
  if (!token) return undefined
  const binding = bindings.get(token)
  if (!binding || binding.sessionID !== sessionID) return undefined
  return binding.delegation
}

/** Every permission request raised through this context belongs to the delegation. */
export function tag(ctx: Tool.Context, delegation: Delegation): Tool.Context {
  return {
    ...ctx,
    ask: (req) => {
      log.info("delegation permission", { delegation: delegation.id, advisor: delegation.advisor, permission: req.permission })
      return ctx.ask({ ...req, delegation })
    },
  }
}

export * as AgentDelegation from "./delegation"
