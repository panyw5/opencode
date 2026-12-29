import { describe, expect, test } from "bun:test"
import type { ChannelOptions } from "@opencode-ai/sdk/v2/client"
import {
  channelTargetKey,
  formatChannelError,
  hydrateChannelOptions,
  isChannelToolbarReady,
  isTargetResponseCurrent,
  reconcileChannelOptions,
  resolveChannelTargetPlan,
  updateReadyChannelTarget,
} from "./channel-toolbar-state"

const agOptions = (overrides?: Partial<ChannelOptions>): ChannelOptions => ({
  advisor: "antigravity",
  model: "gemini-2.5-pro",
  mode: "default",
  models: [
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
  ],
  modes: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
  ],
  commands: [],
  ...overrides,
})

describe("resolveChannelTargetPlan", () => {
  test("carries draft selection synchronously when a loaded draft promotes to its first-message session", () => {
    const plan = resolveChannelTargetPlan({
      previousSessionID: undefined,
      sessionID: "ses_new",
      promoted: true,
      previousLoaded: true,
      previousCurrent: "gemini-2.5-pro",
      previousCurrentMode: "default",
      draftModel: "gemini-2.5-flash",
      draftMode: "plan",
    })
    expect(plan).toEqual({
      kind: "carry-promoted",
      current: "gemini-2.5-flash",
      currentMode: "plan",
      ready: true,
      fetch: "reconcile-session",
    })
  })

  test("does not carry draft state when switching from a draft to an unrelated existing session", () => {
    const plan = resolveChannelTargetPlan({
      previousSessionID: undefined,
      sessionID: "ses_existing",
      promoted: false,
      previousLoaded: true,
      previousCurrent: "gemini-2.5-flash",
      previousCurrentMode: "plan",
      draftModel: "gemini-2.5-flash",
      draftMode: "plan",
    })
    expect(plan).toEqual({
      kind: "cold-session",
      ready: false,
      fetch: "load-session",
    })
  })

  test("hydrates immediately when switching to an existing session with its own cached snapshot", () => {
    const snapshot = agOptions({ model: "gemini-2.5-pro", mode: "default" })
    const plan = resolveChannelTargetPlan({
      previousSessionID: "ses_other",
      sessionID: "ses_existing",
      promoted: false,
      previousLoaded: true,
      previousCurrent: "gemini-2.5-flash",
      previousCurrentMode: "plan",
      cachedSession: snapshot,
    })
    expect(plan).toEqual({
      kind: "warm-session",
      snapshot,
      ready: true,
      fetch: "reconcile-session",
    })
  })

  test("forces cold load when switching between existing sessions of the same advisor without a snapshot", () => {
    const plan = resolveChannelTargetPlan({
      previousSessionID: "ses_1",
      sessionID: "ses_2",
      promoted: false,
      previousLoaded: true,
      previousCurrent: "gemini-2.5-pro",
      previousCurrentMode: "default",
    })
    expect(plan).toEqual({
      kind: "cold-session",
      ready: false,
      fetch: "load-session",
    })
  })

  test("switches back to draft using draft cache without reusing previous session state", () => {
    const draftSnap = agOptions({ model: "gemini-2.5-flash", mode: "default" })
    expect(
      resolveChannelTargetPlan({
        previousSessionID: "ses_1",
        sessionID: undefined,
        previousLoaded: true,
        previousCurrent: "gemini-2.5-pro",
        previousCurrentMode: "plan",
        cachedDraft: draftSnap,
      }),
    ).toEqual({
      kind: "warm-draft",
      snapshot: draftSnap,
      ready: true,
      fetch: "none",
    })

    expect(
      resolveChannelTargetPlan({
        previousSessionID: "ses_1",
        sessionID: undefined,
        previousLoaded: true,
        previousCurrent: "gemini-2.5-pro",
        previousCurrentMode: "plan",
      }),
    ).toEqual({
      kind: "cold-draft",
      ready: false,
      fetch: "load-draft",
    })
  })
})

describe("reconcileChannelOptions", () => {
  test("returns empty diff when server options and selections match so Select does not re-emit", () => {
    const snap = agOptions()
    const diff = reconcileChannelOptions(
      {
        options: snap.models,
        modes: snap.modes,
        current: snap.model,
        currentMode: snap.mode,
      },
      agOptions(),
    )
    expect(diff).toEqual({})
  })

  test("patches only changed fields and preserves promoted fallback when server omits model/mode", () => {
    const snap = agOptions()
    const diff = reconcileChannelOptions(
      {
        options: snap.models,
        modes: snap.modes,
        current: "gemini-2.5-pro",
        currentMode: "default",
      },
      {
        models: snap.models,
        modes: [...snap.modes, { id: "auto", name: "Auto" }],
        model: undefined,
        mode: undefined,
      },
      { model: "gemini-2.5-pro", mode: "default" },
    )
    expect(diff).toEqual({
      modes: [...snap.modes, { id: "auto", name: "Auto" }],
    })
  })
})

describe("fast-switch guards and toolbar readiness", () => {
  test("rejects stale or aborted responses from earlier sessions", () => {
    const k1 = channelTargetKey({ url: "http://s", directory: "/p", advisor: "antigravity", sessionID: "ses_1" })
    const k2 = channelTargetKey({ url: "http://s", directory: "/p", advisor: "antigravity", sessionID: "ses_2" })
    expect(
      isTargetResponseCurrent({ requestID: 1, activeRequestID: 2, targetKey: k1, activeTargetKey: k2, aborted: false }),
    ).toBe(false)
    expect(
      isTargetResponseCurrent({ requestID: 2, activeRequestID: 2, targetKey: k2, activeTargetKey: k2, aborted: true }),
    ).toBe(false)
    expect(
      isTargetResponseCurrent({ requestID: 2, activeRequestID: 2, targetKey: k2, activeTargetKey: k2, aborted: false }),
    ).toBe(true)
  })

  test("tracks ready target without letting an unmounted advisor clobber the active advisor", () => {
    const ag = channelTargetKey({ url: "http://s", directory: "/p", advisor: "antigravity", sessionID: "ses_1" })
    const codex = channelTargetKey({ url: "http://s", directory: "/p", advisor: "codex", sessionID: "ses_2" })

    // Native sessions (empty target key) are always ready.
    expect(isChannelToolbarReady({ targetKey: "", readyTargetKey: "" })).toBe(true)
    // Cold ACP session waits until its exact target reports ready.
    expect(isChannelToolbarReady({ targetKey: ag, readyTargetKey: "" })).toBe(false)

    let readyTarget = updateReadyChannelTarget("", ag, true)
    expect(isChannelToolbarReady({ targetKey: ag, readyTargetKey: readyTarget })).toBe(true)
    // Switching to another session immediately marks toolbar unready until new target settles.
    expect(isChannelToolbarReady({ targetKey: codex, readyTargetKey: readyTarget })).toBe(false)

    // New advisor becomes ready first, then old advisor's cleanup reports false: must not clobber codex!
    readyTarget = updateReadyChannelTarget(readyTarget, codex, true)
    readyTarget = updateReadyChannelTarget(readyTarget, ag, false)
    expect(readyTarget).toBe(codex)
    expect(isChannelToolbarReady({ targetKey: codex, readyTargetKey: readyTarget })).toBe(true)

    // Clearing the currently active target resets it cleanly.
    readyTarget = updateReadyChannelTarget(readyTarget, codex, false)
    expect(readyTarget).toBe("")
  })
})

describe("hydrateChannelOptions", () => {
  test("preserves identical options and modes references when switching warm sessions of the same advisor", () => {
    const snap = agOptions()
    const patch = hydrateChannelOptions(
      {
        options: snap.models,
        modes: snap.modes,
        current: snap.model,
        currentMode: snap.mode,
      },
      agOptions(),
    )
    expect(patch).toEqual({})
  })

  test("only patches changed selection fields and clears undefined values without churning modes", () => {
    const snap = agOptions()
    const patch = hydrateChannelOptions(
      {
        options: snap.models,
        modes: snap.modes,
        current: "gemini-2.5-pro",
        currentMode: "default",
      },
      {
        models: [...snap.models],
        modes: [...snap.modes],
        model: undefined,
        mode: "default",
      },
    )
    expect(patch).toEqual({ current: undefined })
    expect("modes" in patch).toBe(false)
    expect("options" in patch).toBe(false)
  })
})

describe("formatChannelError", () => {
  test("strips multiline stack traces and extracts readable messages", () => {
    expect(formatChannelError(new Error("ACP session is busy or changed location\n    at Array.<anonymous>"))).toBe(
      "ACP session is busy or changed location",
    )
    expect(formatChannelError({ data: { message: "ACP session is busy\n    at foo" } })).toBe("ACP session is busy")
    expect(formatChannelError({ message: "Channel update rejected" })).toBe("Channel update rejected")
  })
})
