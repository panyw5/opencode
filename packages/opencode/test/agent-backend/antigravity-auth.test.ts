import { describe, expect, test } from "bun:test"
import {
  ANTIGRAVITY_CODE_REDIRECT_URI,
  antigravityAcpDir,
  antigravityAuthConfigIssue,
  antigravityProfileDir,
  buildAntigravityEnv,
  parseAntigravityAuthorizationUrl,
  parseAntigravityCodeResponse,
  validateLoopbackCallbackUrl,
} from "@/agent-backend/antigravity-profile"

describe("antigravity profile and auth helpers", () => {
  test("validates code and loopback Google OAuth URLs strictly", () => {
    const validCodeUrl =
      "https://accounts.google.com/o/oauth2/auth?response_type=code&state=abc123&redirect_uri=" +
      encodeURIComponent(ANTIGRAVITY_CODE_REDIRECT_URI)
    expect(parseAntigravityAuthorizationUrl(validCodeUrl, "code")).toEqual({
      authorizationUrl: validCodeUrl,
      redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI,
      state: "abc123",
    })

    // Rejects wrong origin or wrong redirect_uri.
    expect(
      parseAntigravityAuthorizationUrl(
        "https://evil.example.com/o/oauth2/auth?response_type=code&state=abc&redirect_uri=" +
          encodeURIComponent(ANTIGRAVITY_CODE_REDIRECT_URI),
        "code",
      ),
    ).toBeUndefined()
    expect(
      parseAntigravityAuthorizationUrl(
        "https://accounts.google.com/o/oauth2/auth?response_type=code&state=abc&redirect_uri=https://evil.example/cb",
        "code",
      ),
    ).toBeUndefined()

    const validLoopback =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=xyz789&redirect_uri=" +
      encodeURIComponent("http://127.0.0.1:43210/")
    expect(parseAntigravityAuthorizationUrl(validLoopback, "loopback")).toEqual({
      authorizationUrl: validLoopback,
      redirectUri: "http://127.0.0.1:43210/",
      state: "xyz789",
    })

    // Rejects privileged loopback port < 1024.
    const lowPort =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=xyz&redirect_uri=" +
      encodeURIComponent("http://127.0.0.1:80/")
    expect(parseAntigravityAuthorizationUrl(lowPort, "loopback")).toBeUndefined()
  })

  test("validates pasted authorization codes and callback URLs", () => {
    const pending = {
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth",
      redirectUri: ANTIGRAVITY_CODE_REDIRECT_URI,
      state: "state-1",
    }
    expect(parseAntigravityCodeResponse(pending, "  4/0AeanS0_sample-code  ")).toBe("4/0AeanS0_sample-code")
    expect(parseAntigravityCodeResponse(pending, "code\nwith-newline")).toBeUndefined()

    const goodCallback = `${ANTIGRAVITY_CODE_REDIRECT_URI}?code=abc&state=state-1`
    expect(parseAntigravityCodeResponse(pending, goodCallback)).toBe(goodCallback)

    const wrongState = `${ANTIGRAVITY_CODE_REDIRECT_URI}?code=abc&state=other`
    expect(parseAntigravityCodeResponse(pending, wrongState)).toBeUndefined()
  })

  test("validates loopback callback URLs for remote business login", () => {
    const pending = {
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      redirectUri: "http://127.0.0.1:54321/",
      state: "st-99",
    }
    const ok = validateLoopbackCallbackUrl(
      pending,
      "http://127.0.0.1:54321/?code=mycode&state=st-99&iss=https%3A%2F%2Faccounts.google.com",
    )
    expect(ok.searchParams.get("code")).toBe("mycode")

    expect(() => validateLoopbackCallbackUrl(pending, "http://127.0.0.1:54321/?code=mycode&state=wrong")).toThrow()
    expect(() => validateLoopbackCallbackUrl(pending, "http://127.0.0.1:54322/?code=mycode&state=st-99")).toThrow()
    expect(() =>
      validateLoopbackCallbackUrl(pending, "http://127.0.0.1:54321/?code=mycode&state=st-99&iss=https://evil.example"),
    ).toThrow()
  })

  test("sanitizes ambient Google env vars and applies method-specific settings", async () => {
    const baseEnv = {
      PATH: "/usr/bin",
      GEMINI_API_KEY: "ambient-secret",
      GOOGLE_API_KEY: "ambient-google-secret",
      GOOGLE_CLOUD_PROJECT: "ambient-project",
      BROWSER: "/usr/bin/open",
    }

    const personalEnv = await buildAntigravityEnv({
      auth: { authMethod: "oauth-personal", isolated: true, apiKey: "", gcpProject: "", gcpLocation: "" },
      profileDir: "/tmp/test-agy-profile",
      baseEnv,
    })
    expect(personalEnv.GEMINI_API_KEY).toBeUndefined()
    expect(personalEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(personalEnv.GOOGLE_CLOUD_PROJECT).toBeUndefined()
    expect(personalEnv.GEMINI_HOME).toBe("/tmp/test-agy-profile")
    expect(personalEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1")
    expect(personalEnv.AGY_ACP_FORCE_FILE_STORAGE).toBe("1")
    expect(personalEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")
    expect(personalEnv.SSH_CONNECTION).toBeTruthy()

    const apiKeyEnv = await buildAntigravityEnv({
      auth: { authMethod: "gemini-api-key", isolated: true, apiKey: "user-key-123", gcpProject: "", gcpLocation: "" },
      profileDir: "/tmp/test-agy-profile",
      baseEnv,
    })
    expect(apiKeyEnv.GEMINI_API_KEY).toBe("user-key-123")
    expect(apiKeyEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(apiKeyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()

    const businessEnv = await buildAntigravityEnv({
      auth: {
        authMethod: "oauth-business",
        isolated: true,
        apiKey: "",
        gcpProject: "corp-proj",
        gcpLocation: "us-central1",
      },
      profileDir: "/tmp/test-agy-profile",
      baseEnv,
      includeBrowserHelper: true,
    })
    expect(businessEnv.BROWSER).toContain("__OPENCODE_ANTIGRAVITY_AUTH_URL__")
  })

  test("reports missing required fields per auth method", () => {
    expect(
      antigravityAuthConfigIssue({
        authMethod: "oauth-personal",
        isolated: true,
        apiKey: "",
        gcpProject: "",
        gcpLocation: "",
      }),
    ).toBeNull()
    expect(
      antigravityAuthConfigIssue({
        authMethod: "oauth-business",
        isolated: true,
        apiKey: "",
        gcpProject: "proj",
        gcpLocation: "",
      }),
    ).toBeTruthy()
    expect(
      antigravityAuthConfigIssue({
        authMethod: "gemini-api-key",
        isolated: true,
        apiKey: "",
        gcpProject: "",
        gcpLocation: "",
      }),
    ).toBeTruthy()
    expect(
      antigravityAuthConfigIssue({
        authMethod: "agent-platform",
        apiKey: "",
        gcpProject: "proj",
        gcpLocation: "us-central1",
      }),
    ).toBeNull()
  })

  test("maps distinct profile IDs to isolated directories (case-safe)", () => {
    const a = antigravityProfileDir("personal")
    const b = antigravityProfileDir("work")
    const c = antigravityProfileDir("Work")
    expect(a).not.toBe(b)
    expect(b).not.toBe(c)
    expect(antigravityAcpDir("personal")).not.toBe(antigravityAcpDir("work"))
  })
})
