import { describe, expect, test } from "bun:test"
import type { FilePart } from "@opencode-ai/sdk/v2"
import {
  attached,
  clampAttachmentCarouselOffset,
  inline,
  kind,
  lineReferences,
  USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE,
} from "./message-file"

function file(part: Partial<FilePart> = {}): FilePart {
  return {
    id: "part_1",
    sessionID: "ses_1",
    messageID: "msg_1",
    type: "file",
    mime: "text/plain",
    url: "file:///repo/README.txt",
    filename: "README.txt",
    ...part,
  }
}

describe("message-file", () => {
  test("keeps single lines and multiple selections from the same file in message order", () => {
    const single = file({ url: "file:///repo/VOA.m?start=708&end=708", filename: "VOA.m" })
    const multiple = file({ url: "file:///repo/VOA.m?start=710&end=714", filename: "VOA.m" })
    expect(lineReferences([single, multiple])).toEqual([
      { file: single, range: ":708" },
      { file: multiple, range: ":710-714" },
    ])
  })

  test("skips inline mentions, whole files, other attachments and invalid line ranges", () => {
    const source = {
      type: "file",
      path: "/repo/README.txt",
      text: { value: "@README.txt", start: 0, end: 11 },
    } as const
    expect(
      lineReferences([
        file({ source, url: "file:///repo/README.txt?start=1&end=2" }),
        file(),
        file({ url: "data:text/plain,?start=1&end=2" }),
        file({ url: "file:///repo/README.txt?start=0&end=2" }),
        file({ url: "file:///repo/README.txt?start=5&end=2" }),
        file({ url: "file:///repo/README.txt?start=abc" }),
      ]),
    ).toEqual([])
  })

  test("treats data URLs as attachments", () => {
    expect(attached(file({ url: "data:text/plain;base64,SGVsbG8=" }))).toBe(true)
    expect(attached(file())).toBe(false)
  })

  test("treats only non-attachment source ranges as inline references", () => {
    expect(
      inline(
        file({
          source: {
            type: "file",
            path: "/repo/README.txt",
            text: { value: "@README.txt", start: 0, end: 11 },
          },
        }),
      ),
    ).toBe(true)

    expect(
      inline(
        file({
          url: "data:text/plain;base64,SGVsbG8=",
          source: {
            type: "file",
            path: "/repo/README.txt",
            text: { value: "@README.txt", start: 0, end: 11 },
          },
        }),
      ),
    ).toBe(false)
  })

  test("separates image and file attachment kinds", () => {
    expect(kind(file({ mime: "image/png" }))).toBe("image")
    expect(kind(file({ mime: "application/pdf" }))).toBe("file")
  })

  test("clamps image attachment carousel offset within valid window bounds", () => {
    expect(USER_MESSAGE_IMAGE_ATTACHMENT_VISIBLE).toBe(5)
    expect(clampAttachmentCarouselOffset(0, 5)).toBe(0)
    expect(clampAttachmentCarouselOffset(2, 5)).toBe(0)
    expect(clampAttachmentCarouselOffset(-1, 7)).toBe(0)
    expect(clampAttachmentCarouselOffset(1, 7)).toBe(1)
    expect(clampAttachmentCarouselOffset(2, 7)).toBe(2)
    expect(clampAttachmentCarouselOffset(5, 7)).toBe(2)
  })
})
