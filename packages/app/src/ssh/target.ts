import type { SshServerConfig } from "./types"

export type SshTargetFields = {
  host: string
  user: string
  port: string
}

/** Inverse of composeSshTarget; mirrors parseSshTarget in desktop main. */
export function splitSshTarget(target: string): SshTargetFields {
  const value = target.trim()
  const at = value.lastIndexOf("@")
  const user = at === -1 ? "" : value.slice(0, at)
  const rest = at === -1 ? value : value.slice(at + 1)
  const port = rest.match(/^(.+):(\d+)$/)
  if (port) return { user, host: port[1], port: port[2] }
  return { user, host: rest, port: "" }
}

export function composeSshTarget(fields: SshTargetFields) {
  const host = fields.host.trim()
  if (!host) return ""
  const user = fields.user.trim()
  const port = fields.port.trim()
  return `${user ? `${user}@` : ""}${host}${port ? `:${port}` : ""}`
}

/** Returns an i18n key for the first invalid field, or null. */
export function sshTargetFieldsError(fields: SshTargetFields) {
  const host = fields.host.trim()
  if (!host || /[\s@:]/.test(host)) return "settings.ssh.error.host" as const
  if (/[\s@:]/.test(fields.user.trim())) return "settings.ssh.error.user" as const
  const port = fields.port.trim()
  if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) return "settings.ssh.error.port" as const
  return null
}

export function sshServerLabel(config: Pick<SshServerConfig, "name" | "target">) {
  return config.name?.trim() || config.target
}

export function sshConnectionKey(target: string) {
  return `ssh:${target}`
}

const SSH_OPTION_PATTERN = /^[A-Za-z][A-Za-z0-9]*=\S+$/

/** Mirrors normalizeSshOptions in desktop main; returns null and the bad token on error. */
export function parseSshOptions(text: string): { options: string[]; invalid: string | null } {
  const tokens = text.split(/\s+/).filter(Boolean)
  const options: string[] = []
  for (let index = 0; index < tokens.length; index++) {
    let token = tokens[index]
    if (token === "-o") token = tokens[++index] ?? ""
    else if (token.startsWith("-o")) token = token.slice(2)
    if (!SSH_OPTION_PATTERN.test(token)) return { options, invalid: token || "-o" }
    options.push(token)
  }
  return { options, invalid: null }
}
