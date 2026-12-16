import "@/session/prompt"
import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import { Effect, Exit, Fiber, Layer } from "effect"
import { Global } from "@opencode-ai/core/global"
import { Agent } from "@/agent/agent"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import type { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import type { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionTools } from "@/session/tools"
import { AttachmentExport } from "@/tool/attachment-export"
import { make as makeAttachmentExportTool } from "@/tool/attachment_export"
import { ToolRegistry } from "@/tool/registry"
import { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await disposeAllInstances()
})

const it = testEffect(Layer.mergeAll(Agent.defaultLayer, Session.defaultLayer, Truncate.defaultLayer))

// ---------------------------------------------------------------------------
// PNG fixtures
// ---------------------------------------------------------------------------

function chunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.byteLength)
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body))
  return Buffer.concat([length, body, crc])
}

function png(width: number, height: number, seed = 0) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc(Math.min(height, 64) * (1 + Math.min(width, 64) * 3), seed)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

const dataUrl = (bytes: Buffer, mime = "image/png") => `data:${mime};base64,${bytes.toString("base64")}`

// ---------------------------------------------------------------------------
// Session fixtures (real session storage in the per-test instance)
// ---------------------------------------------------------------------------

type FileSpec = { filename?: string; mime?: string; url: string }

const addUser = Effect.fnUntraced(function* (sessionID: SessionID, files: FileSpec[]) {
  const sessions = yield* Session.Service
  const id = MessageID.ascending()
  yield* sessions.updateMessage({
    id,
    role: "user",
    sessionID,
    agent: "build",
    model: { providerID: "test", modelID: "test" },
    time: { created: Date.now() },
  } as never)
  const parts: PartID[] = []
  for (const file of files) {
    const partID = PartID.ascending()
    parts.push(partID)
    yield* sessions.updatePart({
      id: partID,
      messageID: id,
      sessionID,
      type: "file",
      mime: file.mime ?? "image/png",
      filename: file.filename,
      url: file.url,
    })
  }
  return { id, parts }
})

const addAssistant = Effect.fnUntraced(function* (sessionID: SessionID, parentID: MessageID) {
  const sessions = yield* Session.Service
  const message: MessageV2.Assistant = {
    id: MessageID.ascending(),
    parentID,
    role: "assistant",
    sessionID,
    mode: "build",
    agent: "build",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ModelID.make("test"),
    providerID: ProviderID.make("test"),
    time: { created: Date.now() },
  }
  yield* sessions.updateMessage(message)
  return message
})

const turn = Effect.fnUntraced(function* (files: FileSpec[], options: { parentID?: SessionID } = {}) {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ title: "attachment export", parentID: options.parentID })
  const user = yield* addUser(session.id, files)
  const assistant = yield* addAssistant(session.id, user.id)
  return { session, user, assistant }
})

type Asked = Pick<Parameters<Tool.Context["ask"]>[0], "permission" | "patterns" | "always" | "metadata">

const context = (sessionID: SessionID, messageID: MessageID, asked: Asked[] = []): Tool.Context => ({
  sessionID,
  messageID,
  agent: "build",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: (request) =>
    Effect.sync(() => {
      asked.push({
        permission: request.permission,
        patterns: request.patterns,
        always: request.always,
        metadata: request.metadata,
      })
    }),
})

const tmpBase = () => Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "oc-attach-export-test-")))
const cleanup = (dir: string) => Effect.promise(() => fs.rm(dir, { recursive: true, force: true }))

const setup = Effect.fnUntraced(function* (options: AttachmentExport.StoreOptions = {}) {
  const base = yield* tmpBase()
  yield* Effect.addFinalizer(() => cleanup(base))
  const store = AttachmentExport.makeStore({ bases: [base], registerExit: false, ...options })
  yield* Effect.addFinalizer(() => Effect.sync(() => store.disposeSync()))
  const def = yield* Tool.init(yield* makeAttachmentExportTool(store))
  return { base, store, def }
})

const run = (def: Tool.Def, args: unknown, ctx: Tool.Context) => def.execute(args as never, ctx).pipe(Effect.exit)

const failureText = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "")

const exportDirs = (base: string) =>
  Effect.promise(async () => {
    const roots = (await fs.readdir(base)).filter((name) => name.startsWith("attachment-export-"))
    const dirs: string[] = []
    for (const root of roots) for (const name of await fs.readdir(path.join(base, root))) dirs.push(name)
    return dirs
  })

const BASE64_PROBE = (bytes: Buffer) => bytes.toString("base64").slice(0, 40)

// ---------------------------------------------------------------------------
// Pure validation
// ---------------------------------------------------------------------------

describe("AttachmentExport.decodePngDataUrl", () => {
  const good = png(3, 2)
  const code = (input: { mime: unknown; url: unknown }) => {
    try {
      AttachmentExport.decodePngDataUrl(input)
      return "ok"
    } catch (error) {
      return error instanceof AttachmentExport.InvalidAttachmentError ? error.code : "other"
    }
  }

  test("accepts a canonical PNG and reports dimensions and hash", () => {
    const decoded = AttachmentExport.decodePngDataUrl({ mime: "image/png", url: dataUrl(good) })
    expect(decoded.width).toBe(3)
    expect(decoded.height).toBe(2)
    expect(decoded.bytes.equals(good)).toBe(true)
    expect(decoded.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  test("rejects malformed, mismatched and oversized inputs with safe codes", () => {
    const encoded = good.toString("base64")
    const badCrc = Buffer.from(good)
    badCrc[good.byteLength - 1] ^= 0xff
    const huge = Buffer.from(good)
    huge.writeUInt32BE(40_000, 16)
    const fixedCrc = zlib.crc32(huge.subarray(12, 29))
    huge.writeUInt32BE(fixedCrc, 29)
    const pixels = png(20_000, 20_000)
    expect(code({ mime: "image/jpeg", url: dataUrl(good) })).toBe("mime_not_png")
    expect(code({ mime: "image/png", url: dataUrl(good, "image/jpeg") })).toBe("data_url_not_png_base64")
    expect(code({ mime: "image/png", url: "file:///etc/passwd" })).toBe("not_data_url")
    expect(code({ mime: "image/png", url: "https://example.invalid/a.png" })).toBe("not_data_url")
    expect(code({ mime: "image/png", url: `data:image/png,${encoded}` })).toBe("data_url_not_png_base64")
    expect(code({ mime: "image/png", url: `data:image/png;base64,${encoded}\n` })).toBe("base64_malformed")
    expect(code({ mime: "image/png", url: `data:image/png;base64,${encoded.replace(/=+$/, "")}` })).toBe(
      encoded.endsWith("=") ? "base64_malformed" : "ok",
    )
    expect(code({ mime: "image/png", url: "data:image/png;base64,QUJD" })).toBe("png_truncated")
    expect(code({ mime: "image/png", url: "data:image/png;base64,QR==" })).toBe("base64_non_canonical")
    expect(code({ mime: "image/png", url: dataUrl(Buffer.concat([good, Buffer.from("x")])) })).toBe("png_trailing_data")
    expect(code({ mime: "image/png", url: dataUrl(badCrc) })).toBe("png_crc")
    expect(code({ mime: "image/png", url: dataUrl(huge) })).toBe("png_dimensions")
    expect(code({ mime: "image/png", url: dataUrl(pixels) })).toBe("png_dimensions")
    expect(code({ mime: "image/png", url: `data:image/png;base64,${"A".repeat(30 * 1024 * 1024)}` })).toBe("too_large")
    expect(code({ mime: 1, url: dataUrl(good) })).toBe("mime_not_png")
    expect(code({ mime: "image/png", url: undefined })).toBe("url_missing")
  })

  test("reduces filenames to an inert stem", () => {
    expect(AttachmentExport.safeStem("../../etc/passwd")).toBe("passwd")
    expect(AttachmentExport.safeStem("..\\..\\evil.png")).toBe("evil")
    expect(AttachmentExport.safeStem("截图 2025/01.png")).toBe("01")
    expect(AttachmentExport.safeStem("a\0b\nc.png")).toBe("a_b_c")
    expect(AttachmentExport.safeStem(".hidden")).toBe("hidden")
    expect(AttachmentExport.safeStem("")).toBe("attachment")
    expect(AttachmentExport.safeStem(undefined)).toBe("attachment")
    expect(AttachmentExport.safeStem("x".repeat(500)).length).toBe(64)
  })
})

// ---------------------------------------------------------------------------
// Tool behaviour against real session storage
// ---------------------------------------------------------------------------

describe("tool.attachment_export", () => {
  it.instance("lists parent user attachment candidates without decoding, writing or leaking payloads", () =>
    Effect.gen(function* () {
      const { def, store } = yield* setup()
      const image = png(4, 5, 7)
      const malformed = "data:image/png;base64,not-a-valid-payload!!"
      const { session, assistant, user } = yield* turn([
        { filename: "shot.png", url: dataUrl(image) },
        { filename: "photo.jpg", mime: "image/jpeg", url: dataUrl(image, "image/jpeg") },
        { filename: "doc.png", url: "file:///etc/passwd" },
        { filename: "malformed.png", url: malformed },
      ])
      const asked: Asked[] = []
      const result = yield* def.execute({ action: "list" }, context(session.id, assistant.id, asked))
      const parsed = JSON.parse(result.output) as { attachments: Array<Record<string, unknown>> }
      expect(parsed.attachments.map((item) => item.part_id)).toEqual(user.parts)
      expect(parsed.attachments[0]).toMatchObject({ name: "shot.png", mime: "image/png" })
      expect(parsed.attachments[1]).toMatchObject({ mime: "image/jpeg" })
      // The malformed payload still qualifies on metadata alone.
      expect(parsed.attachments.map((item) => item.candidate)).toEqual([true, false, false, true])
      expect(asked).toHaveLength(1)
      expect(asked[0]).toMatchObject({ permission: "attachment_export", patterns: ["list"], always: ["list"] })
      expect(yield* store.root()).toBeUndefined()
      const serialized = JSON.stringify({ result, asked })
      for (const field of ["bytes", "width", "height", "sha256", "path"]) {
        expect(result.output).not.toContain(`"${field}"`)
        expect(serialized).not.toContain(`"${field}"`)
      }
      expect(serialized).not.toContain(BASE64_PROBE(image))
      expect(serialized).not.toContain("base64")
      expect(serialized).not.toContain("not-a-valid-payload")
      expect(serialized).not.toContain("/etc/passwd")
    }),
  )

  it.instance("reuses paths for concurrent and repeated exports but separates same-named parts", () =>
    Effect.gen(function* () {
      const { def, base, store } = yield* setup()
      const first = png(2, 2, 1)
      const second = png(3, 3, 2)
      const { session, assistant, user } = yield* turn([
        { filename: "image.png", url: dataUrl(first) },
        { filename: "image.png", url: dataUrl(second) },
      ])
      const exportPart = Effect.fnUntraced(function* (id: PartID) {
        const asked: Asked[] = []
        const result = yield* def.execute({ action: "export", part_id: id }, context(session.id, assistant.id, asked))
        const { exports } = JSON.parse(result.output) as { exports: Array<{ part_id: string; path: string }> }
        expect(exports).toHaveLength(1)
        const [item] = exports
        if (!item) throw new Error("missing export")
        expect(item.part_id).toBe(id)
        expect(asked).toHaveLength(1)
        expect(asked[0]).toMatchObject({
          permission: "attachment_export",
          patterns: [`export:${id}`],
          always: ["export:*"],
        })
        const serialized = JSON.stringify({ result, asked })
        expect(serialized).not.toContain(BASE64_PROBE(first))
        expect(serialized).not.toContain(BASE64_PROBE(second))
        expect(serialized).not.toContain("data:")
        return item.path
      })
      const [firstID, secondID] = user.parts
      if (!firstID || !secondID) throw new Error("missing attachment parts")
      const ids = [firstID, secondID, firstID, secondID, firstID, secondID, firstID, secondID]
      const paths = yield* Effect.forEach(ids, exportPart, { concurrency: "unbounded" })
      const [a, b] = paths
      if (!a || !b) throw new Error("missing export paths")
      expect(a).not.toBe(b)
      expect(paths).toEqual([a, b, a, b, a, b, a, b])
      expect(yield* exportPart(firstID)).toBe(a)
      const root = yield* store.root()
      if (!root) throw new Error("missing export root")
      expect(root.startsWith(base + path.sep)).toBe(true)
      for (const [file, original] of [
        [a, first],
        [b, second],
      ] as const) {
        expect(path.basename(file)).toBe("image.png")
        expect(path.dirname(path.dirname(file))).toBe(root)
        expect(yield* Effect.promise(() => fs.readFile(file))).toEqual(original)
        if (process.platform !== "win32") {
          expect((yield* Effect.promise(() => fs.stat(file))).mode & 0o777).toBe(0o600)
          expect((yield* Effect.promise(() => fs.stat(path.dirname(file)))).mode & 0o777).toBe(0o700)
        }
      }
      if (process.platform !== "win32") {
        expect((yield* Effect.promise(() => fs.stat(root))).mode & 0o777).toBe(0o700)
      }
      expect((yield* store.entries()).map((entry) => entry.path).sort()).toEqual([a, b].sort())
      expect(yield* exportDirs(base)).toHaveLength(2)
    }),
  )

  it.instance("rejects malicious part ids, paths and URLs before writing anything", () =>
    Effect.gen(function* () {
      const { def, base } = yield* setup()
      const { session, assistant } = yield* turn([{ filename: "image.png", url: dataUrl(png(2, 2)) }])
      const asked: Asked[] = []
      const ctx = context(session.id, assistant.id, asked)
      for (const part_id of [
        "../../etc/passwd",
        "/etc/passwd",
        "file:///etc/passwd",
        dataUrl(png(1, 1)),
        "prt_" + "a".repeat(65),
        "prt_abc/../../x",
        "",
        [PartID.ascending()],
        PartID.ascending(),
      ]) {
        const exit = yield* run(def, { action: "export", part_id }, ctx)
        expect(Exit.isFailure(exit)).toBe(true)
      }
      expect(Exit.isFailure(yield* run(def, { action: "export" }, ctx))).toBe(true)
      expect(Exit.isFailure(yield* run(def, { action: "list", part_id: PartID.ascending() }, ctx))).toBe(true)
      expect(Exit.isFailure(yield* run(def, { action: "read", path: "/etc/passwd" }, ctx))).toBe(true)
      expect(asked).toEqual([])
      expect(yield* exportDirs(base)).toEqual([])
    }),
  )

  it.instance("asks before rejecting non-PNG, mismatched and malformed attachments in the trusted message", () =>
    Effect.gen(function* () {
      const { def, base } = yield* setup()
      const good = png(2, 2)
      const crc = Buffer.from(good)
      crc[20] ^= 0xff
      const { session, assistant, user } = yield* turn([
        { filename: "b.png", mime: "image/jpeg", url: dataUrl(good, "image/jpeg") },
        { filename: "c.png", url: dataUrl(good, "image/jpeg") },
        { filename: "d.png", url: "file:///etc/passwd" },
        { filename: "e.png", url: dataUrl(crc) },
        { filename: "f.png", url: `data:image/png;base64,${good.toString("base64")}!!` },
      ])
      const asked: Asked[] = []
      for (const id of user.parts) {
        const exit = yield* run(def, { action: "export", part_id: id }, context(session.id, assistant.id, asked))
        expect(Exit.isFailure(exit)).toBe(true)
        expect(failureText(exit)).not.toContain(BASE64_PROBE(good))
        expect(failureText(exit)).not.toContain("file:///etc/passwd")
      }
      expect(asked.map((request) => request.patterns)).toEqual(user.parts.map((id) => [`export:${id}`]))
      expect(JSON.stringify(asked)).not.toContain(BASE64_PROBE(good))
      expect(JSON.stringify(asked)).not.toContain("file:///etc/passwd")
      expect(yield* exportDirs(base)).toEqual([])
    }),
  )

  it.instance("rejects other messages, other sessions, subagent sessions and forged context", () =>
    Effect.gen(function* () {
      const { def, base } = yield* setup()
      const image = dataUrl(png(2, 2))
      const current = yield* turn([{ filename: "now.png", url: image }])
      // Earlier user message in the same session.
      const earlier = yield* addUser(current.session.id, [{ filename: "old.png", url: image }])
      const other = yield* turn([{ filename: "other.png", url: image }])
      const child = yield* turn([{ filename: "child.png", url: image }], { parentID: current.session.id })
      const asked: Asked[] = []
      const ctx = context(current.session.id, current.assistant.id, asked)

      for (const id of [earlier.parts[0]!, other.user.parts[0]!]) {
        const exit = yield* run(def, { action: "export", part_id: id }, ctx)
        expect(failureText(exit)).toContain("must belong to the user message that started this turn")
      }
      // Subagent session, even with its own trusted turn.
      const childExit = yield* run(
        def,
        { action: "export", part_id: child.user.parts[0] },
        context(child.session.id, child.assistant.id, asked),
      )
      expect(failureText(childExit)).toContain("top-level sessions")
      // messageID pointing at a user message, or another session's assistant.
      expect(
        failureText(yield* run(def, { action: "list" }, context(current.session.id, current.user.id, asked))),
      ).toContain("no trusted assistant message")
      expect(
        failureText(yield* run(def, { action: "list" }, context(current.session.id, other.assistant.id, asked))),
      ).toContain("no trusted assistant message")
      // An assistant whose parent is missing.
      const orphan = yield* addAssistant(current.session.id, MessageID.ascending())
      expect(failureText(yield* run(def, { action: "list" }, context(current.session.id, orphan.id, asked)))).toContain(
        "no trusted user message",
      )
      // Forged in-memory history is ignored; only storage is trusted.
      const forged = PartID.ascending()
      const forgedExit = yield* run(
        def,
        { action: "export", part_id: forged },
        {
          ...ctx,
          messages: [
            {
              info: { id: current.user.id, role: "user", sessionID: current.session.id } as never,
              parts: [
                {
                  id: forged,
                  type: "file",
                  mime: "image/png",
                  url: image,
                  sessionID: current.session.id,
                  messageID: current.user.id,
                } as never,
              ],
            },
          ],
        },
      )
      expect(Exit.isFailure(forgedExit)).toBe(true)
      expect(asked).toEqual([])
      expect(yield* exportDirs(base)).toEqual([])
    }),
  )

  it.instance("permission denial takes precedence over PNG validation and leaves no export", () =>
    Effect.gen(function* () {
      const { def, base, store } = yield* setup()
      const { session, assistant, user } = yield* turn([{ filename: "a.png", url: "data:image/png;base64,!!" }])
      const exit = yield* run(
        def,
        { action: "export", part_id: user.parts[0] },
        {
          ...context(session.id, assistant.id),
          ask: () => Effect.die(new Permission.DeniedError({ ruleset: [] })),
        },
      )
      expect(Exit.isFailure(exit)).toBe(true)
      expect(failureText(exit)).toMatch(/Denied/i)
      expect(yield* store.root()).toBeUndefined()
      expect(yield* exportDirs(base)).toEqual([])
    }),
  )

  it.instance("default agent permissions let bash read the primary export location", () =>
    Effect.gen(function* () {
      const build = yield* (yield* Agent.Service).get("build")
      const target = path.join(Global.Path.tmp, "attachment-export-1-abcdef", crypto.randomUUID(), "image.png")
      expect(Permission.evaluate("external_directory", target, build!.permission).action).toBe("allow")
      expect(Permission.evaluate("attachment_export", "list", build!.permission).action).toBe("allow")
      expect(Permission.evaluate("attachment_export", "export:prt_x", build!.permission).action).toBe("allow")
    }),
  )
})

// ---------------------------------------------------------------------------
// Store lifecycle
// ---------------------------------------------------------------------------

describe("AttachmentExport store lifecycle", () => {
  const scoped = <A, E>(body: (base: string) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.acquireUseRelease(tmpBase(), body, (base) => cleanup(base)))

  test("purges only expired ready exports and enforces capacity", () =>
    scoped((base) =>
      Effect.gen(function* () {
        let now = 1_000
        const store = AttachmentExport.makeStore({
          bases: [base],
          registerExit: false,
          ttlMs: 100,
          maxEntries: 2,
          now: () => now,
        })
        const a = yield* store.write({ bytes: png(1, 1), stem: "a" })
        now += 50
        const b = yield* store.write({ bytes: png(1, 1), stem: "b" })
        expect(Exit.isFailure(yield* store.write({ bytes: png(1, 1), stem: "c" }).pipe(Effect.exit))).toBe(true)
        now += 60
        const c = yield* store.write({ bytes: png(1, 1), stem: "c" })
        expect(
          yield* Effect.promise(() =>
            fs.access(a.path).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false)
        expect(
          yield* Effect.promise(() =>
            fs.access(b.path).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(true)
        expect(
          yield* Effect.promise(() =>
            fs.access(c.path).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(true)
        store.disposeSync()
        expect(yield* Effect.promise(() => fs.readdir(base))).toEqual([])
      }),
    ))

  test("interruption never leaves a partial export behind", () =>
    scoped((base) =>
      Effect.gen(function* () {
        const store = AttachmentExport.makeStore({ bases: [base], registerExit: false })
        const big = Buffer.alloc(8 * 1024 * 1024, 1)
        for (let i = 0; i < 5; i++) {
          const fiber = yield* Effect.forkChild(store.write({ bytes: big, stem: `big${i}` }))
          yield* Effect.yieldNow
          yield* Fiber.interrupt(fiber)
        }
        const entries = yield* store.entries()
        expect(entries.every((entry) => entry.ready)).toBe(true)
        const root = yield* store.root()
        const dirs = root ? yield* Effect.promise(() => fs.readdir(root)) : []
        expect(dirs.sort()).toEqual(entries.map((entry) => entry.id).sort())
        for (const entry of entries) {
          expect((yield* Effect.promise(() => fs.stat(entry.path))).size).toBe(big.byteLength)
        }
        store.disposeSync()
      }),
    ))

  for (const operation of ["purgeExpired", "disposeSync"] as const) {
    for (const replacement of ["root", "child"] as const) {
      test(`${operation} leaves the sentinel behind a replaced ${replacement} directory untouched`, () =>
        scoped((base) =>
          Effect.gen(function* () {
            let now = 1_000
            const store = AttachmentExport.makeStore({
              bases: [base],
              registerExit: false,
              ttlMs: 100,
              now: () => now,
            })
            const bytes = png(1, 1)
            const file = yield* store.write({ bytes, stem: "image" })
            const root = yield* store.root()
            if (!root) throw new Error("missing export root")
            const replaced = replacement === "root" ? root : path.dirname(file.path)
            const moved = path.join(base, "moved")
            const outside = path.join(base, "outside")
            const relative = path.relative(replaced, file.path)
            // Mirror the tracked file's location so cleanup using stale paths would hit the sentinel.
            const sentinel = path.join(outside, relative)
            yield* Effect.promise(async () => {
              await fs.mkdir(path.dirname(sentinel), { recursive: true, mode: 0o700 })
              await fs.writeFile(sentinel, "keep", { mode: 0o600 })
              await fs.rename(replaced, moved)
              await fs.symlink(outside, replaced, "junction")
            })
            now += 101
            if (operation === "purgeExpired") yield* store.purgeExpired()
            else store.disposeSync()

            expect(yield* Effect.promise(() => fs.readFile(sentinel, "utf8"))).toBe("keep")
            expect(yield* Effect.promise(() => fs.readFile(path.join(moved, relative)))).toEqual(bytes)
          }),
        ))
    }
  }

  test("refuses to reuse a root that was swapped for a symlink", () =>
    scoped((base) =>
      Effect.gen(function* () {
        const outside = path.join(base, "outside")
        const store = AttachmentExport.makeStore({ bases: [base], registerExit: false })
        const first = yield* store.write({ bytes: png(1, 1), stem: "a" })
        const root = (yield* store.root())!
        yield* Effect.promise(async () => {
          await fs.mkdir(outside, { mode: 0o700 })
          await fs.rename(root, root + ".moved")
          await fs.symlink(outside, root)
        })
        const second = yield* store.write({ bytes: png(1, 1), stem: "b" })
        expect(second.path.startsWith(root + path.sep)).toBe(false)
        expect(yield* Effect.promise(() => fs.readdir(outside))).toEqual([])
        expect(
          (yield* Effect.promise(() =>
            fs.readFile(path.join(root + ".moved", path.basename(path.dirname(first.path)), "a.png")),
          )).byteLength,
        ).toBe(first.bytes)
        store.disposeSync()
      }),
    ))

  test("rejects a base directory that is a symlink or writable by others", () =>
    scoped((base) =>
      Effect.gen(function* () {
        const real = path.join(base, "real")
        const link = path.join(base, "link")
        const open = path.join(base, "open")
        yield* Effect.promise(async () => {
          await fs.mkdir(real, { mode: 0o700 })
          await fs.symlink(real, link)
          await fs.mkdir(open)
          await fs.chmod(open, 0o777)
        })
        const store = AttachmentExport.makeStore({ bases: [link, open], registerExit: false })
        expect(Exit.isFailure(yield* store.write({ bytes: png(1, 1), stem: "a" }).pipe(Effect.exit))).toBe(true)
        expect(yield* Effect.promise(() => fs.readdir(real))).toEqual([])
        expect(yield* Effect.promise(() => fs.readdir(open))).toEqual([])
      }),
    ))
})

// ---------------------------------------------------------------------------
// Real SessionTools wiring with the real Permission service
// ---------------------------------------------------------------------------

const model: Provider.Model = {
  id: ModelID.make("test-model"),
  providerID: ProviderID.make("test"),
  api: { id: "test-model", url: "https://example.invalid/v1", npm: "@ai-sdk/openai-compatible" },
  name: "Test Model",
  capabilities: {
    temperature: false,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: true, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 100000, output: 10000 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2025-01-01",
}

const pluginLayer = Layer.succeed(
  Plugin.Service,
  Plugin.Service.of({
    init: () => Effect.void,
    trigger: ((_name: unknown, _input: unknown, output: unknown) =>
      Effect.succeed(output)) as Plugin.Interface["trigger"],
    list: () => Effect.succeed([]),
    listHookControls: () => Effect.succeed([]),
    setHookControl: () => Effect.succeed([]),
  }),
)

const mcpLayer = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: {} }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unused"),
    authenticate: () => Effect.die("unused"),
    finishAuth: () => Effect.die("unused"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated"),
  }),
)

const wired = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    Session.defaultLayer,
    Truncate.defaultLayer,
    Permission.defaultLayer,
    pluginLayer,
    mcpLayer,
  ),
)

type Executable = {
  execute: (input: unknown, options: { toolCallId: string; abortSignal: AbortSignal }) => Promise<any>
}

for (const action of ["allow", "deny"] as const) {
  wired.instance(`SessionTools wiring honours a session ${action} rule for attachment_export`, () =>
    Effect.gen(function* () {
      const { def, base } = yield* setup()
      const sessions = yield* Session.Service
      const image = png(2, 2)
      const { session, assistant, user } = yield* turn([{ filename: "a.png", url: dataUrl(image) }])
      yield* sessions.setPermission({
        sessionID: session.id,
        permission: [{ permission: "attachment_export", pattern: "export:*", action }],
      })
      const current = yield* sessions.get(session.id)
      const completed: unknown[] = []
      const failed: unknown[] = []
      const tools = yield* SessionTools.resolve({
        getSession: sessions.get,
        agent: {
          name: "build",
          mode: "primary",
          options: {},
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        } as Agent.Info,
        model,
        session: current,
        processor: {
          message: assistant,
          startToolCall: () => Effect.succeed(undefined),
          updateToolCall: () => Effect.succeed(undefined),
          completeToolCall: (_id, output) => Effect.sync(() => void completed.push(output)),
          failToolCall: (_id, error) => Effect.sync(() => (failed.push(error), true)),
          captureToolFiles: (_tool, work) => work.pipe(Effect.map((value) => ({ value, files: [] }))),
        },
        bypassAgentCheck: false,
        messages: [],
        promptOps: {
          cancel: () => Effect.void,
          resolvePromptParts: () => Effect.succeed([]),
          prompt: () => Effect.die("unused"),
          loop: () => Effect.die("unused"),
        },
      }).pipe(
        Effect.provideService(
          ToolRegistry.Service,
          ToolRegistry.Service.of({
            ids: () => Effect.succeed([def.id]),
            all: () => Effect.succeed([def]),
            named: () => Effect.die("unused"),
            invalidate: () => Effect.void,
            tools: () => Effect.succeed([def]),
          }),
        ),
      )
      const tool = tools.attachment_export as unknown as Executable
      expect(tool).toBeDefined()
      const result = yield* Effect.tryPromise(() =>
        tool.execute(
          { action: "export", part_id: user.parts[0] },
          { toolCallId: "call_export", abortSignal: new AbortController().signal },
        ),
      ).pipe(Effect.timeout("2 seconds"), Effect.exit)
      expect(yield* (yield* Permission.Service).list()).toEqual([])
      if (action === "deny") {
        expect(Exit.isFailure(result)).toBe(true)
        // The real Permission service rejected the request (no pending prompt, no write).
        expect(failureText(result)).toMatch(/Denied|deny|rule/i)
        expect(yield* exportDirs(base)).toEqual([])
        return
      }
      expect(Exit.isSuccess(result)).toBe(true)
      const output = Exit.isSuccess(result) ? result.value : undefined
      const { exports } = JSON.parse(output.output) as { exports: Array<{ part_id: string; path: string }> }
      expect(exports).toHaveLength(1)
      const [exported] = exports
      if (!exported) throw new Error("missing export")
      expect(exported.part_id).toBe(user.parts[0])
      expect(yield* Effect.promise(() => fs.readFile(exported.path))).toEqual(image)
      expect(JSON.stringify(completed)).not.toContain(BASE64_PROBE(image))
    }),
  )
}
