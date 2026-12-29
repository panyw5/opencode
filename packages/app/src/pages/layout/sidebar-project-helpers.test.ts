import { describe, expect, test } from "bun:test"
import {
  computeProjectCuePosition,
  createSessionSwitchTrackerState,
  projectColorKey,
  projectSelected,
  stepSessionSwitchTracker,
} from "./sidebar-project-helpers"

describe("projectColorKey", () => {
  test("returns known accent keys and falls back to default", () => {
    expect(projectColorKey("pink")).toBe("pink")
    expect(projectColorKey("cyan")).toBe("cyan")
    expect(projectColorKey("lime")).toBe("lime")
    expect(projectColorKey("unknown")).toBe("default")
    expect(projectColorKey(undefined)).toBe("default")
  })
})

describe("projectSelected", () => {
  test("matches canonical worktree paths", () => {
    expect(projectSelected("/repo/a", "/repo/a")).toBe(true)
    expect(projectSelected("/repo/a/", "/repo/a")).toBe(true)
    expect(projectSelected("/repo/b", "/repo/a")).toBe(false)
    expect(projectSelected(undefined, "/repo/a")).toBe(false)
  })
})

describe("stepSessionSwitchTracker", () => {
  test("does not trigger on initial cold boot directly onto a session", () => {
    let state = createSessionSwitchTrackerState()

    // Still booting
    let step = stepSessionSwitchTracker(state, {
      ready: false,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: undefined,
      directory: "/repo/a",
      sessionID: "ses_1",
    })
    expect(step.event).toBeUndefined()
    expect(step.state.initialized).toBe(false)
    state = step.state

    // Ready, waiting for project metadata to resolve
    step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: undefined,
      directory: "/repo/a",
      sessionID: "ses_1",
    })
    expect(step.event).toBeUndefined()
    expect(step.state.initialized).toBe(false)
    state = step.state

    // Initial session settles -> baseline only, no event
    step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: "ses_1",
    })
    expect(step.event).toBeUndefined()
    expect(step.state.initialized).toBe(true)
    expect(step.state.lastSessionKey).toBe("session:ses_1")
  })

  test("does not trigger during initial ProjectIndexRoute redirect", () => {
    let state = createSessionSwitchTrackerState()

    let step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: true,
      projectRoot: "/repo/a",
      directory: "/repo/a",
    })
    expect(step.event).toBeUndefined()
    expect(step.state.initialized).toBe(false)
    state = step.state

    step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: "ses_initial",
    })
    expect(step.event).toBeUndefined()
    expect(step.state.initialized).toBe(true)
    expect(step.state.lastSessionKey).toBe("session:ses_initial")
  })

  test("triggers on both same-project and cross-project session switches", () => {
    let state = stepSessionSwitchTracker(createSessionSwitchTrackerState(), {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: "ses_1",
    }).state

    // Same-project switch: ses_1 -> ses_2
    let step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a/.worktrees/feat",
      sessionID: "ses_2",
    })
    expect(step.event).toEqual({
      seq: 1,
      projectRoot: "/repo/a",
      directory: "/repo/a/.worktrees/feat",
      sessionID: "ses_2",
      draftID: undefined,
      sessionKey: "session:ses_2",
      draft: false,
    })
    state = step.state

    // Clicking another project in the rail does not change sessionID -> no trigger
    step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a/.worktrees/feat",
      sessionID: "ses_2",
    })
    expect(step.event).toBeUndefined()
    state = step.state

    // Cross-project switch: ses_2 -> ses_3 in /repo/b
    step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/b",
      directory: "/repo/b",
      sessionID: "ses_3",
    })
    expect(step.event?.seq).toBe(2)
    expect(step.event?.projectRoot).toBe("/repo/b")
    expect(step.event?.sessionID).toBe("ses_3")
  })

  test("triggers when opening a draft, but suppresses draft-to-session promotion", () => {
    let state = stepSessionSwitchTracker(createSessionSwitchTrackerState(), {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: "ses_1",
    }).state

    // Switch to a new draft in the same project
    let step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      draftID: "draft_1",
    })
    expect(step.event).toEqual({
      seq: 1,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: undefined,
      draftID: "draft_1",
      sessionKey: "draft:draft_1",
      draft: true,
    })
    state = step.state

    // First message submitted -> draft_1 promotes into ses_new (same conversation, no cue)
    step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: "ses_new",
      promotedFromDraftID: "draft_1",
    })
    expect(step.event).toBeUndefined()
    expect(step.state.lastSessionKey).toBe("session:ses_new")
  })

  test("does not trigger when returning from config to the same session, but triggers from home", () => {
    let state = stepSessionSwitchTracker(createSessionSwitchTrackerState(), {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: "ses_1",
    }).state

    // Visit config
    state = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: false,
      onConfigRoute: true,
      pendingProjectIndex: false,
      projectRoot: undefined,
    }).state

    // Return to same session -> no trigger
    let step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: "ses_1",
    })
    expect(step.event).toBeUndefined()
    state = step.state

    // Navigate to Home -> clears lastSessionKey
    state = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: false,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: undefined,
    }).state
    expect(state.lastSessionKey).toBeUndefined()

    // Open session from Home -> triggers
    step = stepSessionSwitchTracker(state, {
      ready: true,
      onSessionRoute: true,
      onConfigRoute: false,
      pendingProjectIndex: false,
      projectRoot: "/repo/a",
      directory: "/repo/a",
      sessionID: "ses_1",
    })
    expect(step.event?.seq).toBe(1)
    expect(step.event?.sessionID).toBe("ses_1")
  })
})

describe("computeProjectCuePosition", () => {
  test("positions capsule to the right of the anchor and clamps within viewport", () => {
    const pos = computeProjectCuePosition({
      anchor: { left: 12, right: 52, top: 120, bottom: 160, width: 40, height: 40 },
      scrollContainer: { left: 0, right: 64, top: 60, bottom: 700, width: 64, height: 640 },
      capsuleWidth: 200,
      capsuleHeight: 32,
      viewportWidth: 1280,
      viewportHeight: 800,
    })
    expect(pos.visible).toBe(true)
    expect(pos.left).toBe(64)
    expect(pos.top).toBe(140)
    expect(pos.maxWidth).toBe(288)
  })

  test("hides capsule when anchor is detached or scrolled outside rail container", () => {
    const hidden = computeProjectCuePosition({
      anchor: { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 },
      capsuleWidth: 160,
      capsuleHeight: 32,
      viewportWidth: 1280,
      viewportHeight: 800,
    })
    expect(hidden.visible).toBe(false)

    const scrolledOut = computeProjectCuePosition({
      anchor: { left: 12, right: 52, top: 10, bottom: 50, width: 40, height: 40 },
      scrollContainer: { left: 0, right: 64, top: 80, bottom: 700, width: 64, height: 620 },
      capsuleWidth: 160,
      capsuleHeight: 32,
      viewportWidth: 1280,
      viewportHeight: 800,
    })
    expect(scrolledOut.visible).toBe(false)
  })
})
