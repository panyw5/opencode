import { constants } from "node:fs"
import { lstat, open, readdir, realpath } from "node:fs/promises"
import path from "node:path"
import type { CommandInput, ParserState } from "./cli-protocol"

type Event = Record<string, unknown>

function validID(id: string): boolean {
  return id.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
}

function record(value: unknown): Event | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Event) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

export const droid = {
  command({ cwd, prompt, sessionID, model, mode = "restricted" }: CommandInput): string[] {
    if (!["restricted", "vendor-default", "full-access"].includes(mode)) throw new Error("Unsupported Droid permission mode")
    if (!path.isAbsolute(cwd) || cwd.includes("\0")) throw new Error("CLI cwd must be an absolute path")
    if (!prompt.trim() || prompt.includes("\0")) throw new Error("Invalid CLI prompt")
    if (sessionID !== undefined && !validID(sessionID)) throw new Error("Invalid Droid CLI session ID")
    if (model !== undefined && (model !== model.trim() || !/^[\w][\w./:@+-]{0,199}$/.test(model)))
      throw new Error("Invalid CLI model")

    const args = [
      "droid",
      "exec",
      "--cwd",
      cwd,
      "--output-format",
      "stream-json",
      ...(mode === "restricted" ? ["--only-tools", "Read,Grep,Glob,LS", "--disable-builtin-skills"] : []),
      ...(mode === "full-access" ? ["--skip-permissions-unsafe"] : []),
      "--no-telemetry",
      "--no-cloud-sync",
    ]
    if (sessionID) args.push("--session-id", sessionID)
    if (model) args.push("--model", model)
    return args
  },
  parse(state: ParserState): (event: Event) => void {
    return (event) => {
      if (state.failure) return
      if (event.session_id !== undefined && event.sessionId !== undefined && event.session_id !== event.sessionId)
        return state.fail("Conflicting Droid CLI session identities")
      const id = event.session_id === undefined ? event.sessionId : event.session_id
      if (id !== undefined) {
        if (typeof id !== "string" || !validID(id)) return state.fail("Invalid Droid CLI session identity")
        state.identify(id)
      }
      if (state.failure) return

      if (event.type === "error" || event.type === "cancelled")
        return state.fail(text(event.message) || "Droid CLI turn failed")
      if (event.type === "system" && event.subtype === "init" && id === undefined)
        return state.fail("Droid CLI did not report a session identity")
      if (event.type === "message" && event.role === "assistant" && !state.completed) {
        const message = text(event.text)
        if (message?.trim()) state.parts.set(text(event.id) ?? "assistant", message)
      }
      if (event.type !== "completion") return

      // One-shot stream-json reports completion separately from its message events.
      const answer = text(event.finalText)
      if (
        !answer?.trim() ||
        !Number.isSafeInteger(event.turnAssistantMessageCount) ||
        Number(event.turnAssistantMessageCount) < 1 ||
        event.error != null ||
        event.is_error === true ||
        event.reason !== undefined ||
        event.stopReason !== undefined ||
        event.subtype !== undefined ||
        !state.sessionID
      )
        return state.fail("Droid CLI did not report a successful completion")
      state.parts.clear()
      state.parts.set("final", answer)
      state.succeed()
    }
  },
  validID,
}

function invalidHistory(): never {
  throw new Error("Invalid or incomplete Droid session history")
}

function checkHistory(contents: string, cwd: string, id: string) {
  const [first, ...lines] = contents.slice(0, -1).split("\n")
  const header = record(JSON.parse(first))
  if (header?.type !== "session_start" || header.version !== 2 || header.id !== id || header.cwd !== cwd)
    invalidHistory()

  const seen = new Set<string>()
  let turn: string | undefined
  let answer = false
  let completed = false
  for (const line of lines) {
    const entry = record(JSON.parse(line))
    if (!entry || typeof entry.type !== "string" || entry.type === "session_start") invalidHistory()
    if (entry.type === "message") {
      const message = record(entry.message)
      if (
        typeof entry.id !== "string" ||
        !entry.id ||
        seen.has(entry.id) ||
        !message ||
        typeof message.role !== "string" ||
        !Array.isArray(message.content) ||
        message.content.some((item) => {
          const block = record(item)
          return typeof block?.type !== "string" || (block.type === "text" && typeof block.text !== "string")
        })
      )
        invalidHistory()
      seen.add(entry.id)
      const hasText = message.content.some((item) => {
        const block = record(item)
        return block?.type === "text" && !!text(block.text)?.trim()
      })
      if (message.systemNotice || message.visibility === "user_only" || message.visibility === "llm_only") continue
      if (message.role === "user" && message.content.some((item) => record(item)?.type === "text") && !hasText)
        invalidHistory()
      if (message.role === "user" && hasText) {
        turn = entry.id
        answer = false
        completed = false
      }
      if (message.role === "assistant" && turn) {
        if (completed) invalidHistory()
        answer = hasText
      }
    }
    if (entry.type === "agent_turn_outcome" && turn && entry.turnId === turn)
      completed = entry.reason === "completed" && entry.resultKind === "text" && answer
  }
  if (!completed) invalidHistory()
}

async function isRegularFile(file: string) {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return undefined
  })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Droid session must be a regular local file")
  return stat !== undefined
}

export async function requireNativeDirectory(dir: string, error: string): Promise<void> {
  if (
    !path.isAbsolute(dir) ||
    path.resolve(dir) !== dir ||
    !(await lstat(dir)).isDirectory() ||
    (await realpath(dir)) !== dir
  )
    throw new Error(error)
}

/** Read a bounded snapshot of a local native file and check it against the pathname again. */
export async function readNativeFile(file: string, maxBytes: number, invalid: () => never): Promise<Buffer> {
  const before = await lstat(file, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.size === 0n || before.size > BigInt(maxBytes)) invalid()
  if ((await realpath(file)) !== file) invalid()
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const same = (stat: typeof before) =>
      stat.dev === before.dev &&
      stat.ino === before.ino &&
      stat.size === before.size &&
      stat.nlink === before.nlink &&
      stat.mtimeNs === before.mtimeNs &&
      stat.ctimeNs === before.ctimeNs
    if (!same(await handle.stat({ bigint: true }))) invalid()
    const chunks: Buffer[] = []
    for await (const chunk of handle.createReadStream({ end: maxBytes, autoClose: false })) chunks.push(chunk)
    const buffer = Buffer.concat(chunks)
    if (
      BigInt(buffer.length) !== before.size ||
      !same(await handle.stat({ bigint: true })) ||
      !same(await lstat(file, { bigint: true })) ||
      (await realpath(file)) !== file
    )
      invalid()
    return buffer
  } finally {
    await handle.close()
  }
}

/** Verify the native record under the actual .factory root of the Droid process. */
export async function verifyDroid(home: string, directory: string, id: string): Promise<void> {
  await readDroidHistory(home, directory, id)
}

export async function readDroidHistory(home: string, cwd: string, id: string): Promise<Buffer> {
  if (!validID(id)) throw new Error("Invalid Droid CLI session ID")
  await requireNativeDirectory(cwd, "Invalid Droid session directory")
  await requireNativeDirectory(home, "Invalid Droid session storage directory")
  const sessions = path.join(home, "sessions")
  await requireNativeDirectory(sessions, "Invalid Droid session storage directory")

  let match: string | undefined
  const bucket = cwd.replaceAll(path.sep, "-")
  const filename = `${id}.jsonl`
  for (const dir of await readdir(sessions, { withFileTypes: true })) {
    if (dir.isSymbolicLink()) throw new Error("Invalid Droid session storage directory")
    if (!dir.isDirectory()) continue
    const group = path.join(sessions, dir.name)
    const names = (await readdir(group)).filter((name) => name.toLowerCase() === filename)
    if (!names.length) continue
    if (match || names.length !== 1 || names[0] !== filename) throw new Error("Ambiguous Droid session ID")
    match = path.join(group, filename)
  }
  if (!match) throw new Error("Droid session record is missing")
  if (path.basename(path.dirname(match)) !== bucket) throw new Error("Droid session is in a different directory")
  if (!(await isRegularFile(match))) throw new Error("Droid session record is missing")
  await isRegularFile(path.join(path.dirname(match), `${id}.settings.json`))

  const buffer = await readNativeFile(match, 32 * 1024 * 1024, invalidHistory)
  if (buffer.at(-1) !== 10) invalidHistory()
  try {
    checkHistory(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer), cwd, id)
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) invalidHistory()
    throw error
  }
  return buffer
}
