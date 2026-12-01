import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { getKiroInfo, testKiroConfig } from "./kiro-status"

test("probes the configured Kiro executable without needing a settings file", async () => {
  const config = { enabled: true, binaryPath: process.execPath }
  const info = await getKiroInfo(config)
  expect(info.binaryPath).toBe(process.execPath)
  expect(info.configHome).toBe(join(homedir(), ".kiro"))
  expect(info.configPath).toBeUndefined()
  expect(info.installed).toBe(true)
  expect(info.version).toBeTruthy()
  const result = await testKiroConfig(config)
  expect(result.ok).toBe(true)
  expect(result.logs.join("\n")).toContain("kiro-cli login")
})

test("reports an invalid Kiro executable as unavailable", async () => {
  const config = { enabled: true, binaryPath: join(process.execPath, "kiro-cli") }
  expect((await getKiroInfo(config)).installed).toBe(false)
  expect((await testKiroConfig(config)).ok).toBe(false)
})
