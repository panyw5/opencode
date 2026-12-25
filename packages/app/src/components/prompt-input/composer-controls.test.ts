import { describe, expect, test } from "bun:test"
import { composerControls } from "./composer-controls"

describe("responsive composer controls", () => {
  test("uses available composer width, including the exact boundaries", () => {
    for (const width of [320, 390, 479, 480, 759]) expect(composerControls({ width }).compact).toBe(true)
    for (const width of [0, 760, 1024, 1440]) expect(composerControls({ width }).compact).toBe(false)
    expect(composerControls({ width: 479 }).narrow).toBe(true)
    expect(composerControls({ width: 480 }).narrow).toBe(false)
  })

  test("every external channel has the same controls for new and existing sessions", () => {
    for (const advisor of [
      "codex",
      "claude",
      "grok",
      "dsh",
      "pi",
      "cline",
      "droid",
      "qoder",
      "antigravity",
      "devin",
      "kiro",
      "vibe",
      "codebuddy",
      "copilot",
    ]) {
      for (const width of [320, 759, 760, 1440]) {
        const draft = composerControls({ width, advisor })
        expect(draft).toMatchObject({
          channel: true,
          channelImport: true,
          nativeAgent: false,
          nativeVariant: false,
          channelBadge: false,
        })
        const session = composerControls({ width, advisor, sessionID: "session" })
        expect(session.channelImport).toBe(false)
        expect(session.channelBadge).toBe(width >= 760)
      }
    }
  })

  test("OpenCode never shows a cross-channel import and respects integration capabilities", () => {
    for (const width of [320, 760]) {
      expect(composerControls({ width })).toMatchObject({
        channelImport: false,
        nativeAgent: true,
        nativeVariant: true,
      })
      expect(composerControls({ width, hideAgent: true, hideVariant: true })).toMatchObject({
        nativeAgent: false,
        nativeVariant: false,
      })
      expect(composerControls({ width, agentChoose: true })).toMatchObject({ nativeAgent: false, nativeVariant: false })
    }
  })
})
