import { describe, expect, test } from "bun:test"
import type { AgentBackendStatusResponse } from "@opencode-ai/sdk/v2/client"
import { managedAcpUpgrade } from "./agent-backend-status"

type Adapter = AgentBackendStatusResponse["adapters"][number]

function adapter(...versions: string[]) {
  return {
    recommended: "2.13.0",
    releases: ["2.13.0", "2.5.0"],
    installed: versions.map((version) => ({ version })),
  } as Adapter
}

describe("managed ACP upgrades", () => {
  test("offers the latest release when only an older release is installed", () => {
    expect(managedAcpUpgrade(adapter("2.5.0"))).toEqual({ version: "2.13.0", installed: false })
  })

  test("still offers the upgrade when an active configuration pins an older release", () => {
    expect(managedAcpUpgrade(adapter("2.13.0", "2.5.0"), "2.5.0")).toEqual({ version: "2.13.0", installed: true })
    expect(managedAcpUpgrade(adapter("2.13.0", "2.5.0"), "2.13.0")).toBeUndefined()
  })

  test("does not advertise updates on first install, custom-only or unknown releases", () => {
    expect(managedAcpUpgrade(adapter())).toBeUndefined()
    expect(managedAcpUpgrade(undefined)).toBeUndefined()
    expect(managedAcpUpgrade(adapter("2.5.0"), "3.0.0")).toBeUndefined()
  })
})
