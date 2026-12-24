import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { getVibeInfo, parseVibeConfig, testVibeConfig } from "./vibe-status"

test("probes the configured Mistral Vibe executable", async () => {
  const config = { enabled: true, binaryPath: process.execPath }
  const info = await getVibeInfo(config)
  expect(info.binaryPath).toBe(process.execPath)
  expect(info.configHome).toBe(join(homedir(), ".vibe"))
  expect(info.configPath).toBe(join(homedir(), ".vibe", "config.toml"))
  expect(info.installed).toBe(true)
  expect(info.version).toBeTruthy()
  const result = await testVibeConfig(config)
  expect(result.ok).toBe(true)
})

test("parses active_model and default_approval_policy from config.toml", () => {
  const details = parseVibeConfig(`
active_model = "devstral-2"
default_approval_policy = "smart-approve"
`)
  expect(details).toEqual([
    { label: "Model", value: "devstral-2" },
    { label: "Approval", value: "smart-approve" },
  ])
})

test("reports an invalid Mistral Vibe executable as unavailable", async () => {
  const config = { enabled: true, binaryPath: join(process.execPath, "vibe") }
  expect((await getVibeInfo(config)).installed).toBe(false)
  expect((await testVibeConfig(config)).ok).toBe(false)
})
