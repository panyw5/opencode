import { describe, expect, test } from "bun:test"
import { fitViewport, graphSessionHref, zoomViewport, type GraphNode } from "./model"
import { supportsAnchor, forkFailure } from "./fork-state"
import { en, zh, zht } from "@/i18n/session-graph"

const node = (id: string): GraphNode => ({
  id,
  kind: "native",
  access: "live",
  directory: "/repo",
  title: id,
  runtime: "idle",
  openable: true,
  unexpanded: { incoming: 0, outgoing: 0 },
  capabilities: { strategies: [], warnings: [], revalidateOnCreate: true },
})

test("forkFailure unwraps nested SDK and server errors", () => {
  expect(
    forkFailure(
      new Error("restore failed", {
        cause: {
          body: { code: "ACP_EMPTY_SESSION_UNRESTORABLE", message: "restore failed", forkID: "fork_sdk" },
          status: 409,
        },
      }),
    ),
  ).toEqual({ code: "ACP_EMPTY_SESSION_UNRESTORABLE", message: "restore failed", forkID: "fork_sdk" })
  expect(forkFailure({ data: { code: "ACP_UNSUPPORTED", message: "unsupported", forkID: "fork_x" } })).toEqual({
    code: "ACP_UNSUPPORTED",
    message: "unsupported",
    forkID: "fork_x",
  })
})

describe("fork map viewport and navigation", () => {
  test("zoom preserves the pivot and clamps; fit handles narrow viewports", () => {
    const view = { x: 20, y: 30, zoom: 1 }
    const next = zoomViewport(view, 2, { x: 100, y: 100 })
    expect((100 - next.x) / next.zoom).toBe(80)
    expect(zoomViewport(view, 100, { x: 0, y: 0 }).zoom).toBe(2.5)
    expect(fitViewport({ width: 900, height: 600 }, { width: 360, height: 400 }).zoom).toBeGreaterThan(0)
  })
  test("navigation uses actual directory and refuses deleted/restricted nodes", () => {
    expect(graphSessionHref(node("a"), encodeURIComponent, "msg_x")).toBe("/%2Frepo/session/a#message-msg_x")
    for (const access of ["deleted", "restricted", "missing"] as const)
      expect(graphSessionHref({ ...node("a"), access }, encodeURIComponent)).toBeUndefined()
  })
})

test("supportsAnchor rejects unavailable strategies and unsupported anchors", () => {
  const capability = {
    strategy: "acp-native" as const,
    availability: "check-required" as const,
    anchors: ["agent-tail"] as const,
    restart: "check-required" as const,
  }
  expect(
    supportsAnchor(
      { ...capability, anchors: [...capability.anchors] },
      { kind: "message", store: "legacy", messageID: "m", side: "before" },
    ),
  ).toBe(false)
  expect(
    supportsAnchor({ ...capability, anchors: [...capability.anchors] }, { kind: "end", basis: "agent-tail" }),
  ).toBe(true)
  expect(
    supportsAnchor(
      { ...capability, anchors: [...capability.anchors], availability: "unavailable" },
      { kind: "end", basis: "agent-tail" },
    ),
  ).toBe(false)
})

test("graph English and Chinese dictionaries cover the same keys", () => {
  for (const locale of [zh, zht]) {
    expect(Object.keys(locale).sort()).toEqual(Object.keys(en).sort())
    for (const key of Object.keys(en) as (keyof typeof en)[]) expect(locale[key].trim()).not.toBe("")
  }
})
