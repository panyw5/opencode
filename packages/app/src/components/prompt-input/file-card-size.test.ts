import { beforeEach, describe, expect, test } from "bun:test"
import { clearFileSizeCache, contentByteSize, formatFileSize, loadFileByteSize } from "./file-card-size"

describe("file-card-size", () => {
  beforeEach(() => {
    clearFileSizeCache()
  })

  test("formatFileSize formats bytes, KB, and MB cleanly", () => {
    expect(formatFileSize(0)).toBe("0 B")
    expect(formatFileSize(842)).toBe("842 B")
    expect(formatFileSize(1024)).toBe("1 KB")
    expect(formatFileSize(2560)).toBe("2.5 KB")
    expect(formatFileSize(1024 * 1024 * 1.25)).toBe("1.3 MB")
    expect(formatFileSize(1024 * 1024 * 125)).toBe("125 MB")
  })

  test("contentByteSize computes UTF-8 and base64 byte sizes", () => {
    expect(contentByteSize({ content: "hello" })).toBe(5)
    expect(contentByteSize({ content: "中文" })).toBe(6)
    expect(contentByteSize({ content: "aGVsbG8=", encoding: "base64" })).toBe(5)
  })

  test("loadFileByteSize caches results and deduplicates concurrent reads", async () => {
    let calls = 0
    const read = async () => {
      calls++
      return { type: "text" as const, content: "abcdef" }
    }

    const [a, b] = await Promise.all([
      loadFileByteSize({ directory: "/repo", normalizedPath: "a.ts", read }),
      loadFileByteSize({ directory: "/repo", normalizedPath: "a.ts", read }),
    ])
    expect(a).toBe(6)
    expect(b).toBe(6)
    expect(calls).toBe(1)

    const c = await loadFileByteSize({ directory: "/repo", normalizedPath: "a.ts", read })
    expect(c).toBe(6)
    expect(calls).toBe(1)
  })
})
