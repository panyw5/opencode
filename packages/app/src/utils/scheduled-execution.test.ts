import { describe, expect, test } from "bun:test"
import {
  executionModes,
  scheduledExecutionChange,
  scheduledExecutionFields,
  scheduledExecutionInput,
} from "./scheduled-execution"

describe("scheduled execution", () => {
  test.each([...executionModes])("round-trips an ACP task in %s mode", (executionMode) => {
    const model = { providerID: "acp", modelID: "sonnet" }
    const fields = scheduledExecutionFields({ executionMode, agent: "claude", model, sessionID: "old" })
    expect(fields).toMatchObject({ acpAdvisor: "claude", acpModelID: "sonnet", agent: "build", modelID: "" })
    expect(scheduledExecutionInput(fields)).toEqual({
      executionMode,
      agent: "claude",
      model,
      sessionID: executionMode === "new_session" ? null : undefined,
    })
  })

  test("keeps the session mode and native model when switching execution targets", () => {
    const native = scheduledExecutionFields({
      executionMode: "existing_session",
      agent: "plan",
      model: { providerID: "native", modelID: "default", variant: "high" },
      sessionID: "old",
    })
    const acp = { ...native, ...scheduledExecutionChange(native, { acpAdvisor: "codex" }) }
    expect(scheduledExecutionInput(acp)).toEqual({
      executionMode: "existing_session",
      agent: "codex",
      model: { providerID: "acp", modelID: "" },
      sessionID: null,
    })
    const back = { ...acp, ...scheduledExecutionChange(acp, { acpAdvisor: "" }) }
    expect(scheduledExecutionInput(back)).toEqual({
      executionMode: "existing_session",
      agent: "plan",
      model: { providerID: "native", modelID: "default", variant: "high" },
      sessionID: null,
    })
  })

  test("preserves the current server binding when switching between reuse modes", () => {
    const fields = scheduledExecutionFields({
      executionMode: "automatic_session",
      agent: "codex",
      model: { providerID: "acp", modelID: "" },
      sessionID: "old",
    })
    const next = { ...fields, ...scheduledExecutionChange(fields, { executionMode: "existing_session" }) }
    expect(JSON.stringify(scheduledExecutionInput(next))).not.toContain("sessionID")
    expect(scheduledExecutionChange(next, { acpModelID: "" })).toEqual({ acpModelID: "" })
  })

  test("clears a binding on model changes and keeps the clear when returning to reuse from new-session mode", () => {
    const fields = scheduledExecutionFields()
    expect(scheduledExecutionChange(fields, { modelID: "another" })).toEqual({ modelID: "another", sessionID: null })
    expect(scheduledExecutionChange(fields, { acpModelID: "sonnet" })).toEqual({
      acpModelID: "sonnet",
      sessionID: null,
    })
    const fresh = {
      ...fields,
      ...scheduledExecutionChange(fields, { acpAdvisor: "codex", executionMode: "new_session" }),
    }
    expect(scheduledExecutionChange(fields, { executionMode: "new_session" })).toEqual({
      executionMode: "new_session",
      sessionID: null,
    })
    const reuse = { ...fresh, ...scheduledExecutionChange(fresh, { executionMode: "automatic_session" }) }
    expect(scheduledExecutionInput({ ...reuse })?.sessionID).toBeNull()
  })

  test("requires a provider and model for OpenCode", () => {
    expect(scheduledExecutionInput(scheduledExecutionFields())).toBeUndefined()
  })
})
