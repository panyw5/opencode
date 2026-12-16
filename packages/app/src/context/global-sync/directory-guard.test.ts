import { describe, expect, test } from "bun:test"
import { createDirectoryGuard, deleteIfCurrent } from "./directory-guard"

describe("createDirectoryGuard", () => {
  const setup = () => {
    const revs = new Map<string, number>()
    const children = new Map<string, object>()
    const guard = createDirectoryGuard<object>({
      rev: (key) => revs.get(key) ?? 0,
      lookup: (key) => children.get(key),
    })
    return { revs, children, guard }
  }

  test("passes while generation and child are unchanged", () => {
    const { children, guard } = setup()
    const child = {}
    children.set("/a", child)
    expect(guard("/a", child)()).toBe(true)
  })

  test("blocks stale refreshProviders / setLoaded writes after rev bump", async () => {
    const { revs, children, guard } = setup()
    const child = {}
    children.set("/a", child)
    const writes: string[] = []
    const ok = guard("/a", child, "refreshProviders")
    const request = Promise.resolve().then(() => {
      if (!ok()) return
      writes.push("provider")
    })
    revs.set("/a", 1)
    await request
    expect(writes).toEqual([])
  })

  test("blocks writes after child is replaced or disposed", () => {
    const { children, guard } = setup()
    const child = {}
    children.set("/a", child)
    const ok = guard("/a", child)
    children.set("/a", {})
    expect(ok()).toBe(false)
    children.delete("/a")
    expect(ok()).toBe(false)
  })
})

describe("deleteIfCurrent", () => {
  test("keeps a newer booting promise when the old one finishes", () => {
    const booting = new Map<string, Promise<void>>()
    const oldP = Promise.resolve()
    const newP = Promise.resolve()
    booting.set("/a", oldP)
    booting.delete("/a") // server-reset
    booting.set("/a", newP)
    expect(deleteIfCurrent(booting, "/a", oldP)).toBe(false)
    expect(booting.get("/a")).toBe(newP)
    expect(deleteIfCurrent(booting, "/a", newP)).toBe(true)
    expect(booting.has("/a")).toBe(false)
  })
})
