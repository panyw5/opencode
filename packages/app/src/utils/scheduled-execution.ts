import type { ScheduledTask } from "@opencode-ai/sdk/v2/client"

export const executionModes = ["automatic_session", "existing_session", "new_session"] as const
export type ScheduledExecutionMode = (typeof executionModes)[number]

export const executionModeKeys = {
  automatic_session: "scheduled.execution.automatic",
  existing_session: "scheduled.execution.existing",
  new_session: "scheduled.execution.new",
} as const

export type ScheduledExecutionFields = {
  executionMode: ScheduledExecutionMode
  agent: string
  providerID: string
  modelID: string
  variant: string
  acpAdvisor: string
  acpModelID: string
  // Omit on update to retain the server's current binding; null explicitly clears it.
  sessionID: null | undefined
}

export function scheduledExecutionFields(
  task?: Pick<ScheduledTask, "agent" | "model" | "sessionID" | "executionMode">,
): ScheduledExecutionFields {
  const mode = task?.executionMode ?? "automatic_session"
  const acp = task?.model.providerID === "acp"
  return {
    executionMode: mode === "automatic_session" || mode === "existing_session" ? mode : "new_session",
    agent: (!acp && task?.agent) || "build",
    providerID: (!acp && task?.model.providerID) || "",
    modelID: (!acp && task?.model.modelID) || "",
    variant: (!acp && task?.model.variant) || "",
    acpAdvisor: (acp && task?.agent) || "",
    acpModelID: (acp && task?.model.modelID) || "",
    sessionID: undefined,
  }
}

export type ScheduledExecutionChange = Partial<Omit<ScheduledExecutionFields, "sessionID">>

export function scheduledExecutionChange(
  fields: ScheduledExecutionFields,
  next: ScheduledExecutionChange,
): Partial<ScheduledExecutionFields> {
  const reset =
    next.executionMode === "new_session" ||
    (["acpAdvisor", "acpModelID", "providerID", "modelID", "variant"] as const).some(
      (key) => next[key] !== undefined && next[key] !== fields[key],
    )
  return reset ? { ...next, sessionID: null } : next
}

export function scheduledExecutionInput(fields: ScheduledExecutionFields) {
  const acp = !!fields.acpAdvisor
  const agent = (acp ? fields.acpAdvisor : fields.agent).trim()
  const model = acp
    ? { providerID: "acp", modelID: fields.acpModelID.trim() }
    : {
        providerID: fields.providerID.trim(),
        modelID: fields.modelID.trim(),
        variant: fields.variant.trim() || undefined,
      }
  if (!agent || (!acp && (!model.providerID || !model.modelID))) return undefined
  return {
    executionMode: fields.executionMode,
    agent,
    model,
    sessionID: fields.executionMode === "new_session" ? null : fields.sessionID,
  }
}
