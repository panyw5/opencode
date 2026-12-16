import { describe, expect, test } from "bun:test"
import {
  parseAntigravityUsageOutput,
  parseClaudeUsageResult,
  parseCodexRateLimitsResult,
  parseDeepSeekBalanceResult,
  parseGrokUsageOutput,
  parseKiroUsageOutput,
  quotaStatusFromRemaining,
} from "../../src/agent-backend/quota"

describe("agent-backend quota parsers", () => {
  test("quotaStatusFromRemaining maps remaining thresholds cleanly", () => {
    expect(quotaStatusFromRemaining(100)).toBe("ok")
    expect(quotaStatusFromRemaining(36)).toBe("ok")
    expect(quotaStatusFromRemaining(35)).toBe("warning")
    expect(quotaStatusFromRemaining(16)).toBe("warning")
    expect(quotaStatusFromRemaining(15)).toBe("critical")
    expect(quotaStatusFromRemaining(0)).toBe("critical")
    expect(quotaStatusFromRemaining(80, true)).toBe("critical")
  })

  test("parseCodexRateLimitsResult parses primary and secondary windows", () => {
    const quota = parseCodexRateLimitsResult(
      {
        rateLimits: {
          limitId: "codex",
          planType: "prolite",
          primary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 1796888448 },
          secondary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796800000 },
          rateLimitReachedType: null,
          spendControlReached: false,
        },
      },
      1000,
    )
    expect(quota.available).toBe(true)
    expect(quota.advisor).toBe("codex")
    expect(quota.plan).toBe("Codex Pro Lite")
    expect(quota.remainingPercent).toBe(30)
    expect(quota.status).toBe("warning")
    expect(quota.windows).toHaveLength(2)
    expect(quota.windows[0]).toMatchObject({
      id: "codex-primary",
      label: "Weekly",
      usedPercent: 70,
      remainingPercent: 30,
    })
    expect(quota.windows[0]?.resetAt).toBe(new Date(1796888448 * 1000).toISOString())
    expect(quota.windows[1]).toMatchObject({
      id: "codex-secondary",
      label: "5h",
      usedPercent: 25,
      remainingPercent: 75,
    })
  })

  test("parseClaudeUsageResult parses control response with rate limits and extra usage", () => {
    const quota = parseClaudeUsageResult(
      {
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 18, resets_at: "2026-12-08T18:00:00Z" },
          seven_day: { utilization: 62, resets_at: "2026-12-13T00:00:00Z" },
          seven_day_opus: { utilization: 40, resets_at: "2026-12-13T00:00:00Z" },
          extra_usage: {
            is_enabled: true,
            monthly_limit: 100,
            used_credits: 12.5,
            utilization: 12.5,
            currency: "USD",
          },
        },
      },
      2000,
    )
    expect(quota.available).toBe(true)
    expect(quota.plan).toBe("Claude Max")
    expect(quota.remainingPercent).toBe(38)
    expect(quota.status).toBe("ok")
    expect(quota.windows.map((w) => w.label)).toEqual(["5h", "Weekly", "Weekly · Opus", "Extra usage"])
    expect(quota.windows[3]?.detail).toBe("$87.50 / $100.00")
  })

  test("parseClaudeUsageResult marks API-key mode unavailable cleanly", () => {
    const quota = parseClaudeUsageResult(
      {
        subscription_type: null,
        rate_limits_available: false,
        rate_limits: null,
      },
      2000,
    )
    expect(quota.available).toBe(false)
    expect(quota.status).toBe("unknown")
    expect(quota.windows).toEqual([])
  })

  test("parseClaudeUsageResult supports direct OAuth usage response", () => {
    const quota = parseClaudeUsageResult(
      {
        five_hour: { utilization: 88, resets_at: "2026-12-08T18:00:00Z" },
        seven_day: { utilization: 45, resets_at: "2026-12-13T00:00:00Z" },
      },
      2000,
    )
    expect(quota.available).toBe(true)
    expect(quota.remainingPercent).toBe(12)
    expect(quota.status).toBe("critical")
  })

  test("parseAntigravityUsageOutput parses groups, filters epoch-0 resets, and takes minimum remaining", () => {
    const raw = JSON.stringify({
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.5862,
                  reset_time: "2026-12-13T01:28:30Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.9006,
                  reset_time: "2026-12-08T15:34:27Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    })
    const quota = parseAntigravityUsageOutput(raw, 3000)
    expect(quota.available).toBe(true)
    expect(quota.remainingPercent).toBe(59)
    expect(quota.status).toBe("ok")
    expect(quota.windows).toHaveLength(3)
    expect(quota.windows[0]).toMatchObject({
      id: "gemini-weekly",
      label: "Gemini Models · Weekly",
      remainingPercent: 59,
      resetAt: "2026-12-13T01:28:30.000Z",
    })
    expect(quota.windows[2]?.resetAt).toBeUndefined()
  })

  test("parseKiroUsageOutput aggregates covered plan and bonus credits", () => {
    const raw = [
      "\u001b[32mEstimated Usage | resets on 2027-01-01 | KIRO PRO\u001b[0m",
      "Bonus credits",
      "Kiro re:Invent bonus credits: 684.26/10000 credits used, expires in 54 days",
      "Trial credits: 29.84/500 credits used, expires in 357 days",
      "Credits (1000.00 of 1000 covered in plan), 100.0%",
    ].join("\n")
    const quota = parseKiroUsageOutput(raw, 4000)
    expect(quota.available).toBe(true)
    expect(quota.plan).toBe("KIRO PRO")
    expect(quota.remainingPercent).toBe(85)
    expect(quota.status).toBe("ok")
    expect(quota.windows).toHaveLength(3)
    expect(quota.windows[0]?.label).toBe("Kiro re:Invent bonus credits")
    expect(quota.windows[2]).toMatchObject({
      id: "plan",
      label: "Plan credits",
      remainingPercent: 0,
      usedPercent: 100,
      resetAt: "2027-01-01T00:00:00.000Z",
    })
  })

  test("parseDeepSeekBalanceResult maps healthy, low, and empty balances", () => {
    const healthy = parseDeepSeekBalanceResult(
      {
        is_available: true,
        balance_infos: [{ currency: "CNY", total_balance: "10.29", granted_balance: "0.00", topped_up_balance: "10.29" }],
      },
      5000,
    )
    expect(healthy.available).toBe(true)
    expect(healthy.status).toBe("ok")
    expect(healthy.remainingPercent).toBe(100)
    expect(healthy.summary).toBe("¥10.29")

    const low = parseDeepSeekBalanceResult(
      {
        is_available: true,
        balance_infos: [{ currency: "CNY", total_balance: "2.50", granted_balance: "0.00", topped_up_balance: "2.50" }],
      },
      5000,
    )
    expect(low.status).toBe("warning")
    expect(low.remainingPercent).toBeLessThanOrEqual(35)

    const empty = parseDeepSeekBalanceResult(
      {
        is_available: false,
        balance_infos: [{ currency: "CNY", total_balance: "0.00", granted_balance: "0.00", topped_up_balance: "0.00" }],
      },
      5000,
    )
    expect(empty.status).toBe("critical")
    expect(empty.remainingPercent).toBe(0)
  })

  test("parseGrokUsageOutput gracefully handles non-JSON error text", () => {
    const failed = parseGrokUsageOutput("Error: `grok usage` can't show your plan's usage here yet.", 6000)
    expect(failed.available).toBe(false)

    const ok = parseGrokUsageOutput(JSON.stringify({ usedPercent: 42, plan: "SuperGrok" }), 6000)
    expect(ok.available).toBe(true)
    expect(ok.remainingPercent).toBe(58)
    expect(ok.plan).toBe("SuperGrok")
  })
})
