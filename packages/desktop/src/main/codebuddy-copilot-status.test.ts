import { expect, test } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { getCodebuddyInfo, parseCodebuddySettings, testCodebuddyConfig } from "./codebuddy-status"
import { getCopilotInfo, parseCopilotSettings, testCopilotConfig } from "./copilot-status"

const home = join(tmpdir(), "opencode-missing-cli-home")

for (const [name, getInfo, run, file] of [
  ["CodeBuddy Code", getCodebuddyInfo, testCodebuddyConfig, "settings.json"],
  ["GitHub Copilot", getCopilotInfo, testCopilotConfig, "settings.json"],
] as const) {
  test(`probes the configured ${name} executable`, async () => {
    const config = { enabled: true, binaryPath: process.execPath, configHome: home }
    const info = await getInfo(config)
    expect(info.binaryPath).toBe(process.execPath)
    expect(info.configHome).toBe(home)
    expect(info.configPath).toBe(join(home, file))
    expect(info.configExists).toBe(false)
    expect(info.installed).toBe(true)
    expect(info.version).toBeTruthy()
    expect((await run(config)).ok).toBe(true)
  })

  test(`reports an invalid ${name} executable as unavailable`, async () => {
    const config = { enabled: true, binaryPath: join(process.execPath, "missing") }
    expect((await getInfo(config)).installed).toBe(false)
    expect((await run(config)).ok).toBe(false)
  })
}

test("reads only the model from settings.json", () => {
  const text = JSON.stringify({ model: "default-model", token: "secret", trustedDirectories: ["/repo"] })
  expect(parseCodebuddySettings(text)).toEqual([{ label: "Model", value: "default-model" }])
  expect(parseCopilotSettings(text)).toEqual([{ label: "Model", value: "default-model" }])
  expect(parseCopilotSettings("{ not json")).toEqual([])
  expect(parseCodebuddySettings("[]")).toEqual([])
})
