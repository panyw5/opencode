import { describe, expect, test } from "bun:test"
import {
  fitViewport,
  graphModel,
  graphSessionHref,
  layeredLayout,
  relatives,
  sourceAnchor,
  topology,
  visibleGraph,
  validViewport,
  zoomViewport,
  type GraphModel,
  type GraphNode,
} from "./model"
import { supportsAnchor, forkFailure, canRetryFork, nativeSeedAlternative } from "./fork-state"
import type { SessionFork } from "@opencode-ai/sdk/v2/client"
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

test("an ACP restoration failure offers only an explicit new native seed, never an unknown-outcome downgrade", () => {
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
  const operation = {
    status: "failed",
    targetBackend: { backend: "acp" },
    error: { code: "ACP_EMPTY_SESSION_UNRESTORABLE" },
  } as SessionFork
  expect(nativeSeedAlternative(operation)).toBe(true)
  expect(nativeSeedAlternative({ ...operation, error: { ...operation.error!, code: "ACP_RESTORE_FAILED" } })).toBe(true)
  expect(nativeSeedAlternative({ ...operation, error: { ...operation.error!, code: "REMOTE_OUTCOME_UNKNOWN" } })).toBe(
    false,
  )
  expect(nativeSeedAlternative({ ...operation, status: "ready" })).toBe(false)
})
test("known ACP activation and release failures allow explicit same-operation retry, never a native-seed substitute", () => {
  for (const code of ["ACP_ACTIVATION_BUSY", "ACP_RELEASE_UNCONFIRMED"]) {
    const operation = {
      status: "failed",
      targetBackend: { backend: "acp" },
      remoteOutcome: "known",
      error: { code, message: "fixture", retryable: true },
    } as SessionFork
    expect(canRetryFork(operation)).toBe(true)
    expect(nativeSeedAlternative(operation)).toBe(false)
    expect(canRetryFork({ ...operation, remoteOutcome: "unknown" })).toBe(false)
    expect(canRetryFork({ ...operation, status: "ready" })).toBe(false)
    expect(canRetryFork({ ...operation, error: { ...operation.error!, retryable: false } })).toBe(false)
    expect(
      forkFailure({ cause: { body: { code, message: "fixture", forkID: "fork_existing" }, status: 409 } }),
    ).toEqual({
      code,
      message: "fixture",
      forkID: "fork_existing",
    })
  }
})

const graph = (count = 4): GraphModel => ({
  nodes: Array.from({ length: count }, (_, i) => node(String(i))),
  edges: Array.from({ length: count - 1 }, (_, i) => ({
    id: `fork${i}`,
    type: "fork",
    source: String(i),
    target: String(i + 1),
  })),
})

describe("session graph model", () => {
  test("deduplicates ancestor edges without fabricating missing endpoints or old title links", () => {
    const model = graph()
    const result = graphModel({
      ...model,
      ancestorEdges: [...model.edges, { id: "missing", type: "fork", source: "missing", target: "0" }],
      ancestors: ["0"],
      ancestorsTruncated: false,
      snapshotVersion: "v",
      truncated: false,
    })
    expect(result).toEqual(model)
    expect(graphModel()).toEqual({ nodes: [], edges: [] })
    expect(
      graphModel({
        ...model,
        edges: [],
        ancestorEdges: [],
        ancestors: [],
        ancestorsTruncated: false,
        snapshotVersion: "v",
        truncated: false,
      }).edges,
    ).toEqual([])
  })
  test("ancestor and descendant collapse are directional and reversible", () => {
    const model = graph()
    expect([...relatives(model, "2", "incoming")]).toEqual(["1", "0"])
    expect(visibleGraph(model, { incoming: ["2"], outgoing: [] }).nodes.map((n) => n.id)).toEqual(["2", "3"])
    expect(visibleGraph(model, { incoming: [], outgoing: ["1"] }).nodes.map((n) => n.id)).toEqual(["0", "1"])
    expect(visibleGraph(model, { incoming: [], outgoing: [] })).toEqual(model)
  })
  test("layout is deterministic, nonoverlapping, and ignores runtime/title metadata", () => {
    const model = graph(1000)
    const start = performance.now()
    const layout = layeredLayout(model)
    expect(layout.positions.size).toBe(1000)
    expect(new Set([...layout.positions.values()].map((p) => `${p.x}:${p.y}`)).size).toBe(1000)
    expect(layout.cyclic).toBe(false)
    const changed = { ...model, nodes: model.nodes.map((n) => ({ ...n, title: "streamed", runtime: "busy" as const })) }
    expect(topology(changed)).toBe(topology(model))
    expect(layeredLayout({ nodes: [...model.nodes].reverse(), edges: [...model.edges].reverse() }).positions).toEqual(
      layout.positions,
    )
    console.info(`session graph 1000-node layout: ${(performance.now() - start).toFixed(1)}ms (includes assertions)`)
  })
  test("wide forests, multi-relation diamonds and malformed cycles remain inspectable", () => {
    const model = graph(5)
    model.edges = [
      { id: "ab", source: "0", target: "1", type: "fork" },
      { id: "ac", source: "0", target: "2", type: "subagent" },
      { id: "bd", source: "1", target: "3", type: "consultation" },
      { id: "cd", source: "2", target: "3", type: "fork" },
    ]
    const layout = layeredLayout(model)
    expect(layout.positions.get("1")!.x).toBe(layout.positions.get("2")!.x)
    expect(layout.positions.get("3")!.x).toBeGreaterThan(layout.positions.get("1")!.x)
    model.edges.push({ id: "da", source: "3", target: "0", type: "fork" })
    expect(layeredLayout(model).cyclic).toBe(true)
    expect(relatives(model, "0", "outgoing").size).toBe(3)
    expect(visibleGraph(model, { incoming: [], outgoing: ["0"] }).nodes.map((n) => n.id)).toContain("0")
  })
  test("zoom preserves the pivot and clamps; fit handles narrow viewports", () => {
    expect(validViewport({ x: NaN, y: 0, zoom: 1 })).toBeUndefined()
    expect(validViewport({ x: 1, y: 2, zoom: 100 })).toEqual({ x: 1, y: 2, zoom: 2.5 })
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
    expect(
      sourceAnchor({
        id: "f",
        source: "a",
        target: "b",
        type: "fork",
        anchor: { kind: "message", store: "legacy", messageID: "msg_x", side: "before" },
      }),
    ).toEqual({ messageID: "msg_x", store: "legacy" })
    expect(
      sourceAnchor({
        id: "f",
        source: "a",
        target: "b",
        type: "fork",
        resolvedAnchor: {
          store: "remote",
          cutoffID: "secret-remote-id",
          count: 0,
          digest: "x",
          precision: "agent-tail",
          time: 1,
        },
      }),
    ).toBeUndefined()
  })
})

test("fork form never turns check-required into negotiated support or accepts ACP historical anchors", () => {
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
  const operation = { status: "failed", remoteOutcome: "unknown", error: { retryable: true } } as SessionFork
  expect(canRetryFork(operation)).toBe(false)
  expect(canRetryFork({ ...operation, remoteOutcome: "known" })).toBe(true)
  expect(forkFailure({ data: { code: "ACP_UNSUPPORTED", message: "unsupported", forkID: "fork_x" } })).toEqual({
    code: "ACP_UNSUPPORTED",
    message: "unsupported",
    forkID: "fork_x",
  })
})

test("graph English and Chinese dictionaries cover the same keys", () => {
  for (const locale of [zh, zht]) {
    expect(Object.keys(locale).sort()).toEqual(Object.keys(en).sort())
    for (const key of Object.keys(en) as (keyof typeof en)[]) expect(locale[key].trim()).not.toBe("")
  }
})
