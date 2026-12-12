import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionDatabaseSize } from "./session-database-size"

test("measures the local session database and its SQLite side files", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-session-db-size-"))
  try {
    expect(await sessionDatabaseSize(root)).toBe(0)

    const data = join(root, "opencode")
    await mkdir(data)
    await Promise.all([
      writeFile(join(data, "opencode.db"), Buffer.alloc(4096)),
      writeFile(join(data, "opencode.db-wal"), Buffer.alloc(2048)),
      writeFile(join(data, "opencode.db-shm"), Buffer.alloc(1024)),
      writeFile(join(data, "custom.db"), Buffer.alloc(512)),
      writeFile(join(root, "absolute.db"), Buffer.alloc(256)),
    ])

    expect(await sessionDatabaseSize(root)).toBe(7168)
    expect(await sessionDatabaseSize(root, "custom.db")).toBe(512)
    expect(await sessionDatabaseSize(root, join(root, "absolute.db"))).toBe(256)
    expect(await sessionDatabaseSize(root, ":memory:")).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
