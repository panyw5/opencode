import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import type { CliAgentConfig, CliAgentInfo, CliAgentTest } from "../preload/types"
import { resolveDesktopPath } from "./native-path"

const execFileAsync = promisify(execFile)
export const KIRO_SOURCE_URL = "https://kiro.dev/docs/cli/"

async function resolveKiroBinary(config?: CliAgentConfig) {
  const override = config?.binaryPath?.trim()
  if (override && (isAbsolute(override) || override.includes("/") || override.includes("\\"))) {
    return resolveDesktopPath(override)
  }
  const result = await execFileAsync(process.platform === "win32" ? "where" : "which", [override || "kiro-cli"], {
    timeout: 3000,
    windowsHide: true,
  }).catch(() => undefined)
  return result?.stdout.trim().split(/\r?\n/)[0] || override
}

export async function getKiroInfo(config?: CliAgentConfig): Promise<CliAgentInfo> {
  const info: CliAgentInfo = {
    sourceUrl: KIRO_SOURCE_URL,
    configHome: join(homedir(), ".kiro"),
    installed: false,
    checkedAt: Date.now(),
  }
  try {
    info.binaryPath = await resolveKiroBinary(config)
    if (!info.binaryPath) return info
    const result = await execFileAsync(info.binaryPath, ["--version"], { timeout: 5000, windowsHide: true })
    info.version = (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/)[0] || undefined
    info.installed = !!info.version
  } catch (error) {
    info.error = error instanceof Error ? error.message : String(error)
  }
  return info
}

export async function testKiroConfig(config: CliAgentConfig): Promise<CliAgentTest> {
  const info = await getKiroInfo(config)
  const logs = [
    `Config home: ${info.configHome ?? "-"}`,
    `Binary: ${info.binaryPath ?? "not found"}`,
    `Version: ${info.version ?? "unknown"}`,
  ]
  if (info.error) logs.push(`Probe error: ${info.error}`)
  if (!info.binaryPath) return { ok: false, logs: [...logs, "Kiro CLI is not installed or not on PATH."] }
  if (!info.version) return { ok: false, logs: [...logs, "Kiro CLI version probe failed."] }
  return { ok: true, logs: [...logs, "Kiro CLI version probe succeeded. To sign in, run `kiro-cli login`."] }
}
