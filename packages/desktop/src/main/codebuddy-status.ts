import { execFile } from "node:child_process"
import { access, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import type { CliAgentConfig, CliAgentDetail, CliAgentInfo, CliAgentTest } from "../preload/types"
import { resolveDesktopPath } from "./native-path"

const execFileAsync = promisify(execFile)

export const CODEBUDDY_SOURCE_URL = "https://www.codebuddy.ai/cli"

export function defaultCodebuddyHome() {
  const env = process.env.CODEBUDDY_CONFIG_DIR?.trim()
  return env ? resolveDesktopPath(env) : join(homedir(), ".codebuddy")
}

export function resolveCodebuddyHome(config?: CliAgentConfig) {
  const override = config?.configHome?.trim()
  return override ? resolveDesktopPath(override) : defaultCodebuddyHome()
}

export async function resolveCodebuddyBinary(config?: CliAgentConfig): Promise<string | undefined> {
  const override = config?.binaryPath?.trim()
  if (override) {
    if (isAbsolute(override) || override.includes("/") || override.includes("\\")) return resolveDesktopPath(override)
    return (await whichCommand(override)) ?? override
  }
  return (
    (await whichCommand(process.platform === "win32" ? "codebuddy.cmd" : "codebuddy")) ??
    (await whichCommand(process.platform === "win32" ? "cbc.cmd" : "cbc"))
  )
}

export async function getCodebuddyInfo(config?: CliAgentConfig): Promise<CliAgentInfo> {
  const configHome = resolveCodebuddyHome(config)
  const configPath = join(configHome, "settings.json")
  const info: CliAgentInfo = {
    sourceUrl: CODEBUDDY_SOURCE_URL,
    installed: false,
    configHome,
    configPath,
    checkedAt: Date.now(),
  }
  try {
    const binaryPath = await resolveCodebuddyBinary(config)
    info.binaryPath = binaryPath
    if (binaryPath) {
      info.version = await commandVersion(binaryPath, configHome)
      info.installed = !!info.version || (await exists(binaryPath))
    }
    info.configExists = await exists(configPath)
    const details = info.configExists ? parseCodebuddySettings(await readFile(configPath, "utf8")) : []
    if (details.length) info.details = details
  } catch (error) {
    info.error = error instanceof Error ? error.message : String(error)
  }
  return info
}

/** Reads only display-safe keys from settings.json. */
export function parseCodebuddySettings(text: string): CliAgentDetail[] {
  const settings = parseObject(text)
  const details: CliAgentDetail[] = []
  if (typeof settings?.model === "string" && settings.model.trim())
    details.push({ label: "Model", value: settings.model.trim() })
  return details
}

export async function testCodebuddyConfig(config: CliAgentConfig): Promise<CliAgentTest> {
  const info = await getCodebuddyInfo(config)
  const logs = [
    `Config home: ${info.configHome ?? "-"}`,
    `Settings: ${info.configPath ?? "-"} (${info.configExists ? "found" : "missing"})`,
    `Binary: ${info.binaryPath ?? "not found"}`,
    `Version: ${info.version ?? "unknown"}`,
    `Installed: ${info.installed ? "yes" : "no"}`,
    ...(info.details ?? []).map((detail) => `${detail.label}: ${detail.value}`),
  ]
  if (info.error) logs.push(`Probe error: ${info.error}`)
  if (!info.installed) return { ok: false, logs: [...logs, "CodeBuddy Code CLI is not installed or not on PATH."] }
  if (!info.version)
    return { ok: false, logs: [...logs, "CodeBuddy Code binary was found but `--version` returned no output."] }
  return { ok: true, logs: [...logs, "CodeBuddy Code CLI probe succeeded."] }
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text)
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

async function commandVersion(command: string, home: string) {
  const result = await execFileAsync(command, ["--version"], {
    timeout: 5000,
    windowsHide: true,
    env: { ...process.env, CODEBUDDY_CONFIG_DIR: home },
  }).catch(() => undefined)
  const text = result?.stdout?.trim() || result?.stderr?.trim()
  return text?.split(/\r?\n/)[0]
}

async function whichCommand(command: string) {
  const checker = process.platform === "win32" ? "where" : "which"
  const result = await execFileAsync(checker, [command], { timeout: 3000, windowsHide: true, env: process.env }).catch(
    () => undefined,
  )
  return result?.stdout?.trim().split(/\r?\n/)[0] || undefined
}

async function exists(path: string) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
