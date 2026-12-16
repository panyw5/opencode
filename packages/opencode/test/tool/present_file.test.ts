import { afterEach, describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import path from "node:path"
import { readdir, writeFile } from "node:fs/promises"
import { Global } from "@/global"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "@/tool/truncate"
import { Tool } from "@/tool/tool"
import type { Permission } from "../../src/permission"
import { SessionID, MessageID } from "../../src/session/schema"
import { readArtifact, removeSessionArtifacts, type PresentationArtifact } from "../../src/session/presentation"
import { MAX_PRESENT_FILES, normalizePresentFileParams, PresentFileTool } from "../../src/tool/present_file"
import description from "../../src/tool/present_file.txt"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const png = (seed: number) => {
  const base = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADElEQVR42mNk+M/wHwAF/gL+JQ7nNwAAAABJRU5ErkJggg==",
    "base64",
  )
  // Trailing bytes after IEND keep the PNG valid while making each artifact digest unique.
  return Uint8Array.from(Buffer.concat([base, Buffer.from([seed])]))
}

let sessions: string[] = []
afterEach(async () => {
  await Promise.all(sessions.map((sessionID) => removeSessionArtifacts(sessionID)))
  sessions = []
  await disposeAllInstances()
})

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, Truncate.defaultLayer))

function makeCtx(sessionID: string) {
  sessions.push(sessionID)
  const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
  const ctx: Tool.Context = {
    sessionID: SessionID.make(sessionID),
    messageID: MessageID.make("msg_test"),
    callID: "",
    agent: "build",
    abort: AbortSignal.any([]),
    messages: [],
    metadata: () => Effect.void,
    ask: (req) =>
      Effect.sync(() => {
        requests.push(req)
      }),
  }
  return { ctx, requests }
}

const run = Effect.fn("PresentFileTest.run")(function* (
  args: Tool.InferParameters<typeof PresentFileTool>,
  ctx: Tool.Context,
) {
  const info = yield* PresentFileTool
  const tool = yield* info.init()
  return yield* tool.execute(args, ctx)
})

describe("present_file parameters", () => {
  test("keeps the single filePath shape", () => {
    expect(normalizePresentFileParams({ filePath: "a.png", caption: "x" })).toEqual({
      kind: "single",
      filePath: "a.png",
      caption: "x",
    })
  })

  test("normalizes a group in order with per-item captions", () => {
    expect(
      normalizePresentFileParams({
        files: [{ filePath: "b.png", caption: "before" }, { filePath: "a.png" }],
        caption: "comparison",
      }),
    ).toEqual({
      kind: "group",
      layout: "row",
      caption: "comparison",
      items: [
        { filePath: "b.png", caption: "before" },
        { filePath: "a.png", caption: undefined },
      ],
    })
  })

  test("rejects mixed, empty, oversized, or misplaced layout input", () => {
    expect(() => normalizePresentFileParams({ filePath: "a.png", files: [{ filePath: "b.png" }] })).toThrow("not both")
    expect(() => normalizePresentFileParams({})).toThrow("requires filePath")
    expect(() => normalizePresentFileParams({ files: [] })).toThrow("nonempty")
    expect(() => normalizePresentFileParams({ files: [{ filePath: "" }] })).toThrow("files[0]")
    expect(() =>
      normalizePresentFileParams({
        files: Array.from({ length: MAX_PRESENT_FILES + 1 }, (_, i) => ({ filePath: `${i}.png` })),
      }),
    ).toThrow(`at most ${MAX_PRESENT_FILES}`)
    expect(() => normalizePresentFileParams({ filePath: "a.png", layout: "row" })).toThrow("only valid with files")
  })

  test("clips captions to 240 characters", () => {
    const request = normalizePresentFileParams({ files: [{ filePath: "a.png", caption: "字".repeat(300) }] })
    expect(request.kind === "group" && Array.from(request.items[0].caption ?? "").length).toBe(240)
  })

  test("documents the group form", () => {
    expect(description).toContain("`files`")
    expect(description).toContain("Do not pass both `filePath` and `files`")
  })
})

describe("present_file execution", () => {
  it.instance("single filePath keeps the legacy metadata shape", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => writeFile(path.join(test.directory, "one.png"), png(1)))
      const { ctx, requests } = makeCtx(`ses_pf_single_${Date.now()}`)
      const result = yield* run({ filePath: "one.png", caption: "solo" }, ctx)
      const metadata = result.metadata as Record<string, unknown>
      expect(metadata.presentations).toBeUndefined()
      expect(metadata.presentation).toMatchObject({ filename: "one.png", caption: "solo", purpose: "result" })
      expect(requests.filter((req) => req.permission === "read")).toHaveLength(1)
    }),
  )

  it.instance("group snapshots every file in order with per-item permission checks", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const names = ["c.png", "a.png", "b.png"]
      for (const [index, name] of names.entries())
        yield* Effect.promise(() => writeFile(path.join(test.directory, name), png(10 + index)))
      const sessionID = `ses_pf_group_${Date.now()}`
      const { ctx, requests } = makeCtx(sessionID)
      const result = yield* run(
        {
          files: [
            { filePath: "c.png", caption: "first" },
            { filePath: path.join(test.directory, "a.png") },
            { filePath: "b.png", caption: "third" },
          ],
          layout: "row",
          caption: "group description",
          purpose: "verification",
        },
        ctx,
      )
      const metadata = result.metadata as Record<string, unknown>
      const presentations = metadata.presentations as PresentationArtifact[]
      expect(presentations.map((item) => item.filename)).toEqual(names)
      expect(presentations.map((item) => item.caption)).toEqual(["first", undefined, "third"])
      expect(presentations.every((item) => item.purpose === "verification")).toBe(true)
      expect(new Set(presentations.map((item) => item.artifactID)).size).toBe(3)
      expect(metadata.layout).toBe("row")
      expect(metadata.caption).toBe("group description")
      expect((metadata.presentation as PresentationArtifact).artifactID).toBe(presentations[0].artifactID)
      expect(requests.filter((req) => req.permission === "read").map((req) => req.patterns[0])).toEqual(names)
      expect(result.output).toContain("1. c.png")
      for (const [index, item] of presentations.entries()) {
        const original = yield* Effect.promise(() =>
          readArtifact({ sessionID, artifactID: item.artifactID, variant: "original" }),
        )
        expect(original?.body).toEqual(png(10 + index))
        const thumbnail = yield* Effect.promise(() =>
          readArtifact({ sessionID, artifactID: item.artifactID, variant: "thumbnail" }),
        )
        expect(thumbnail?.mime).toStartWith("image/")
      }
    }),
  )

  it.instance("a missing file fails the group before any snapshot is written", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => writeFile(path.join(test.directory, "ok.png"), png(30)))
      const sessionID = `ses_pf_missing_${Date.now()}`
      const { ctx } = makeCtx(sessionID)
      const exit = yield* run({ files: [{ filePath: "ok.png" }, { filePath: "missing.png" }] }, ctx).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("File not found")
      const entries = yield* Effect.promise(() =>
        readdir(path.join(Global.Path.data, "presentation", sessionID)).catch(() => [] as string[]),
      )
      expect(entries).toEqual([])
    }),
  )

  it.instance("a denied permission on a later item stops the group", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => writeFile(path.join(test.directory, "x.png"), png(40)))
      yield* Effect.promise(() => writeFile(path.join(test.directory, "y.png"), png(41)))
      const { ctx } = makeCtx(`ses_pf_denied_${Date.now()}`)
      const denying: Tool.Context = {
        ...ctx,
        ask: (req) => (req.patterns[0] === "y.png" ? Effect.die(new Error("denied y.png")) : Effect.void),
      }
      const exit = yield* run({ files: [{ filePath: "x.png" }, { filePath: "y.png" }] }, denying).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("denied y.png")
    }),
  )
})
