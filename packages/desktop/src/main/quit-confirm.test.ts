import { describe, expect, test } from "bun:test"
import {
  buildQuitConfirmDialogOptions,
  confirmQuitIfActive,
  fetchGlobalActivity,
  hasActiveWork,
  mergeQuitActivity,
  resolveQuitLocale,
} from "./quit-confirm"

describe("quit-confirm", () => {
  test("hasActiveWork returns false when all counts are zero or null", () => {
    expect(hasActiveWork(null)).toBe(false)
    expect(hasActiveWork({ activeSessions: 0, backgroundShells: 0, backgroundTasks: 0 })).toBe(false)
    expect(hasActiveWork({ activeSessions: 1, backgroundShells: 0, backgroundTasks: 0 })).toBe(true)
    expect(hasActiveWork({ activeSessions: 0, backgroundShells: 1, backgroundTasks: 0 })).toBe(true)
    expect(hasActiveWork({ activeSessions: 0, backgroundShells: 0, backgroundTasks: 2 })).toBe(true)
  })

  test("mergeQuitActivity combines backend counts and extra background tasks", () => {
    expect(mergeQuitActivity(null, 2)).toEqual({
      activeSessions: 0,
      backgroundShells: 0,
      backgroundTasks: 2,
    })
    expect(mergeQuitActivity({ activeSessions: 1, backgroundShells: 2, backgroundTasks: 1 }, 3)).toEqual({
      activeSessions: 1,
      backgroundShells: 2,
      backgroundTasks: 4,
    })
  })

  test("resolveQuitLocale prefers stored language over OS fallback", () => {
    expect(resolveQuitLocale(JSON.stringify({ locale: "zh" }), "en-US")).toBe("zh")
    expect(resolveQuitLocale(JSON.stringify({ locale: "zht" }), "en-US")).toBe("zh")
    expect(resolveQuitLocale(JSON.stringify({ locale: "en" }), "zh-CN")).toBe("en")
    expect(resolveQuitLocale(undefined, "zh-CN")).toBe("zh")
    expect(resolveQuitLocale(undefined, "en-US")).toBe("en")
  })

  test("buildQuitConfirmDialogOptions formats only non-zero items in zh and en", () => {
    const zh = buildQuitConfirmDialogOptions(
      { activeSessions: 2, backgroundShells: 1, backgroundTasks: 0 },
      "zh",
    )
    expect(zh.buttons).toEqual(["取消", "仍然退出"])
    expect(zh.cancelId).toBe(0)
    expect(zh.detail).toContain("活动会话：2 个")
    expect(zh.detail).toContain("背景 Shell：1 个")
    expect(zh.detail).not.toContain("背景任务")

    const en = buildQuitConfirmDialogOptions(
      { activeSessions: 0, backgroundShells: 0, backgroundTasks: 1 },
      "en",
    )
    expect(en.buttons).toEqual(["Cancel", "Quit Anyway"])
    expect(en.detail).toContain("Background task: 1")
    expect(en.detail).not.toContain("Active session")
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
          return new Response(JSON.stringify({ activeSessions: 1, backgroundShells: 2, backgroundTasks: 3 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as typeof fetch,
      },
    )
    expect(seenUrl).toBe("http://127.0.0.1:4096/global/activity")
    expect(seenAuth).toBe(`Basic ${Buffer.from("opencode:secret").toString("base64")}`)
    expect(activity).toEqual({ activeSessions: 1, backgroundShells: 2, backgroundTasks: 3 })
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
})
