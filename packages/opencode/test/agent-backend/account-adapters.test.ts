import { describe, expect, test } from "bun:test"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import {
  ACCOUNT_ADAPTERS,
  accountCapabilities,
  accountTerminalCommand,
  invalidateProfileKeychainCache,
  prepareAccountDir,
} from "@/agent-backend/account-adapters"
import { createAgentProfile, deleteAgentProfile, listAgentProfilesPublic } from "@/agent-backend/agent-profiles"
import { tmpdir } from "../fixture/fixture"

function fakeJwt(payload: Record<string, unknown>) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.synthetic-signature`
}

const emptyCheck = (dir: string, overrides?: Partial<Parameters<typeof ACCOUNT_ADAPTERS.codex.hasCredentials>[0]>) => ({
  dir,
  isolated: true,
  apiKey: "",
  oauthToken: "",
  env: {} as NodeJS.ProcessEnv,
  ...overrides,
})

describe("account-adapters", () => {
  describe("hasCredentials", () => {
    test("codex detects auth.json tokens and API keys, and honors OPENAI_API_KEY only when non-isolated", async () => {
      await using tmp = await tmpdir()

      // Empty dir: isolated ignores host OPENAI_API_KEY, non-isolated honors it.
      expect(
        await ACCOUNT_ADAPTERS.codex.hasCredentials(
          emptyCheck(tmp.path, { isolated: true, env: { OPENAI_API_KEY: "sk-host-test" } }),
        ),
      ).toBe(false)
      expect(
        await ACCOUNT_ADAPTERS.codex.hasCredentials(
          emptyCheck(tmp.path, { isolated: false, env: { OPENAI_API_KEY: "sk-host-test" } }),
        ),
      ).toBe(true)

      // Whitespace-only token fields are treated as absent.
      await fs.writeFile(
        path.join(tmp.path, "auth.json"),
        JSON.stringify({ tokens: { access_token: "   ", refresh_token: "" } }),
      )
      expect(await ACCOUNT_ADAPTERS.codex.hasCredentials(emptyCheck(tmp.path, { isolated: true }))).toBe(false)

      // auth.json with tokens.access_token / refresh_token / id_token.
      await fs.writeFile(
        path.join(tmp.path, "auth.json"),
        JSON.stringify({ tokens: { access_token: "synthetic-access", refresh_token: "synthetic-refresh" } }),
      )
      expect(await ACCOUNT_ADAPTERS.codex.hasCredentials(emptyCheck(tmp.path, { isolated: true }))).toBe(true)

      // auth.json with OPENAI_API_KEY.
      await fs.writeFile(path.join(tmp.path, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-file-test" }))
      expect(await ACCOUNT_ADAPTERS.codex.hasCredentials(emptyCheck(tmp.path, { isolated: true }))).toBe(true)
    })

    test("claude detects .credentials.json, oauthToken, and non-isolated host env keys", async () => {
      invalidateProfileKeychainCache()
      await using tmp = await tmpdir()

      // Empty temp dir has no macOS keychain entry for its hashed service name.
      expect(await ACCOUNT_ADAPTERS.claude.hasCredentials(emptyCheck(tmp.path, { isolated: false, env: {} }))).toBe(
        false,
      )
      expect(
        await ACCOUNT_ADAPTERS.claude.hasCredentials(
          emptyCheck(tmp.path, {
            isolated: true,
            env: { ANTHROPIC_API_KEY: "sk-ant-host", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-host" },
          }),
        ),
      ).toBe(false)
      expect(
        await ACCOUNT_ADAPTERS.claude.hasCredentials(
          emptyCheck(tmp.path, { isolated: false, env: { ANTHROPIC_API_KEY: "sk-ant-host" } }),
        ),
      ).toBe(true)
      expect(
        await ACCOUNT_ADAPTERS.claude.hasCredentials(
          emptyCheck(tmp.path, { isolated: false, env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-host" } }),
        ),
      ).toBe(true)

      // Setup token passed via profile secret works even when isolated.
      expect(
        await ACCOUNT_ADAPTERS.claude.hasCredentials(
          emptyCheck(tmp.path, { isolated: true, oauthToken: "sk-ant-oat01-synthetic" }),
        ),
      ).toBe(true)

      // Empty accessToken is false; populated claudeAiOauth.accessToken is true.
      await fs.writeFile(
        path.join(tmp.path, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "  " } }),
      )
      expect(await ACCOUNT_ADAPTERS.claude.hasCredentials(emptyCheck(tmp.path, { isolated: true }))).toBe(false)

      await fs.writeFile(
        path.join(tmp.path, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-claude-token" } }),
      )
      expect(await ACCOUNT_ADAPTERS.claude.hasCredentials(emptyCheck(tmp.path, { isolated: true }))).toBe(true)
    })

    test("grok detects auth.json entries and honors XAI_API_KEY only when non-isolated", async () => {
      await using tmp = await tmpdir()

      expect(await ACCOUNT_ADAPTERS.grok.hasCredentials(emptyCheck(tmp.path, { isolated: false, env: {} }))).toBe(false)
      expect(
        await ACCOUNT_ADAPTERS.grok.hasCredentials(
          emptyCheck(tmp.path, { isolated: true, env: { XAI_API_KEY: "xai-host-key" } }),
        ),
      ).toBe(false)
      expect(
        await ACCOUNT_ADAPTERS.grok.hasCredentials(
          emptyCheck(tmp.path, { isolated: false, env: { XAI_API_KEY: "xai-host-key" } }),
        ),
      ).toBe(true)

      // Entry without key or refresh_token is false.
      await fs.writeFile(
        path.join(tmp.path, "auth.json"),
        JSON.stringify({ "https://auth.x.ai::client-1": { email: "user@example.com" } }),
      )
      expect(await ACCOUNT_ADAPTERS.grok.hasCredentials(emptyCheck(tmp.path, { isolated: true }))).toBe(false)

      // Entry with key or refresh_token is true.
      await fs.writeFile(
        path.join(tmp.path, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::client-1": { key: "synthetic-key", refresh_token: "synthetic-refresh" },
        }),
      )
      expect(await ACCOUNT_ADAPTERS.grok.hasCredentials(emptyCheck(tmp.path, { isolated: true }))).toBe(true)
    })

    test("qoder requires a non-empty .auth/user file", async () => {
      await using tmp = await tmpdir()

      expect(await ACCOUNT_ADAPTERS.qoder.hasCredentials(emptyCheck(tmp.path))).toBe(false)

      await fs.mkdir(path.join(tmp.path, ".auth"), { recursive: true })
      await fs.writeFile(path.join(tmp.path, ".auth", "user"), "")
      expect(await ACCOUNT_ADAPTERS.qoder.hasCredentials(emptyCheck(tmp.path))).toBe(false)

      await fs.writeFile(path.join(tmp.path, ".auth", "user"), "opaque-session-bytes")
      expect(await ACCOUNT_ADAPTERS.qoder.hasCredentials(emptyCheck(tmp.path))).toBe(true)
    })

    test("cline detects a provider entry with a settings object in data/settings/providers.json", async () => {
      await using tmp = await tmpdir()

      expect(await ACCOUNT_ADAPTERS.cline.hasCredentials(emptyCheck(tmp.path))).toBe(false)

      const file = path.join(tmp.path, "data", "settings", "providers.json")
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, JSON.stringify({ providers: { openai: {} } }))
      expect(await ACCOUNT_ADAPTERS.cline.hasCredentials(emptyCheck(tmp.path))).toBe(false)

      await fs.writeFile(file, JSON.stringify({ providers: { openai: { settings: { apiKey: "sk-synthetic" } } } }))
      expect(await ACCOUNT_ADAPTERS.cline.hasCredentials(emptyCheck(tmp.path))).toBe(true)
    })

    test("pi detects non-empty provider keys in auth.json", async () => {
      await using tmp = await tmpdir()

      expect(await ACCOUNT_ADAPTERS.pi.hasCredentials(emptyCheck(tmp.path))).toBe(false)

      await fs.writeFile(path.join(tmp.path, "auth.json"), JSON.stringify({}))
      expect(await ACCOUNT_ADAPTERS.pi.hasCredentials(emptyCheck(tmp.path))).toBe(false)

      await fs.writeFile(
        path.join(tmp.path, "auth.json"),
        JSON.stringify({ anthropic: { type: "api_key", key: "sk-synthetic" } }),
      )
      expect(await ACCOUNT_ADAPTERS.pi.hasCredentials(emptyCheck(tmp.path))).toBe(true)
    })

    for (const [advisor, envKey] of [
      ["dsh", "DEEPSEEK_API_KEY"],
      ["vibe", "MISTRAL_API_KEY"],
      ["codebuddy", "CODEBUDDY_API_KEY"],
    ] as const) {
      test(`${advisor} checks apiKey and honors ${envKey} only when non-isolated`, async () => {
        await using tmp = await tmpdir()
        const adapter = ACCOUNT_ADAPTERS[advisor]

        expect(await adapter.hasCredentials(emptyCheck(tmp.path, { isolated: true, apiKey: "sk-own" }))).toBe(true)
        expect(await adapter.hasCredentials(emptyCheck(tmp.path, { isolated: false, env: {} }))).toBe(false)
        expect(
          await adapter.hasCredentials(emptyCheck(tmp.path, { isolated: true, env: { [envKey]: "sk-host" } })),
        ).toBe(false)
        expect(
          await adapter.hasCredentials(emptyCheck(tmp.path, { isolated: false, env: { [envKey]: "sk-host" } })),
        ).toBe(true)
      })
    }

    test("an api-key profile counts as ready once its key is stored", async () => {
      for (const advisor of ["codex", "claude", "grok"] as const) {
        const created = await createAgentProfile(advisor, { displayName: "Key", authMethod: "api-key", apiKey: "k-1" })
        try {
          const listed = await listAgentProfilesPublic(advisor)
          expect(listed.profiles.find((p) => p.id === created.id)?.hasToken).toBe(true)
        } finally {
          await deleteAgentProfile(advisor, created.id)
        }
      }
    })
  })

  describe("accountEmail masking", () => {
    test("codex masks the email decoded from tokens.id_token JWT", async () => {
      await using tmp = await tmpdir()
      const raw = "alice.developer@example.com"

      expect(await ACCOUNT_ADAPTERS.codex.accountEmail?.({ dir: tmp.path, isolated: true })).toBeUndefined()

      await fs.writeFile(
        path.join(tmp.path, "auth.json"),
        JSON.stringify({ tokens: { id_token: fakeJwt({ email: raw }) } }),
      )
      const masked = await ACCOUNT_ADAPTERS.codex.accountEmail?.({ dir: tmp.path, isolated: true })
      expect(masked).toBe("al***er@example.com")
      expect(masked).not.toBe(raw)
      expect(masked).toContain("***")
    })

    test("claude masks oauthAccount.emailAddress from .claude.json", async () => {
      await using tmp = await tmpdir()
      const raw = "bob.engineer@example.org"

      expect(await ACCOUNT_ADAPTERS.claude.accountEmail?.({ dir: tmp.path, isolated: true })).toBeUndefined()

      await fs.writeFile(
        path.join(tmp.path, ".claude.json"),
        JSON.stringify({ oauthAccount: { emailAddress: raw } }),
      )
      const masked = await ACCOUNT_ADAPTERS.claude.accountEmail?.({ dir: tmp.path, isolated: true })
      expect(masked).toBe("bo***er@example.org")
      expect(masked).not.toBe(raw)
      expect(masked).toContain("***")
    })

    test("grok masks the email stored under its auth.json provider entry", async () => {
      await using tmp = await tmpdir()
      const raw = "carol.smith@example.net"

      expect(await ACCOUNT_ADAPTERS.grok.accountEmail?.({ dir: tmp.path, isolated: true })).toBeUndefined()

      await fs.writeFile(
        path.join(tmp.path, "auth.json"),
        JSON.stringify({ "https://auth.x.ai::client-42": { key: "k", email: raw } }),
      )
      const masked = await ACCOUNT_ADAPTERS.grok.accountEmail?.({ dir: tmp.path, isolated: true })
      expect(masked).toBe("ca***th@example.net")
      expect(masked).not.toBe(raw)
      expect(masked).toContain("***")
    })
  })

  describe("prepareAccountDir", () => {
    test("codex writes cli_auth_credentials_store = \"file\" once and stays idempotent", async () => {
      await using tmp = await tmpdir()
      const profileDir = path.join(tmp.path, "codex-profile")

      prepareAccountDir("codex", profileDir)
      prepareAccountDir("codex", profileDir)

      const content = await fs.readFile(path.join(profileDir, "config.toml"), "utf8")
      expect(content).toContain('cli_auth_credentials_store = "file"')
      expect(content.match(/cli_auth_credentials_store/g)?.length).toBe(1)

      // Preserves existing top-level config without duplicating the store setting.
      const existingDir = path.join(tmp.path, "codex-existing")
      await fs.mkdir(existingDir, { recursive: true })
      await fs.writeFile(path.join(existingDir, "config.toml"), 'model = "gpt-5"\n')
      prepareAccountDir("codex", existingDir)
      prepareAccountDir("codex", existingDir)

      const updated = await fs.readFile(path.join(existingDir, "config.toml"), "utf8")
      expect(updated).toContain('model = "gpt-5"')
      expect(updated.match(/cli_auth_credentials_store/g)?.length).toBe(1)
    })

    test("codex places the store setting in the TOML root table and replaces a non-file value", async () => {
      await using tmp = await tmpdir()
      await fs.writeFile(path.join(tmp.path, "config.toml"), '[mcp_servers.demo]\ncommand = "node"\n')
      prepareAccountDir("codex", tmp.path)
      const parsed = Bun.TOML.parse(await fs.readFile(path.join(tmp.path, "config.toml"), "utf8")) as Record<string, any>
      expect(parsed.cli_auth_credentials_store).toBe("file")
      expect(parsed.mcp_servers.demo).toEqual({ command: "node" })

      await fs.writeFile(path.join(tmp.path, "config.toml"), 'cli_auth_credentials_store = "keyring"\n[x]\ncli_auth_credentials_store = "keep"\n')
      prepareAccountDir("codex", tmp.path)
      const replaced = Bun.TOML.parse(await fs.readFile(path.join(tmp.path, "config.toml"), "utf8")) as Record<string, any>
      expect(replaced.cli_auth_credentials_store).toBe("file")
      expect(replaced.x.cli_auth_credentials_store).toBe("keep")
    })
  })

  describe("accountTerminalCommand", () => {
    test("quotes directories containing spaces and a single quote", () => {
      const trickyDir = "/tmp/my agent's dir"
      expect(accountTerminalCommand("cline", trickyDir)).toBe("CLINE_DIR='/tmp/my agent'\\''s dir' cline auth")
      expect(accountTerminalCommand("pi", trickyDir)).toBe(
        "PI_CODING_AGENT_DIR='/tmp/my agent'\\''s dir' pi auth login <provider>",
      )

      // Safe paths remain unquoted, and non-terminal adapters return undefined.
      expect(accountTerminalCommand("cline", "/tmp/clean-dir")).toBe("CLINE_DIR=/tmp/clean-dir cline auth")
      expect(accountTerminalCommand("codex", trickyDir)).toBeUndefined()
      expect(accountTerminalCommand("dsh", trickyDir)).toBeUndefined()
    })

    test("does not expand replacement patterns in directories containing dollar signs", () => {
      expect(accountTerminalCommand("cline", "/tmp/a$&b$$c")).toBe("CLINE_DIR='/tmp/a$&b$$c' cline auth")
    })
  })

  describe("accountCapabilities", () => {
    test("describes env-isolation adapters accurately", () => {
      expect(accountCapabilities("dsh")).toEqual({
        label: "DeepSeek Harness",
        methods: ["api-key"],
        homeEnv: "DSH_HOME",
        hostFolder: "~/.dsh",
        isolation: "env",
        apiKeyLabel: "DeepSeek API key",
        baseUrl: false,
      })

      expect(accountCapabilities("vibe")).toEqual({
        label: "Mistral Vibe",
        methods: ["api-key"],
        homeEnv: "VIBE_HOME",
        hostFolder: "~/.vibe",
        isolation: "env",
        apiKeyLabel: "Mistral API key",
        baseUrl: false,
      })

      expect(accountCapabilities("codebuddy")).toEqual({
        label: "CodeBuddy Code",
        methods: ["api-key"],
        homeEnv: "CODEBUDDY_CONFIG_DIR",
        hostFolder: "~/.codebuddy",
        isolation: "env",
        apiKeyLabel: "CodeBuddy API key",
        baseUrl: false,
      })
    })
  })
})
