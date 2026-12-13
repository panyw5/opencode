import { describe, expect, test } from "bun:test"
import { sessionTabOnServer, sessionTabServer } from "./session-tab-owner"

const buckets = {
  local: [{ worktree: "/Users/me/apps/opencode" }, { worktree: "/Users/me/shared" }],
  "ssh:me@box": [{ worktree: "/Users/me/brew-install" }, { worktree: "/Users/me/shared" }],
  genericagent: [{ worktree: "/genericagent" }],
}

describe("sessionTabServer", () => {
  test("an explicit owner wins", () => {
    expect(sessionTabServer({ directory: "/Users/me/apps/opencode", server: "ssh:me@box" }, buckets)).toBe("ssh:me@box")
  })

  test("legacy tabs are attributed by project bucket, including worktree subfolders", () => {
    expect(sessionTabServer({ directory: "/Users/me/brew-install" }, buckets)).toBe("ssh:me@box")
    expect(sessionTabServer({ directory: "/Users/me/apps/opencode/packages/app" }, buckets)).toBe("sidecar")
  })

  test("paths both servers list, or none list, stay unknown", () => {
    expect(sessionTabServer({ directory: "/Users/me/shared" }, buckets)).toBeUndefined()
    expect(sessionTabServer({ directory: "/tmp/elsewhere" }, buckets)).toBeUndefined()
  })
})

describe("sessionTabOnServer", () => {
  test("only the owning server, or an unknown owner, may answer", () => {
    expect(sessionTabOnServer("sidecar", "sidecar")).toBe(true)
    expect(sessionTabOnServer(undefined, "ssh:me@box")).toBe(true)
    expect(sessionTabOnServer("sidecar", "ssh:me@box")).toBe(false)
  })
})
