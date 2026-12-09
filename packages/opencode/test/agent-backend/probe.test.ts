import { expect, test } from "bun:test"
import { probeAdapter, probeAgentSessionPreview, probeChannelOptions } from "../../src/agent-backend/probe"

const command = [process.execPath, `${import.meta.dir}/../fixture/acp-agent.mjs`] as [string, ...string[]]

function probeModels(timing: string) {
  return probeChannelOptions({
    advisor: "kiro",
    config: { type: "acp", command, env: { ACP_FIXTURE_CONFIG_OPTIONS: timing } },
    cwd: import.meta.dir,
    signal: AbortSignal.timeout(5000),
  })
}

test.each(["1", "early", "late"])("ACP model probe reads options advertised with timing %s", async (timing) => {
  expect(await probeModels(timing)).toMatchObject({
    model: "fixture/default",
    models: [
      { id: "fixture/default", name: "Default" },
      { id: "fixture/other", name: "Other" },
    ],
  })
})

test("ACP model probe returns an empty list if no model options arrive", async () => {
  expect(await probeModels("never")).toMatchObject({ models: [] })
})

test("ACP probe handles Droid-style authentication before any methods are advertised", async () => {
  expect(
    await probeAdapter({
      advisor: "droid",
      config: { type: "acp", command, env: { ACP_FIXTURE_AUTH: "initialize" } },
      cwd: import.meta.dir,
      signal: AbortSignal.timeout(10000),
    }),
  ).toMatchObject({ status: "authentication_required", authMethods: [] })
})

test("ACP probe distinguishes authentication and only authenticates on an explicit method selection", async () => {
  const input = {
    advisor: "claude",
    config: { type: "acp" as const, command, env: { ACP_FIXTURE_AUTH: "1" } },
    cwd: import.meta.dir,
    signal: AbortSignal.timeout(10000),
  }
  expect(await probeAdapter(input)).toMatchObject({
    status: "authentication_required",
    authMethods: [{ id: "fixture-login" }],
  })
  expect(await probeAdapter({ ...input, authMethod: "not-advertised" })).toMatchObject({ status: "error" })
  expect(await probeAdapter({ ...input, authMethod: "fixture-login", message: true })).toMatchObject({
    status: "ready",
    response: "ACP_REPLY_1: complete",
  })
  const terminal = {
    ...input,
    config: { ...input.config, env: { ACP_FIXTURE_AUTH: "1", ACP_FIXTURE_AUTH_KIND: "terminal" } },
  }
  expect(await probeAdapter(terminal)).toMatchObject({
    status: "authentication_required",
    authMethods: [{ type: "terminal" }],
  })
  expect(await probeAdapter({ ...terminal, authMethod: "fixture-login" })).toMatchObject({ status: "error" })
  const environment = {
    ...input,
    config: { ...input.config, env: { ACP_FIXTURE_AUTH: "1", ACP_FIXTURE_AUTH_KIND: "env_var" } },
  }
  expect(await probeAdapter(environment)).toMatchObject({
    authMethods: [{ type: "env_var", environment: ["FIXTURE_SECRET"] }],
  })
})

test("ACP session preview reports busy sessions as unavailable instead of failing", async () => {
  const result = await probeAgentSessionPreview({
    advisor: "devin",
    config: {
      type: "acp",
      command,
      env: { ACP_FIXTURE_LOAD_SESSION: "1", ACP_FIXTURE_BUSY: "1" },
    },
    cwd: import.meta.dir,
    sessionID: "fixture-session-1",
    signal: AbortSignal.timeout(10000),
  })
  expect(result.supported).toBe(true)
  expect(result.messages).toEqual([])
  expect(result.unavailable).toContain("already open in another process")
})
