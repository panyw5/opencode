import { describe, expect, test } from "bun:test"
import {
  buildQuitConfirmDialogOptions,
  buildQuitConfirmView,
  confirmQuitIfActive,
  fetchGlobalActivity,
  hasActiveWork,
  mergeQuitActivity,
  resolveQuitLocale,
} from "./quit-confirm"

describe("quit-confirm", () => {
  const empty = { activeSessions: 0, backgroundShells: 0, backgroundTasks: 0, items: [] }
  test("hasActiveWork returns false when all counts are zero or null", () => {
    expect(hasActiveWork(null)).toBe(false)
    expect(hasActiveWork(empty)).toBe(false)
    expect(hasActiveWork({ ...empty, activeSessions: 1 })).toBe(true)
    expect(hasActiveWork({ ...empty, backgroundShells: 1 })).toBe(true)
    expect(hasActiveWork({ ...empty, backgroundTasks: 2 })).toBe(true)
    expect(hasActiveWork({ ...empty, consultations: 1 })).toBe(true)
  })
  test("mergeQuitActivity appends GPT-Pro consultations and borrows the owner session title", () => {
    expect(mergeQuitActivity(null, [{ kind: "consultation", id: "c1", directory: "/work/alpha" }])).toEqual({
      ...empty,
      consultations: 1,
      items: [{ kind: "consultation", id: "c1", directory: "/work/alpha", project: "alpha" }],
    })
    const merged = mergeQuitActivity(
      {
        ...empty,
        activeSessions: 1,
        items: [
          { kind: "session", id: "s1", sessionID: "s1", sessionTitle: "Fix bug", directory: "/w/b", project: "Beta" },
        ],
      },
      [{ kind: "consultation", id: "c2", sessionID: "s1", detail: "Prove lemma" }],
    )
    expect(merged.items[1]).toEqual({
      kind: "consultation",
      id: "c2",
      sessionID: "s1",
      sessionTitle: "Fix bug",
      directory: "/w/b",
      project: "Beta",
      detail: "Prove lemma",
    })
  })
  test("resolveQuitLocale prefers stored language over OS fallback", () => {
    expect(resolveQuitLocale(JSON.stringify({ locale: "zh" }), "en-US")).toBe("zh")
    expect(resolveQuitLocale(JSON.stringify({ locale: "zht" }), "en-US")).toBe("zh")
    expect(resolveQuitLocale(JSON.stringify({ locale: "en" }), "zh-CN")).toBe("en")
    expect(resolveQuitLocale(undefined, "zh-CN")).toBe("zh")
    expect(resolveQuitLocale(undefined, "en-US")).toBe("en")
  })

  test("buildQuitConfirmView groups items by project with session titles in zh and en", () => {
    const activity = {
      activeSessions: 2,
      backgroundShells: 1,
      backgroundTasks: 0,
      items: [
        { kind: "session" as const, id: "s1", sessionTitle: "Fix bug", directory: "/w/a", project: "Alpha" },
        { kind: "shell" as const, id: "sh1", sessionTitle: "Fix bug", directory: "/w/a", project: "Alpha", detail: "bun dev" },
        { kind: "session" as const, id: "s2", directory: "/w/b", project: "Beta" },
      ],
    }
    const zh = buildQuitConfirmView(activity, "zh")
    expect(zh.cancelLabel).toBe("取消")
    expect(zh.confirmLabel).toBe("仍然退出")
    expect(zh.summary.map((item) => item.label)).toEqual(["2 个活动会话", "1 个后台 Shell"])
    expect(zh.groups.map((group) => group.project)).toEqual(["Alpha", "Beta"])
    expect(zh.groups[0].items).toEqual([
      { kind: "session", kindLabel: "会话", title: "Fix bug" },
      { kind: "shell", kindLabel: "Shell", title: "Fix bug", detail: "bun dev" },
    ])
    expect(zh.groups[1].items[0].title).toBe("未命名会话")
    expect(zh.moreLabel).toBeUndefined()
    const en = buildQuitConfirmView({ ...activity, activeSessions: 5 }, "en")
    expect(en.summary[0].label).toBe("5 active sessions")
    expect(en.moreLabel).toBe("3 more not listed")
    const native = buildQuitConfirmDialogOptions(en)
    expect(native.buttons).toEqual(["Cancel", "Quit Anyway"])
    expect(native.cancelId).toBe(0)
    expect(native.detail).toContain("Alpha")
    expect(native.detail).toContain("[Shell] Fix bug — bun dev")
    expect(native.detail).toContain("3 more not listed")
  })
  test("fetchGlobalActivity sends basic auth and parses response", async () => {
    let seenUrl = ""
    let seenAuth = ""
    const activity = await fetchGlobalActivity(
      { url: "http://127.0.0.1:4096", username: "opencode", password: "secret" },
      {
        fetchImpl: (async (input, init) => {
          seenUrl = String(input)
          seenAuth = new Headers(init?.headers).get("authorization") ?? ""
          return new Response(
            JSON.stringify({
              activeSessions: 1,
              backgroundShells: 2,
              backgroundTasks: 3,
              items: [{ kind: "session", id: "s1", sessionTitle: "T", project: "P", bogus: 1 }, { kind: "nope", id: "x" }],
            }),
            {
            status: 200,
              headers: { "content-type": "application/json" },
            },
          )
        }) as typeof fetch,
      },
    )
    expect(seenUrl).toBe("http://127.0.0.1:4096/global/activity")
    expect(seenAuth).toBe(`Basic ${Buffer.from("opencode:secret").toString("base64")}`)
    expect(activity).toEqual({
      activeSessions: 1,
      backgroundShells: 2,
      backgroundTasks: 3,
      items: [{ kind: "session", id: "s1", sessionTitle: "T", project: "P" }],
    })
  })

  test("confirmQuitIfActive skips dialog when idle", async () => {
    let dialogCalls = 0
    const confirmed = await confirmQuitIfActive({
      getUpstream: () => ({ url: "http://127.0.0.1:4096", username: "opencode", password: "secret" }),
      getLocale: () => "zh",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ activeSessions: 0, backgroundShells: 0, backgroundTasks: 0 }), {
          status: 200,
        })) as typeof fetch,
      showDialog: async () => {
        dialogCalls++
        return { response: 0 }
      },
    })
    expect(confirmed).toBe(true)
    expect(dialogCalls).toBe(0)
  })

  test("confirmQuitIfActive cancels quit when user selects Cancel and proceeds when user selects Quit Anyway", async () => {
    const fetchActive = (async () =>
      new Response(JSON.stringify({ activeSessions: 1, backgroundShells: 0, backgroundTasks: 1 }), {
        status: 200,
      })) as typeof fetch

    const cancelled = await confirmQuitIfActive({
      getUpstream: () => ({ url: "http://127.0.0.1:4096", username: "opencode", password: "secret" }),
      getLocale: () => "zh",
      fetchImpl: fetchActive,
      showDialog: async () => ({ response: 0 }),
    })
    expect(cancelled).toBe(false)

    const allowed = await confirmQuitIfActive({
      getUpstream: () => ({ url: "http://127.0.0.1:4096", username: "opencode", password: "secret" }),
      getLocale: () => "zh",
      fetchImpl: fetchActive,
      showDialog: async () => ({ response: 1 }),
    })
    expect(allowed).toBe(true)
  })

  test("confirmQuitIfActive fails open when backend is unreachable", async () => {
    let dialogCalls = 0
    const confirmed = await confirmQuitIfActive({
      getUpstream: () => ({ url: "http://127.0.0.1:4096", username: "opencode", password: "secret" }),
      getLocale: () => "zh",
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED")
      }) as typeof fetch,
      showDialog: async () => {
        dialogCalls++
        return { response: 0 }
      },
    })
    expect(confirmed).toBe(true)
    expect(dialogCalls).toBe(0)
  })
  test("confirmQuitIfActive prefers the in-app dialog and falls back to native when unavailable", async () => {
    const fetchActive = (async () =>
      new Response(JSON.stringify({ activeSessions: 1, backgroundShells: 0, backgroundTasks: 0, items: [] }), {
        status: 200,
      })) as typeof fetch
    const base = {
      getUpstream: () => ({ url: "http://127.0.0.1:4096", username: "opencode", password: "secret" }),
      getLocale: () => "en" as const,
      fetchImpl: fetchActive,
    }
    let native = 0
    const inApp = await confirmQuitIfActive({
      ...base,
      showRendererDialog: async () => true,
      showDialog: async () => {
        native++
        return { response: 0 }
      },
    })
    expect(inApp).toBe(true)
    expect(native).toBe(0)
    const fallback = await confirmQuitIfActive({
      ...base,
      showRendererDialog: async () => undefined,
      showDialog: async () => {
        native++
        return { response: 1 }
      },
    })
    expect(fallback).toBe(true)
    expect(native).toBe(1)
  })
})
