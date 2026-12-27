import { describe, expect, test } from "bun:test"
import { draftImageCodec } from "./prompt-draft-images"
import type { ImageAttachmentPart, Prompt } from "./prompt"

const image: ImageAttachmentPart = {
  type: "image",
  id: "img",
  filename: "a.png",
  mime: "image/png",
  dataUrl: "data:image/png;base64,YQ==",
}

function setup() {
  const writes: string[] = []
  const images = {
    async save(scope: string, url: string) {
      writes.push(url)
      return url.split(",")[1]!
    },
    async read(scope: string, hash: string) {
      if (hash === "missing") throw new Error("missing")
      return hash
    },
  }
  return { writes, codec: draftImageCodec(images, "scope") }
}

describe("prompt draft images", () => {
  test("a checked-out message survives a restart with attachment bytes outside the journal", async () => {
    const state = { prompt: [], recovery: [{ id: "m", parts: [image], uncertain: true, items: [{ type: "file" }] }] }
    const raw = JSON.stringify(await setup().codec.encode(state))
    expect(raw).not.toContain("dataUrl")
    expect(await setup().codec.decode(JSON.parse(raw))).toEqual(state)
  })
  test("keeps bytes out of every text update and restores the complete draft", async () => {
    const { writes, codec } = setup()
    const draft = { prompt: [image] as Prompt, context: { items: [] }, cursor: 2 }
    for (let i = 0; i < 100; i++) {
      draft.prompt = [{ type: "text", content: "中文".repeat(i), start: 0, end: i * 2 }, { ...image }]
      await codec.encode(draft)
    }
    const raw = JSON.stringify(await codec.encode(draft))
    expect(raw).not.toContain("dataUrl")
    expect(writes).toEqual([image.dataUrl])
    const reopened = setup()
    const restored = await reopened.codec.decode(JSON.parse(raw))
    expect(restored).toEqual(draft)
    await reopened.codec.encode(restored)
    expect(reopened.writes).toEqual([])
  })

  test("accepts legacy data URLs and rewrites changed or removed attachments", async () => {
    const { writes, codec } = setup()
    const draft = await codec.decode({ prompt: [image] })
    await codec.encode(draft)
    const updated = { ...image, dataUrl: "data:image/png;base64,Yg==" }
    await codec.encode({ prompt: [updated] })
    await codec.encode({ prompt: [] })
    await codec.encode(draft)
    expect(writes).toEqual([image.dataUrl, updated.dataUrl, image.dataUrl])
  })

  test("one missing file does not discard the rest of the draft", async () => {
    const { codec } = setup()
    const text = { type: "text", content: "消息", start: 0, end: 2 }
    const raw = JSON.stringify({ prompt: [text, { type: "image", draftImage: "missing" }, image] })
    expect((await codec.decode(JSON.parse(raw))).prompt).toEqual([text, image])
  })
})
