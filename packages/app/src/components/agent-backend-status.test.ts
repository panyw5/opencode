import { describe, expect, test } from "bun:test"
import type { AgentBackendPrepareResponse, AgentBackendStatusResponse } from "@opencode-ai/sdk/v2/client"
import { managedAcpLatest, managedAcpSelection, managedAcpUpgrade, managedAcpVersions } from "./agent-backend-status"

type Adapter = AgentBackendStatusResponse["adapters"][number]

function adapter(...versions: string[]): Adapter {
  return {
    advisor: "claude",
    package: "@test/claude-acp",
    source: "https://example.test/claude-acp",
    loginHelp: "Log in",
    requires: ["node", "npm"],
    recommended: "2.13.0",
    releases: ["2.13.0", "2.5.0"],
    installed: versions.map((version) => ({ version, installedAt: 1, command: ["adapter"] })),
  }
}

function prepared(version: string): AgentBackendPrepareResponse {
  return {
    advisor: "claude",
    action: "install",
    version,
    token: "fixed-token",
    expiresAt: 1,
    package: "@test/claude-acp",
    source: "https://registry.npmjs.org/@test%2Fclaude-acp/latest",
    integrity: "sha512-test",
    target: "test-server",
    directory: "/test/agent-backends",
  }
}

describe("managed ACP versions", () => {
  test("keeps the sidebar badge for known upgrades without treating a newer installed release as obsolete", () => {
    expect(managedAcpUpgrade(adapter("2.5.0"), "2.5.0")).toBe(true)
    expect(managedAcpUpgrade(adapter("2.13.0", "2.14.0"), "2.13.0")).toBe(true)
    expect(managedAcpUpgrade(adapter("2.14.0"), "2.14.0")).toBe(false)
    expect(managedAcpUpgrade(adapter())).toBe(false)
  })

  test("offers catalog and installed versions without duplicates, plus the configured pin", () => {
    expect(managedAcpVersions(adapter("2.13.0", "2.20.0"), "2.21.0")).toEqual(["2.13.0", "2.5.0", "2.20.0", "2.21.0"])
  })

  test("falls back from a removed dynamic version without discarding a configured pin", () => {
    expect(managedAcpSelection(adapter("2.20.0"), "2.20.0")).toBe("2.20.0")
    expect(managedAcpSelection(adapter(), "2.20.0")).toBe("2.13.0")
    expect(managedAcpSelection(adapter(), "2.20.0", "2.18.0")).toBe("2.18.0")
    expect(managedAcpSelection(adapter(), "2.5.0", "2.18.0")).toBe("2.5.0")
  })

  test("requires confirmation for a concrete official release that is not installed", () => {
    expect(managedAcpLatest(adapter("2.13.0"), prepared("2.20.0"), "2.13.0")).toBe("confirm")
  })

  test("selects the resolved release when already installed unless that would downgrade the active pin", () => {
    const status = adapter("2.9.0", "2.10.0")
    expect(managedAcpLatest(status, prepared("2.10.0"), "2.9.0")).toBe("installed")
    expect(managedAcpLatest(status, prepared("2.10.0"), "2.10.0")).toBe("installed")
    expect(managedAcpLatest(status, prepared("2.9.0"), "2.10.0")).toBe("older")
    expect(managedAcpLatest(adapter(), prepared("2.9.0"), "2.10.0")).toBe("older")
  })

  test("rejects incomplete or mismatched lookup responses", () => {
    const status = adapter()
    expect(managedAcpLatest(status, undefined)).toBe("invalid")
    expect(managedAcpLatest(status, prepared("latest"))).toBe("invalid")
    expect(managedAcpLatest(status, prepared("2.20.0-beta.0"))).toBe("invalid")
    expect(managedAcpLatest(status, { ...prepared("2.20.0"), advisor: "codex" })).toBe("invalid")
    expect(managedAcpLatest(status, { ...prepared("2.20.0"), integrity: "" })).toBe("invalid")
  })
})
