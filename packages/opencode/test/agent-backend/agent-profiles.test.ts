import { describe, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { homedir } from "node:os"
import {
  PROFILE_AUTH_BROWSER_MARKER,
  agentProfileConfigIssue,
  agentProfileDir,
  buildAgentProfileEnv,
  claudeKeychainServiceName,
  createAgentProfile,
  deleteAgentProfile,
  detectManagedAcpAdvisor,
  prepareIsolatedProfileDir,
  readAgentProfilesStore,
  resolveAgentProfileConfig,
  resolveAgentProfileRuntimeSync,
  updateAgentProfile,
} from "@/agent-backend/agent-profiles"
import { extractAuthUrl, extractDeviceUserCode } from "@/agent-backend/agent-profile-auth"

describe("generic external agent multi-account profiles (Codex & Claude)", () => {
  test("maps distinct profile IDs to isolated directories and computes Claude keychain service names", () => {
    const a = agentProfileDir("codex", "default")
    const b = agentProfileDir("codex", "work")
    const c = agentProfileDir("claude", "work")
    expect(a).not.toBe(b)
    expect(b).not.toBe(c)

    expect(claudeKeychainServiceName(path.join(homedir(), ".claude"))).toBe("Claude Code-credentials")
    const customService = claudeKeychainServiceName(c)
    expect(customService).toMatch(/^Claude Code-credentials-[a-f0-9]{8}$/)
  })

  test("prepares isolated Codex profile with cli_auth_credentials_store = file", async () => {
    const profileID = `test-codex-${Date.now()}`
    const dir = await prepareIsolatedProfileDir("codex", profileID)
    try {
      const toml = await fs.readFile(path.join(dir, "config.toml"), "utf8")
      expect(toml).toContain('cli_auth_credentials_store = "file"')

      // Re-running should not duplicate the key.
      await prepareIsolatedProfileDir("codex", profileID)
      const toml2 = await fs.readFile(path.join(dir, "config.toml"), "utf8")
      expect(toml2.match(/cli_auth_credentials_store/g)?.length).toBe(1)
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  test("sanitizes host env vars and injects profile credentials in isolated mode", async () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "host-openai-key",
      CODEX_HOME: "/host/.codex",
      ANTHROPIC_API_KEY: "host-anthropic-key",
      CLAUDE_CODE_OAUTH_TOKEN: "host-oauth-token",
      CLAUDE_CONFIG_DIR: "/host/.claude",
    }

    const codexEnv = await buildAgentProfileEnv({
      advisor: "codex",
      profile: {
        id: "work",
        displayName: "Work",
        authMethod: "oauth",
        isolated: true,
        baseUrl: "",
        apiKey: "",
        oauthToken: "",
        createdAt: 0,
      },
      configDir: "/tmp/codex-work",
      baseEnv,
    })
    expect(codexEnv.CODEX_HOME).toBe("/tmp/codex-work")
    expect(codexEnv.OPENAI_API_KEY).toBeUndefined()
    expect(codexEnv.PATH).toBe("/usr/bin")

    const claudeEnv = await buildAgentProfileEnv({
      advisor: "claude",
      profile: {
        id: "team",
        displayName: "Team",
        authMethod: "setup-token",
        isolated: true,
        baseUrl: "",
        apiKey: "",
        oauthToken: "sk-ant-oat01-secret",
        createdAt: 0,
      },
      configDir: "/tmp/claude-team",
      baseEnv,
    })
    expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe("/tmp/claude-team")
    expect(claudeEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-secret")
    expect(claudeEnv.ANTHROPIC_API_KEY).toBeUndefined()
  })

  test("validates required fields per auth method", () => {
    expect(agentProfileConfigIssue("codex", { authMethod: "oauth", apiKey: "", oauthToken: "" })).toBeNull()
    expect(agentProfileConfigIssue("codex", { authMethod: "device-auth", apiKey: "", oauthToken: "" })).toBeNull()
    expect(agentProfileConfigIssue("codex", { authMethod: "api-key", apiKey: "", oauthToken: "" })).toContain("OpenAI")
    expect(agentProfileConfigIssue("codex", { authMethod: "api-key", apiKey: "sk-123", oauthToken: "" })).toBeNull()

    expect(agentProfileConfigIssue("claude", { authMethod: "setup-token", apiKey: "", oauthToken: "" })).toContain(
      "setup-token",
    )
    expect(
      agentProfileConfigIssue("claude", { authMethod: "setup-token", apiKey: "", oauthToken: "sk-ant-oat01-abc" }),
    ).toBeNull()
    expect(agentProfileConfigIssue("claude", { authMethod: "api-key", apiKey: "", oauthToken: "" })).toContain(
      "Anthropic",
    )
  })

  test("detects managed ACP advisors from command or explicit advisor", () => {
    expect(detectManagedAcpAdvisor({ command: ["node", "/path/codex-acp/dist/index.js"] })).toBe("codex")
    expect(detectManagedAcpAdvisor({ command: ["node", "/path/claude-agent-acp/dist/index.js"] })).toBe("claude")
    expect(detectManagedAcpAdvisor({ command: ["agy", "acp"] })).toBeUndefined()
    expect(detectManagedAcpAdvisor({ command: ["custom-bin"] }, "codex")).toBe("codex")
  })

  test("extracts browser OAuth URLs and device auth codes from CLI output", () => {
    expect(extractAuthUrl(`${PROFILE_AUTH_BROWSER_MARKER}"https://auth.openai.com/oauth/authorize?state=1"`)).toBe(
      "https://auth.openai.com/oauth/authorize?state=1",
    )
    expect(extractAuthUrl("Visit https://auth.openai.com/codex/device to sign in.")).toBe(
      "https://auth.openai.com/codex/device",
    )
    expect(extractAuthUrl("Open https://claude.ai/oauth/authorize?client_id=abc")).toBe(
      "https://claude.ai/oauth/authorize?client_id=abc",
    )
    expect(extractDeviceUserCode("Enter code: ABCD-1234")).toBe("ABCD-1234")
    expect(extractDeviceUserCode("   WXYZ-9876  ")).toBe("WXYZ-9876")
    expect(extractDeviceUserCode("random line")).toBeUndefined()
  })

  test("supports full profile lifecycle and sync runtime tombstones without mutating default", async () => {
    const before = await readAgentProfilesStore("codex")
    const created = await createAgentProfile("codex", {
      displayName: `Temp Test ${Date.now()}`,
      authMethod: "api-key",
      isolated: true,
      apiKey: "sk-test-isolated-key",
    })
    try {
      expect(created.isolated).toBe(true)
      const resolved = await resolveAgentProfileConfig("codex", created.id)
      expect(resolved.apiKey).toBe("sk-test-isolated-key")

      const syncRuntime = resolveAgentProfileRuntimeSync({
        advisor: "codex",
        profileID: created.id,
        fallbackHome: "/host/.codex",
      })
      expect(syncRuntime.isolated).toBe(true)
      expect(syncRuntime.env.CODEX_HOME).toBe(agentProfileDir("codex", created.id))
      expect(syncRuntime.env.OPENAI_API_KEY).toBe("sk-test-isolated-key")
      // Tombstone for unrelated host keys
      expect("CODEX_API_KEY" in syncRuntime.env).toBe(true)
      expect(syncRuntime.env.CODEX_API_KEY).toBeUndefined()

      await updateAgentProfile("codex", { profileID: created.id, displayName: "Renamed Temp" })
      const updated = await resolveAgentProfileConfig("codex", created.id)
      expect(updated.displayName).toBe("Renamed Temp")
    } finally {
      await deleteAgentProfile("codex", created.id)
    }
    const after = await readAgentProfilesStore("codex")
    expect(after.profiles.length).toBe(before.profiles.length)
  })
})
