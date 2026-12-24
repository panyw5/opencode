import { describe, expect, test } from "bun:test"
import type { CliAgentConfig, CliAgentDescriptor, CliAgentID, CliAgentInfo, CliAgents } from "@/context/platform"
import { filterAgentsForConsultMentions, isConsultMentionID, loadReadyConsultMentions } from "./consult-mentions"

function descriptor(id: CliAgentID, label?: string): CliAgentDescriptor {
  return {
    id,
    label: label ?? id,
    command: id === "kiro" ? "kiro-cli" : id,
    sourceUrl: "https://example.com",
    configHomeLabel: "HOME",
    configHomePlaceholder: "~",
  }
}

function mockCliAgents(input: {
  list?: CliAgentDescriptor[]
  get?: Partial<Record<string, CliAgentConfig>>
  info?: Partial<Record<string, CliAgentInfo>>
  failInfo?: string[]
}): CliAgents {
  const failInfo = new Set(input.failInfo ?? [])
  return {
    list: async () => input.list ?? [],
    get: async (id) => input.get?.[id] ?? { enabled: true },
    set: async () => {},
    test: async () => ({ ok: true, logs: [] }),
    info: async (id) => {
      if (failInfo.has(id)) throw new Error("probe failed")
      return (
        input.info?.[id] ?? {
          sourceUrl: "https://example.com",
          installed: false,
        }
      )
    },
  }
}

describe("consult-mentions", () => {
  test("configured ACP agents do not require a locally installed CLI", async () => {
    const config = {
      agent_backends: { claude: { type: "acp" as const, command: ["adapter"] } },
      external_agents: { claude: { enabled: true } },
    }
    expect(await loadReadyConsultMentions(undefined, undefined, config)).toEqual([
      { id: "claude", name: "claude", display: "Claude (ACP)" },
    ])
    const api = mockCliAgents({ list: [descriptor("claude")], get: { claude: { enabled: false } } })
    expect(await loadReadyConsultMentions(api, undefined, config)).toHaveLength(1)
    expect(
      await loadReadyConsultMentions(api, undefined, { ...config, external_agents: { claude: { enabled: false } } }),
    ).toEqual([])
    expect(await loadReadyConsultMentions(api, undefined, { agent_backends: config.agent_backends })).toEqual([])
  })
  test("gpt-pro is reserved and enabled independently of CLI installations", async () => {
    expect(isConsultMentionID("gpt-pro")).toBe(true)
    expect(
      await loadReadyConsultMentions(undefined, { getConfig: async () => ({ enabled: true, timeoutMinutes: 30 }) }),
    ).toEqual([{ id: "gpt-pro", name: "gpt-pro", display: "GPT-6 Pro (Chat)" }])
    expect(
      await loadReadyConsultMentions(undefined, { getConfig: async () => ({ enabled: false, timeoutMinutes: 30 }) }),
    ).toEqual([])
  })
  test("Kiro uses the configured ACP backend or a ready desktop CLI", async () => {
    expect(isConsultMentionID("kiro")).toBe(true)
    const api = mockCliAgents({
      list: [descriptor("kiro", "Kiro")],
      info: { kiro: { sourceUrl: "https://kiro.dev/docs/cli/", installed: true } },
    })
    expect(await loadReadyConsultMentions(api)).toEqual([{ id: "kiro", name: "kiro", display: "Kiro" }])
    const config = { agent_backends: { kiro: { type: "acp" as const, command: ["kiro-cli", "acp"] } } }
    expect(await loadReadyConsultMentions(api, undefined, config)).toEqual([
      { id: "kiro", name: "kiro", display: "Kiro (ACP)" },
    ])
    expect(
      await loadReadyConsultMentions(api, undefined, { ...config, external_agents: { kiro: { enabled: false } } }),
    ).toEqual([])
  })
  test("isConsultMentionID matches reserved ids", () => {
    expect(isConsultMentionID("pi")).toBe(true)
    expect(isConsultMentionID("codex")).toBe(true)
    expect(isConsultMentionID("claude")).toBe(true)
    expect(isConsultMentionID("grok")).toBe(true)
    expect(isConsultMentionID("dsh")).toBe(true)
    expect(isConsultMentionID("explore")).toBe(false)
  })

  test("filterAgentsForConsultMentions hides reserved names", () => {
    const agents = [{ name: "explore" }, { name: "codex" }, { name: "dsh" }, { name: "planner" }]
    expect(filterAgentsForConsultMentions(agents).map((a) => a.name)).toEqual(["explore", "planner"])
  })

  test("loadReadyConsultMentions returns only enabled + installed", async () => {
    const api = mockCliAgents({
      list: [
        descriptor("codex", "Codex"),
        descriptor("claude", "Claude"),
        descriptor("grok", "Grok"),
        descriptor("dsh", "DeepSeek"),
      ],
      get: {
        codex: { enabled: true },
        claude: { enabled: false },
        grok: { enabled: true },
        dsh: { enabled: true },
      },
      info: {
        codex: { sourceUrl: "x", installed: true },
        claude: { sourceUrl: "x", installed: true },
        grok: { sourceUrl: "x", installed: false },
        dsh: { sourceUrl: "x", installed: true },
      },
    })
    const ready = await loadReadyConsultMentions(api)
    expect(ready).toEqual([
      { id: "codex", name: "codex", display: "Codex" },
      { id: "dsh", name: "dsh", display: "DeepSeek" },
    ])
  })

  test("loadReadyConsultMentions returns empty without api", async () => {
    expect(await loadReadyConsultMentions(undefined)).toEqual([])
  })

  test("Pi is shown only when enabled and its executable is runnable", async () => {
    const api = mockCliAgents({
      list: [descriptor("pi", "Pi")],
      get: { pi: { enabled: true } },
      info: { pi: { sourceUrl: "x", installed: true } },
    })
    expect(await loadReadyConsultMentions(api)).toEqual([{ id: "pi", name: "pi", display: "Pi" }])
    api.get = async () => ({ enabled: false })
    expect(await loadReadyConsultMentions(api)).toEqual([])
    expect(filterAgentsForConsultMentions([{ name: "pi" }, { name: "build" }])).toEqual([{ name: "build" }])
  })

  test("loadReadyConsultMentions skips probe failures", async () => {
    const api = mockCliAgents({
      list: [descriptor("codex"), descriptor("claude")],
      info: {
        claude: { sourceUrl: "x", installed: true },
      },
      failInfo: ["codex"],
    })
    const ready = await loadReadyConsultMentions(api)
    expect(ready.map((r) => r.id)).toEqual(["claude"])
  })

  test("loadReadyConsultMentions expands multi-account advisors when multiple profiles exist", async () => {
    const config = {
      agent_backends: {
        antigravity: { type: "acp" as const, command: ["agy", "acp"] },
        codex: { type: "acp" as const, command: ["codex-acp"] },
      },
      external_agents: {
        antigravity: { enabled: true },
        codex: { enabled: true },
      },
    }
    const ready = await loadReadyConsultMentions(undefined, undefined, config, async (advisor) => {
      if (advisor === "antigravity") {
        return {
          defaultProfileID: "default",
          profiles: [
            { id: "default", displayName: "airoswell666" },
            { id: "fbisvlop02", displayName: "fbisvlop02" },
          ],
        }
      }
      if (advisor === "codex") {
        return {
          defaultProfileID: "default",
          profiles: [{ id: "default", displayName: "Default" }],
        }
      }
      return undefined
    })
    expect(ready).toEqual([
      { id: "codex", name: "codex", display: "Codex (ACP)" },
      { id: "antigravity", name: "antigravity", display: "Antigravity (ACP)" },
      {
        id: "antigravity",
        name: "antigravity:default",
        display: "Antigravity · airoswell666",
        profile: "default",
        profileLabel: "airoswell666",
      },
      {
        id: "antigravity",
        name: "antigravity:fbisvlop02",
        display: "Antigravity · fbisvlop02",
        profile: "fbisvlop02",
        profileLabel: "fbisvlop02",
      },
    ])
  })
})
