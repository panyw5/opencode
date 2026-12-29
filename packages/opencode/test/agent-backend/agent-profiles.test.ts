import { describe, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { homedir } from "node:os"
import {
  PROFILE_AUTH_BROWSER_MARKER,
  agentProfileConfigIssue,
  agentProfileDir,
  applyAccountToAcpConfig,
  applyManagedProfileToAcpConfig,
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
  withAccount,
} from "@/agent-backend/agent-profiles"
import {
  extractAuthUrl,
  extractDeviceUserCode,
  getAgentProfilesStatus,
  logoutAgentProfile,
} from "@/agent-backend/agent-profile-auth"
import { applyAntigravityProfileToAcpConfig } from "@/agent-backend/antigravity-profile"
import { tmpdir } from "../fixture/fixture"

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

  test("every directory adapter launches an isolated ACP account in its own configuration directory", async () => {
    for (const [advisor, variable] of [
      ["qoder", "QODER_CONFIG_DIR"],
      ["cline", "CLINE_DIR"],
      ["grok", "GROK_HOME"],
      ["pi", "PI_CODING_AGENT_DIR"],
    ] as const) {
      const created = await createAgentProfile(advisor, { displayName: `Work ${Date.now()}` })
      try {
        const resolved = await applyAccountToAcpConfig(
          { command: ["some-acp-bin"], env: { [variable]: "/host/dir" } },
          { advisor, profileID: created.id },
        )
        expect(resolved.profileID).toBe(created.id)
        expect(resolved.env[variable]).toBe(agentProfileDir(advisor, created.id))
        expect((await fs.stat(agentProfileDir(advisor, created.id))).isDirectory()).toBe(true)

        // The default account keeps the host directory configured for the adapter.
        const host = await applyAccountToAcpConfig(
          { command: ["some-acp-bin"], env: { [variable]: "/host/dir" } },
          { advisor },
        )
        expect(host.env[variable]).toBe("/host/dir")
      } finally {
        await deleteAgentProfile(advisor, created.id)
      }
    }
  })

  test("DSH accounts keep the host DSH_HOME and only swap the API key", async () => {
    const created = await createAgentProfile("dsh", { displayName: "Team", authMethod: "api-key", apiKey: "sk-team" })
    try {
      const runtime = withAccount("dsh", { home: "/host/.dsh", env: { DSH_HOME: "/host/.dsh" } }, created.id)
      expect(runtime.home).toBe("/host/.dsh")
      expect(runtime.env.DEEPSEEK_API_KEY).toBe("sk-team")
      expect(runtime.isolated).toBe(true)
      const base = withAccount("dsh", { home: "/host/.dsh", env: {} }, undefined)
      expect("DEEPSEEK_API_KEY" in base.env).toBe(false)
    } finally {
      await deleteAgentProfile("dsh", created.id)
    }
  })

  test("Grok isolated accounts drop the host xAI key and inject their own", async () => {
    const created = await createAgentProfile("grok", { displayName: "Key", authMethod: "api-key", apiKey: "xai-own" })
    try {
      const env = await buildAgentProfileEnv({
        advisor: "grok",
        profile: await resolveAgentProfileConfig("grok", created.id),
        configDir: agentProfileDir("grok", created.id),
        baseEnv: { PATH: "/usr/bin", XAI_API_KEY: "xai-host", GROK_HOME: "/host/.grok" },
      })
      expect(env.XAI_API_KEY).toBe("xai-own")
      expect(env.GROK_HOME).toBe(agentProfileDir("grok", created.id))
      expect(env.PATH).toBe("/usr/bin")
    } finally {
      await deleteAgentProfile("grok", created.id)
    }
  })

  test("logout never deletes credential files from a host directory OpenCode does not own", async () => {
    await using tmp = await tmpdir()
    const host = path.join(tmp.path, "qoder-host")
    await fs.mkdir(path.join(host, ".auth"), { recursive: true })
    await fs.writeFile(path.join(host, ".auth", "user"), "host-login")
    const info = { external_agents: { qoder: { configHome: host, binaryPath: "/bin/true" } } }
    await logoutAgentProfile({ advisor: "qoder", cwd: tmp.path, info })
    expect(await fs.readFile(path.join(host, ".auth", "user"), "utf8")).toBe("host-login")

    const created = await createAgentProfile("qoder", { displayName: "Isolated" })
    try {
      const own = agentProfileDir("qoder", created.id)
      await fs.mkdir(path.join(own, ".auth"), { recursive: true })
      await fs.writeFile(path.join(own, ".auth", "user"), "own-login")
      const status = await getAgentProfilesStatus("qoder", info)
      expect(status.capabilities.label).toBe("Qoder")
      expect(status.profiles.find((p) => p.id === created.id)?.hasToken).toBe(true)
      await logoutAgentProfile({ advisor: "qoder", profileID: created.id, cwd: tmp.path, info })
      await expect(fs.stat(path.join(own, ".auth", "user"))).rejects.toThrow()
    } finally {
      await deleteAgentProfile("qoder", created.id)
    }
  })

  test("terminal-login profiles expose the exact sign-in command for their directory", async () => {
    const created = await createAgentProfile("cline", { displayName: "Terminal" })
    try {
      const status = await getAgentProfilesStatus("cline")
      const profile = status.profiles.find((p) => p.id === created.id)
      expect(profile?.authMethod).toBe("terminal")
      expect(profile?.terminalCommand).toContain(`CLINE_DIR=`)
      expect(profile?.terminalCommand).toContain(agentProfileDir("cline", created.id))
      expect(profile?.terminalCommand).toContain("cline auth")
    } finally {
      await deleteAgentProfile("cline", created.id)
    }
  })

  test("extracts sign-in URLs for the new adapters' hosts only", () => {
    expect(extractAuthUrl("  https://accounts.x.ai/oauth2/device?user_code=AB", ["x.ai"])).toBe(
      "https://accounts.x.ai/oauth2/device?user_code=AB",
    )
    expect(extractAuthUrl("  https://qoder.com/device/selectAccounts?challenge=1", ["qoder.com"])).toBe(
      "https://qoder.com/device/selectAccounts?challenge=1",
    )
    expect(extractAuthUrl("Docs at https://example.com/help", ["qoder.com"])).toBeUndefined()
  })

  test("an isolated key-only account without a key refuses to launch instead of using the host sign-in", async () => {
    const created = await createAgentProfile("vibe", { displayName: "Empty" })
    try {
      expect(() => withAccount("vibe", { home: "/host/.vibe", env: {} }, created.id)).toThrow(/Mistral API key/)
      await expect(
        applyAccountToAcpConfig({ command: ["vibe-acp"] }, { advisor: "vibe", profileID: created.id }),
      ).rejects.toThrow(/Mistral API key/)
      await updateAgentProfile("vibe", { profileID: created.id, apiKey: "m-1" })
      const ready = withAccount("vibe", { home: "/host/.vibe", env: {} }, created.id)
      expect(ready.env.MISTRAL_API_KEY).toBe("m-1")
      expect(ready.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
      expect("ELECTRON_RUN_AS_NODE" in ready.env).toBe(true)
    } finally {
      await deleteAgentProfile("vibe", created.id)
    }
  })

  test("a persisted profile ID binds by exact ID, while user input may use the display name", async () => {
    const created = await createAgentProfile("grok", { displayName: "Work Team" })
    try {
      // A launch bound to a removed ID must not attach to an account that merely shares its name.
      await expect(
        applyAccountToAcpConfig({ command: ["grok"] }, { advisor: "grok", profileID: "work team" }),
      ).rejects.toThrow(/Unknown Grok profile/)
      expect(() =>
        resolveAgentProfileRuntimeSync({ advisor: "grok", profileID: "Work Team", strict: "id" }),
      ).toThrow(/Unknown Grok profile/)
      expect(withAccount("grok", { home: "/host/.grok", env: {} }, "work team").profile.id).toBe(created.id)
    } finally {
      await deleteAgentProfile("grok", created.id)
    }
  })

  test("an explicitly requested missing profile fails on every launch path instead of using the default", async () => {
    const missing = `deleted-${Date.now()}`
    await expect(
      applyManagedProfileToAcpConfig({ command: ["node", "codex-acp"] }, { advisor: "codex", profileID: missing }),
    ).rejects.toThrow(/Unknown Codex profile/)
    expect(() =>
      resolveAgentProfileRuntimeSync({ advisor: "claude", profileID: missing, fallbackHome: "/host/.claude", strict: true }),
    ).toThrow(/Unknown Claude profile/)
    await expect(
      applyAntigravityProfileToAcpConfig({ command: ["agy", "acp"] }, { profileID: missing }),
    ).rejects.toThrow(missing)

    // Without an explicit profile, every path still resolves the default account.
    const resolved = await applyManagedProfileToAcpConfig({ command: ["node", "codex-acp"] }, { advisor: "codex" })
    expect(resolved.profileID).toBe((await readAgentProfilesStore("codex")).defaultProfileID)
  })
})
