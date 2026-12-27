import { afterEach, describe, expect, test } from "bun:test"
import { pendingSessionKey, pendingSessionSubmissions, type PendingSessionSubmission } from "./pending-session"

const key = pendingSessionKey("http://server", "/repo", "draft_1")

const entry = (phase: PendingSessionSubmission["phase"]): PendingSessionSubmission => ({
  key,
  directory: "/repo",
  draftID: "draft_1",
  creation: { target: { directory: "/repo" } },
  message: {
    id: "msg_1",
    sessionID: "ses_1",
    role: "user",
    time: { created: 0 },
    agent: "build",
    model: { providerID: "p", modelID: "m" },
  },
  parts: [],
  phase,
  retry: () => {},
  edit: () => {},
})

afterEach(() => {
  pendingSessionSubmissions.release(key)
  pendingSessionSubmissions.finish(key)
})

describe("pendingSessionSubmissions.claim", () => {
  test("same URL replacement detaches the old submit and its finally cannot release a new claim", () => {
    const old = () => false
    const next = () => true
    let interrupted = 0
    pendingSessionSubmissions.claim(key, old)
    pendingSessionSubmissions.begin({ ...entry("creating"), interrupted: () => interrupted++ })
    pendingSessionSubmissions.invalidate("http://other")
    expect(interrupted).toBe(0)
    pendingSessionSubmissions.invalidate("http://server")
    expect(interrupted).toBe(1)
    expect(pendingSessionSubmissions.claim(key, next).ok).toBe(true)
    pendingSessionSubmissions.release(key, old)
    expect(pendingSessionSubmissions.claim(key).ok).toBe(false)
  })
  test("blocks a second submit while the first is in flight, then frees the key", () => {
    expect(pendingSessionSubmissions.claim(key)).toEqual({ ok: true })
    expect(pendingSessionSubmissions.claim(key)).toEqual({ ok: false })
    pendingSessionSubmissions.release(key)
    expect(pendingSessionSubmissions.claim(key)).toEqual({ ok: true })
  })

  test("reports the live entry so a failed submission can surface its error", () => {
    pendingSessionSubmissions.begin({ ...entry("failed"), error: "boom" })
    const claim = pendingSessionSubmissions.claim(key)
    expect(claim.ok).toBe(false)
    expect(claim.ok ? undefined : claim.entry?.error).toBe("boom")
  })
})
