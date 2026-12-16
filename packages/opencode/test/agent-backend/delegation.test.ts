import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AgentDelegation } from "../../src/agent-backend/delegation"
import type * as Tool from "../../src/tool/tool"

describe("agent delegation", () => {
  test("every execution gets its own id", () => {
    const a = AgentDelegation.create("claude")
    const b = AgentDelegation.create("claude")
    expect(a.id).not.toBe(b.id)
    expect(a.id.startsWith("dlg_")).toBe(true)
    expect(AgentDelegation.unbound("claude").id.startsWith("dlg_unbound_")).toBe(true)
  })

  test("bridge tokens resolve only for their session and stop after release", () => {
    const first = AgentDelegation.create("kiro")
    const second = AgentDelegation.create("kiro")
    const one = AgentDelegation.bind(first, "ses_a")
    const two = AgentDelegation.bind(second, "ses_a")
    // Parallel delegations in one session never resolve to each other.
    expect(AgentDelegation.resolve(one.token, "ses_a")).toEqual(first)
    expect(AgentDelegation.resolve(two.token, "ses_a")).toEqual(second)
    expect(AgentDelegation.resolve(one.token, "ses_b")).toBeUndefined()
    expect(AgentDelegation.resolve(undefined, "ses_a")).toBeUndefined()
    expect(AgentDelegation.resolve("dbt_forged", "ses_a")).toBeUndefined()
    one.release()
    expect(AgentDelegation.resolve(one.token, "ses_a")).toBeUndefined()
    expect(AgentDelegation.resolve(two.token, "ses_a")).toEqual(second)
    two.release()
  })

  test("tagging overrides any delegation a caller supplies", async () => {
    const seen: unknown[] = []
    const ctx = {
      ask: (input) =>
        Effect.sync(() => {
          seen.push(input.delegation)
        }),
    } as Pick<Tool.Context, "ask"> as Tool.Context
    const delegation = AgentDelegation.create("codex")
    const tagged = AgentDelegation.tag(ctx, delegation)
    await Effect.runPromise(
      tagged.ask({
        permission: "external_consult_write",
        patterns: [],
        always: [],
        metadata: {},
        delegation: { id: "dlg_forged", advisor: "codex" },
      }),
    )
    expect(seen).toEqual([delegation])
  })
})
