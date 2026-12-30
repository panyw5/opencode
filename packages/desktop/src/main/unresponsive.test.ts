import { describe, expect, mock, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"

mock.module("./logging", () => ({
  write: () => {},
}))

const { createUnresponsiveSampler, safeWindowURL } = await import("./unresponsive")

function createMockWindow(opts: {
  destroyed?: boolean
  webContentsDestroyed?: boolean
  url?: string
  stack?: string
}) {
  const emitter = new EventEmitter()
  const state = {
    destroyed: opts.destroyed ?? false,
    webContentsDestroyed: opts.webContentsDestroyed ?? false,
    url: opts.url ?? "oc://renderer/index.html",
  }

  const webContents = {
    isDestroyed: () => state.webContentsDestroyed,
    isDevToolsOpened: () => false,
    getURL: () => {
      if (state.webContentsDestroyed) throw new TypeError("Object has been destroyed")
      return state.url
    },
    mainFrame: {
      collectJavaScriptCallStack: async () => opts.stack ?? "at loop (app.js:1:1)",
    },
  }

  const win = Object.assign(emitter, {
    isDestroyed: () => state.destroyed,
  })
  Object.defineProperty(win, "webContents", {
    get() {
      if (state.destroyed) throw new TypeError("Object has been destroyed")
      return webContents
    },
  })

  return { win: win as unknown as BrowserWindow, state }
}

describe("safeWindowURL", () => {
  test("returns current URL when window and webContents are alive", () => {
    const { win } = createMockWindow({ url: "oc://renderer/session/123" })
    expect(safeWindowURL(win)).toBe("oc://renderer/session/123")
  })

  test("returns <destroyed> without touching webContents when window is destroyed", () => {
    const { win } = createMockWindow({ destroyed: true })
    expect(safeWindowURL(win)).toBe("<destroyed>")
  })

  test("returns <destroyed> when webContents is destroyed", () => {
    const { win } = createMockWindow({ webContentsDestroyed: true })
    expect(safeWindowURL(win)).toBe("<destroyed>")
  })
})

describe("createUnresponsiveSampler", () => {
  test("stopAndFlush does not throw if window is destroyed after sampling starts", () => {
    const { win, state } = createMockWindow({})
    const sampler = createUnresponsiveSampler(win, "main")
    sampler.start()
    state.destroyed = true
    expect(() => sampler.stopAndFlush()).not.toThrow()
  })
})
