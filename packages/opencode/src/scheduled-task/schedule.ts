import { Cron } from "croner"
import { Schedule, InvalidScheduleError } from "./schema"

const MAX_TIMEOUT = 2_147_483_647

export function validate(schedule: Schedule): void {
  if (schedule.kind === "at") {
    validateTimezone(schedule.timezone)
    return
  }
  const { startAt, endAt } = schedule
  for (const time of [startAt, endAt]) {
    if (time !== undefined && (!Number.isSafeInteger(time) || time < 0 || time > 8_640_000_000_000_000)) {
      throw new InvalidScheduleError({ message: "Invalid schedule timestamp" })
    }
  }
  if (startAt !== undefined && endAt !== undefined && startAt >= endAt) {
    throw new InvalidScheduleError({ message: "End time must be after start time" })
  }
  if (schedule.kind === "every") {
    if (!Number.isSafeInteger(schedule.interval) || schedule.interval <= 0) {
      throw new InvalidScheduleError({ message: "Interval must be a positive integer" })
    }
    return
  }

  const expression = normalizeExpression(schedule.expression)
  if (!expression) throw new InvalidScheduleError({ message: "Cron expression is required" })
  try {
    const cron = new Cron(expression, { paused: true, timezone: schedule.timezone })
    cron.nextRun(new Date())
    cron.stop()
  } catch (error) {
    throw new InvalidScheduleError({ message: error instanceof Error ? error.message : String(error) })
  }
}

export function next(schedule: Schedule, now: number): number | undefined {
  validate(schedule)
  if (schedule.kind === "at") return schedule.at
  const { startAt, endAt } = schedule
  if (endAt !== undefined && now >= endAt) return undefined
  if (schedule.kind === "every") {
    const at =
      startAt === undefined
        ? now + schedule.interval
        : startAt + Math.max(0, Math.ceil((now - startAt) / schedule.interval)) * schedule.interval
    return endAt === undefined || at < endAt ? at : undefined
  }

  const cron = new Cron(normalizeExpression(schedule.expression), {
    paused: true,
    timezone: schedule.timezone,
  })
  try {
    const after = startAt === undefined ? now : Math.max(now - 1, startAt - 1)
    const at = cron.nextRun(new Date(after))?.getTime()
    return at !== undefined && (endAt === undefined || at < endAt) ? at : undefined
  } finally {
    cron.stop()
  }
}

export function nextAfterOccurrence(schedule: Schedule, scheduledAt: number, now: number): number | undefined {
  if (schedule.kind === "at") return undefined
  if (schedule.startAt !== undefined) return next(schedule, Math.max(now, scheduledAt) + 1)
  if (schedule.kind === "every") {
    validate(schedule)
    const elapsed = Math.max(0, now - scheduledAt)
    const at = scheduledAt + (Math.floor(elapsed / schedule.interval) + 1) * schedule.interval
    return schedule.endAt === undefined || at < schedule.endAt ? at : undefined
  }
  return next(schedule, Math.max(now, scheduledAt))
}

export function delay(target: number, now = Date.now()): number {
  return Math.min(Math.max(0, target - now), MAX_TIMEOUT)
}

function normalizeExpression(expression: string): string {
  const value = expression.trim()
  const count = value.split(/\s+/).filter(Boolean).length
  if (count === 5) return `0 ${value}`
  return value
}

function validateTimezone(timezone?: string): void {
  if (!timezone) return
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format()
  } catch {
    throw new InvalidScheduleError({ message: `Invalid timezone: ${timezone}` })
  }
}

export * as ScheduledTaskSchedule from "./schedule"
