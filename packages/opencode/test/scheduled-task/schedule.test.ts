import { describe, expect, test } from "bun:test"
import { ScheduledTaskSchedule } from "@/scheduled-task/schedule"

describe("ScheduledTaskSchedule", () => {
  test("anchors intervals at the inclusive start and stops before the end", () => {
    const schedule = { kind: "every", interval: 100, startAt: 500, endAt: 800 } as const
    expect(ScheduledTaskSchedule.next(schedule, 0)).toBe(500)
    expect(ScheduledTaskSchedule.next(schedule, 500)).toBe(500)
    expect(ScheduledTaskSchedule.next(schedule, 510)).toBe(600)
    expect(ScheduledTaskSchedule.nextAfterOccurrence(schedule, 500, 610)).toBe(700)
    expect(ScheduledTaskSchedule.nextAfterOccurrence(schedule, 700, 700)).toBeUndefined()
    expect(ScheduledTaskSchedule.next({ kind: "every", interval: 100, endAt: 800 }, 700)).toBeUndefined()
    expect(() => ScheduledTaskSchedule.validate({ ...schedule, endAt: 500 })).toThrow()
  })

  test("includes a matching cron start but excludes an exact end in the selected zone", () => {
    const startAt = Date.parse("2026-12-12T01:00:00Z")
    const schedule = {
      kind: "cron",
      expression: "0 9 * * *",
      timezone: "Asia/Shanghai",
      startAt,
      endAt: startAt + 86_400_000,
    } as const
    expect(ScheduledTaskSchedule.next(schedule, startAt - 1000)).toBe(startAt)
    expect(ScheduledTaskSchedule.nextAfterOccurrence(schedule, startAt, startAt)).toBeUndefined()
    expect(ScheduledTaskSchedule.next({ ...schedule, startAt: startAt + 1 }, startAt)).toBeUndefined()
  })

  test("computes one-time and fixed-interval schedules", () => {
    expect(ScheduledTaskSchedule.next({ kind: "at", at: 500 }, 1_000)).toBe(500)
    expect(ScheduledTaskSchedule.next({ kind: "every", interval: 60_000 }, 1_000)).toBe(61_000)
  })

  test("keeps fixed-interval schedules on their original grid", () => {
    expect(ScheduledTaskSchedule.nextAfterOccurrence({ kind: "every", interval: 1_000 }, 10_000, 12_500)).toBe(13_000)
  })

  test("accepts five-field cron expressions and applies timezone", () => {
    const next = ScheduledTaskSchedule.next(
      { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Seoul" },
      Date.parse("2026-07-21T00:01:00Z"),
    )
    expect(next).toBe(Date.parse("2026-07-22T00:00:00Z"))
  })

  test("rejects invalid cron expressions and timezones", () => {
    expect(() => ScheduledTaskSchedule.validate({ kind: "cron", expression: "not cron" })).toThrow()
    expect(() =>
      ScheduledTaskSchedule.validate({ kind: "cron", expression: "0 9 * * *", timezone: "Mars/Olympus" }),
    ).toThrow()
    expect(() => ScheduledTaskSchedule.validate({ kind: "at", at: 1_000, timezone: "Mars/Olympus" })).toThrow()
  })

  test("accepts a valid timezone for one-time schedules", () => {
    expect(() => ScheduledTaskSchedule.validate({ kind: "at", at: 1_000, timezone: "Asia/Shanghai" })).not.toThrow()
  })
})
