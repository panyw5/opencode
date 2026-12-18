import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, expect, mock, test } from "bun:test"

mock.module("electron", () => ({ app: { getPath: () => tmpdir() } }))
mock.module("./logging", () => ({ write: () => {} }))
mock.module("./store", () => ({
  getStore: () => {
    throw new Error("Prompt history tests disable legacy migration")
  },
}))

const { PromptHistoryStore } = await import("./prompt-history")

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "opencode-prompt-history-"))
  roots.push(root)
  return { root, store: new PromptHistoryStore(root, false) }
}

const image = (id: string, data = "aGVsbG8=") => ({
  type: "image",
  id,
  filename: "proof.png",
  mime: "image/png",
  dataUrl: `data:image/png;base64,${data}`,
})

const entry = (text: string, images: ReturnType<typeof image>[] = []) =>
  JSON.stringify({
    prompt: [{ type: "text", content: text, start: 0, end: text.length }, ...images],
    comments: [],
  })

describe("PromptHistoryStore", () => {
  test("stores draft images as scoped binary files and retains them across store instances", async () => {
    const { root, store } = await setup()
    const scope = "C:\\workspace\\project/../session"
    const hash = await store.saveDraftImage(scope, image("first").dataUrl)
    expect(await store.saveDraftImage(scope, image("second").dataUrl)).toBe(hash)
    expect(await store.saveDraftImage("other scope", image("third").dataUrl)).toBe(hash)
    expect(hash).toMatch(/^[a-f0-9]{64}$/)

    const folders = await readdir(join(root, "drafts"))
    expect(folders).toHaveLength(2)
    for (const folder of folders) {
      expect(folder).toMatch(/^[a-f0-9]{64}$/)
      expect(await readdir(join(root, "drafts", folder))).toEqual([hash])
      expect(await readFile(join(root, "drafts", folder, hash), "utf8")).toBe("hello")
    }

    const reopened = new PromptHistoryStore(root, false)
    expect(await reopened.readDraftImage(scope, hash)).toBe("aGVsbG8=")
    await reopened.append("normal", entry("sent", [image("history")]))
    await reopened.removeDraftImages(scope, [hash, hash])
    await reopened.removeDraftImages(scope, [hash])
    await expect(reopened.readDraftImage(scope, hash)).rejects.toThrow("ENOENT")
    expect(await reopened.readDraftImage("other scope", hash)).toBe("aGVsbG8=")
    expect((await reopened.page("normal", 0, 1)).entries[0]).toContain(image("history").dataUrl)
  })

  test("rejects invalid draft image hashes before reading or removing files", async () => {
    const { store } = await setup()
    const hash = await store.saveDraftImage("draft", image("first").dataUrl)
    await expect(store.readDraftImage("draft", "../index.json")).rejects.toThrow("Invalid draft image hash")
    await expect(store.removeDraftImages("draft", [hash, "../index.json"])).rejects.toThrow("Invalid draft image hash")
    expect(await store.readDraftImage("draft", hash)).toBe("aGVsbG8=")
  })

  test("stores image bytes outside entry JSON and hydrates them on page load", async () => {
    const { root, store } = await setup()
    await store.append("normal", entry("hello", [image("first")]))

    const files = await readdir(join(root, "entries"))
    expect(files).toHaveLength(1)
    const raw = await readFile(join(root, "entries", files[0]!), "utf8")
    expect(raw).not.toContain("aGVsbG8=")
    expect(raw).toContain("historyImage")

    const page = await store.page("normal", 0, 20)
    expect(page.entries).toHaveLength(1)
    expect(page.entries[0]).toContain("data:image/png;base64,aGVsbG8=")
  })

  test("deduplicates identical image content and consecutive prompts despite transient image ids", async () => {
    const { root, store } = await setup()
    expect((await store.append("normal", entry("same", [image("first")]))).added).toBe(true)
    expect((await store.append("normal", entry("same", [image("second")]))).added).toBe(false)
    expect(await readdir(join(root, "images"))).toHaveLength(1)
    expect((await store.inspect()).normal).toBe(1)
  })

  test("loads fixed-size pages instead of returning the complete history", async () => {
    const { store } = await setup()
    for (let index = 0; index < 25; index += 1) await store.append("normal", entry(`prompt-${index}`))

    const first = await store.page("normal", 0, 20)
    expect(first.entries).toHaveLength(20)
    expect(first.nextOffset).toBe(20)
    expect(first.hasMore).toBe(true)

    const second = await store.page("normal", first.nextOffset, 20)
    expect(second.entries).toHaveLength(5)
    expect(second.hasMore).toBe(false)
  })
})
