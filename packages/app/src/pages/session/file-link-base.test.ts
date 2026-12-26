import { describe, expect, test } from "bun:test"
import { resolveFileLinkPath } from "./file-link-base"

describe("resolveFileLinkPath", () => {
  test("resolves parent links against the previewed file's directory", () => {
    expect(resolveFileLinkPath("../../docs/desktop-release.md", ".opencode/commands/prerelease-to-fork.md", false)).toBe(
      "docs/desktop-release.md",
    )
  })

  test("resolves sibling and dot links against the source directory", () => {
    expect(resolveFileLinkPath("./b.md", "docs/a.md", false)).toBe("docs/b.md")
    expect(resolveFileLinkPath("b.md", "docs/a.md", false)).toBe("docs/b.md")
    expect(resolveFileLinkPath("sub/./c.ts", "docs/a.md", false)).toBe("docs/sub/c.ts")
  })

  test("keeps links unchanged without a source file", () => {
    expect(resolveFileLinkPath("../../docs/x.md", undefined, false)).toBe("../../docs/x.md")
    expect(resolveFileLinkPath("src/app.ts", "", false)).toBe("src/app.ts")
  })

  test("keeps absolute and root-relative links unchanged", () => {
    expect(resolveFileLinkPath("/Users/me/repo/a.md", "docs/a.md", false)).toBe("/Users/me/repo/a.md")
    expect(resolveFileLinkPath("~/notes.md", "docs/a.md", false)).toBe("~/notes.md")
    expect(resolveFileLinkPath("C:\\repo\\a.md", "docs/a.md", true)).toBe("C:\\repo\\a.md")
  })

  test("rejects links that climb above the workspace root", () => {
    expect(resolveFileLinkPath("../../../etc/passwd", ".opencode/commands/a.md", false)).toBeUndefined()
    expect(resolveFileLinkPath("../x.md", "README.md", false)).toBeUndefined()
    expect(resolveFileLinkPath("..", "docs/a.md", false)).toBeUndefined()
  })

  test("treats backslash as a separator only on Windows", () => {
    expect(resolveFileLinkPath("..\\b.md", "docs\\sub\\a.md", true)).toBe("docs/b.md")
    expect(resolveFileLinkPath("a\\b.md", "docs/a.md", false)).toBe("docs/a\\b.md")
  })
})
