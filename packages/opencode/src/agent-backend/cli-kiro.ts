import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import type { CommandInput, ParserState } from "./cli-protocol"
import { readNativeFile, requireNativeDirectory } from "./cli-droid"

type Event = Record<string, unknown>

const log = Log.create({ service: "agent-backend.cli.kiro" })

/** The channel keeps Kiro sessions and its restricted agent out of the user's ~/.kiro. Login is stored elsewhere. */
export const kiroHome = () => path.join(Global.Path.data, "cli", "kiro")
export const kiroAgent = "opencode-restricted"

// Kiro upgrades this definition to its V3 format on first use and adds an fs_read rule.
// The agent exposes no tools, so that rule has nothing to apply to.
const definition = {
  name: kiroAgent,
  description: "OpenCode restricted text channel",
  prompt: "You are a text-only assistant.",
  tools: [],
  allowedTools: [],
  resources: [],
  includeMcpJson: false,
  mcpServers: {},
}

function record(value: unknown): Event | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Event) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

const empty = (value: unknown) => Array.isArray(value) && value.length === 0

function validID(id: string): boolean {
  return id.length === 41 && /^sess_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
}

function restricted(value: unknown) {
  const agent = record(value)
  const rules = record(agent?.permissions)?.rules
  return (
    agent?.name === kiroAgent &&
    empty(agent.tools) &&
    empty(agent.allowedTools) &&
    empty(agent.resources) &&
    agent.includeMcpJson === false &&
    !!record(agent.mcpServers) &&
    Object.keys(record(agent.mcpServers)!).length === 0 &&
    (agent.hooks === undefined || Object.keys(record(agent.hooks) ?? { invalid: true }).length === 0) &&
    (agent.permissions === undefined ||
      (Array.isArray(rules) && rules.every((rule) => record(rule)?.capability === "fs_read" && record(rule)?.effect === "allow")))
  )
}

/** Write the restricted agent unless Kiro already holds an equivalent (possibly upgraded) definition. */
export async function ensureKiroAgent(home: string) {
  const dir = path.join(home, "agents")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await requireNativeDirectory(await realpath(dir), "Invalid Kiro agent directory")
  const file = path.join(dir, `${kiroAgent}.json`)
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (stat && !stat.isFile()) throw new Error("Kiro restricted agent must be a regular file")
  const current = stat
    ? await readFile(file, "utf8").then((raw) => {
        try {
          return JSON.parse(raw) as unknown
        } catch {
          return undefined
        }
      })
    : undefined
  if (restricted(current)) return
  log.info(`kiro restricted agent ${current === undefined ? "created" : "replaced"} home=${home}`)
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(definition, null, 2) + "\n", { mode: 0o600 })
  await rename(temp, file)
}

function invalidSession(): never {
  throw new Error("Kiro session record is missing or belongs to another directory")
}

/** Require the local record before resuming, so Kiro never falls back to its cloud store. */
export async function verifyKiro(home: string, directory: string, id: string) {
  if (!validID(id)) throw new Error("Invalid Kiro CLI session ID")
  const cwd = await realpath(directory)
  const sessions = path.join(home, "sessions")
  await requireNativeDirectory(home, "Invalid Kiro session storage directory")
  await requireNativeDirectory(sessions, "Invalid Kiro session storage directory")
  let match: string | undefined
  for (const dir of await readdir(sessions, { withFileTypes: true })) {
    if (dir.isSymbolicLink()) throw new Error("Invalid Kiro session storage directory")
    if (!dir.isDirectory()) continue
    const names = (await readdir(path.join(sessions, dir.name))).filter((name) => name.toLowerCase() === id)
    if (!names.length) continue
    if (match || names.length !== 1 || names[0] !== id) throw new Error("Ambiguous Kiro session ID")
    match = path.join(sessions, dir.name, id)
  }
  if (!match) invalidSession()
  await requireNativeDirectory(match, "Invalid Kiro session directory")
  const info = record(JSON.parse((await readNativeFile(path.join(match, "session.json"), 1024 * 1024, invalidSession)).toString("utf8")))
  if (info?.id !== id || !Array.isArray(info.workspacePaths) || !info.workspacePaths.includes(cwd)) invalidSession()
  await readNativeFile(path.join(match, "messages.jsonl"), 64 * 1024 * 1024, invalidSession).catch(() => invalidSession())
  log.info(`kiro session verified id=${id} record=${match}`)
}

export const kiro = {
  command({ cwd, prompt, sessionID, model, mode = "restricted" }: CommandInput): string[] {
    if (!["restricted", "vendor-default", "full-access"].includes(mode)) throw new Error("Unsupported Kiro permission mode")
    if (!path.isAbsolute(cwd) || cwd.includes("\0")) throw new Error("CLI cwd must be an absolute path")
    if (!prompt.trim() || prompt.includes("\0")) throw new Error("Invalid CLI prompt")
    if (sessionID !== undefined && !validID(sessionID)) throw new Error("Invalid Kiro CLI session ID")
    if (model !== undefined && (model !== model.trim() || !/^[\w][\w./:@+-]{0,199}$/.test(model)))
      throw new Error("Invalid CLI model")
    const args = ["kiro-cli", "chat", "--v3", "--no-interactive", "--output-format", "stream-json"]
    // Untrusted runs skip this folder's hooks, agents and MCP servers.
    if (mode === "restricted") args.push("--workspace-trust=untrusted", "--trust-tools=", "--agent", kiroAgent)
    // A resumed session keeps its last agent, so other modes name Kiro's bundled default explicitly.
    // Non-interactive runs refuse every tool call that would ask for approval.
    if (mode === "vendor-default") args.push("--trust-tools=", "--agent", "vibe")
    if (mode === "full-access") args.push("--trust-all-tools", "--agent", "vibe")
    if (sessionID) args.push("--resume-id", sessionID)
    if (model) args.push("--model", model)
    return args
  },
  parse(state: ParserState): (event: Event) => void {
    let seen: string | undefined
    return (event) => {
      if (state.failure) return
      const data = record(event.data)
      const id = data?.sessionId
      if (id !== undefined && id !== null) {
        if (typeof id !== "string" || !validID(id)) return state.fail("Invalid Kiro CLI session identity")
        if (seen && seen !== id) return state.fail("Conflicting Kiro CLI session identities")
        seen = id
      }
      if (event.type === "runError") return state.fail(text(data?.message) || "Kiro CLI run failed")
      if (event.type === "sessionUpdate") {
        const update = record(data?.update)
        const kind = update?.sessionUpdate
        const meta = record(record(update?._meta)?.kiro)
        // Kiro reports an identity before login and agent checks. Bind once a turn has started.
        if (seen && !state.sessionID && (meta?.kind === "turn_start" || kind === "agent_message_chunk" || kind === "tool_call"))
          state.identify(seen)
        const content = record(update?.content)
        if (kind === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string" && !state.completed)
          state.append(`turn:${text(meta?.turnId) ?? ""}`, content.text)
        return
      }
      if (event.type !== "runFinished") return
      if (data?.status !== "success" || data.stopReason !== "end_turn" || !seen)
        return state.fail(`Kiro CLI did not complete the turn (${text(data?.stopReason) ?? text(data?.status) ?? "unknown"})`)
      if (!state.sessionID) state.identify(seen)
      if (!state.snapshot().text.trim() && typeof data.finalText === "string") state.parts.set("final", data.finalText)
      if (!state.snapshot().text.trim()) return state.fail("Kiro CLI finished without an assistant message")
      state.succeed()
    }
  },
  validID,
}
