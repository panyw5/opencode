import { describe, expect, test } from "bun:test"
import { createMessageNavigation } from "./message-navigation"
import {
  INITIAL_SESSION_SCROLL_STATE,
  atPhysicalBottom,
  physicalScrollGap,
  reachableTargetTop,
  shouldShowJumpToLatest,
  targetTop,
} from "./use-session-scroll-utils"

describe("physical bottom", () => {
  test("an unmounted or hidden viewport is not a physical bottom", () => {
    expect(atPhysicalBottom({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 })).toBe(false)
    expect(atPhysicalBottom({ scrollTop: 100, scrollHeight: 100, clientHeight: 0 })).toBe(false)
  })

  test("a visible short conversation can be at the physical bottom", () => {
    expect(atPhysicalBottom({ scrollTop: 0, scrollHeight: 400, clientHeight: 400 })).toBe(true)
  })

  test("uses actual geometry rather than an underestimated cached extent", () => {
    const cached = { scrollTop: 400, scrollHeight: 500, clientHeight: 100 }
    const physical = { scrollTop: 400, scrollHeight: 900, clientHeight: 100 }
    expect(physicalScrollGap(cached)).toBe(0)
    expect(atPhysicalBottom(cached)).toBe(true)
    expect(physicalScrollGap(physical)).toBe(400)
    expect(atPhysicalBottom(physical)).toBe(false)
  })
})

describe("targetTop", () => {
  test("accounts for sticky inset while preserving scroll offset", () => {
    expect(
      targetTop({
        itemTop: 260,
        rootTop: 100,
        scrollTop: 700,
        inset: 48,
      }),
    ).toBe(812)
  })

  test("clamps negative targets to the top of the scroller", () => {
    expect(
      targetTop({
        itemTop: 80,
        rootTop: 100,
        scrollTop: 10,
        inset: 48,
      }),
    ).toBe(0)
  })
})

describe("reachableTargetTop", () => {
  test("keeps an ordinary message target unchanged", () => {
    expect(
      reachableTargetTop({
        itemTop: 500,
        rootTop: 100,
        scrollTop: 200,
        inset: 40,
        scrollHeight: 2_000,
        clientHeight: 800,
      }),
    ).toBe(560)
  })

  test("clamps a target near the end to the maximum scroll position", () => {
    expect(
      reachableTargetTop({
        itemTop: 900,
        rootTop: 100,
        scrollTop: 1_000,
        inset: 0,
        scrollHeight: 2_000,
        clientHeight: 800,
      }),
    ).toBe(1_200)
  })
})

describe("shouldShowJumpToLatest", () => {
  const longKey = "workspace/ses_long"
  const draftKey = "workspace/draft_1"
  const coldKey = "workspace/ses_cold"

  const baseLongReading = () => ({
    sessionID: "ses_long",
    sessionKey: longKey,
    timelineKey: longKey,
    hasScroller: true,
    emptySession: false,
    loadingOverlay: false,
    mobileChanges: false,
    scroll: {
      sessionKey: longKey,
      overflow: true,
      bottom: false,
    },
    navigation: {
      sessionKey: longKey,
      following: false,
      hasTarget: true,
    },
  })

  test("shows in a normal overflowing long session when scrolled away from bottom, and hides after returning to live", () => {
    const navigation = createMessageNavigation()
    navigation.reset(longKey, "", "session")
    navigation.requestFollowing("", "route")

    const scroll = { sessionKey: longKey, overflow: true, bottom: true }
    const check = () =>
      shouldShowJumpToLatest({
        sessionID: "ses_long",
        sessionKey: longKey,
        timelineKey: longKey,
        hasScroller: true,
        emptySession: false,
        loadingOverlay: false,
        scroll,
        navigation: {
          sessionKey: navigation.state().sessionKey,
          following: navigation.state().following,
          hasTarget: !!navigation.state().target,
        },
      })

    expect(check()).toBe(false)

    // Scrolling up takes reading ownership.
    navigation.userInput({ direction: "up", atBottom: false })
    scroll.bottom = false
    expect(check()).toBe(true)

    // Clicking the jump-to-latest button resumes live following.
    navigation.requestFollowing("", "following")
    expect(navigation.state().following).toBe(true)
    expect(check()).toBe(false)

    // Scrolling up again and manually reaching physical bottom also hides it.
    navigation.userInput({ direction: "up", atBottom: false })
    expect(check()).toBe(true)
    navigation.observeUserMotion({ direction: "down", atBottom: true })
    scroll.bottom = true
    expect(check()).toBe(false)
  })

  test("never shows when switching from a scrolled-away long session to a new blank session", () => {
    const navigation = createMessageNavigation()
    navigation.reset(longKey, "", "session")
    navigation.requestFollowing("", "route")
    navigation.userInput({ direction: "up", atBottom: false })

    // Navigating to /session/new/:draftID resets navigation and leaves target undefined (following === false).
    navigation.reset(draftKey, "", "session")
    expect(navigation.state().following).toBe(false)
    expect(navigation.state().target).toBeUndefined()

    // Even before scroll state is cleared, stale overflow from the prior session cannot leak into the blank session.
    expect(
      shouldShowJumpToLatest({
        sessionID: undefined,
        sessionKey: draftKey,
        timelineKey: undefined,
        hasScroller: false,
        emptySession: false,
        loadingOverlay: false,
        scroll: { sessionKey: longKey, overflow: true, bottom: false },
        navigation: {
          sessionKey: navigation.state().sessionKey,
          following: navigation.state().following,
          hasTarget: !!navigation.state().target,
        },
      }),
    ).toBe(false)

    // After resetting scroll state to initial defaults, it stays hidden.
    expect(
      shouldShowJumpToLatest({
        sessionID: undefined,
        sessionKey: draftKey,
        timelineKey: undefined,
        hasScroller: false,
        emptySession: false,
        loadingOverlay: false,
        scroll: { ...INITIAL_SESSION_SCROLL_STATE },
        navigation: {
          sessionKey: navigation.state().sessionKey,
          following: navigation.state().following,
          hasTarget: !!navigation.state().target,
        },
      }),
    ).toBe(false)
  })

  test("never shows when switching from an overflowing session at the bottom to a new blank session", () => {
    const navigation = createMessageNavigation()
    navigation.reset(longKey, "", "session")
    navigation.requestFollowing("", "route")
    navigation.reset(draftKey, "", "session")

    expect(
      shouldShowJumpToLatest({
        sessionID: undefined,
        sessionKey: draftKey,
        timelineKey: undefined,
        hasScroller: false,
        emptySession: false,
        loadingOverlay: false,
        scroll: { sessionKey: longKey, overflow: true, bottom: true },
        navigation: {
          sessionKey: navigation.state().sessionKey,
          following: navigation.state().following,
          hasTarget: !!navigation.state().target,
        },
      }),
    ).toBe(false)
  })

  test("hides for empty sessions, cold/loading states, unbound scrollers, short sessions, and mobile review tab", () => {
    expect(shouldShowJumpToLatest(baseLongReading())).toBe(true)

    // Empty existing session
    expect(shouldShowJumpToLatest({ ...baseLongReading(), emptySession: true })).toBe(false)

    // Cold session waiting for messages (no timelineKey yet)
    expect(
      shouldShowJumpToLatest({
        ...baseLongReading(),
        sessionID: "ses_cold",
        sessionKey: coldKey,
        timelineKey: undefined,
        hasScroller: false,
      }),
    ).toBe(false)

    // Loading overlay covering the timeline
    expect(shouldShowJumpToLatest({ ...baseLongReading(), loadingOverlay: true })).toBe(false)

    // Viewport not bound yet
    expect(shouldShowJumpToLatest({ ...baseLongReading(), hasScroller: false })).toBe(false)

    // Short session without overflow
    expect(
      shouldShowJumpToLatest({
        ...baseLongReading(),
        scroll: { sessionKey: longKey, overflow: false, bottom: true },
      }),
    ).toBe(false)

    // Mobile changes tab covering the timeline
    expect(shouldShowJumpToLatest({ ...baseLongReading(), mobileChanges: true })).toBe(false)

    // Stale scroll state or stale navigation state from another session
    expect(
      shouldShowJumpToLatest({
        ...baseLongReading(),
        scroll: { sessionKey: coldKey, overflow: true, bottom: false },
      }),
    ).toBe(false)
    expect(
      shouldShowJumpToLatest({
        ...baseLongReading(),
        navigation: { sessionKey: coldKey, following: false, hasTarget: true },
      }),
    ).toBe(false)
    expect(
      shouldShowJumpToLatest({
        ...baseLongReading(),
        navigation: { sessionKey: longKey, following: false, hasTarget: false },
      }),
    ).toBe(false)
  })

  test("reappears when returning to a keepalive long session in reading mode after visiting a blank session", () => {
    const navigation = createMessageNavigation()

    // 1. Scrolled away in long session
    navigation.reset(longKey, "", "session")
    navigation.requestFollowing("", "route")
    navigation.userInput({ direction: "up", atBottom: false })

    // 2. Switch to blank session -> hidden
    navigation.reset(draftKey, "", "session")
    expect(
      shouldShowJumpToLatest({
        sessionID: undefined,
        sessionKey: draftKey,
        timelineKey: undefined,
        hasScroller: false,
        emptySession: false,
        loadingOverlay: false,
        scroll: { ...INITIAL_SESSION_SCROLL_STATE },
        navigation: {
          sessionKey: navigation.state().sessionKey,
          following: navigation.state().following,
          hasTarget: !!navigation.state().target,
        },
      }),
    ).toBe(false)

    // 3. Return to keepalive long session with restored reading intent and measured overflow -> visible again
    navigation.reset(longKey, "", "session")
    navigation.requestReading({ kind: "reading" }, undefined, "route")
    expect(
      shouldShowJumpToLatest({
        sessionID: "ses_long",
        sessionKey: longKey,
        timelineKey: longKey,
        hasScroller: true,
        emptySession: false,
        loadingOverlay: false,
        scroll: { sessionKey: longKey, overflow: true, bottom: false },
        navigation: {
          sessionKey: navigation.state().sessionKey,
          following: navigation.state().following,
          hasTarget: !!navigation.state().target,
        },
      }),
    ).toBe(true)

    // 4. Jump to latest resumes live bottom -> hidden
    navigation.requestFollowing("", "following")
    expect(
      shouldShowJumpToLatest({
        sessionID: "ses_long",
        sessionKey: longKey,
        timelineKey: longKey,
        hasScroller: true,
        emptySession: false,
        loadingOverlay: false,
        scroll: { sessionKey: longKey, overflow: true, bottom: false },
        navigation: {
          sessionKey: navigation.state().sessionKey,
          following: navigation.state().following,
          hasTarget: !!navigation.state().target,
        },
      }),
    ).toBe(false)
  })
})
