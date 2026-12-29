import type { ApprovalMode } from "@/context/permission-auto-respond"

export function scheduledPermissionMode(
  task?: { id: string; permissionMode?: ApprovalMode },
  draft?: ApprovalMode,
): ApprovalMode {
  return draft ?? task?.permissionMode ?? (task ? "auto-internal" : "user")
}
