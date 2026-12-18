import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { link, mkdir, rename, symlink, truncate, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { verifyDroid } from "../../src/agent-backend/cli-droid"
import { tailDigest } from "../../src/agent-backend/cli-tail"
import { tmpdir } from "../fixture/fixture"

const source = "a22c5921-4b3e-46f8-ac44-dec49a39a010"
const branch = "8a2fce27-85ec-461e-bddb-72c653867e0b"
const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n"

async function fixture(advisor: "grok" | "droid", root: string) {
  const cwd = path.join(root, "project with space_a-b.%")
  const home = path.join(root, advisor === "grok" ? ".grok" : ".factory")
  const sessions = path.join(home, "sessions")
  const bucket = path.join(sessions, advisor === "grok" ? encodeURIComponent(cwd) : cwd.replaceAll(path.sep, "-"))
  await Promise.all([mkdir(cwd), mkdir(bucket, { recursive: true })])

  const content = (text: string) => [{ type: "text", text }]
  const header = (id: string) =>
    advisor === "grok"
      ? { type: "system", content: "fixture instructions" }
      : { type: "session_start", id, cwd, version: 2 }
  const preamble =
    advisor === "grok"
      ? [
          { type: "user", content: content("workspace context") },
          { type: "user", content: content("system reminder"), synthetic_reason: "system_reminder" },
        ]
      : []
  const turn = (index: number, reply = "fixture reply") =>
    advisor === "grok"
      ? [
          { type: "user", content: content("fixture prompt"), prompt_index: index },
          { type: "assistant", content: reply },
        ]
      : [
          { type: "message", id: `user-${index}`, message: { role: "user", content: content("fixture prompt") } },
          { type: "message", id: `reply-${index}`, message: { role: "assistant", content: content(reply) } },
          { type: "agent_turn_outcome", turnId: `user-${index}`, reason: "completed", resultKind: "text" },
        ]
  const write = async (id: string, contents: string, folder = bucket) => {
    if (advisor === "droid") {
      const file = path.join(folder, `${id}.jsonl`)
      await writeFile(file, contents)
      return file
    }
    const dir = path.join(folder, id)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, "summary.json"), JSON.stringify({ info: { id, cwd } }))
    const file = path.join(dir, "chat_history.jsonl")
    await writeFile(file, contents)
    return file
  }
  const digest = (id = source) => tailDigest(advisor, home, cwd, id)
  return { cwd, home, sessions, header, preamble, turn, write, digest }
}

for (const advisor of ["grok", "droid"] as const) {
  describe(`${advisor} tail digest`, () => {
    test("fingerprints a complete source and branch independently of file timestamps", async () => {
      await using tmp = await tmpdir()
      const sample = await fixture(advisor, tmp.path)
      const contents = jsonl([sample.header(source), ...sample.preamble, ...sample.turn(0)])
      const file = await sample.write(source, contents)
      const digest = await sample.digest()
      expect(digest).toBe(createHash("sha256").update(contents).digest("hex"))
      await utimes(file, 100, 100)
      expect(await sample.digest()).toBe(digest)
      if (advisor === "droid") expect(await verifyDroid(sample.home, sample.cwd, source)).toBeUndefined()
      if (advisor === "grok") {
        const summary = path.join(path.dirname(file), "summary.json")
        await writeFile(
          summary,
          JSON.stringify({ info: { id: source, cwd: sample.cwd }, generated_title: "new title" }),
        )
        expect(await sample.digest()).toBe(digest)
      }

      await sample.write(
        branch,
        jsonl([sample.header(branch), ...sample.preamble, ...sample.turn(0), ...sample.turn(1)]),
      )
      const branchDigest = await sample.digest(branch)
      expect(branchDigest).not.toBe(digest)
      expect(await sample.digest(branch)).toBe(branchDigest)
      expect(await sample.digest()).toBe(digest)
      await writeFile(file, contents.replace("fixture reply", "fixture delta"))
      expect(await sample.digest()).not.toBe(digest)
    })

    test("rejects incomplete, corrupt and oversized history", async () => {
      await using tmp = await tmpdir()
      const sample = await fixture(advisor, tmp.path)
      const contents = jsonl([sample.header(source), ...sample.turn(0)])
      const file = await sample.write(source, contents)
      for (const bad of [
        contents.trimEnd(),
        contents + "\n",
        contents + '{"type":\n',
        contents + jsonl(sample.turn(1).slice(0, 1)),
        jsonl([sample.header(source), ...sample.turn(0, " ")]),
        jsonl([{ type: "other" }, ...sample.turn(0)]),
        Buffer.concat([Buffer.from(contents), Buffer.from([0xff, 10])]),
      ]) {
        await writeFile(file, bad)
        await expect(sample.digest()).rejects.toThrow("history")
      }
      await truncate(file, 32 * 1024 * 1024 + 1)
      await expect(sample.digest()).rejects.toThrow("history")
    })

    test("rejects duplicate identity, mismatched metadata and linked or ambiguous paths", async () => {
      await using tmp = await tmpdir()
      const sample = await fixture(advisor, tmp.path)
      const contents = jsonl([sample.header(source), ...sample.turn(0)])
      const file = await sample.write(source, contents)
      await expect(sample.digest(source.slice(0, 8))).rejects.toThrow("session ID")
      await expect(sample.digest(source.toUpperCase())).rejects.toThrow("session ID")
      const other = path.join(sample.sessions, "other")
      await mkdir(other)
      const duplicate = await sample.write(source.toUpperCase(), contents, other)
      await expect(sample.digest()).rejects.toThrow("Ambiguous")
      await rename(advisor === "grok" ? path.dirname(duplicate) : duplicate, path.join(tmp.path, "duplicate"))
      if (advisor === "grok") {
        const summary = path.join(path.dirname(file), "summary.json")
        for (const info of [
          { id: branch, cwd: sample.cwd },
          { id: source, cwd: other },
        ]) {
          await writeFile(summary, JSON.stringify({ info }))
          await expect(sample.digest()).rejects.toThrow("history")
        }
      } else {
        await sample.write(source, jsonl([sample.header(branch), ...sample.turn(0)]))
        await expect(sample.digest()).rejects.toThrow("history")
      }
      await sample.write(source, contents)
      const alias = path.join(tmp.path, "alias")
      await symlink(sample.home, alias, "dir")
      await expect(tailDigest(advisor, alias, sample.cwd, source)).rejects.toThrow("storage directory")
      await expect(
        tailDigest(advisor, sample.home, `${sample.cwd}/../${path.basename(sample.cwd)}`, source),
      ).rejects.toThrow("session directory")
      const moved = path.join(tmp.path, "transcript")
      await rename(file, moved)
      await link(moved, file)
      await expect(sample.digest()).rejects.toThrow()
      await rename(file, path.join(tmp.path, "hard-link"))
      await symlink(moved, file)
      await expect(sample.digest()).rejects.toThrow()
    })
  })
}
