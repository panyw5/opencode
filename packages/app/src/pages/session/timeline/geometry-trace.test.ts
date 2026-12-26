import { describe, expect, test } from "bun:test"
import { createGeometryTrace, type GeometryTraceTarget } from "./geometry-trace"

const write = {
  type: "write",
  origin: "layout",
  source: "anchor",
  before: 0,
  requested: 10,
  after: 8,
  applied: 8,
} as const

describe("createGeometryTrace", () => {
  test("records nothing unless enabled and the sink is an array", () => {
    const target: GeometryTraceTarget = {}
    const off = createGeometryTrace({ enabled: false, target: () => target, context: () => ({ sid: "s", gen: 1 }) })
    target.__ocGeometry = []
    off.record(write)
    expect(off.on()).toBe(false)
    expect(target.__ocGeometry).toEqual([])

    const trace = createGeometryTrace({ enabled: true, target: () => target, context: () => ({ sid: "s", gen: 1 }) })
    target.__ocGeometry = "yes"
    trace.record(write)
    expect(trace.on()).toBe(false)
    expect(target.__ocGeometry).toBe("yes")
  })

  test("stamps sequence, time and context", () => {
    const target: GeometryTraceTarget = { __ocGeometry: [] }
    let gen = 1
    const trace = createGeometryTrace({
      enabled: true,
      target: () => target,
      context: () => ({ sid: "s", gen }),
      now: () => 42,
    })
    trace.record(write)
    gen = 2
    trace.record({ type: "write-rejected", origin: "layout", source: "section", requested: 4 })
    expect(target.__ocGeometry).toEqual([
      { seq: 1, t: 42, sid: "s", gen: 1, ...write },
      { seq: 2, t: 42, sid: "s", gen: 2, type: "write-rejected", origin: "layout", source: "section", requested: 4 },
    ])
  })

  test("caps the sink by dropping the oldest entries", () => {
    const list: { seq: number }[] = []
    const trace = createGeometryTrace({
      enabled: true,
      target: () => ({ __ocGeometry: list }),
      context: () => ({ sid: "s", gen: 0 }),
      limit: 20,
    })
    for (let i = 0; i < 100; i++) trace.record(write)
    expect(list.length).toBeLessThanOrEqual(20)
    expect(list.at(-1)?.seq).toBe(100)
  })
})
