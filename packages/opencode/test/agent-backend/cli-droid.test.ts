import { describe, expect, test } from "bun:test"
import { mkdir, rename, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { droid, verifyDroid } from "../../src/agent-backend/cli-droid"
import { ParserState } from "../../src/agent-backend/cli-protocol"
import { tmpdir } from "../fixture/fixture"

const id = "d27dd798-63e3-4980-8412-20fa619e8db3"
const other = "70a37cdb-c88c-49da-943d-4f0709a2a93d"
const prompt = "--literal\nsecond line"
const start = { type: "system", subtype: "init", session_id: id }
const done = { type: "completion", finalText: "fixture reply", turnAssistantMessageCount: 1, session_id: id }

async function fixture(root: string) {
  const home = path.join(root, ".factory")
  const directory = path.join(root, "project with spaces")
  const sessions = path.join(home, "sessions")
  const bucket = path.join(sessions, directory.replaceAll(path.sep, "-"))
  const filename = `${id}.jsonl`
  const transcript = path.join(bucket, filename)
  await Promise.all([mkdir(directory), mkdir(bucket, { recursive: true })])
  const header = { type: "session_start", id, version: 2, cwd: directory }
  const user = {
    type: "message",
    id: "prompt",
    seq: 0,
    message: { role: "user", content: [{ type: "text", text: "fixture prompt" }] },
  }
  const answer = {
    type: "message",
    id: "reply",
    parentId: user.id,
    seq: 1,
    message: { role: "assistant", content: [{ type: "text", text: "fixture reply" }] },
  }
  const outcome = { type: "agent_turn_outcome", turnId: user.id, reason: "completed", resultKind: "text" }
  const tail = [user, answer, outcome]
  const write = (rows: unknown[] = [header, ...tail], file = transcript) =>
    writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
  return {
    home,
    directory,
    sessions,
    bucket,
    filename,
    transcript,
    header,
    tail,
    write,
    verify: () => verifyDroid(home, directory, id),
  }
}

describe("Droid CLI protocol", () => {
  test("starts with a literal stdin prompt and a read-only tool allowlist", () => {
    const input = { advisor: "droid" as const, cwd: "/project with spaces", prompt, stdin: false }
    const args = droid.command(input)
    expect(args).toEqual([
      "droid",
      "exec",
      "--cwd",
      input.cwd,
      "--output-format",
      "stream-json",
      "--only-tools",
      "Read,Grep,Glob,LS",
      "--disable-builtin-skills",
      "--no-telemetry",
      "--no-cloud-sync",
    ])
    expect(droid.command({ ...input, sessionID: id, model: "custom:fixture-0" })).toEqual([
      ...args,
      "--session-id",
      id,
      "--model",
      "custom:fixture-0",
    ])
    expect(() => droid.command({ ...input, sessionID: id.slice(0, 8) })).toThrow("session ID")
    expect(() => droid.command({ ...input, model: "--auto" })).toThrow("model")
  })

  test("uses the observed message and completion stream for new and resumed sessions", () => {
    for (const expected of [undefined, id]) {
      const state = new ParserState("droid", expected)
      const push = droid.parse(state)
      push(start)
      push({ type: "message", role: "user", text: prompt, session_id: id })
      push({ type: "message", role: "assistant", text: "fixture reply", session_id: id, id: "reply" })
      expect(state.snapshot()).toEqual({ sessionID: id, completed: false, text: "fixture reply" })
      push(done)
      expect(state.snapshot()).toEqual({ sessionID: id, completed: true, text: "fixture reply" })
    }
  })

  test("rejects identity drift and unsuccessful or unrecognized completion", () => {
    for (const event of [
      { ...done, session_id: other },
      { ...done, sessionId: other },
      { ...done, reason: "unknown" },
      { ...done, turnAssistantMessageCount: 0 },
      { type: "error", message: "failed" },
    ]) {
      const state = new ParserState("droid", id)
      const push = droid.parse(state)
      push(start)
      push(event)
      push(done)
      expect(state.snapshot()).toMatchObject({ sessionID: id, completed: false, error: expect.any(String) })
    }
  })
})

describe("Droid session verification", () => {
  test("requires an exact local record with matching project and a completed real turn", async () => {
    await using tmp = await tmpdir()
    const sample = await fixture(tmp.path)
    await sample.write(undefined, path.join(sample.bucket, `${id.slice(0, 8)}.jsonl`))
    await expect(sample.verify()).rejects.toThrow("missing")
    await sample.write()
    await sample.verify()
    for (const rows of [
      [{ ...sample.header, id: other }, ...sample.tail],
      [{ ...sample.header, cwd: tmp.path }, ...sample.tail],
      [sample.header, ...sample.tail.slice(0, 2)],
      [sample.header, ...sample.tail, { ...sample.tail[0], id: "interrupted" }],
      [sample.header, ...sample.tail, sample.header],
    ]) {
      await sample.write(rows)
      await expect(sample.verify()).rejects.toThrow("history")
    }
    await writeFile(sample.transcript, JSON.stringify(sample.header))
    await expect(sample.verify()).rejects.toThrow("history")
  })

  test("rejects duplicate IDs, records in the wrong bucket, and symlinked files", async () => {
    await using tmp = await tmpdir()
    const sample = await fixture(tmp.path)
    const otherBucket = path.join(sample.sessions, "other")
    await mkdir(otherBucket)
    await sample.write()
    const duplicate = path.join(otherBucket, sample.filename)
    await sample.write(undefined, duplicate)
    await expect(sample.verify()).rejects.toThrow("Ambiguous")
    await rename(sample.transcript, path.join(tmp.path, "original.jsonl"))
    await expect(sample.verify()).rejects.toThrow("different directory")
    await rename(duplicate, path.join(tmp.path, "duplicate.jsonl"))
    await symlink(path.join(tmp.path, "original.jsonl"), sample.transcript)
    await expect(sample.verify()).rejects.toThrow("regular local file")
  })

  test("rejects linked storage directories and linked per-session settings", async () => {
    await using tmp = await tmpdir()
    const sample = await fixture(tmp.path)
    await sample.write()
    const settings = path.join(sample.bucket, `${id}.settings.json`)
    await writeFile(path.join(tmp.path, "settings.json"), "{}")
    await symlink(path.join(tmp.path, "settings.json"), settings)
    await expect(sample.verify()).rejects.toThrow("regular local file")
    const linked = path.join(tmp.path, "linked")
    await symlink(sample.home, linked, "dir")
    await expect(verifyDroid(linked, sample.directory, id)).rejects.toThrow("storage directory")
  })
})
