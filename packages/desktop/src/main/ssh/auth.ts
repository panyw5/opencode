import { readFileSync } from "node:fs"
import { join } from "node:path"
import { app } from "electron"
import { resolveDesktopStartupPaths } from "../server-env"

type Log = (message: string, meta?: Record<string, unknown>) => void

/**
 * Credentials forwarded to a remote `opencode serve` as OPENCODE_AUTH_CONTENT.
 *
 * OAuth refresh tokens are stripped: providers such as OpenAI rotate refresh
 * tokens on use, so a remote refresh would revoke the local copy. The remote
 * gets the current access token only; expired OAuth entries are dropped, and
 * restarting the SSH server picks up the latest local tokens.
 */
export function sanitizeRemoteAuth(data: unknown, now = Date.now()) {
  if (!data || typeof data !== "object") return {}
  return Object.fromEntries(
    Object.entries(data as Record<string, unknown>).flatMap(([key, value]) => {
      if (!value || typeof value !== "object") return []
      const info = value as Record<string, unknown>
      if (info.type !== "oauth") return [[key, info]]
      if (typeof info.access !== "string" || !info.access) return []
      if (typeof info.expires === "number" && info.expires <= now) return []
      return [[key, { ...info, refresh: "" }]]
    }),
  )
}

export function readRemoteAuthContent(log?: Log, file = localAuthFile()): string | null {
  try {
    const auth = sanitizeRemoteAuth(JSON.parse(readFileSync(file, "utf8")))
    const providers = Object.keys(auth)
    log?.("ssh auth content prepared", { file, providers })
    return providers.length ? JSON.stringify(auth) : null
  } catch (error) {
    log?.("ssh auth content unavailable", { file, message: error instanceof Error ? error.message : String(error) })
    return null
  }
}

function localAuthFile() {
  return join(resolveDesktopStartupPaths({ userDataPath: app.getPath("userData") }).sidecarDataHome, "opencode", "auth.json")
}
