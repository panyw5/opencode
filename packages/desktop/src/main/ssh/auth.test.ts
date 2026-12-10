import { describe, expect, mock, test } from "bun:test"

mock.module("electron", () => ({ app: { getPath: () => "/tmp" } }))

const { sanitizeRemoteAuth } = await import("./auth")

describe("sanitizeRemoteAuth", () => {
  test("keeps api keys and strips oauth refresh tokens", () => {
    const now = 1_000
    const result = sanitizeRemoteAuth(
      {
        anthropic: { type: "api", key: "sk" },
        openai: { type: "oauth", access: "a", refresh: "r", expires: 2_000 },
        stale: { type: "oauth", access: "a", refresh: "r", expires: 500 },
        empty: { type: "oauth", access: "", refresh: "r", expires: 2_000 },
        junk: "x",
      },
      now,
    )
    expect(result).toEqual({
      anthropic: { type: "api", key: "sk" },
      openai: { type: "oauth", access: "a", refresh: "", expires: 2_000 },
    })
  })
})
