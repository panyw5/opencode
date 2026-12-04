import { describe, expect, test } from "bun:test"
import type { AcpAgentClient } from "../../src/agent-backend/acp-client"
import { channelOptions } from "../../src/agent-backend/options"

describe("channel import capabilities", () => {
  test("requires both ACP listing and loading, without a Kiro exception", () => {
    for (const canListSessions of [false, true]) {
      for (const loadSession of [false, true]) {
        const client = { canListSessions, capabilities: { loadSession } } as AcpAgentClient
        for (const advisor of ["kiro", "codex", "claude", "pi", "antigravity"] as const) {
          expect(channelOptions(client, advisor).sessionImport).toBe(canListSessions && loadSession)
        }
      }
    }
  })

  test("missing capabilities do not expose an unusable import entry", () => {
    expect(channelOptions({ canListSessions: true } as AcpAgentClient, "kiro").sessionImport).toBe(false)
  })
})
