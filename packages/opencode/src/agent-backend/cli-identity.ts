import { createHash } from "node:crypto"
import { open, readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { Flock } from "@opencode-ai/core/util/flock"
import { cliMode } from "@opencode-ai/util/cli-capabilities"
import type { Config } from "@/config/config"
import type { Session } from "@/session/session"
import type { SessionChannel } from "@/session/channel-schema"
import { NotFoundError, type Storage } from "@/storage/storage"
import { resolveAdvisorConfig, resolveExternalCli } from "@/tool/external-cli"
import { which } from "@/util/which"
import { cliAdvisors, validID, type CliAdvisor } from "./cli-protocol"
import { isManagedProfileAdvisor, resolveAgentProfileRuntimeSync } from "./agent-profiles"
import { verifyDroid } from "./cli-droid"
import { ensureKiroAgent, kiroHome, verifyKiro } from "./cli-kiro"

export function isCliAdvisor(value: string): value is CliAdvisor {
  return cliAdvisors.some((id) => id === value)
}

export function validateChannel(channel: SessionChannel, creating = false) {
  if (channel.kind === "acp") {
    if (channel.cliSessionID !== undefined) throw new Error("CLI identity on an ACP channel")
    return
  }
  if (!isCliAdvisor(channel.advisor)) throw new Error("Unsupported CLI session advisor")
  if (channel.cliSessionID !== undefined && !validID(channel.advisor, channel.cliSessionID)) throw new Error("Invalid CLI identity")
  if (channel.acpSessionID !== undefined || (creating && channel.cliSessionID !== undefined))
    throw new Error("CLI sessions cannot import a supplied identity")
  cliMode(channel.advisor, channel.mode)
  if (channel.advisor === "dsh" && channel.model) throw new Error("DSH uses its configured profile model")
  if (channel.model && !/^[\w][\w./:@+-]{0,199}$/.test(channel.model)) throw new Error("Invalid CLI model")
}

// Replicated session metadata cannot grant execution rights on this machine.
function grant(session: Session.Info) {
  const channel = session.channel
  if (channel?.kind !== "cli") throw new Error("Expected a CLI session")
  const mode = cliMode(channel.advisor, channel.mode)
  if (mode !== "restricted" && session.permission?.some(rule => rule.action !== "allow"))
    throw new Error("This session carries additional restrictions which the native CLI cannot enforce")
  return createHash("sha256").update(JSON.stringify([session.id, session.projectID, session.workspaceID, session.directory, channel.advisor, mode])).digest("hex")
}

export function setCliGrant(session: Session.Info, storage: Storage.Interface) {
  return storage.write(["cli-grant", session.id], grant(session)).pipe(Effect.orDie)
}

export const checkCliGrant = (session: Session.Info, storage: Storage.Interface) => Effect.gen(function* () {
  const channel = session.channel
  if (channel?.kind !== "cli" || cliMode(channel.advisor, channel.mode) === "restricted") return
  const saved = yield* storage.read<string>(["cli-grant", session.id]).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (saved !== grant(session)) throw new Error("Confirm the CLI permission mode on this machine before continuing")
})

function resolve(advisor: CliAdvisor, info: Config.Info, profileID?: string) {
  const config = resolveAdvisorConfig(advisor, info)
  if (config?.enabled === false) throw new Error(`${advisor} integration is disabled`)
  const local = (() => {
    if (advisor !== "pi") return resolveExternalCli(advisor, config)
    const expand = (s: string) => s.startsWith("~/") ? path.join(homedir(), s.slice(2)) : s
    const binary = config?.binaryPath?.trim() || process.env.OPENCODE_PI_BIN || which("pi")
    if (!binary) throw new Error("Pi CLI is not installed")
    const home = path.resolve(expand(config?.configHome?.trim() || process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi/agent")))
    return { binary: expand(binary), home, model: config?.model?.trim() || undefined, env: { PI_CODING_AGENT_DIR: home } as NodeJS.ProcessEnv }
  })()
  if (advisor === "droid" && local.home !== path.resolve(process.env.HOME || homedir(), ".factory"))
    throw new Error("Droid requires its default HOME/.factory store for verified resume")
  if (advisor === "kiro") {
    const home = kiroHome()
    return { ...local, home, env: { KIRO_HOME: home } }
  }
  if (!isManagedProfileAdvisor(advisor)) return local
  // The account service owns the home directory and credentials of every advisor with accounts.
  const runtime = resolveAgentProfileRuntimeSync({
    advisor,
    profileID,
    fallbackHome: local.home,
    strict: profileID?.trim() ? "id" : undefined,
  })
  // Accounts that share the host directory differ only by key, so the binding must name the account.
  // Directory accounts are already distinguished by `home`; leaving them out keeps existing bindings valid.
  const account = runtime.isolated && runtime.home === path.resolve(local.home) ? runtime.profile.id : undefined
  return { ...local, home: runtime.home, env: runtime.env, account }
}

// Pi's --session accepts prefix matches. Resolve the exact header before sending
// any input, and pass the file to Pi instead of permitting an ID search.
export async function piTranscript(home: string, directory: string, id: string) {
  if (!validID("pi", id)) throw new Error("Invalid Pi identity")
  const root = path.join(home, "sessions")
  const cwd = await realpath(directory)
  let match: string | undefined
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const base = path.join(root, dir.name)
    for (const file of await readdir(base, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(`_${id}.jsonl`)) continue
      const name = path.join(base, file.name)
      const handle = await open(name, "r")
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(16384), 0, 16384, 0)
        const header = JSON.parse(buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0])
        if (header.type !== "session" || header.id !== id || await realpath(header.cwd) !== cwd) continue
        if (match) throw new Error("Ambiguous Pi identity")
        match = name
      } finally {
        await handle.close()
      }
    }
  }
  if (!match) throw new Error("Pi session missing from its original directory")
  return match
}

// A replicated channel ID alone must never grant access to a machine-local transcript.
export function cliBinding(session: Session.Info, info: Config.Info, storage: Storage.Interface, sessions: Pick<Session.Interface, "get" | "setChannel">) {
  const channel = session.channel
  if (channel?.kind !== "cli" || !isCliAdvisor(channel.advisor)) throw new Error("Invalid CLI channel")
  validateChannel(channel)
  const advisor = channel.advisor
  const local = resolve(advisor, info, channel.profileID)
  const id = channel.cliSessionID
  const signature = (native: string) => createHash("sha256").update(JSON.stringify([
    session.id, session.projectID, session.directory, session.workspaceID, advisor, local.binary, local.home, native,
    ...("account" in local && local.account ? [local.account] : []),
  ])).digest("hex")
  const key = ["cli-binding", session.id]
  const verify = Effect.gen(function* () {
    if (advisor === "kiro") yield* Effect.promise(() => ensureKiroAgent(local.home))
    const stored = yield* storage.read<string>(key).pipe(Effect.catch((err) => NotFoundError.isInstance(err) ? Effect.succeed(undefined) : Effect.die(err)))
    if (!id) {
      if (stored) throw new Error("CLI identity missing; refusing to start a replacement session")
      return
    }
    if (stored !== signature(id)) throw new Error("CLI identity or configuration changed; restore the original binding")
    if (advisor === "droid") yield* Effect.promise(() => verifyDroid(local.home, session.directory, id))
    if (advisor === "kiro") yield* Effect.promise(() => verifyKiro(local.home, session.directory, id))
    if (advisor === "pi") return yield* Effect.promise(() => piTranscript(local.home, session.directory, id))
  })
  const bind = (native: string) => Effect.scoped(Effect.gen(function* () {
    if (!validID(advisor, native)) throw new Error("Invalid CLI session identity")
    if (id) {
      if (id !== native) throw new Error("CLI resumed a different session")
      return
    }
    yield* Flock.effect(`cli-native:${advisor}:${native}`, { timeoutMs: 3000 })
    const latest = yield* sessions.get(session.id).pipe(Effect.orDie)
    if (latest.channel?.kind !== "cli" || latest.channel.advisor !== advisor || latest.channel.cliSessionID || latest.directory !== session.directory)
      throw new Error("CLI binding changed during startup")
    yield* storage.write(key, signature(native)).pipe(Effect.orDie)
    yield* sessions.setChannel({ sessionID: session.id, channel: { ...channel, cliSessionID: native } })
  }))
  return { advisor, local, id, verify, bind, directory: session.directory }
}
