import { execFile } from "node:child_process"
import { access, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import type { CliAgentConfig, CliAgentDetail, CliAgentInfo, CliAgentTest } from "../preload/types"
import { resolveDesktopPath } from "./native-path"

const execFileAsync = promisify(execFile)
export const VIBE_SOURCE_URL = "https://github.com/mistralai/mistral-vibe"

export function defaultVibeHome() {
  const env = process.env.VIBE_HOME?.trim()
  return env ? resolveDesktopPath(env) : join(homedir(), ".vibe")
}

export function resolveVibeHome(config?: CliAgentConfig) {
  const override = config?.configHome?.trim()
  return override ? resolveDesktopPath(override) : defaultVibeHome()
}

export async function resolveVibeBinary(config?: CliAgentConfig): Promise<string | undefined> {
  const override = config?.binaryPath?.trim()
  if (override) {
    if (isAbsolute(override) || override.includes("/") || override.includes("\\")) return resolveDesktopPath(override)
    return (await whichCommand(override)) ?? override
  }
  return (
    (await whichCommand(process.platform === "win32" ? "vibe.exe" : "vibe")) ??
    (await whichCommand(process.platform === "win32" ? "vibe.cmd" : "vibe"))
  )
}

export async function resolveVibeAcpBinary(): Promise<string | undefined> {
  return (
    (await whichCommand(process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp")) ??
    (await whichCommand(process.platform === "win32" ? "vibe-acp.cmd" : "vibe-acp"))
  )
}

export async function getVibeInfo(config?: CliAgentConfig): Promise<CliAgentInfo> {
  const configHome = resolveVibeHome(config)
  const configPath = join(configHome, "config.toml")
  const info: CliAgentInfo = {
    sourceUrl: VIBE_SOURCE_URL,
    installed: false,
    configHome,
    configPath,
    checkedAt: Date.now(),
  }
  try {
    const binaryPath = await resolveVibeBinary(config)
    info.binaryPath = binaryPath
    if (binaryPath) {
      info.version = await commandVersion(binaryPath, configHome)
      info.installed = !!info.version || (await exists(binaryPath))
    }
    info.configExists = await exists(configPath)
    const details = info.configExists ? parseVibeConfig(await readFile(configPath, "utf8")) : []
    const acpBinary = await resolveVibeAcpBinary()
    if (acpBinary) details.push({ label: "ACP", value: acpBinary })
    if (details.length) info.details = details
  } catch (error) {
    info.error = error instanceof Error ? error.message : String(error)
  }
  return info
}

export function parseVibeConfig(text: string): CliAgentDetail[] {
  const details: CliAgentDetail[] = []
  const model = matchTomlString(text, "active_model")
  if (model) details.push({ label: "Model", value: model })
  const policy = matchTomlString(text, "default_approval_policy")
  if (policy) details.push({ label: "Approval", value: policy })
  return details
}

export async function testVibeConfig(config: CliAgentConfig): Promise<CliAgentTest> {
  const info = await getVibeInfo(config)
  const logs = [
    `Config home: ${info.configHome ?? "-"}`,
    `Config path: ${info.configPath ?? "-"} (${info.configExists ? "found" : "missing"})`,
    `Binary: ${info.binaryPath ?? "not found"}`,
    `Version: ${info.version ?? "unknown"}`,
    `Installed: ${info.installed ? "yes" : "no"}`,
    ...(info.details ?? []).map((detail) => `${detail.label}: ${detail.value}`),
  ]
  if (info.error) logs.push(`Probe error: ${info.error}`)
  if (!info.installed) return { ok: false, logs: [...logs, "Mistral Vibe CLI is not installed or not on PATH."] }
  if (!info.version)
    return { ok: false, logs: [...logs, "Mistral Vibe binary was found but `--version` returned no output."] }
  return { ok: true, logs: [...logs, "Mistral Vibe CLI probe succeeded."] }
}

function matchTomlString(text: string, key: string) {
  const match = text.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"\\r\\n]+)"`, "m"))
  return match?.[1]?.trim() || undefined
}

async function commandVersion(command: string, home: string) {
  const result = await execFileAsync(command, ["--version"], {
    timeout: 5000,
    windowsHide: true,
    env: { ...process.env, VIBE_HOME: home },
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
