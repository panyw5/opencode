import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { createTwoFilesPatch } from "diff"
import { indexBudget } from "@/file"
import { toolDiff, previewDiff } from "@/file/safe-diff"
import { guardMemory } from "@/tool/memory"
import { it } from "../lib/effect"

test("index budgets count both entries and UTF-8 bytes", () => {
  const bytes = indexBudget(3, 4)
  expect(bytes("文")).toBe(true)
  expect(bytes("ab")).toBe(false)
  const count = indexBudget(1, 8)
  expect(count("a")).toBe(true)
  expect(count("b")).toBe(false)
})

it.live("large tool and preview diffs are isolated and preserve the patch format", () =>
  Effect.gen(function* () {
    const before = "line\n".repeat(8_000) + "old\n"
    const after = "line\n".repeat(8_000) + "new\n"
    const result = yield* toolDiff("file.txt", before, after)
    expect(result.patch).toBe(createTwoFilesPatch("file.txt", "file.txt", before, after))
    expect(result.additions).toBe(1)
    expect(result.deletions).toBe(1)
    const preview = yield* previewDiff("file.txt", before, after)
    expect(preview.detail?.hunks[0]?.lines.length).toBe(8002)
  }),
)

it.live("cancelled and oversize jobs do not hold permits", () =>
  Effect.gen(function* () {
    const cancel = AbortSignal.abort()
    const rejected = yield* Effect.exit(toolDiff("file", "", "a".repeat(40_000), cancel))
    expect(Exit.isFailure(rejected)).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(previewDiff("file", "", "a".repeat(9 * 1024 * 1024))))).toBe(true)
    expect((yield* toolDiff("file", "a", "b")).additions).toBe(1)
  }),
)

it.effect("memory pressure prevents new expensive tools without blocking unrelated operations", () =>
  Effect.gen(function* () {
    const high = () => ({ heapUsed: 95, external: 0, limit: 100 })
    let started = false
    const work = Effect.sync(() => (started = true))
    for (const tool of ["grep", "edit", "webfetch"]) {
      expect(Exit.isFailure(yield* Effect.exit(guardMemory(tool, work, high)))).toBe(true)
      expect(started).toBe(false)
    }
    expect(yield* guardMemory("task_interrupt", work, high)).toBe(true)
  }),
)
