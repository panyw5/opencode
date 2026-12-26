import { describe, expect, test } from "bun:test"
import { checksum } from "@opencode-ai/core/util/encode"
import {
  FILE_EDIT_MAX_BYTES,
  fileDraftOnDiskChange,
  fileEditable,
  fileLineSeparator,
  fileTabDefaultMode,
  fileTabModes,
  fileTextRevision,
  previewBlockForLine,
  utf8Length,
} from "./file-edit-model"

describe("file edit model", () => {
  test("revision matches the server token", () => {
    expect(fileTextRevision("# Notes\n")).toBe(`8:${checksum("# Notes\n")}`)
    expect(fileTextRevision("")).toBe("0:0")
  })

  test("the editor replaces the source view whenever the text is editable", () => {
    expect(fileTabModes({ rendered: true, editable: true })).toEqual(["preview", "edit"])
    expect(fileTabModes({ rendered: true, editable: false })).toEqual(["preview", "source"])
    expect(fileTabModes({ rendered: false, editable: true })).toEqual(["edit"])
    expect(fileTabModes({ rendered: false, editable: false })).toEqual(["source"])
    expect(fileTabDefaultMode({ rendered: true, editable: true })).toBe("preview")
    expect(fileTabDefaultMode({ rendered: false, editable: true })).toBe("edit")
    expect(fileTabDefaultMode({ rendered: false, editable: false })).toBe("source")
  })

  test("only plain text within the write limit is editable", () => {
    const base = { type: "text" as const, encoding: undefined, media: undefined, size: 10 }
    expect(fileEditable(base)).toBe(true)
    expect(fileEditable({ ...base, type: "binary" })).toBe(false)
    expect(fileEditable({ ...base, encoding: "base64" })).toBe(false)
    expect(fileEditable({ ...base, media: "image" })).toBe(false)
    expect(fileEditable({ ...base, media: "svg" })).toBe(true)
    expect(fileEditable({ ...base, size: FILE_EDIT_MAX_BYTES + 1 })).toBe(false)
  })

  test("utf8 length counts multi-byte characters", () => {
    expect(utf8Length("abc")).toBe(3)
    expect(utf8Length("é")).toBe(2)
    expect(utf8Length("中文")).toBe(6)
    expect(utf8Length("😀")).toBe(4)
    expect(utf8Length("中文😀a")).toBe(new TextEncoder().encode("中文😀a").length)
  })

  test("line separator keeps CRLF files CRLF", () => {
    expect(fileLineSeparator("a\r\nb\r\n")).toBe("\r\n")
    expect(fileLineSeparator("a\nb\r\n")).toBeUndefined()
    expect(fileLineSeparator("a\nb\n")).toBeUndefined()
  })

  test("disk changes follow a clean draft and flag a dirty one", () => {
    expect(fileDraftOnDiskChange({ base: "a", draft: "b", disk: "a" })).toBe("keep")
    expect(fileDraftOnDiskChange({ base: "a", draft: "a", disk: "c" })).toBe("adopt")
    expect(fileDraftOnDiskChange({ base: "a", draft: "b", disk: "b" })).toBe("adopt")
    expect(fileDraftOnDiskChange({ base: "a", draft: "b", disk: "c" })).toBe("conflict")
  })

  test("preview block for a source line is the last block starting at or before it", () => {
    expect(previewBlockForLine([1, 4, 9], 5)).toBe(1)
    expect(previewBlockForLine([1, 4, 9], 9)).toBe(2)
    expect(previewBlockForLine([3, 4, 9], 1)).toBe(0)
    expect(previewBlockForLine([], 3)).toBe(-1)
  })
})
