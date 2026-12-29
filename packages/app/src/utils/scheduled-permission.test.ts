import { describe, expect, test } from "bun:test"
import { APPROVAL_MODES } from "@/context/permission-auto-respond"
import { scheduledPermissionMode } from "./scheduled-permission"

describe("scheduled task permission mode", () => {
  test("defaults new tasks to user and existing tasks without a mode to auto-internal", () => {
    expect(scheduledPermissionMode()).toBe("user")
    expect(scheduledPermissionMode({ id: "task" })).toBe("auto-internal")
  })

  test.each(APPROVAL_MODES.map((mode) => [mode] as const))("loads the saved mode %s", (mode) => {
    expect(scheduledPermissionMode({ id: "task", permissionMode: mode })).toBe(mode)
  })

  test("restores the draft before applying defaults or the saved mode", () => {
    expect(scheduledPermissionMode(undefined, "auto-internal")).toBe("auto-internal")
    expect(scheduledPermissionMode({ id: "task", permissionMode: "auto-all" }, "user")).toBe("user")
  })
})
