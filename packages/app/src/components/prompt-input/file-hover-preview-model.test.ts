import { describe, expect, test } from "bun:test"
import {
  buildHoverPreviewData,
  classifyHoverPreviewKind,
  MAX_PREVIEW_LINE_CHARS,
  MAX_PREVIEW_LINES,
} from "./file-hover-preview-model"

describe("classifyHoverPreviewKind", () => {
  test("classifies text and source code files as text", () => {
    expect(classifyHoverPreviewKind("src/index.ts")).toBe("text")
    expect(classifyHoverPreviewKind("README.md")).toBe("text")
    expect(classifyHoverPreviewKind("packages/app/package.json")).toBe("text")
    expect(classifyHoverPreviewKind("Makefile")).toBe("text")
    expect(classifyHoverPreviewKind(".gitignore")).toBe("text")
    expect(classifyHoverPreviewKind("v1.0/Dockerfile")).toBe("text")
    expect(classifyHoverPreviewKind("script.py")).toBe("text")
  })

  test("classifies web-renderable images and svg", () => {
    expect(classifyHoverPreviewKind("assets/logo.png")).toBe("image")
    expect(classifyHoverPreviewKind("photo.JPG")).toBe("image")
    expect(classifyHoverPreviewKind("banner.webp")).toBe("image")
    expect(classifyHoverPreviewKind("icon.svg")).toBe("svg")
  })

  test("excludes directories, pdf, media, archives, and binary files", () => {
    expect(classifyHoverPreviewKind("src/")).toBe("none")
    expect(classifyHoverPreviewKind("docs/guide.pdf")).toBe("none")
    expect(classifyHoverPreviewKind("audio/clip.mp3")).toBe("none")
    expect(classifyHoverPreviewKind("video/demo.mp4")).toBe("none")
    expect(classifyHoverPreviewKind("bundle.zip")).toBe("none")
    expect(classifyHoverPreviewKind("app.wasm")).toBe("none")
    expect(classifyHoverPreviewKind("data.sqlite")).toBe("none")
    expect(classifyHoverPreviewKind("sheet.xlsx")).toBe("none")
    expect(classifyHoverPreviewKind("")).toBe("none")
    expect(classifyHoverPreviewKind(undefined)).toBe("none")
  })
})

describe("buildHoverPreviewData", () => {
  test("builds text preview and truncates long files and long lines", () => {
    const manyLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n"
    const res = buildHoverPreviewData("text", { type: "text", content: manyLines })
    expect(res).toEqual({
      kind: "text",
      lines: Array.from({ length: MAX_PREVIEW_LINES }, (_, i) => `line ${i + 1}`),
      totalLines: 30,
      truncated: true,
      empty: false,
    })

    const longLine = "a".repeat(MAX_PREVIEW_LINE_CHARS + 20)
    const longRes = buildHoverPreviewData("text", { type: "text", content: longLine })
    expect(longRes?.kind).toBe("text")
    if (longRes?.kind === "text") {
      expect(longRes.truncated).toBe(true)
      expect(longRes.lines[0]?.length).toBe(MAX_PREVIEW_LINE_CHARS + 1)
      expect(longRes.lines[0]?.endsWith("…")).toBe(true)
    }
  })

  test("handles empty text files", () => {
    expect(buildHoverPreviewData("text", { type: "text", content: "" })).toEqual({
      kind: "text",
      lines: [],
      totalLines: 0,
      truncated: false,
      empty: true,
    })
  })

  test("rejects binary or NUL-byte or base64 content for text kind", () => {
    expect(buildHoverPreviewData("text", { type: "binary", content: "" })).toBeUndefined()
    expect(buildHoverPreviewData("text", { type: "text", content: "abc\u0000def" })).toBeUndefined()
    expect(
      buildHoverPreviewData("text", { type: "text", content: "AQID", encoding: "base64", mimeType: "application/octet-stream" }),
    ).toBeUndefined()
  })

  test("builds image and svg data URLs", () => {
    const png = buildHoverPreviewData("image", {
      type: "text",
      content: "iVBORw0KGgo=",
      encoding: "base64",
      mimeType: "image/png",
    })
    expect(png).toEqual({
      kind: "image",
      src: "data:image/png;base64,iVBORw0KGgo=",
      mimeType: "image/png",
    })

    const svg = buildHoverPreviewData("svg", {
      type: "text",
      content: "<svg></svg>",
      mimeType: "image/svg+xml",
    })
    expect(svg).toEqual({
      kind: "image",
      src: "data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E",
      mimeType: "image/svg+xml",
    })
  })
})
